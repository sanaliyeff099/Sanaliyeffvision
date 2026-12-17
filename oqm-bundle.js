/**
 * OQM container patches, in the browser. A port of program/oqm/mp4.py and program/oqm/patches.py; keep the two in step.
 *
 * Every patch is a named, toggleable step. None of them touch the compressed video or primary audio bytes: the
 * output is a Blob stitched from the input's own `mdat` byte range plus a rewritten `moov`, so it is lossless by
 * construction and a large file does not need to be copied through memory.
 */

const CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "stbl", "edts", "dinf", "udta", "mvex"]);

export const CATALOG = [
  { id: "faststart", title: "Fast start", summary: "Index before the media data (ftyp, moov, mdat). Always on." },
  { id: "strip-free", title: "Strip padding boxes", summary: "Drop top-level free/skip boxes. Cosmetic." },
  { id: "zero-times", title: "Zero timestamps", summary: "Blank the creation and modification times in every track header." },
  { id: "mvhd-unknown-duration", title: "Unknown movie duration", summary: "Movie header to version 1 with duration all-ones, so readers derive it from the tracks." },
  { id: "video-elst-plus-one", title: "Video edit list +1", summary: "Lengthen the video edit list by one tick (~1 ms). Adds a standard edit list first if the file has none." },
  { id: "decoy-audio", title: "Decoy audio track", summary: "Hidden copy of the audio track whose sample tables are inflated with tiny dummy samples." },
  { id: "decoy-video", title: "Decoy video track", summary: "Experimental. The same trick on a hidden copy of the video track (the NoBlur idea)." },
  { id: "clean-metadata", title: "Clean metadata", summary: "Replace the file's tags with a single encoder tag. No branding." },
  { id: "trailing-pad", title: "Trailing padding", summary: "Padding after the media data that starts with a malformed 'VOID' box." },
];

export const ALL_PATCHES = CATALOG.map((p) => p.id);
/** The full set the desktop app ships ("reference"): everything except the experimental video decoy. */
export const REFERENCE = ALL_PATCHES.filter((id) => id !== "decoy-video");

export const DEFAULT_PATCH = {
  enabled: REFERENCE,
  inflate: 10,
  dummySize: null,
  encoderTag: "Lavf59.27.100",
  trailingBytes: 184_100,
};

const DUMMY_SIZE_BY_CODEC = { avc1: 8, avc3: 8, hvc1: 16, hev1: 16, vp09: 4, av01: 4, mp4v: 8 };
/** Refuse a header index bigger than this; a normal export is far smaller. */
const MAX_MOOV_BYTES = 512 * 1024 * 1024;

export class OqmError extends Error {}

// --- box tree ---------------------------------------------------------------

export class Box {
  constructor(type, opts = {}) {
    this.type = type;
    this.payload = opts.payload ?? new Uint8Array(0);
    this.children = opts.children ?? null;
  }

  body() {
    if (this.children === null) return this.payload;
    return concat(this.children.map((child) => child.serialize()));
  }

  serialize() {
    const body = this.body();
    const size = 8 + body.length;
    if (size > 0xffffffff) {
      const out = new Uint8Array(16 + body.length);
      const dv = new DataView(out.buffer);
      dv.setUint32(0, 1);
      out.set(ascii(this.type), 4);
      dv.setBigUint64(8, BigInt(size + 8));
      out.set(body, 16);
      return out;
    }
    const out = new Uint8Array(size);
    new DataView(out.buffer).setUint32(0, size);
    out.set(ascii(this.type), 4);
    out.set(body, 8);
    return out;
  }

  find(...path) {
    const [type, ...rest] = path;
    if (type === undefined) return this;
    const next = (this.children ?? []).find((child) => child.type === type);
    return next ? next.find(...rest) : null;
  }

  findAll(type) {
    return (this.children ?? []).filter((child) => child.type === type);
  }

  walk() {
    const out = [this];
    for (const child of this.children ?? []) out.push(...child.walk());
    return out;
  }

  copy() {
    return parseBoxes(this.serialize())[0];
  }
}

function ascii(text) {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i);
  return out;
}

function fourcc(data, at) {
  return String.fromCharCode(data[at], data[at + 1], data[at + 2], data[at + 3]);
}

function concat(parts) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function view(data) {
  return new DataView(data.buffer, data.byteOffset, data.byteLength);
}

/** Parse the boxes in data[start:end]. Stops at the first malformed header, like the Python parser. */
export function parseBoxes(data, start = 0, end = data.length) {
  const dv = view(data);
  const boxes = [];
  let pos = start;
  while (pos + 8 <= end) {
    let size = dv.getUint32(pos);
    const type = fourcc(data, pos + 4);
    let header = 8;
    if (size === 1) {
      if (pos + 16 > end) break;
      size = Number(dv.getBigUint64(pos + 8));
      header = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < header || pos + size > end) break;
    if (CONTAINERS.has(type)) boxes.push(new Box(type, { children: parseBoxes(data, pos + header, pos + size) }));
    else boxes.push(new Box(type, { payload: data.subarray(pos + header, pos + size) }));
    pos += size;
  }
  return boxes;
}

// --- helpers for specific boxes ---------------------------------------------

const u32 = (b, at) => view(b).getUint32(at);
const u64 = (b, at) => Number(view(b).getBigUint64(at));

function handlerType(trak) {
  const hdlr = trak.find("mdia", "hdlr");
  return hdlr ? fourcc(hdlr.payload, 8) : "";
}

function sampleEntryType(trak) {
  const stsd = trak.find("mdia", "minf", "stbl", "stsd");
  if (!stsd || stsd.payload.length < 16) return "";
  return fourcc(stsd.payload, 12);
}

function trackIdOffset(tkhd) {
  return tkhd.payload[0] === 0 ? 12 : 20;
}

