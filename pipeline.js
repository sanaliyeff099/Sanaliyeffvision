/**
 * The whole conversion, in the browser: optional clean re-encode (WebCodecs, through Mediabunny), then the
 * container patches from ./patch, then a read-back check. Mirrors the desktop app's `make` flow and lab mode.
 */
import {
  ALL_FORMATS,
  BlobSource,
  BufferTarget,
  Conversion,
  Input,
  Mp4OutputFormat,
  Output,
  Quality,
  canEncodeVideo,
} from "mediabunny";
import { DEFAULT_PATCH, OqmError, isPatchReady, patchVideo } from "./patch.js";
import { silentTail } from "./silentTail.js";

export const DEFAULT_ENCODE = {
  reencode: true,
  codec: "avc",
  rate: "quantizer",
  quantizer: 17,
  mbps: 20,
  size: "original",
  fps: null,
  keyframeSec: 2,
  audioKbps: 320,
  hardware: "no-preference",
};

/** Silent-tail is the website default; encode first so supported MOV inputs become compatible H.264/AAC MP4. */
export const DEFAULT_RECIPE = {
  method: "silent-tail",
  encode: DEFAULT_ENCODE,
  patch: { ...DEFAULT_PATCH, enabled: [] },
};

/** Compare effective settings, not JSON property order or options the selected method does not use. */
export function sameRecipe(a, b) {
  const method = a.method ?? "legacy";
  if (method !== (b.method ?? "legacy") || a.encode.reencode !== b.encode.reencode) return false;
  if (a.encode.reencode) {
    const keys = ["codec", "rate", "size", "fps", "keyframeSec", "audioKbps", "hardware"];
    if (a.encode.rate === "quantizer") keys.push("quantizer");
    if (a.encode.rate === "bitrate") keys.push("mbps");
    if (keys.some((key) => a.encode[key] !== b.encode[key])) return false;
  }
  if (method === "silent-tail") return true;
  const keys = ["inflate", "dummySize", "encoderTag", "trailingBytes"];
  return (
    keys.every((key) => a.patch[key] === b.patch[key]) &&
    JSON.stringify([...new Set(a.patch.enabled)].sort()) ===
      JSON.stringify([...new Set(b.patch.enabled)].sort())
  );
}

/** Codecs an MP4 can keep as-is when this browser can't rebuild the video. */
const KEEPABLE = ["avc", "hevc"];

/** This machine lacks a decoder or encoder; the file itself may still be fine to patch. */
class CannotReencode extends OqmError {}
class UnsupportedHdrReencode extends OqmError {}
class UnreadableInput extends OqmError {}

const even = (n) => Math.max(2, Math.round(n / 2) * 2);

function videoSource(blob) {
  // Android file providers can fail on streaming reads while bounded slices still work.
  const android = typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent);
  return new BlobSource(blob, { useStreamReader: !android });
}

async function probe(blob) {
  const input = new Input({ source: videoSource(blob), formats: ALL_FORMATS });
  try {
    const video = await input.getPrimaryVideoTrack();
    if (!video) throw new OqmError("No video track found in this file.");
    const stats = await video.computePacketStats();
    const audio = await input.getPrimaryAudioTrack();
    const videoCodec = (await video.getCodec()) ?? "unknown";
    return {
      videoCodec,
      width: await video.getDisplayWidth(),
      height: await video.getDisplayHeight(),
      fps: stats.averagePacketRate,
      duration: await video.computeDuration(),
      codec: (await video.getCodecParameterString()) ?? videoCodec,
      packets: stats.packetCount,
      hasAudio: Boolean(audio),
      channels: audio ? await audio.getNumberOfChannels() : 0,
      mbps: stats.averageBitrate / 1e6,
      hdr: await video.hasHighDynamicRange(),
    };
  } catch (error) {
    if (error instanceof OqmError) throw error;
    throw new UnreadableInput(
      "This file couldn't be read as a video. Save it to Downloads and select it again from Files. If that fails, export a fresh SDR H.264 MP4 with AAC stereo audio."
    );
  } finally {
    input.dispose();
  }
}

export function targetSize(src, mode) {
  if (mode === "original") return {};
  const target = Number(mode.split("-")[1]);
  const short = Math.min(src.width, src.height);
  if (short <= target) return {};
  const scale = target / short;
  return { width: even(src.width * scale), height: even(src.height * scale) };
}

