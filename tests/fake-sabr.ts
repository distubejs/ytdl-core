import {
  FormatInitializationMetadata,
  MediaHeader,
  NextRequestPolicy,
  StreamProtectionStatus,
  UMPPartId,
  VideoPlaybackAbrRequest,
} from "googlevideo/protos";
import { CompositeBuffer, UmpWriter } from "googlevideo/ump";
import { EnabledTrackTypes } from "googlevideo/utils";
import { playable, REQUEST_BUDGET } from "./fake-youtube.ts";

export const SABR_URL = "https://rr2---sn-test.googlevideo.com/videoplayback?sabr=1&expire=4102444800&n=xyz";
// YouTube's ustreamer config identifies the video; MEDIA_HEADER and FORMAT_INITIALIZATION_METADATA echo its id.
const USTREAMER_PREFIX = "fake-sabr:";
const DURATION_MS = 100_000;
const LAST_MODIFIED = "1700000000000000";
const SEGMENTS_PER_RESPONSE = 1;
const ATTESTATION_BACKOFF_MS = 10;

export interface SabrFormatSpec {
  readonly itag: number;
  /** `audio/...` or `video/...`; googlevideo derives the track type from it. */
  readonly mimeType: string;
  readonly bytes: Uint8Array;
  readonly segments?: number;
  readonly durationMs?: number;
  readonly isDrc?: boolean;
  readonly audioTrackId?: string;
  readonly bitrate?: number;
  readonly width?: number;
  readonly height?: number;
}

const isAudio = (format: SabrFormatSpec) => format.mimeType.startsWith("audio/");
const trackKey = (id: { readonly itag?: number | undefined; readonly xtags?: string | undefined }) =>
  `${id.itag ?? ""}:${id.xtags ?? ""}`;

// YouTube tells DRC and dubbed variants of one itag apart by an opaque `xtags`.
function xtags(format: SabrFormatSpec): string | undefined {
  if (!format.isDrc && format.audioTrackId === undefined) return undefined;
  return `${format.audioTrackId ?? ""}${format.isDrc ? ":drc" : ""}`;
}

function adaptiveFormat(format: SabrFormatSpec): Record<string, unknown> {
  const common = {
    itag: format.itag,
    mimeType: format.mimeType,
    bitrate: format.bitrate ?? (isAudio(format) ? 130_000 : 2_000_000),
    lastModified: LAST_MODIFIED,
    contentLength: String(format.bytes.length),
    approxDurationMs: String(format.durationMs ?? DURATION_MS),
    xtags: xtags(format),
  };
  if (!isAudio(format)) {
    const height = format.height ?? 720;
    return { ...common, width: format.width ?? 1280, height, qualityLabel: `${height}p`, fps: 30 };
  }
  return {
    ...common,
    audioQuality: "AUDIO_QUALITY_MEDIUM",
    audioChannels: 2,
    isDrc: format.isDrc,
    audioTrack: format.audioTrackId === undefined ? undefined : { id: format.audioTrackId, audioIsDefault: true },
  };
}

export function sabrPlayable(
  videoId: string,
  formats: readonly SabrFormatSpec[],
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const adaptiveFormats = formats.map(adaptiveFormat);
  return playable(videoId, adaptiveFormats, {
    streamingData: { adaptiveFormats, serverAbrStreamingUrl: SABR_URL },
    playerConfig: {
      mediaCommonConfig: {
        mediaUstreamerRequestConfig: { videoPlaybackUstreamerConfig: btoa(USTREAMER_PREFIX + videoId) },
      },
    },
    ...extra,
  });
}

export interface SabrServerOptions {
  readonly formats: readonly SabrFormatSpec[];
  readonly failOn?: (index: number) => boolean;
  readonly requireAttestation?: boolean;
  readonly omitByteOffsets?: (index: number) => boolean;
  readonly initOnlyOnLateStart?: boolean;
  readonly skipSegmentOnce?: number;
  /** Answers every request from this player time with attestation pending and no media, as YouTube does at ~60 s. */
  readonly pendingFromMs?: number;
}

