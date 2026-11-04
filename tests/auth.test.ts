import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { readFileSync } from "node:fs";
import { CookieAuth } from "../src/auth.ts";
import { YtdlError } from "../src/errors.ts";
import { Client, Ytdl } from "../src/index.ts";
import { audioFormat, fakeYouTube, type FakeOptions, MEDIA_HOST, playable, TV, unplayable } from "./fake-youtube.ts";
import { fakeFetch } from "./fixtures/auth/fake-fetch.ts";

const NOW = 1_700_000_000_000;
const ORIGIN = "https://www.youtube.com";
const fixture = (name: string) => readFileSync(new URL(`fixtures/auth/${name}`, import.meta.url), "utf8");
const FULL_COOKIE =
  "PREF=hl=en; SAPISID=sapisid-value-aaaa; __Secure-1PAPISID=one-p-value-bbbb; __Secure-3PAPISID=three-p-value-cccc";

function homePage(ytcfg: string): Response {
  return new Response(`<html><script>ytcfg.set({${ytcfg}});</script></html>`);
}

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    return YtdlError.is(error) ? error.code : `not a YtdlError: ${String(error)}`;
  }
  return undefined;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("cookie account", () => {
  beforeEach(() => setSystemTime(new Date(NOW)));
  afterEach(() => setSystemTime());

  test("signs with the SAPISIDHASH family bound to the user session", async () => {
    const fetch = fakeFetch(() => homePage(`"DATASYNC_ID":"111||","SESSION_INDEX":"0","LOGGED_IN":true`));
    const auth = new CookieAuth({ cookie: FULL_COOKIE, fetch });

    expect(await auth.headers(ORIGIN)).toEqual({
      Cookie: FULL_COOKIE,
      Authorization:
        "SAPISIDHASH 1700000000_477d611e27c043cf022c95c64518bc27493cd818_u " +
        "SAPISID1PHASH 1700000000_48a95c1ffae22ffee6b92568d2b88bec5714ade7_u " +
        "SAPISID3PHASH 1700000000_5ddfb9ea6b93a630af45ba4f5b86bc02db0bf4da_u",
      "X-Origin": "https://www.youtube.com",
      "X-Goog-AuthUser": "0",
    });
    expect(await auth.dataSyncId()).toBe("111||");
    expect(fetch.calls[0]?.url).toBe("https://www.youtube.com/");
    expect(new Headers(fetch.calls[0]?.init?.headers).get("Cookie")).toBe(FULL_COOKIE);
  });

  test("a Netscape export signs in with only its youtube.com cookies", async () => {
    const fetch = fakeFetch(() => homePage(`"LOGGED_IN":true`));
    const auth = new CookieAuth({ cookie: fixture("signed-in.txt"), fetch });

    expect((await auth.headers(ORIGIN)).Cookie).toBe(
      "SAPISID=sapisid-value-aaaa; LOGIN_INFO=login-info-value; __Secure-3PAPISID=three-p-value-cccc; PREF=hl=en",
    );
  });

  test("falls back to __Secure-3PAPISID when SAPISID is missing", async () => {
    const fetch = fakeFetch(() => homePage(`"LOGGED_IN":true`));
    const auth = new CookieAuth({ cookie: "__Secure-3PAPISID=three-p-value-cccc", fetch });

    const hash = "1700000000_689ae500eee405c6b9a4e73b40e7dc2adb838d71";
    expect((await auth.headers(ORIGIN)).Authorization).toBe(`SAPISIDHASH ${hash} SAPISID3PHASH ${hash}`);
    expect(await auth.dataSyncId()).toBeUndefined();
  });

  test("a secondary channel sends its delegated session as the page ID", async () => {
    const fetch = fakeFetch(() => homePage(`"DATASYNC_ID":"222||333","SESSION_INDEX":"1"`));
    const auth = new CookieAuth({ cookie: FULL_COOKIE, fetch });

    const headers = await auth.headers(ORIGIN);
    expect(headers["X-Goog-PageId"]).toBe("222");
    expect(headers["X-Goog-AuthUser"]).toBe("1");
  });

  test("concurrent callers share one Data Sync ID lookup", async () => {
    const page = deferred<Response>();
    const fetch = fakeFetch(() => page.promise);
    const auth = new CookieAuth({ cookie: FULL_COOKIE, fetch });

    const pending = Promise.all([auth.dataSyncId(), auth.headers(ORIGIN), auth.dataSyncId(), auth.headers(ORIGIN)]);
    page.resolve(homePage(`"DATASYNC_ID":"111||"`));
    const [first, , third] = await pending;
    await auth.headers(ORIGIN);

    expect([first, third]).toEqual(["111||", "111||"]);
    expect(fetch.calls).toHaveLength(1);
  });

  test("a signed-out page fails the account and a later call asks again", async () => {
    let loggedIn = false;
    const fetch = fakeFetch(() => homePage(`"LOGGED_IN":${loggedIn}`));
    const auth = new CookieAuth({ cookie: FULL_COOKIE, fetch });

    expect(await codeOf(auth.headers(ORIGIN))).toBe("AUTH_FAILED");
    loggedIn = true;
    expect(await codeOf(auth.headers(ORIGIN))).toBeUndefined();
    expect(fetch.calls).toHaveLength(2);
  });

  test("an aborted caller stops waiting while the shared lookup continues", async () => {
    const page = deferred<Response>();
    const auth = new CookieAuth({ cookie: FULL_COOKIE, fetch: fakeFetch(() => page.promise) });
    const controller = new AbortController();

    const aborted = auth.dataSyncId(controller.signal);
    const other = auth.dataSyncId();
    controller.abort(new Error("caller gave up"));
    page.resolve(homePage(`"DATASYNC_ID":"111||"`));

    await expect(aborted).rejects.toThrow("caller gave up");
    expect(await other).toBe("111||");
  });
});

