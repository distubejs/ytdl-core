import { YtdlError } from "../errors.ts";
import { readBody, type Session } from "./session.ts";

export interface IndexedSegment {
  readonly startMs: number;
  /** Offset of the segment's first byte in the file. */
  readonly byte: number;
}

const EBML = 0x1a45dfa3;
const SEGMENT = 0x18538067;
const INFO = 0x1549a966;
const TIMECODE_SCALE = 0x2ad7b1;
const CUES = 0x1c53bb6b;
const CUE_POINT = 0xbb;
const CUE_TIME = 0xb3;
const CUE_TRACK_POSITIONS = 0xb7;
const CUE_CLUSTER_POSITION = 0xf1;
const DEFAULT_TIMECODE_SCALE_NS = 1_000_000;

interface Element {
  readonly id: number;
  readonly data: number;
  readonly end: number;
}

function vint(bytes: Uint8Array, at: number, keepMarker: boolean): { value: number; next: number } {
  const first = bytes[at];
  if (first === undefined || first === 0) throw new Error(`no EBML number at byte ${at}`);
  const length = Math.clz32(first) - 23;
  let value = keepMarker ? first : first & (0xff >> length);
  let unknown = value === 0xff >> length;
  for (let index = 1; index < length; index++) {
    const byte = bytes[at + index];
    if (byte === undefined) throw new Error(`EBML number at byte ${at} runs past the index`);
    value = value * 256 + byte;
    unknown &&= byte === 0xff;
  }
  return { value: !keepMarker && unknown ? Number.POSITIVE_INFINITY : value, next: at + length };
}

function element(bytes: Uint8Array, at: number): Element {
  const id = vint(bytes, at, true);
  const size = vint(bytes, id.next, false);
  return { id: id.value, data: size.next, end: size.next + size.value };
}

function children(bytes: Uint8Array, parent: Pick<Element, "data" | "end">): Element[] {
  const found: Element[] = [];
  const end = Math.min(parent.end, bytes.length);
  for (let at = parent.data; at < end;) {
    const child = element(bytes, at);
    found.push(child);
    at = child.end;
  }
  return found;
}

function uint(bytes: Uint8Array, { data, end }: Element): number {
  let value = 0;
  for (let at = data; at < end; at++) value = value * 256 + (bytes[at] ?? 0);
  return value;
}

function webmIndex(head: Uint8Array, indexStart: number): IndexedSegment[] {
  const header = element(head, 0);
  if (header.id !== EBML) throw new Error("the file does not start with an EBML header");
  const segment = element(head, header.end);
  if (segment.id !== SEGMENT) throw new Error("the EBML header is not followed by a Segment");
  let scaleNs = DEFAULT_TIMECODE_SCALE_NS;
  for (let at = segment.data; at < indexStart;) {
    const child = element(head, at);
    if (child.id === INFO) {
      const scale = children(head, child).find((entry) => entry.id === TIMECODE_SCALE);
      if (scale) scaleNs = uint(head, scale);
    }
    at = child.end;
  }
  const cues = element(head, indexStart);
  if (cues.id !== CUES) throw new Error(`no Cues element at byte ${indexStart}`);
  return children(head, cues)
    .filter((entry) => entry.id === CUE_POINT)
    .map((point) => {
      const fields = children(head, point);
      const time = fields.find((entry) => entry.id === CUE_TIME);
      const positions = fields.find((entry) => entry.id === CUE_TRACK_POSITIONS);
      const cluster = positions && children(head, positions).find((entry) => entry.id === CUE_CLUSTER_POSITION);
      if (!time || !cluster) throw new Error("a CuePoint has no time or cluster position");
      return { startMs: (uint(head, time) * scaleNs) / 1_000_000, byte: segment.data + uint(head, cluster) };
    });
}

function mp4Index(head: Uint8Array, indexStart: number): IndexedSegment[] {
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const size = view.getUint32(indexStart);
  if (new TextDecoder().decode(head.subarray(indexStart + 4, indexStart + 8)) !== "sidx") {
    throw new Error(`no sidx box at byte ${indexStart}`);
  }
  const version = view.getUint8(indexStart + 8);
  const timescale = view.getUint32(indexStart + 16);
  let at = indexStart + 20;
  const wide = (): number => {
    const value = version === 0 ? view.getUint32(at) : Number(view.getBigUint64(at));
    at += version === 0 ? 4 : 8;
    return value;
  };
  let time = wide();
  let byte = indexStart + size + wide();
  const count = view.getUint16(at + 2);
  at += 4;
  const segments: IndexedSegment[] = [];
  for (let index = 0; index < count; index++, at += 12) {
    segments.push({ startMs: (time * 1000) / timescale, byte });
    byte += view.getUint32(at) & 0x7fffffff;
    time += view.getUint32(at + 4);
  }
  return segments;
}