function trackId(trak) {
  const tkhd = trak.find("tkhd");
  if (!tkhd) throw new OqmError("A track has no header.");
  return u32(tkhd.payload, trackIdOffset(tkhd));
}

function setTrackId(trak, id) {
  const tkhd = trak.find("tkhd");
  const payload = tkhd.payload.slice();
  view(payload).setUint32(trackIdOffset(tkhd), id);
  tkhd.payload = payload;
}

function shiftChunkOffsets(moov, delta) {
  for (const box of moov.walk().filter((b) => b.type === "stco" || b.type === "co64")) {
    const payload = box.payload.slice();
    const dv = view(payload);
    const count = dv.getUint32(4);
    if (box.type === "stco") {
      for (let i = 0; i < count; i++) {
        const next = dv.getUint32(8 + 4 * i) + delta;
        if (next < 0 || next > 0xffffffff) {
          throw new OqmError("This file is too large for the layout it uses (offsets past 4 GB). Turn on re-encode or export a smaller file.");
        }
        dv.setUint32(8 + 4 * i, next);
      }
    } else {
      for (let i = 0; i < count; i++) dv.setBigUint64(8 + 8 * i, dv.getBigUint64(8 + 8 * i) + BigInt(delta));
    }
    box.payload = payload;
  }
}

function setNextTrackId(mvhd, value) {
  const payload = mvhd.payload.slice();
  view(payload).setUint32(payload.length - 4, value);
  mvhd.payload = payload;
}

// --- the decoy tracks -------------------------------------------------------

function buildDecoy(source, inflate, dummySize, mdatPayloadLength, mdatPayloadOffset, handler) {
  const clone = source.copy();
  clone.children = (clone.children ?? []).filter((child) => child.type !== "tref");
  const stbl = clone.find("mdia", "minf", "stbl");
  const stsz = stbl?.find("stsz");
  const stts = stbl?.find("stts");
  const stsc = stbl?.find("stsc");
  const co = stbl?.find("stco") ?? stbl?.find("co64");
  if (!stbl || !stsz || !stts || !stsc || !co) throw new OqmError("A track is missing its sample tables.");

  const uniform = u32(stsz.payload, 4);
  const count = u32(stsz.payload, 8);
  let extra = count * Math.max(inflate - 1, 0);

  const wide = co.type === "co64";
  const chunks = u32(co.payload, 4);
  if (chunks === 0) throw new OqmError("A track has no data.");
  const first = wide ? u64(co.payload, 8) : u32(co.payload, 8);
  const room = mdatPayloadOffset + mdatPayloadLength - first;
  if (extra * dummySize > room) extra = Math.floor(room / dummySize);

  const stscCount = u32(stsc.payload, 4);
  const descIndex = stscCount ? u32(stsc.payload, 8 + 12 * (stscCount - 1) + 8) : 1;

  const newSizes = new Uint8Array(12 + 4 * (count + extra));
  const sv = view(newSizes);
  sv.setUint32(8, count + extra);
  for (let i = 0; i < count; i++) sv.setUint32(12 + 4 * i, uniform || u32(stsz.payload, 12 + 4 * i));
  for (let i = 0; i < extra; i++) sv.setUint32(12 + 4 * (count + i), dummySize);
  stsz.payload = newSizes;

  const sttsCount = u32(stts.payload, 4);
  const newStts = new Uint8Array(stts.payload.length + 8);
  newStts.set(stts.payload);
  view(newStts).setUint32(4, sttsCount + 1);
  view(newStts).setUint32(stts.payload.length, extra);
  view(newStts).setUint32(stts.payload.length + 4, 1);
  stts.payload = newStts;

  const newStsc = new Uint8Array(stsc.payload.length + 12);
  newStsc.set(stsc.payload);
  view(newStsc).setUint32(4, stscCount + 1);
  view(newStsc).setUint32(stsc.payload.length, chunks + 1);
  view(newStsc).setUint32(stsc.payload.length + 4, extra);
  view(newStsc).setUint32(stsc.payload.length + 8, descIndex);
  stsc.payload = newStsc;

  const entry = wide ? 8 : 4;
  const newCo = new Uint8Array(co.payload.length + entry);
  newCo.set(co.payload);
  view(newCo).setUint32(4, chunks + 1);
  if (wide) view(newCo).setBigUint64(co.payload.length, BigInt(first));
  else view(newCo).setUint32(co.payload.length, first);
  co.payload = newCo;

  const hdlr = clone.find("mdia", "hdlr");
  if (hdlr) hdlr.payload = concat([hdlr.payload.subarray(0, 24), ascii(handler), new Uint8Array(1)]);
  return { clone, real: count, dummy: extra };
}

// --- the other patches ------------------------------------------------------

function zeroTimes(box) {
  if (!box) return;
  const payload = box.payload.slice();
  payload.fill(0, 4, payload[0] === 0 ? 12 : 20);
  box.payload = payload;
}

function videoElstPlusOne(video, mvhd) {
  let elst = video.find("edts", "elst");
  if (!elst && !video.find("mdia", "minf", "stbl", "ctts")) {
    const m = mvhd.payload;
    const duration = m[0] === 0 ? u32(m, 16) : u64(m, 24);
    if (!duration || duration > 0xfffffffe) return false;
    const payload = new Uint8Array(20);
    const dv = view(payload);
    dv.setUint32(4, 1);
    dv.setUint32(8, duration);
    dv.setUint32(12, 0);
    dv.setUint32(16, 0x00010000);
    elst = new Box("elst", { payload });
    const tkhdAt = video.children.findIndex((c) => c.type === "tkhd");
    video.children.splice(tkhdAt + 1, 0, new Box("edts", { children: [elst] }));
  }
  if (!elst || u32(elst.payload, 4) === 0) return false;
  const payload = elst.payload.slice();
  const dv = view(payload);
  if (payload[0] === 0) dv.setUint32(8, dv.getUint32(8) + 1);
  else dv.setBigUint64(8, dv.getBigUint64(8) + BigInt(1));
  elst.payload = payload;
  return true;
}