describe("account options", () => {
  const fetch = fakeFetch(() => {
    throw new Error("no request expected");
  });

  test("a header read from a file signs in without its trailing newline", async () => {
    const yt = fakeYouTube({ player: () => unplayable("UNPLAYABLE", "") });
    const signedIn = (async (input: string | URL | Request, init?: RequestInit) =>
      String(input) === `${ORIGIN}/` ? homePage(`"LOGGED_IN":true`) : yt.fetch(input, init)) as typeof fetch;
    await new Ytdl({
      cookie: `${FULL_COOKIE}\n`,
      fetch: signedIn,
      playerId: "aaaa0006",
      clients: [Client.WebCreator],
      getPoToken: () => Promise.resolve("po-token"),
    })
      .getInfo("aqz-KE-bpKQ")
      .catch(() => undefined);

    expect(yt.playerCalls.map((call) => call.headers.get("Cookie"))).toEqual([FULL_COOKIE]);
  });

  test("a signed-out cookie fails construction with INVALID_ARGUMENT and no request", () => {
    expect(() => new Ytdl({ cookie: "PREF=hl=en; __Secure-1PAPISID=one-p-value-bbbb", fetch })).toThrow(
      expect.objectContaining({ code: "INVALID_ARGUMENT" }),
    );
    expect(fetch.calls).toHaveLength(0);
  });

  test("a signed-out cookie export fails construction with INVALID_ARGUMENT and no request", () => {
    expect(() => new Ytdl({ cookie: fixture("signed-out.txt"), fetch })).toThrow(
      expect.objectContaining({ code: "INVALID_ARGUMENT" }),
    );
    expect(fetch.calls).toHaveLength(0);
  });
});

const VIDEO_ID = "aqz-KE-bpKQ";
const COOKIE_A = "SAPISID=sapisid-a; LOGIN_INFO=login-a";
const COOKIE_B = "SAPISID=sapisid-b; LOGIN_INFO=login-b";
const account = (headers: Headers) => (headers.get("Cookie")?.includes("sapisid-b") ? "b" : "a");

function signedInYouTube(options: FakeOptions, media?: (url: URL) => Promise<Response> | undefined) {
  const yt = fakeYouTube(options);
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url !== `${ORIGIN}/`) return (media?.(new URL(url)) ?? yt.fetch(input, init)) as Promise<Response>;
    yt.requests.push({ url, init });
    return homePage(`"DATASYNC_ID":"sync-${account(new Headers(init?.headers))}||","LOGGED_IN":true`);
  }) as typeof globalThis.fetch;
  return { ...yt, fetch };
}

const signedIn = { playerId: "aaaa0006", getPoToken: () => Promise.resolve("po-token") };