export interface SabrRequest {
  readonly playerTimeMs: number;
  readonly itags: readonly number[];
  readonly poToken: string | undefined;
  readonly n: string | null;
}

interface Segment {
  readonly byteStart: number;
  readonly start: number;
  readonly end: number;
  readonly bytes: Uint8Array;
}

function splitIntoSegments(format: SabrFormatSpec): { init: Uint8Array; media: Segment[] } {
  const count = format.segments ?? 4;
  const cut = (i: number) => Math.round((i * format.bytes.length) / (count + 1));
  const time = (i: number) => Math.round((i * (format.durationMs ?? DURATION_MS)) / count);
  const media = Array.from({ length: count }, (_, i) => ({
    byteStart: cut(i + 1),
    start: time(i),
    end: time(i + 1),
    bytes: format.bytes.subarray(cut(i + 1), cut(i + 2)),
  }));
  return { init: format.bytes.subarray(0, cut(1)), media };
}

export function sabrServer(options: SabrServerOptions) {
  const requests: SabrRequest[] = [];
  let skipped = false;
  const sabrUrl = new URL(SABR_URL);
  const formats = options.formats.map((format) => ({
    format,
    key: trackKey({ itag: format.itag, xtags: xtags(format) }),
    ...splitIntoSegments(format),
  }));

  async function answer(request: Request): Promise<Response> {
    if (requests.length >= REQUEST_BUDGET) throw new Error("fake request budget exceeded");
    const url = new URL(request.url);
    const body = VideoPlaybackAbrRequest.decode(new Uint8Array(await request.arrayBuffer()));
    const selected = [...body.selectedAudioFormatIds, ...body.selectedVideoFormatIds];
    const playerTimeMs = Number(body.clientAbrState?.playerTimeMs ?? 0);
    const attested = body.streamerContext?.poToken;
    const poToken = attested?.length ? new TextDecoder().decode(attested) : undefined;
    requests.push({ playerTimeMs, itags: selected.map((id) => id.itag ?? 0), poToken, n: url.searchParams.get("n") });
    if (options.failOn?.(requests.length - 1)) {
      return new Response("fake failure", { status: 500, statusText: "Internal Server Error" });
    }
    const ustreamer = new TextDecoder().decode(body.videoPlaybackUstreamerConfig);
    if (!ustreamer.startsWith(USTREAMER_PREFIX)) {
      return new Response("missing videoPlaybackUstreamerConfig", { status: 400, statusText: "Bad Request" });
    }
    const videoId = ustreamer.slice(USTREAMER_PREFIX.length);

    const pending =
      (options.requireAttestation === true && !poToken) ||
      (options.pendingFromMs !== undefined && playerTimeMs >= options.pendingFromMs);
    const tracks = body.clientAbrState?.enabledTrackTypesBitfield ?? EnabledTrackTypes.VIDEO_AND_AUDIO;
    const wanted = pending
      ? []
      : formats.filter(
          ({ format, key }) =>
            (tracks === EnabledTrackTypes.VIDEO_AND_AUDIO ||
              (tracks === EnabledTrackTypes.AUDIO_ONLY) === isAudio(format)) &&
            selected.some((id) => trackKey(id) === key),
        );
    // SabrStream lists a format once it has seen its FORMAT_INITIALIZATION_METADATA, even before the init segment arrives.
    const initialized = new Set(body.initializationFormatIds.map(trackKey));
    const initOnly = options.initOnlyOnLateStart === true && initialized.size === 0 && playerTimeMs > 0;

    const out = new CompositeBuffer();
    const ump = new UmpWriter(out);
    if (pending) ump.write(UMPPartId.STREAM_PROTECTION_STATUS, StreamProtectionStatus.encode({ status: 2 }).finish());
    const backoffTimeMs = pending ? ATTESTATION_BACKOFF_MS : 0;
    ump.write(UMPPartId.NEXT_REQUEST_POLICY, NextRequestPolicy.encode({ backoffTimeMs }).finish());
    let headerId = 0;
    for (const { format, key, init, media } of wanted) {
      const durationMs = String(format.durationMs ?? DURATION_MS);
      const formatId = { itag: format.itag, lastModified: LAST_MODIFIED, xtags: xtags(format) };
      const writeSegment = (header: MediaHeader, bytes: Uint8Array) => {
        const id = headerId++;
        const segmentLengthBytes = String(bytes.length);
        ump.write(UMPPartId.MEDIA_HEADER, MediaHeader.encode({ ...header, headerId: id, segmentLengthBytes }).finish());
        const part = new Uint8Array(bytes.length + 1);
        part[0] = id;
        part.set(bytes, 1);
        ump.write(UMPPartId.MEDIA, part);
        ump.write(UMPPartId.MEDIA_END, new Uint8Array([id]));
      };
      const common = { videoId, itag: format.itag, formatId, lmt: LAST_MODIFIED, xtags: formatId.xtags };
      if (!initialized.has(key)) {
        ump.write(
          UMPPartId.FORMAT_INITIALIZATION_METADATA,
          FormatInitializationMetadata.encode({
            videoId,
            formatId,
            mimeType: format.mimeType,
            endTimeMs: durationMs,
            endTimeTicks: durationMs,
            endTimeTimescale: "1000",
            endSegmentNum: String(media.length),
          }).finish(),
        );
        writeSegment({ ...common, isInitializationSegment: true, segmentNum: 0 }, init);
      }
      if (initOnly) continue;
      let first = media.findIndex((segment) => segment.end > playerTimeMs);
      if (first === -1) continue;
      if (!skipped && first + 1 === options.skipSegmentOnce) {
        skipped = true;
        first++;
      }
      for (const [offset, segment] of media.slice(first, first + SEGMENTS_PER_RESPONSE).entries()) {
        const timeRange = {
          startTicks: String(segment.start),
          durationTicks: String(segment.end - segment.start),
          timescale: 1000,
        };
        const segmentNum = first + offset + 1;
        const segmentByteRangeStart = options.omitByteOffsets?.(requests.length - 1)
          ? undefined
          : String(segment.byteStart);
        writeSegment(
          { ...common, segmentNum, segmentByteRangeStart, startMs: String(segment.start), durationMs: "0", timeRange },
          segment.bytes,
        );
      }
    }
    return new Response(Buffer.concat(out.chunks), { headers: { "content-type": "application/vnd.yt-ump" } });
  }

  return {
    fetch: (inner: typeof fetch) =>
      (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.origin !== sabrUrl.origin || url.pathname !== sabrUrl.pathname) return inner(input, init);
        init?.signal?.throwIfAborted();
        return answer(new Request(input, init));
      }) as typeof fetch,
    requests: requests as readonly SabrRequest[],
  };
}