function mvhdUnknownDuration(mvhd) {
  const p = mvhd.payload;
  const dv = view(p);
  const v0 = p[0] === 0;
  const creation = v0 ? BigInt(dv.getUint32(4)) : dv.getBigUint64(4);
  const modification = v0 ? BigInt(dv.getUint32(8)) : dv.getBigUint64(12);
  const timescale = v0 ? dv.getUint32(12) : dv.getUint32(20);
  const rest = p.subarray(v0 ? 20 : 32);
  const head = new Uint8Array(32);
  const hv = view(head);
  hv.setUint32(0, 1 << 24);
  hv.setBigUint64(4, creation);
  hv.setBigUint64(12, modification);
  hv.setUint32(20, timescale);
  hv.setBigUint64(24, BigInt("0xffffffffffffffff"));
  mvhd.payload = concat([head, rest]);
}

function fullBox(type, payload) {
  return new Box(type, { payload: concat([new Uint8Array(4), payload]) });
}

function minimalUdta(encoder) {
  const hdlr = fullBox("hdlr", concat([new Uint8Array(4), ascii("mdir"), ascii("appl"), new Uint8Array(9)])).serialize();
  let items = new Uint8Array(0);
  if (encoder) {
    const flags = new Uint8Array(8);
    view(flags).setUint32(0, 1);
    const data = new Box("data", { payload: concat([flags, new TextEncoder().encode(encoder)]) }).serialize();
    items = new Box("©too", { payload: data }).serialize();
  }
  const ilst = new Box("ilst", { payload: items }).serialize();
  return new Box("udta", { children: [fullBox("meta", concat([hdlr, ilst]))] });
}

function trailingPad(size) {
  const words = Math.max(0, Math.floor((size - 8) / 4));
  const out = new Uint8Array(8 + 4 * words);
  view(out).setUint32(0, 4);
  out.set(ascii("VOID"), 4);
  for (let i = 0; i < words; i++) out[8 + 4 * i + 3] = 4;
  return out;
}

// --- reading the file -------------------------------------------------------

export async function readTopLevel(file) {
  const boxes = [];
  let pos = 0;
  while (pos + 8 <= file.size) {
    const head = new Uint8Array(await file.slice(pos, Math.min(pos + 16, file.size)).arrayBuffer());
    const dv = view(head);
    let size = dv.getUint32(0);
    const type = fourcc(head, 4);
    let header = 8;
    if (size === 1) {
      if (head.length < 16) break;
      size = Number(dv.getBigUint64(8));
      header = 16;
    } else if (size === 0) {
      size = file.size - pos;
    }
    if (size < header || pos + size > file.size) break;
    boxes.push({ type, start: pos, size, header });
    pos += size;
  }
  return boxes;
}

export async function isPatchReady(file) {
  const top = await readTopLevel(file);
  const moov = top.filter((b) => b.type === "moov");
  if (!top.some((b) => b.type === "ftyp") || moov.length !== 1 || top.some((b) => b.type === "moof")) return false;
  if (top.filter((b) => b.type === "mdat").length !== 1) return false;
  if (moov[0].size > MAX_MOOV_BYTES) return false;
  const bytes = new Uint8Array(await file.slice(moov[0].start, moov[0].start + moov[0].size).arrayBuffer());
  const traks = parseBoxes(bytes)[0]?.findAll("trak") ?? [];
  const kinds = traks.map(handlerType);
  return (
    kinds.length === traks.length &&
    kinds.filter((k) => k === "vide").length === 1 &&
    kinds.filter((k) => k === "soun").length <= 1 &&
    kinds.every((k) => k === "vide" || k === "soun")
  );
}