export function targetFrameRate(sourceFps, mode) {
  if (mode === "source-max-60") return sourceFps > 60 ? 60 : undefined;
  return mode ?? undefined;
}

function quality(e, width, height, fps) {
  // Bitrate fallback for browsers without quantizer encoding: ~0.25 bits per pixel per frame, capped at 40 Mbps.
  const fallback = Math.min(40e6, Math.round(width * height * fps * 0.25));
  if (e.rate === "quantizer") return new Quality({ quantizer: e.quantizer, bitrate: fallback });
  if (e.rate === "bitrate") return new Quality({ bitrate: Math.round(e.mbps * 1e6) });
  return new Quality(e.rate);
}

let proresDecoderReady;

/** Load the local software decoder only for ProRes inputs, before capability checks cache their result. */
export async function prepareInputDecoders(input, onStage = () => {}, signal) {
  onStage({ id: "decode", label: "Checking input codecs", progress: null });
  const video = await input.getPrimaryVideoTrack();
  if (video?.codec === "prores") {
    onStage({ id: "decode", label: "Loading ProRes support", progress: null });
    proresDecoderReady ??= import("@mediabunny/prores")
      .then(({ registerProresDecoder }) => {
        registerProresDecoder();
      })
      .catch((error) => {
        proresDecoderReady = undefined;
        throw error;
      });
    try {
      await proresDecoderReady;
    } catch {
      throw new OqmError(
        "ProRes support couldn't load. Check your connection and retry, or export an H.264 MP4 with AAC audio."
      );
    }
  }
  if (signal?.aborted) throw new OqmError("Stopped.");
  if (video && !(await video.canDecode())) {
    const codec = (await video.getCodecParameterString()) ?? video.codec ?? "unknown";
    const name = video.codec === "hevc" ? "HEVC / H.265" : video.codec === "avc" ? "H.264" : codec;
    throw new CannotReencode(
      `This file contains ${name} video (${codec}), which this browser can't decode on this device. Export an SDR H.264 MP4 with AAC audio, try another browser, or use the desktop app.`
    );
  }
  const audio = await input.getPrimaryAudioTrack();
  if (audio && !(await audio.canDecode())) {
    throw new CannotReencode(
      `This browser can't decode the ${audio.codec ?? "unknown"} audio. Export with AAC audio, or use the desktop app. Your audio hasn't been removed.`
    );
  }
}

