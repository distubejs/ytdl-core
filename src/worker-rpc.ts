import { type ChildProcess, fork } from "node:child_process";
import { once } from "node:events";
import { parentPort, type Transferable, Worker } from "node:worker_threads";

interface Call {
  readonly call: number;
  readonly request: unknown;
}

type Reply =
  | { readonly reply: number; readonly result: unknown }
  | { readonly reply: number; readonly error: string; readonly name: string };

interface Crash {
  readonly crashed: string;
  readonly name: string;
}

const isCall = (message: unknown): message is Call =>
  typeof message === "object" && message !== null && "call" in message;
const isReply = (message: unknown): message is Reply =>
  typeof message === "object" && message !== null && "reply" in message;
const isCrash = (message: unknown): message is Crash =>
  typeof message === "object" && message !== null && "crashed" in message;

export interface WorkerRpc {
  call(request: unknown): Promise<unknown>;
  post(message: unknown, transfer?: readonly Transferable[]): void;
  terminate(): Promise<void>;
}

interface WorkerEvents {
  readonly onMessage?: (message: unknown) => void;
  readonly onStop?: () => void;
}

interface WorkerOptions {
  /** Runs the file in a child process with this `TZ` instead of a worker thread, which shares the host's time zone. */
  readonly timeZone?: string;
}

interface Endpoint {
  readonly events: Worker | ChildProcess;
  send(message: unknown, transfer?: readonly Transferable[]): void;
  ref(): void;
  unref(): void;
  terminate(): Promise<void>;
}

function threadEndpoint(file: URL): Endpoint {
  const worker = new Worker(file);
  return {
    events: worker,
    send: (message, transfer) => worker.postMessage(message, transfer),
    ref: () => worker.ref(),
    unref: () => worker.unref(),
    terminate: async () => void (await worker.terminate()),
  };
}

function processEndpoint(file: URL, timeZone: string): Endpoint {
  const child = fork(file, [], {
    env: { ...process.env, TZ: timeZone },
    execArgv: [],
    serialization: "advanced",
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  return {
    events: child,
    send: (message) => {
      if (child.connected) child.send(message as object);
    },
    ref: () => {
      child.ref();
      child.channel?.ref?.();
    },
    unref: () => {
      child.unref();
      child.channel?.unref?.();
    },
    terminate: async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, "exit");
      child.kill();
      await exited;
    },
  };
}

export function startWorker(file: URL, events: WorkerEvents = {}, options: WorkerOptions = {}): WorkerRpc {
  const endpoint = options.timeZone === undefined ? threadEndpoint(file) : processEndpoint(file, options.timeZone);
  const pending = new Map<number, { resolve(result: unknown): void; reject(error: unknown): void }>();
  let nextCall = 0;
  let stopped = false;
  endpoint.unref();

  const stop = (cause: unknown) => {
    if (stopped) return;
    stopped = true;
    const waiters = [...pending.values()];
    pending.clear();
    for (const waiter of waiters) waiter.reject(cause);
    events.onStop?.();
  };
  endpoint.events.on("message", (message: unknown) => {
    if (isCrash(message)) {
      stop(Object.assign(new Error(message.crashed), { name: message.name }));
      return;
    }
    if (!isReply(message)) {
      events.onMessage?.(message);
      return;
    }
    const waiter = pending.get(message.reply);
    pending.delete(message.reply);
    if (pending.size === 0) endpoint.unref();
    if ("error" in message) waiter?.reject(Object.assign(new Error(message.error), { name: message.name }));
    else waiter?.resolve(message.result);
  });
  endpoint.events.on("error", stop);
  endpoint.events.on("exit", (code: number | null) => stop(new Error(`Worker exited with code ${code}`)));

  return {
    call(request) {
      if (stopped) return Promise.reject(new Error("Worker stopped"));
      const call = nextCall++;
      endpoint.ref();
      return new Promise((resolve, reject) => {
        pending.set(call, { resolve, reject });
        endpoint.send({ call, request } satisfies Call);
      });
    },
    post(message, transfer) {
      if (!stopped) endpoint.send(message, transfer);
    },
    async terminate() {
      stop(new Error("Worker terminated"));
      await endpoint.terminate();
    },
  };
}

const errorFields = (error: unknown) => ({
  error: error instanceof Error ? error.message : String(error),
  name: error instanceof Error ? String(error.name) : "Error",
});

/** Answers `startWorker` calls; returns the function that posts other messages to the host. */
export function serve(
  handle: (request: unknown) => unknown,
  onMessage?: (message: unknown) => void,
): (message: unknown) => void {
  const send = parentPort
    ? (message: unknown) => parentPort?.postMessage(message)
    : process.send && ((message: unknown) => process.send?.(message));
  if (!send) throw new Error("serve runs only inside a worker thread or a forked process");
  if (!parentPort) {
    process.on("disconnect", () => process.exit(0));
    process.on("uncaughtException", (error) => {
      const { error: crashed, name } = errorFields(error);
      process.send?.({ crashed, name } satisfies Crash, () => process.exit(1));
    });
  }
  const port = parentPort ?? process;
  port.on("message", (message: unknown) => {
    if (!isCall(message)) {
      onMessage?.(message);
      return;
    }
    Promise.resolve()
      .then(() => handle(message.request))
      .then(
        (result: unknown) => send({ reply: message.call, result } satisfies Reply),
        (error: unknown) => send({ reply: message.call, ...errorFields(error) } satisfies Reply),
      );
  });
  return send;
}