export interface IndexedTrack {
  readonly spec: SabrFormatSpec;
  /** The format's `initRange` and `indexRange` as InnerTube lists them. */
  readonly ranges: Record<string, { readonly start: string; readonly end: string }>;
}

const SEGMENT_BYTES = 1_000;
const be = (value: number, length: number) =>
  Array.from({ length }, (_, index) => Math.floor(value / 256 ** (length - 1 - index)) % 256);
const ebml = (id: readonly number[], data: readonly number[]) => [
  ...id,
  0x40 | (data.length >> 8),
  data.length & 0xff,
  ...data,
];
const ranges = (indexStart: number) => ({
  initRange: { start: "0", end: String(indexStart - 1) },
  indexRange: { start: String(indexStart), end: String(SEGMENT_BYTES - 1) },
});

// Media segment i fills bytes [(i + 1) * 1000, (i + 2) * 1000) and starts at the time the SABR fake gives it.
function indexedBytes(head: readonly number[], count: number, marker: readonly number[]): Uint8Array {
  const bytes = new Uint8Array((count + 1) * SEGMENT_BYTES);
  bytes.set(head);
  for (let segment = 1; segment <= count; segment++) {
    const at = segment * SEGMENT_BYTES;
    for (let offset = 0; offset < SEGMENT_BYTES; offset++) bytes[at + offset] = (segment * 31 + offset) % 256;
    bytes.set(marker, at);
  }
  return bytes;
}