export async function patchVideo(file, opts = DEFAULT_PATCH) {
  const on = new Set(opts.enabled);
  const top = await readTopLevel(file);
  if (top.length === 0 || !top.some((box) => box.type === "ftyp")) throw new OqmError("That does not look like an MP4 or MOV file.");
  if (top.some((box) => box.type === "moof")) throw new OqmError("This is a fragmented MP4. Turn on re-encode, or export a regular MP4.");
  const ftypInfo = top.find((box) => box.type === "ftyp");
  const moovInfo = top.find((box) => box.type === "moov");
  const mdats = top.filter((box) => box.type === "mdat");
  if (!moovInfo) throw new OqmError("The file has no index (moov) box. It may be cut off or still exporting.");
  if (mdats.length !== 1) throw new OqmError("This file stores its media in more than one block.");
  if (moovInfo.size > MAX_MOOV_BYTES) throw new OqmError("This file's index is unusually large. Re-export it and try again.");
  const mdat = mdats[0];

  const ftyp = new Uint8Array(await file.slice(ftypInfo.start, ftypInfo.start + ftypInfo.size).arrayBuffer());
  const moovBytes = new Uint8Array(await file.slice(moovInfo.start, moovInfo.start + moovInfo.size).arrayBuffer());
  const original = parseBoxes(moovBytes)[0];
  if (!original || original.type !== "moov") throw new OqmError("The file's index could not be read.");
  const moov = original.copy();

  const oldPayloadOffset = mdat.start + mdat.header;
  const mdatLength = mdat.size - mdat.header;
  const applied = [];
  const skipped = [];
  const notes = [];
  const mark = (id, ok = true, why = "") => {
    if (on.has(id)) (ok ? applied : skipped).push(ok ? id : `${id} (${why})`);
  };

  const traks = moov.findAll("trak");
  const video = traks.find((trak) => handlerType(trak) === "vide");
  const audio = traks.find((trak) => handlerType(trak) === "soun");
  if (!video) throw new OqmError("No video track found in this file.");
  const mvhd = moov.find("mvhd");
  if (!mvhd) throw new OqmError("The file's index is missing its movie header.");

  if (on.has("zero-times")) {
    for (const trak of traks) {
      zeroTimes(trak.find("tkhd"));
      zeroTimes(trak.find("mdia", "mdhd"));
    }
    mark("zero-times");
  }

  if (on.has("video-elst-plus-one")) mark("video-elst-plus-one", videoElstPlusOne(video, mvhd), "video track has no usable edit list");

  const dummySize = opts.dummySize || DUMMY_SIZE_BY_CODEC[sampleEntryType(video)] || 8;
  const decoyIds = [];
  const addDecoy = (source, handler, label, insertAfter) => {
    const { clone, real, dummy } = buildDecoy(source, opts.inflate, dummySize, mdatLength, oldPayloadOffset, handler);
    const newId = Math.max(...moov.findAll("trak").map(trackId)) + 1;
    setTrackId(clone, newId);
    moov.children.splice(moov.children.indexOf(insertAfter) + 1, 0, clone);
    setNextTrackId(mvhd, newId + 1);
    decoyIds.push(newId);
    notes.push(`${label}: clone declares ${(real + dummy).toLocaleString()} samples (${real.toLocaleString()} real + ${dummy.toLocaleString()} x ${dummySize} B dummy)`);
  };

  if (on.has("decoy-audio")) {
    if (!audio) mark("decoy-audio", false, "no audio track; export with audio, even silence");
    else {
      addDecoy(audio, "SoundHandler", "decoy-audio", audio);
      mark("decoy-audio");
    }
  }
  if (on.has("decoy-video")) {
    const all = moov.findAll("trak");
    addDecoy(video, "VideoHandler", "decoy-video", all[all.length - 1]);
    mark("decoy-video");
  }

  if (on.has("mvhd-unknown-duration")) {
    mvhdUnknownDuration(mvhd);
    mark("mvhd-unknown-duration");
  }
  if (on.has("clean-metadata")) {
    moov.children = moov.children.filter((child) => child.type !== "udta");
    moov.children.push(minimalUdta(opts.encoderTag));
    mark("clean-metadata");
  }

  const padding = on.has("strip-free") ? [] : top.filter((box) => box.type === "free" || box.type === "skip");
  const paddingLength = padding.reduce((size, box) => size + box.size, 0);
  const moovLength = moov.serialize().length;
  const mdatHeaderSize = mdatLength + 8 > 0xffffffff ? 16 : 8;
  const delta = ftyp.length + moovLength + paddingLength + mdatHeaderSize - oldPayloadOffset;
  if (delta) shiftChunkOffsets(moov, delta);
  const newMoov = moov.serialize();
  applied.unshift("faststart");

  const mdatHeader = new Uint8Array(mdatHeaderSize);
  const hv = view(mdatHeader);
  mdatHeader.set(ascii("mdat"), 4);
  if (mdatHeaderSize === 16) {
    hv.setUint32(0, 1);
    hv.setBigUint64(8, BigInt(mdatLength + 16));
  } else {
    hv.setUint32(0, mdatLength + 8);
  }

  const pad = on.has("trailing-pad") ? trailingPad(opts.trailingBytes) : new Uint8Array(0);
  mark("trailing-pad");
  mark("strip-free");

  const parts = [ftyp, newMoov, ...padding.map((box) => file.slice(box.start, box.start + box.size)), mdatHeader, file.slice(oldPayloadOffset, oldPayloadOffset + mdatLength)];
  if (pad.length) parts.push(pad);
  const blob = new Blob(parts, { type: "video/mp4" });

  const checks = verify(original, newMoov, delta, decoyIds, {
    mdatLength,
    outputSize: blob.size,
    expectedSize: ftyp.length + newMoov.length + paddingLength + mdatHeaderSize + mdatLength + pad.length,
  });
  return { blob, checks, applied, skipped, notes };
}

function verify(original, newMoovBytes, delta, decoyIds, facts) {
  const checks = [];
  const reparsed = parseBoxes(newMoovBytes)[0];
  const ok = reparsed?.type === "moov";
  checks.push({ name: "New index reads back cleanly", ok, detail: ok ? "parsed" : "could not be parsed" });
  if (!ok) return checks;

  const before = original.findAll("trak");
  const after = reparsed.findAll("trak");
  checks.push({
    name: "Original tracks still there",
    ok: after.length === before.length + decoyIds.length,
    detail: `${before.length} tracks became ${after.length}` + (decoyIds.length ? ` (${decoyIds.length} decoy added)` : ""),
  });

  const survivors = after.filter((trak) => !decoyIds.includes(trackId(trak)));
  let same = survivors.length === before.length;
  let pointsRight = survivors.length === before.length;
  survivors.forEach((trak, index) => {
    const old = before[index];
    if (!old) return;
    for (const type of ["stsz", "stts", "stsc", "stss", "ctts", "stsd"]) {
      const a = old.find("mdia", "minf", "stbl", type)?.payload;
      const b = trak.find("mdia", "minf", "stbl", type)?.payload;
      if ((a?.length ?? 0) !== (b?.length ?? 0) || (a && b && a.some((byte, i) => byte !== b[i]))) same = false;
    }
    const oldCo = old.find("mdia", "minf", "stbl", "stco") ?? old.find("mdia", "minf", "stbl", "co64");
    const newCo = trak.find("mdia", "minf", "stbl", "stco") ?? trak.find("mdia", "minf", "stbl", "co64");
    if (!oldCo || !newCo || oldCo.type !== newCo.type) {
      pointsRight = false;
      return;
    }
    const count = u32(oldCo.payload, 4);
    const wide = oldCo.type === "co64";
    for (let i = 0; i < count; i++) {
      const a = wide ? u64(oldCo.payload, 8 + 8 * i) : u32(oldCo.payload, 8 + 4 * i);
      const b = wide ? u64(newCo.payload, 8 + 8 * i) : u32(newCo.payload, 8 + 4 * i);
      if (b - a !== delta) pointsRight = false;
    }
  });
  checks.push({ name: "Video and audio timing tables unchanged", ok: same, detail: same ? "identical" : "a table changed" });
  checks.push({
    name: "Every chunk still points at the same bytes",
    ok: pointsRight,
    detail: pointsRight ? `all offsets moved by ${delta.toLocaleString()} bytes` : "an offset is off",
  });
  checks.push({
    name: "Video and audio data copied as-is",
    ok: facts.outputSize === facts.expectedSize,
    detail: `${facts.mdatLength.toLocaleString()} bytes, byte for byte`,
  });
  return checks;
}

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