async function runConversion(conversion, onStage, stage, signal) {
  if (signal?.aborted) {
    await conversion.cancel();
    throw new OqmError("Stopped.");
  }
  const discarded = conversion.discardedTracks.filter(
    (d) => d.track.type === "video" || d.track.type === "audio"
  );
  if (!conversion.isValid || discarded.length) {
    const why = discarded.map((d) => `${d.track.type}: ${d.reason.replace(/_/g, " ")}`).join(", ");
    throw new CannotReencode(
      `This browser can't convert that file (${why}). Export an SDR H.264 MP4 with AAC audio, or use the desktop app.`
    );
  }
  const abort = () => {
    void conversion.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", abort);
  conversion.onProgress = (p) => onStage({ ...stage, progress: p });
  try {
    await conversion.execute();
    if (signal?.aborted) throw new OqmError("Stopped.");
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

/** Chrome's AAC encoder fails intermittently above ~160 kbps per channel (mono at 320 kbps errors out), so cap it. */
const audioBitrate = (kbps, channels) =>
  Math.min(kbps, 160 * Math.max(1, Math.min(channels, 2))) * 1000;

async function reencode(file, src, e, onStage, signal, stereo = false) {
  try {
    return await reencodeOnce(
      file,
      src,
      e,
      audioBitrate(e.audioKbps, stereo ? 2 : src.channels),
      onStage,
      signal,
      stereo
    );
  } catch (error) {
    // One retry at a safe audio bitrate if the browser's audio encoder gave up mid-way.
    if (signal?.aborted || error instanceof OqmError || !/encod/i.test(String(error)) || !src.hasAudio) {
      throw error;
    }
    return await reencodeOnce(
      file,
      src,
      e,
      128_000 * (stereo ? 2 : Math.max(1, Math.min(src.channels, 2))),
      onStage,
      signal,
      stereo
    );
  }
}

async function reencodeOnce(file, src, e, audioBps, onStage, signal, stereo = false) {
  const stage = { id: "encode", label: "Re-encoding", progress: null };
  onStage(stage);
  if (src.hdr) {
    throw new UnsupportedHdrReencode(
      "HDR/wide-gamut video needs an SDR export for re-encoding. Export in SDR (Rec. 709) with H.264 video and AAC stereo audio."
    );
  }
  if (typeof VideoEncoder === "undefined") {
    throw new CannotReencode(
      "This browser can't encode video. Use a recent Chrome, Edge or Safari, or turn off re-encode in the options."
    );
  }
  const size = targetSize(src, e.size);
  const width = size.width ?? src.width;
  const height = size.height ?? src.height;
  const frameRate = targetFrameRate(src.fps, e.fps);
  const fps = frameRate ?? src.fps;
  const videoQuality = quality(e, width, height, fps);
  if (!(await canEncodeVideo(e.codec, { width, height, frameRate: fps, quality: videoQuality }))) {
    throw new CannotReencode(
      `This browser can't encode ${e.codec === "hevc" ? "H.265" : "H.264"} at ${width}x${height}, ${fps.toFixed(2)} fps with these settings. Try Max 1080p or a lower bitrate.`
    );
  }
  const input = new Input({ source: videoSource(file), formats: ALL_FORMATS });
  const output = new Output({
    format: new Mp4OutputFormat({ fastStart: "in-memory" }),
    target: new BufferTarget(),
  });
  try {
    await prepareInputDecoders(input, onStage, signal);
    onStage(stage);
    const conversion = await Conversion.init({
      input,
      output,
      tracks: "primary",
      showWarnings: false,
      video: {
        codec: e.codec,
        quality: videoQuality,
        ...size,
        fit: size.width ? "contain" : undefined,
        frameRate,
        // 0 = long GOP: the reference tool's 9999 frames, which is one keyframe for any TikTok-length clip.
        keyFrameInterval: e.keyframeSec > 0 ? e.keyframeSec : 9999 / fps,
        hardwareAcceleration: e.hardware,
        forceTranscode: true,
      },
      audio: {
        codec: "aac",
        bitrate: audioBps,
        sampleRate: 48000,
        ...(stereo ? { numberOfChannels: 2 } : {}),
        forceTranscode: true,
      },
      // The desktop app strips metadata on export (-map_metadata -1).
      tags: () => ({}),
    });
    await runConversion(conversion, onStage, stage, signal);
  } finally {
    input.dispose();
  }
  return new Blob([output.target.buffer], { type: "video/mp4" });
}

/** Stream-copy the primary video + audio into a clean MP4. Only used when the file isn't patchable as-is. */
async function remux(file, onStage, signal) {
  const stage = { id: "remux", label: "Repackaging", progress: null };
  onStage(stage);
  const input = new Input({ source: videoSource(file), formats: ALL_FORMATS });
  const output = new Output({
    format: new Mp4OutputFormat({ fastStart: "in-memory" }),
    target: new BufferTarget(),
  });
  try {
    const conversion = await Conversion.init({
      input,
      output,
      tracks: "primary",
      copy: { mode: "forced" },
      showWarnings: false,
    });
    if (conversion.discardedTracks.some((d) => d.track.type === "video")) {
      throw new OqmError(
        "This video's format can't be kept as-is in an MP4. Turn on re-encode in the options."
      );
    }
    await runConversion(conversion, onStage, stage, signal);
  } finally {
    input.dispose();
  }
  return new Blob([output.target.buffer], { type: "video/mp4" });
}

/** Keep the encoded video; keep AAC-LC stereo audio too, and convert any other audio to it. No video decoder needed. */
async function keepVideo(file, audioKbps, onStage, signal) {
  const stage = { id: "keep-original", label: "Keeping your original video", progress: null };
  onStage(stage);
  const input = new Input({ source: videoSource(file), formats: ALL_FORMATS });
  const output = new Output({
    format: new Mp4OutputFormat({ fastStart: "in-memory" }),
    target: new BufferTarget(),
  });
  try {
    const video = await input.getPrimaryVideoTrack();
    const audio = await input.getPrimaryAudioTrack();
    const ready = (await audio?.getCodecParameterString()) === "mp4a.40.2" && audio?.numberOfChannels === 2;
    const conversion = await Conversion.init({
      input,
      output,
      tracks: "primary",
      showWarnings: false,
      tags: () => ({}),
      copy: { mode: "preferred", shiftTolerance: Infinity },
      video: { codec: video?.codec ?? undefined },
      audio: ready
        ? { codec: "aac" }
        : {
            codec: "aac",
            bitrate: audioBitrate(audioKbps, 2),
            sampleRate: 48000,
            numberOfChannels: 2,
            forceTranscode: true,
          },
    });
    await runConversion(conversion, onStage, stage, signal);
  } finally {
    input.dispose();
  }
  return new Blob([output.target.buffer], { type: "video/mp4" });
}

/** QuickTime files describe audio in a way silent-tail can't read; repackaging them as MP4 fixes that. */
const isQuickTime = async (file) =>
  new TextDecoder().decode(await file.slice(4, 12).arrayBuffer()) === "ftypqt  ";

async function audioTimeline(blob) {
  const input = new Input({ source: videoSource(blob), formats: ALL_FORMATS });
  try {
    const audio = await input.getPrimaryAudioTrack();
    const video = await input.getPrimaryVideoTrack();
    if (!audio || !video) throw new OqmError("Missing audio or video during timing repair.");
    const origin = await video.getFirstTimestamp();
    return {
      start: (await audio.getFirstTimestamp()) - origin,
      end: (await audio.computeDuration()) - origin,
      packets: (await audio.computePacketStats()).packetCount,
    };
  } finally {
    input.dispose();
  }
}

export async function convert(
  file,
  recipe,
  onStage = () => {},
  signal,
  onSource = () => {}
) {
  if (signal?.aborted) throw new OqmError("Stopped.");
  onStage({ id: "read", label: "Reading your video", progress: null });
  let src;
  try {
    src = await probe(file);
  } catch (error) {
    if (signal?.aborted) throw new OqmError("Stopped.");
    // A single sequential read avoids seeking through a remote file provider. Bound peak memory.
    if (!(error instanceof UnreadableInput) || !file.size || file.size > 128 * 1024 ** 2) throw error;
    onStage({ id: "read", label: "Retrying with a local copy", progress: null });
    try {
      const bytes = await file.arrayBuffer();
      if (bytes.byteLength !== file.size) throw error;
      file = new File([bytes], file.name, { type: file.type });
    } catch {
      throw error;
    }
    if (signal?.aborted) throw new OqmError("Stopped.");
    src = await probe(file);
  }
  if (signal?.aborted) throw new OqmError("Stopped.");

  onSource(src.videoCodec);
  // Say so before a long encode; silent-tail has nothing to extend.
  if (recipe.method === "silent-tail" && !src.hasAudio) {
    throw new OqmError(
      "This video has no audio track, and silent-tail needs one. Add any audio (silence works) in your editor and export again."
    );
  }

  let base = file;
  let fallback;
  const silent = recipe.method === "silent-tail";
  if (recipe.encode.reencode) {
    try {
      base = await reencode(file, src, recipe.encode, onStage, signal, silent);
    } catch (error) {
      // Codec support differs by browser, OS and GPU. Patching doesn't need it, so keep the video instead of stopping.
      const machine =
        error instanceof CannotReencode ||
        (!(error instanceof OqmError) && /decod|encod|codec/i.test(String(error)));
      if (signal?.aborted || !silent) throw error;
      const hdr = error instanceof UnsupportedHdrReencode;
      // Patch these files directly to preserve their video track metadata and encoded packets.
      if (hdr || (machine && src.videoCodec === "av1")) {
        if (!(await isPatchReady(file)) || (await isQuickTime(file))) {
          if (hdr) throw error;
          throw new CannotReencode(
            "This browser couldn't re-encode the AV1 video. Export an SDR H.264 MP4 with AAC stereo audio, or try Chrome or Edge."
          );
        }
      } else {
        if (!machine || !KEEPABLE.includes(src.videoCodec)) throw error;
        try {
          base = await keepVideo(file, recipe.encode.audioKbps, onStage, signal);
        } catch {
          throw signal?.aborted ? new OqmError("Stopped.") : error;
        }
      }
      const e = recipe.encode;
      const fps = targetFrameRate(src.fps, e.fps);
      const lost = [
        targetSize(src, e.size).width && "resolution",
        fps && Math.abs(fps - src.fps) > 0.01 && "frame rate",
      ]
        .filter(Boolean)
        .join(" and ");
      const reason = hdr
        ? "Browser re-encoding requires an SDR source."
        : "This device couldn't re-encode your video.";
      fallback = `${reason} OQM kept your original video and patched it.${
        lost ? ` Your ${lost} setting wasn't applied.` : ""
      }`;
    }
  } else if (silent && (await isQuickTime(file))) {
    base = await keepVideo(file, recipe.encode.audioKbps, onStage, signal);
  } else if (!(await isPatchReady(file))) {
    base = await remux(file, onStage, signal);
  }
  if (signal?.aborted) throw new OqmError("Stopped.");

  onStage({ id: "patch", label: "Applying the patch", progress: null });
  let result;
  try {
    result = silent ? await silentTail(base) : await patchVideo(base, recipe.patch);
  } catch (error) {
    // Rebuild the sample tables once, without relaxing silent-tail's timing checks.
    if (
      !silent ||
      base !== file ||
      signal?.aborted ||
      !(error instanceof OqmError) ||
      !/^Silent-tail: (?:.*audio timing|.*audio duration|.*edit list|unsupported priming trim)/i.test(
        error.message
      )
    ) {
      throw error;
    }
    try {
      const rebuilt = await remux(file, onStage, signal);
      if (signal?.aborted) throw new OqmError("Stopped.");
      const info = await probe(rebuilt);
      if (
        info.packets !== src.packets ||
        info.width !== src.width ||
        info.height !== src.height ||
        info.codec !== src.codec ||
        info.hdr !== src.hdr ||
        !info.hasAudio ||
        Math.abs(info.duration - src.duration) > 1 / (src.fps || 30)
      ) {
        throw error;
      }
      const originalAudio = await audioTimeline(file);
      const rebuiltAudio = await audioTimeline(rebuilt);
      if (
        originalAudio.packets !== rebuiltAudio.packets ||
        Math.abs(originalAudio.start - rebuiltAudio.start) > 0.001 ||
        Math.abs(originalAudio.end - rebuiltAudio.end) > 0.001
      ) {
        throw error;
      }
      if (signal?.aborted) throw new OqmError("Stopped.");
      onStage({ id: "patch", label: "Retrying with rebuilt audio timing", progress: null });
      result = await silentTail(rebuilt);
      result.notes.push("OQM rebuilt the MP4 timing tables. Check audio sync before posting.");
      base = rebuilt;
    } catch {
      if (signal?.aborted) throw new OqmError("Stopped.");
      onStage({ id: "patch", label: "Checking audio timing", progress: null });
      throw error;
    }
  }
  if (signal?.aborted) throw new OqmError("Stopped.");

  onStage({ id: "verify", label: "Checking the result", progress: null });
  const before = base === file ? src : await probe(base);
  const after = await probe(result.blob);
  if (signal?.aborted) throw new OqmError("Stopped.");
  const frame = before.fps ? 1 / before.fps : 0.05;
  const checks = [
    ...result.checks,
    {
      name: "Video dimensions unchanged by patch",
      ok: after.width === before.width && after.height === before.height,
      detail: `${before.width}x${before.height} -> ${after.width}x${after.height}`,
    },
    {
      name: "Video frame rate unchanged by patch",
      ok: Math.abs(after.fps - before.fps) < 0.01,
      detail: `${before.fps.toFixed(3)} -> ${after.fps.toFixed(3)} fps`,
    },
    {
      name: "Same number of video packets",
      ok: after.packets === before.packets,
      detail: `${before.packets} -> ${after.packets}`,
    },
    {
      name: "Video duration within 1 frame",
      ok: Math.abs(after.duration - before.duration) <= frame + 1e-3,
      detail: `${before.duration.toFixed(3)}s -> ${after.duration.toFixed(3)}s`,
    },
  ];
  if (recipe.method !== "silent-tail" && recipe.patch.enabled.includes("decoy-audio") && !before.hasAudio) {
    checks.push({
      name: "Decoy audio track",
      ok: false,
      warn: true,
      detail: "skipped: the video has no audio",
    });
  }
  checks.push({
    name: "Audio track preserved",
    ok: after.hasAudio === before.hasAudio,
    detail: before.hasAudio ? "audio present" : "source has no audio",
  });
  return {
    ...result,
    fallback,
    checks,
    info: {
      width: after.width,
      height: after.height,
      fps: after.fps,
      codec: after.codec,
      mbps: after.mbps,
      duration: after.duration,
      reencoded: recipe.encode.reencode && !fallback,
    },
  };
}

export { OqmError };