/** The media segments listed in a WebM Cues element or an MP4 sidx box, read from the file's first bytes. */
export function parseSegmentIndex(container: string, head: Uint8Array, indexStart: number): IndexedSegment[] {
  const segments = container === "mp4" ? mp4Index(head, indexStart) : webmIndex(head, indexStart);
  if (segments.length === 0) throw new Error("the index lists no segments");
  return segments;
}

/** Where a time-started read stands, shared by its SABR and URL readers so either can continue after the other. */
export interface TimedCursor {
  readonly startMs: number;
  initSent: boolean;
  /** Start of the last whole media segment sent, floored to the millisecond as SABR reports it. */
  lastSentStartMs: number | undefined;
}

/** Whether a segment starting at `startMs` and ending at `endMs` still has to be sent. */
export function unsent(cursor: TimedCursor, startMs: number, endMs: number): boolean {
  return endMs > cursor.startMs && Math.floor(startMs) > (cursor.lastSentStartMs ?? -1);
}

export async function* readTimed(
  session: Session,
  cursor: TimedCursor,
  chunkSize: number,
): AsyncGenerator<Uint8Array, void, undefined> {
  let index: { readonly head: Uint8Array; readonly segments: readonly IndexedSegment[] } | undefined;
  for (;;) {
    const { itag, url, indexRange, contentLength, container } = session.format;
    if (url === undefined) return;
    if (!indexRange || contentLength === undefined) {
      throw new YtdlError("NO_FORMAT", `itag ${itag}: the resumed format has no seek index to start at a time`);
    }
    if (!index) {
      const head = await fetchRange(session, url, 0, indexRange.end);
      if (!head) continue;
      try {
        index = { head, segments: parseSegmentIndex(container, head, indexRange.start) };
      } catch (cause) {
        throw new YtdlError("NO_FORMAT", `itag ${itag}: unreadable seek index`, { cause });
      }
    }
    if (!cursor.initSent) {
      cursor.initSent = true;
      session.progress(index.head.length, undefined);
      yield index.head;
    }
    const { segments } = index;
    const begin = (at: number) => segments[at]?.byte ?? contentLength;
    const end = (at: number) => begin(at + 1);
    const first = segments.findIndex((segment, at) =>
      unsent(cursor, segment.startMs, segments[at + 1]?.startMs ?? Number.POSITIVE_INFINITY),
    );
    if (first === -1) return;
    const from = begin(first);
    let last = first;
    while (last + 1 < segments.length && end(last + 1) - from <= chunkSize) last++;
    const response = await session.request(`${url}${url.includes("?") ? "&" : "?"}range=${from}-${end(last) - 1}`);
    if (!response) continue;
    let next = first;
    let buffered: Uint8Array = new Uint8Array(0);
    try {
      for await (const piece of readBody(response, itag)) {
        buffered = buffered.length === 0 ? piece : Buffer.concat([buffered, piece]);
        for (
          let size = end(next) - begin(next);
          next <= last && buffered.length >= size;
          size = end(next) - begin(next)
        ) {
          const segment = buffered.subarray(0, size);
          buffered = buffered.subarray(size);
          cursor.lastSentStartMs = Math.floor(segments[next]?.startMs ?? 0);
          next++;
          session.progress(segment.length, undefined);
          yield segment;
        }
        if (next > last) break;
      }
    } catch (error) {
      if (!YtdlError.is(error, "REQUEST_FAILED")) throw error;
      await session.resume("response broke off", error);
      continue;
    }
    if (next <= last) {
      await session.resume(
        "response broke off",
        new YtdlError("REQUEST_FAILED", `itag ${itag}: media response ended inside the segment at byte ${begin(next)}`),
      );
    }
  }
}

async function fetchRange(session: Session, url: string, from: number, to: number): Promise<Uint8Array | undefined> {
  const response = await session.request(`${url}${url.includes("?") ? "&" : "?"}range=${from}-${to}`);
  if (!response) return undefined;
  const bytes = await session.read(response, async (body) => new Uint8Array(await body.arrayBuffer()));
  if (bytes === undefined) return undefined;
  if (bytes.length < to - from + 1) {
    await session.resume(
      "response broke off",
      new YtdlError("REQUEST_FAILED", `itag ${session.format.itag}: the seek index ended at byte ${bytes.length}`),
    );
    return undefined;
  }
  return bytes.subarray(0, to - from + 1);
}