/** Experimental port of the silent-tail recipe in buwryme/tiktok-lossless-upload
 * commit 348c179f21eef1202d22faabf704b80d78f216ca. Attribution/license: THIRD_PARTY_NOTICES.md.
 * No legacy patches are layered onto this recipe. Original media stays at its original offsets.
 */
import { Box, OqmError, readTopLevel } from "./patch.js";

const rates = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
const silentFrame = Uint8Array.of(33, 16, 4, 96, 140, 28);
const requireThat = (ok, detail) => {
  if (!ok) {
    throw new OqmError(`Silent-tail: ${detail}. Use a clean MP4 with one AAC-LC stereo audio track.`);
  }
};
const dv = (b) => new DataView(b.buffer, b.byteOffset, b.byteLength);
const read = (b, at, width = 4) => {
  requireThat(at >= 0 && at + width <= b.length, "truncated header");
  const value = width === 8 ? Number(dv(b).getBigUint64(at)) : dv(b).getUint32(at);
  requireThat(Number.isSafeInteger(value), "unsupported large integer");
  return value;
};
const write = (b, at, value, width = 4) => {
  requireThat(
    Number.isSafeInteger(value) && value >= 0 && (width === 8 || value < 0xffffffff),
    "header value overflow"
  );
  if (width === 8) dv(b).setBigUint64(at, BigInt(value));
  else dv(b).setUint32(at, value);
};
const join = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, b) => n + b.length, 0));
  let at = 0;
  for (const b of parts) {
    out.set(b, at);
    at += b.length;
  }
  return out;
};
const words = (...values) => {
  const b = new Uint8Array(values.length * 4);
  values.forEach((v, i) => write(b, i * 4, v));
  return b;
};
const child = (box, ...path) => {
  const b = box.find(...path);
  requireThat(b, `missing ${path.join("/")}`);
  return b;
};
const containers = new Set(["moov", "trak", "mdia", "minf", "stbl", "edts", "dinf"]);

/** Unlike the legacy parser, reject every truncated child. This port accepts bounded 32-bit index boxes. */
function parseBoxes(data, depth = 0) {
  requireThat(depth < 16, "movie index nesting too deep");
  const boxes = [];
  for (let at = 0; at < data.length; ) {
    requireThat(at + 8 <= data.length, "truncated child box");
    const size = read(data, at);
    const type = String.fromCharCode(...data.slice(at + 4, at + 8));
    requireThat(size >= 8 && at + size <= data.length, "unsupported or truncated child box");
    const payload = data.slice(at + 8, at + size);
    boxes.push(
      new Box(type, containers.has(type) ? { children: parseBoxes(payload, depth + 1) } : { payload })
    );
    at += size;
  }
  return boxes;
}

const cloneBox = (box) =>
  new Box(box.type, box.children ? { children: box.children.map(cloneBox) } : { payload: box.payload.slice() });

const tableCount = (box, stride) => {
  const b = box.payload;
  const n = read(b, 4);
  requireThat(read(b, 0) === 0 && b.length === 8 + n * stride && n <= 5_000_000, `invalid ${box.type} table`);
  return n;
};

function fields(box) {
  const b = box.payload;
  requireThat(b[0] === 0 || b[0] === 1, "unsupported header version");
  const width = b[0] === 1 ? 8 : 4;
  const offset = box.type === "tkhd" ? (width === 8 ? 28 : 20) : width === 8 ? 24 : 16;
  return {
    offset,
    width,
    duration: read(b, offset, width),
    scale: box.type === "tkhd" ? 0 : read(b, offset - 4),
  };
}

function descriptor(data, start) {
  requireThat(start < data.length, "missing AAC descriptor");
  let pos = start + 1;
  let length = 0;
  for (let i = 0; i < 4; i++) {
    requireThat(pos < data.length, "truncated AAC descriptor");
    const value = data[pos++];
    length = length * 128 + (value & 127);
    if (!(value & 128)) {
      requireThat(pos + length <= data.length, "invalid AAC descriptor length");
      return { tag: data[start], start: pos, end: pos + length };
    }
  }
  throw new OqmError("Silent-tail: invalid AAC descriptor.");
}

const packDescriptor = (tag, b) =>
  join(
    Uint8Array.of(
      tag,
      128 | (b.length >> 21),
      128 | ((b.length >> 14) & 127),
      128 | ((b.length >> 7) & 127),
      b.length & 127
    ),
    b
  );