describe("setCookie", () => {
  test("later lookups send only the new cookie and its Data Sync ID", async () => {
    const yt = signedInYouTube({ player: () => playable(VIDEO_ID) });
    const ytdl = new Ytdl({ ...signedIn, cookie: COOKIE_A, fetch: yt.fetch, clients: [Client.WebCreator] });

    await ytdl.getInfo(VIDEO_ID);
    ytdl.setCookie(COOKIE_B);
    await ytdl.getInfo(VIDEO_ID);

    expect(
      yt.playerCalls
        .filter((call) => call.client !== "WEB")
        .map((call) => [call.headers.get("Cookie"), call.headers.get("X-Goog-Visitor-Id")]),
    ).toEqual([
      [COOKIE_A, "sync-a||"],
      [COOKIE_B, "sync-b||"],
    ]);
  });

  test("undefined signs the instance out", async () => {
    const yt = signedInYouTube({ player: () => unplayable("LOGIN_REQUIRED", "Sign in to confirm your age") });
    const ytdl = new Ytdl({ ...signedIn, cookie: COOKIE_A, fetch: yt.fetch, clients: [Client.Tv] });

    ytdl.setCookie(undefined);
    expect(await codeOf(ytdl.getInfo(VIDEO_ID))).toBe("AGE_RESTRICTED");

    const sent = yt.requests.map(({ init }) => new Headers(init?.headers));
    expect(yt.playerCalls.map((call) => call.client)).toContain(TV);
    expect(sent.filter((headers) => headers.has("Authorization"))).toEqual([]);
    expect(new Set(sent.map((headers) => headers.get("Cookie")).filter((cookie) => cookie !== null))).toEqual(
      new Set(["SOCS=CAI"]),
    );
  });

  test("a rejected cookie throws INVALID_ARGUMENT and keeps the old one", async () => {
    const yt = signedInYouTube({ player: () => playable(VIDEO_ID) });
    const ytdl = new Ytdl({ ...signedIn, cookie: COOKIE_A, fetch: yt.fetch, clients: [Client.WebCreator] });

    for (const cookie of [undefined, "PREF=hl=en; __Secure-1PAPISID=one-p-value-bbbb"]) {
      expect(() => ytdl.setCookie(cookie)).toThrow(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
    }
    expect(yt.requests).toHaveLength(0);
    await ytdl.getInfo(VIDEO_ID);

    expect(yt.playerCalls.filter((call) => call.client !== "WEB").map((call) => call.headers.get("Cookie"))).toEqual([
      COOKIE_A,
    ]);
  });

  test("a running download re-resolves with the new cookie and loses no byte", async () => {
    const source = new Uint8Array(2500).map((_, index) => index % 251);
    const blocked = deferred<void>();
    const release = deferred<void>();
    const yt = signedInYouTube(
      {
        player: ({ headers }) =>
          playable(VIDEO_ID, [
            audioFormat(251, {
              url: `${MEDIA_HOST}?itag=251&expire=4102444800&acct=${account(headers)}`,
              contentLength: String(source.length),
            }),
          ]),
      },
      (url) => {
        if (!url.href.startsWith(MEDIA_HOST)) return undefined;
        const [start = 0, end = 0] = (url.searchParams.get("range") ?? "").split("-").map(Number);
        if (url.searchParams.get("acct") === "a" && start >= 1000) {
          blocked.resolve();
          return release.promise.then(() => new Response(null, { status: 403 }));
        }
        return Promise.resolve(new Response(source.slice(start, end + 1)));
      },
    );
    const ytdl = new Ytdl({ ...signedIn, cookie: COOKIE_A, fetch: yt.fetch, clients: [Client.WebCreator] });

    const chunks = ytdl.download(VIDEO_ID, { chunkSize: 1000 }).toArray();
    await blocked.promise;
    ytdl.setCookie(COOKIE_B);
    release.resolve();

    expect(new Uint8Array(Buffer.concat(await chunks))).toEqual(source);
    expect(yt.playerCalls.filter((call) => call.client !== "WEB").map((call) => call.headers.get("Cookie"))).toEqual([
      COOKIE_A,
      COOKIE_B,
    ]);
  });

  test("forgets the blocks of clients that can sign in and keeps the others", async () => {
    const yt = signedInYouTube({
      player: ({ client }) =>
        playable(VIDEO_ID, [audioFormat(251, { url: `${MEDIA_HOST}?itag=251&expire=4102444800&c=${client}` })]),
      media: (url) => {
        const [start = 0, end = 0] = (url.searchParams.get("range") ?? "").split("-").map(Number);
        return start >= 1000 ? new Response(null, { status: 403 }) : new Response(new Uint8Array(end - start + 1));
      },
    });
    const ytdl = new Ytdl({ ...signedIn, cookie: COOKIE_A, fetch: yt.fetch, clients: [Client.VisionOS, Client.Tv] });
    const retries: string[] = [];
    await ytdl
      .download(VIDEO_ID, { chunkSize: 1000, onRetry: ({ client }) => retries.push(client) })
      .toArray()
      .catch(() => undefined);
    expect(retries).toEqual(["visionos", "visionos", "tv"]);
    const asked = yt.playerCalls.length;

    ytdl.setCookie(COOKIE_B);
    await ytdl.getInfo(VIDEO_ID);

    expect(yt.playerCalls[asked]?.client).toBe(TV);
  });
});