export function webmTrack(count: number, durationMs = count * 10_000): IndexedTrack {
  const segmentData = 4 + 1 + 7 + 4 + 8;
  const info = [0x15, 0x49, 0xa9, 0x66, 0x87, 0x2a, 0xd7, 0xb1, 0x83, 0x0f, 0x42, 0x40];
  const cuePoints = Array.from({ length: count }, (_, segment) => {
    const time = Math.round((segment * durationMs) / count);
    const position = (segment + 1) * SEGMENT_BYTES - segmentData;
    return [0xbb, 0x91, 0xb3, 0x84, ...be(time, 4), 0xb7, 0x89, 0xf7, 0x81, 0x01, 0xf1, 0x84, ...be(position, 4)];
  }).flat();
  const cues = ebml([0x1c, 0x53, 0xbb, 0x6b], cuePoints);
  const indexStart = SEGMENT_BYTES - cues.length;
  const voidData = Array.from({ length: indexStart - segmentData - info.length - 3 }, () => 0);
  const head = [
    0x1a,
    0x45,
    0xdf,
    0xa3,
    0x87,
    0x42,
    0x82,
    0x84,
    0x77,
    0x65,
    0x62,
    0x6d,
    0x18,
    0x53,
    0x80,
    0x67,
    0x01,
    ...be(count * SEGMENT_BYTES + SEGMENT_BYTES - segmentData, 7),
    ...info,
    ...ebml([0xec], voidData),
    ...cues,
  ];
  const bytes = indexedBytes(head, count, [0x1f, 0x43, 0xb6, 0x75]);
  return {
    spec: { itag: 251, mimeType: 'audio/webm; codecs="opus"', bytes, segments: count, durationMs },
    ranges: ranges(indexStart),
  };
}

// 438,720 ticks at 44.1 kHz is 9,948.299 ms, a fractional segment length like YouTube's AAC files.
export function mp4Track(count: number, durationMs = count * 9_948.3): IndexedTrack {
  const timescale = 44_100;
  const sidxLength = 32 + 12 * count;
  const indexStart = SEGMENT_BYTES - sidxLength;
  const references = Array.from({ length: count }, () => [
    ...be(SEGMENT_BYTES, 4),
    ...be(Math.round((durationMs / count) * (timescale / 1000)), 4),
    0x90,
    0,
    0,
    0,
  ]).flat();
  const head = [
    0,
    0,
    0,
    16,
    0x66,
    0x74,
    0x79,
    0x70,
    0x64,
    0x61,
    0x73,
    0x68,
    0,
    0,
    0,
    0,
    ...be(indexStart - 16, 4),
    0x6d,
    0x6f,
    0x6f,
    0x76,
    ...Array.from({ length: indexStart - 24 }, () => 0),
    ...be(sidxLength, 4),
    0x73,
    0x69,
    0x64,
    0x78,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    1,
    ...be(timescale, 4),
    ...be(0, 4),
    ...be(0, 4),
    0,
    0,
    ...be(count, 2),
    ...references,
  ];
  const bytes = indexedBytes(head, count, [0, 0, 0x03, 0xe8, 0x6d, 0x6f, 0x6f, 0x66]);
  return {
    spec: { itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', bytes, segments: count, durationMs },
    ranges: ranges(indexStart),
  };
}