function audioDescription(stsd) {
  const data = stsd.payload;
  requireThat(
    data.length >= 44 && read(data, 0) === 0 && read(data, 4) === 1,
    "unsupported audio sample descriptions"
  );
  const sample = data.slice(8);
  requireThat(
    String.fromCharCode(...sample.slice(4, 8)) === "mp4a" &&
      read(sample, 0) === sample.length &&
      sample[16] === 0 &&
      sample[17] === 0 &&
      sample[24] === 0 &&
      sample[25] === 2,
    "audio must be unencrypted AAC stereo"
  );
  const entries = parseBoxes(sample.slice(36));
  const esds = entries.find((b) => b.type === "esds");
  requireThat(esds && !entries.some((b) => b.type === "sinf" || b.type === "wave"), "unsupported AAC description");
  const e = esds.payload;
  requireThat(read(e, 0) === 0, "unsupported esds flags");
  const decoder = descriptor(e, 4);
  requireThat(decoder.tag === 3 && decoder.end - decoder.start >= 3 && e[decoder.start + 2] === 0, "unsupported ES descriptor");
  let rateIndex = -1;
  const rebuilt = [];
  for (let pos = decoder.start + 3; pos < decoder.end; ) {
    const item = descriptor(e.subarray(0, decoder.end), pos);
    if (item.tag !== 4) {
      rebuilt.push(e.slice(pos, item.end));
    } else {
      requireThat(item.end - item.start >= 13 && e[item.start] === 64, "audio must be AAC");
      const nested = [];
      for (let at = item.start + 13; at < item.end; ) {
        const sub = descriptor(e.subarray(0, item.end), at);
        if (sub.tag !== 5) {
          nested.push(e.slice(at, sub.end));
        } else {
          const config = e.slice(sub.start, sub.end);
          requireThat(
            rateIndex < 0 && config.length >= 2 && config[0] >> 3 === 2 && (config[1] & 127) === 16,
            "audio must be AAC-LC stereo"
          );
          rateIndex = ((config[0] & 7) << 1) | (config[1] >> 7);
          const bits = Array.from(config.slice(2), (b) => b.toString(2).padStart(8, "0")).join("");
          requireThat(
            rateIndex < rates.length && (!bits.includes("1") || /^01010110111001010*$/.test(bits)),
            "unsupported AAC configuration"
          );
          const rate = rateIndex.toString(2).padStart(4, "0");
          let replacement = "00010" + rate + "0000000000001" + rate + "00000001000000000000000010000";
          replacement = replacement.padEnd(Math.ceil(replacement.length / 8) * 8, "0") + "00000000";
          nested.push(packDescriptor(5, Uint8Array.from(replacement.match(/.{8}/g), (b) => parseInt(b, 2))));
        }
        at = sub.end;
      }
      rebuilt.push(packDescriptor(4, join(e.slice(item.start, item.start + 13), ...nested)));
    }
    pos = item.end;
  }
  requireThat(rateIndex >= 0, "missing AAC configuration");
  esds.payload = join(
    e.slice(0, 4),
    packDescriptor(3, join(e.slice(decoder.start, decoder.start + 3), ...rebuilt)),
    e.slice(decoder.end)
  );
  const replacement = new Box("mp4a", { payload: join(sample.slice(8, 36), ...entries.map((b) => b.serialize())) }).serialize();
  return { sampleRate: rates[rateIndex], payload: join(words(0, 2), sample, replacement) };
}

export async function silentTail(file) {
  try {
    return await patchSilentTail(file);
  } catch (error) {
    if (error instanceof OqmError) throw error;
    throw new OqmError(
      "Silent-tail: unsupported or malformed MP4. Turn on Re-encode before patching, or use a clean AAC-LC stereo export."
    );
  }
}

async function patchSilentTail(file) {
  const top = await readTopLevel(file);
  const moovs = top.filter((b) => b.type === "moov");
  const mdats = top.filter((b) => b.type === "mdat");
  requireThat(
    top.length > 0 &&
      top.length < 10000 &&
      top[top.length - 1].start + top[top.length - 1].size === file.size &&
      !top.some((b) => ["moof", "sidx", "mfra", "ssix"].includes(b.type)),
    "unsupported file layout or already patched file"
  );
  requireThat(
    moovs.length === 1 && mdats.length > 0 && moovs[0].header === 8 && moovs[0].size <= 32 * 1024 * 1024,
    "unsupported movie index"
  );
  const info = moovs[0];
  const raw = new Uint8Array(await file.slice(info.start, info.start + info.size).arrayBuffer());
  const root = parseBoxes(raw)[0];
  const tracks = root.findAll("trak");
  const kind = (t) => String.fromCharCode(...child(t, "mdia", "hdlr").payload.slice(8, 12));
  const audioTracks = tracks.filter((t) => kind(t) === "soun");
  requireThat(
    audioTracks.length === 1 && tracks.filter((t) => kind(t) === "vide").length === 1,
    "requires one video and one audio track"
  );
  const audio = audioTracks[0];
  const media = child(audio, "mdia");
  const minf = child(media, "minf");
  const stbl = child(minf, "stbl");
  const dref = child(minf, "dinf", "dref").payload;
  const refs = parseBoxes(dref.slice(8));
  requireThat(
    read(dref, 0) === 0 &&
      read(dref, 4) === refs.length &&
      refs.length &&
      refs.every((r) => r.type === "url " && read(r.payload, 0) === 1),
    "external media references unsupported"
  );
  const allowed = new Set([
    "stsd",
    "stsz",
    "stsc",
    "stts",
    "stco",
    "co64",
    "sbgp",
    "sgpd",
    "subs",
    "free",
    "skip",
    "ctts",
    "stss",
    "stps",
    "sdtp",
    "stdp",
  ]);
  requireThat(stbl.children.every((c) => allowed.has(c.type)), "unsupported audio sample table");
  const stsd = child(stbl, "stsd");
  const description = audioDescription(stsd);
  const stsz = child(stbl, "stsz");
  const sizes = stsz.payload;
  const uniform = read(sizes, 4);
  const samples = read(sizes, 8);
  requireThat(
    read(sizes, 0) === 0 && samples > 0 && samples <= 5_000_000 && sizes.length === 12 + (uniform ? 0 : samples * 4),
    "invalid sample sizes"
  );
  const sizeAt = (i) => uniform || read(sizes, 12 + 4 * i);
  const stsc = child(stbl, "stsc");
  const runs = tableCount(stsc, 12);
  requireThat(!(stbl.find("stco") && stbl.find("co64")), "duplicate chunk tables");
  const offsets = stbl.find("stco") ?? child(stbl, "co64");
  const oldWidth = offsets.type === "co64" ? 8 : 4;
  const chunks = tableCount(offsets, oldWidth);
  const firstChunk = (i) => read(stsc.payload, 8 + 12 * i);
  requireThat(runs > 0 && chunks > 0 && firstChunk(0) === 1, "invalid audio chunks");
  for (let i = 0; i < runs; i++) {
    requireThat(
      firstChunk(i) <= chunks &&
        (i === 0 || firstChunk(i) > firstChunk(i - 1)) &&
        read(stsc.payload, 12 + 12 * i) > 0 &&
        read(stsc.payload, 16 + 12 * i) === 1,
      "invalid audio chunk mapping"
    );
  }
  let run = 0;
  let sampled = 0;
  for (let i = 0; i < chunks; i++) {
    if (run + 1 < runs && firstChunk(run + 1) === i + 1) run++;
    const n = read(stsc.payload, 12 + 12 * run);
    requireThat(sampled + n <= samples, "invalid sample count");
    let bytes = 0;
    for (let j = 0; j < n; j++) {
      const size = sizeAt(sampled++);
      requireThat(size > 0, "empty audio sample");
      bytes += size;
    }
    const at = read(offsets.payload, 8 + i * oldWidth, oldWidth);
    requireThat(mdats.some((m) => at >= m.start + m.header && at + bytes <= m.start + m.size), "audio chunk outside media data");
  }
  requireThat(sampled === samples, "incomplete audio mapping");
  const stts = child(stbl, "stts");
  const timings = tableCount(stts, 8);
  const timing = [];
  let audioDuration = 0;
  let timed = 0;
  for (let i = 0; i < timings; i++) {
    const count = read(stts.payload, 8 + 8 * i);
    const delta = read(stts.payload, 12 + 8 * i);
    requireThat(count > 0 && delta > 0, "invalid audio timing");
    timing.push([count, delta]);
    timed += count;
    audioDuration += count * delta;
  }
  requireThat(timed === samples, "audio timing/sample mismatch");
  const mdhd = child(media, "mdhd");
  const mvhd = child(root, "mvhd");
  const tkhd = child(audio, "tkhd");
  const ah = fields(mdhd);
  const mh = fields(mvhd);
  const th = fields(tkhd);
  const rate = description.sampleRate;
  requireThat(
    ah.scale > 0 &&
      mh.scale > 0 &&
      ah.duration > 0 &&
      Math.abs(ah.duration - audioDuration) <= Math.ceil((2048 * ah.scale) / rate) &&
      (tkhd.payload[3] & 1) &&
      th.duration > 0,
    "inconsistent audio duration"
  );
  const tailFrames = Math.max(10, Math.ceil((0.35 * rate) / 1024));
  for (const item of stbl.children) {
    const p = item.payload;
    if (item.type === "sbgp") {
      requireThat(p[0] === 0 || p[0] === 1, "unsupported audio groups");
      const header = p[0] === 1 ? 12 : 8;
      const groups = read(p, header);
      requireThat(p.length === header + 4 + groups * 8, "invalid audio groups");
      let covered = 0;
      for (let i = 0; i < groups; i++) covered += read(p, header + 4 + i * 8);
      requireThat(covered <= samples, "invalid grouped sample count");
      const extra = samples - covered + tailFrames;
      if (groups && read(p, p.length - 4) === 0) {
        write(p, p.length - 8, read(p, p.length - 8) + extra);
      } else {
        item.payload = join(p.slice(0, header), words(groups + 1), p.slice(header + 4), words(extra, 0));
      }
    } else if (item.type === "ctts") {
      const n = tableCount(item, 8);
      let covered = 0;
      for (let i = 0; i < n; i++) {
        covered += read(p, 8 + i * 8);
        requireThat(read(p, 12 + i * 8) === 0, "unsupported audio composition offsets");
      }
      requireThat(covered === samples, "incomplete composition table");
      item.payload = join(words(0, n + 1), p.slice(8), words(tailFrames, 0));
    } else if (item.type === "stss" || item.type === "stps") {
      const n = tableCount(item, 4);
      let previous = 0;
      for (let i = 0; i < n; i++) {
        const value = read(p, 8 + i * 4);
        requireThat(value > previous && value <= samples, "invalid audio sync table");
        previous = value;
      }
      item.payload = join(
        words(0, n + tailFrames),
        p.slice(8),
        words(...Array.from({ length: tailFrames }, (_, i) => samples + i + 1))
      );
    } else if (item.type === "sdtp" || item.type === "stdp") {
      const stride = item.type === "sdtp" ? 1 : 2;
      requireThat(p.length === 4 + stride * samples, "invalid dependency table");
      item.payload = join(p, new Uint8Array(stride * tailFrames));
    }
  }
  const audioTail = Math.floor((tailFrames * 1024 * ah.scale) / rate);
  const movieTail = Math.round((audioTail * mh.scale) / ah.scale);
  requireThat(movieTail > 0, "invalid silent tail duration");
  let editExtra = movieTail;
  const edts = audio.find("edts");
  if (edts) {
    const elst = child(edts, "elst");
    const p = elst.payload;
    const width = p[0] === 1 ? 8 : 4;
    const count = read(p, 4);
    const stride = 2 * width + 4;
    requireThat((p[0] === 0 || p[0] === 1) && (count === 1 || count === 2) && p.length === 8 + count * stride, "unsupported audio edit list");
    const at = 8 + (count - 1) * stride;
    const segment = read(p, at, width);
    const mediaTime = read(p, at + width, width);
    requireThat(
      read(p, at + 2 * width) === 65536 && Math.abs(th.duration - segment - (count === 2 ? read(p, 8, width) : 0)) <= 1,
      "inconsistent audio edit list"
    );
    if (count === 2) {
      requireThat(
        p.slice(8 + width, 8 + 2 * width).every((b) => b === 255) && read(p, 8 + 2 * width) === 65536,
        "unsupported empty edit"
      );
    }
    const difference = (audioDuration - mediaTime) * mh.scale - segment * ah.scale;
    requireThat(Math.abs(difference) <= Math.ceil((2048 * ah.scale) / rate) * mh.scale, "unsupported priming trim");
    editExtra += Math.max(0, Math.ceil(difference / ah.scale));
    write(p, at, segment + editExtra, width);
  } else {
    requireThat(Math.abs(th.duration - Math.round((audioDuration * mh.scale) / ah.scale)) <= 1, "inconsistent untrimmed audio");
  }
  write(tkhd.payload, th.offset, th.duration + editExtra, th.width);
  write(mdhd.payload, ah.offset, ah.duration + audioTail, ah.width);
  for (let i = 0; i < tailFrames; i++) {
    const delta = Math.floor(((i + 1) * 1024 * ah.scale) / rate) - Math.floor((i * 1024 * ah.scale) / rate);
    requireThat(delta > 0 && delta <= 0xffffffff, "invalid tail timing");
    if (timing[timing.length - 1][1] === delta) timing[timing.length - 1][0]++;
    else timing.push([1, delta]);
  }
  stts.payload = join(words(0, timing.length), ...timing.map((t) => words(...t)));
  const newSizes = new Uint8Array(12 + 4 * (samples + tailFrames));
  write(newSizes, 8, samples + tailFrames);
  for (let i = 0; i < samples + tailFrames; i++) write(newSizes, 12 + 4 * i, i < samples ? sizeAt(i) : silentFrame.length);
  stsz.payload = newSizes;
  const tailExtra = tailFrames - 8;
  const first = file.size + 8;
  const second = first + tailExtra * silentFrame.length;
  const width = oldWidth === 8 || second > 0xffffffff ? 8 : 4;
  const newOffsets = new Uint8Array(8 + (chunks + 2) * width);
  write(newOffsets, 4, chunks + 2);
  for (let i = 0; i < chunks + 2; i++) {
    write(
      newOffsets,
      8 + i * width,
      i < chunks ? read(offsets.payload, 8 + i * oldWidth, oldWidth) : i === chunks ? first : second,
      width
    );
  }
  offsets.type = width === 8 ? "co64" : "stco";
  offsets.payload = newOffsets;
  const oldStsc = stsc.payload.slice(8);
  const rebuildStsc = (desc) => join(words(0, runs + 2), oldStsc, words(chunks + 1, tailExtra, 1, chunks + 2, 8, desc));
  stsc.payload = rebuildStsc(1);
  const clone = cloneBox(audio);
  stsc.payload = rebuildStsc(2);
  stsd.payload = description.payload;
  const idAt = (t) => (child(t, "tkhd").payload[0] === 1 ? 20 : 12);
  const ids = tracks.map((t) => read(child(t, "tkhd").payload, idAt(t)));
  requireThat(ids.every(Boolean) && new Set(ids).size === ids.length, "duplicate track identifiers");
  const nextId = Math.max(...ids) + 1;
  write(child(clone, "tkhd").payload, idAt(clone), nextId);
  const nextOffset = mvhd.payload[0] === 1 ? 108 : 96;
  const oldNext = read(mvhd.payload, nextOffset);
  write(mvhd.payload, nextOffset, Math.max(nextId + 1, oldNext === 0xffffffff ? 0 : oldNext));
  if (mh.duration > 0 && !(mh.width === 4 && mh.duration === 0xffffffff)) {
    let longest = mh.duration;
    for (const t of tracks) {
      const f = fields(child(t, "tkhd"));
      if (f.duration > 0 && !(f.width === 4 && f.duration === 0xffffffff)) longest = Math.max(longest, f.duration);
    }
    write(mvhd.payload, mh.offset, longest, mh.width);
  }
  root.children.splice(root.children.indexOf(audio) + 1, 0, clone);
  const parts = [];
  for (const box of top) {
    if (box === info) {
      parts.push(words(box.size), new TextEncoder().encode("free"), file.slice(box.start + 8, box.start + box.size));
    } else {
      const h = new Uint8Array(await file.slice(box.start, box.start + 4).arrayBuffer());
      if (read(h, 0) === 0) {
        requireThat(box.size < 0xffffffff, "oversized zero-length box");
        parts.push(words(box.size), file.slice(box.start + 4, box.start + box.size));
      } else {
        parts.push(file.slice(box.start, box.start + box.size));
      }
    }
  }
  const silence = new Uint8Array(silentFrame.length * tailFrames);
  for (let i = 0; i < tailFrames; i++) silence.set(silentFrame, i * silentFrame.length);
  parts.push(new Box("mdat", { payload: silence }).serialize(), root.serialize());
  return {
    blob: new Blob(parts, { type: "video/mp4" }),
    applied: ["silent-tail-v1"],
    skipped: [],
    notes: [
      `Experimental: ${tailFrames} silent AAC packets appended (~${((tailFrames * 1024) / rate).toFixed(3)}s); audio duplicated. TikTok retention is unverified.`,
    ],
    checks: [
      { name: "Original media kept at original offsets", ok: true, detail: "original media copied from the input Blob" },
      {
        name: "Intentional audio tail",
        ok: false,
        warn: true,
        detail: `adds ~${((tailFrames * 1024) / rate).toFixed(3)}s; inspect sync and looping locally`,
      },
    ],
  };
}
