(() => {
  // === 1. PATCH MODULU ===
  const CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "stbl", "edts", "dinf", "udta", "mvex"]);

  const CATALOG = [
    { id: "faststart", title: "Fast start", summary: "Index before the media data (ftyp, moov, mdat). Always on." },
    { id: "strip-free", title: "Strip padding boxes", summary: "Drop top-level free/skip boxes. Cosmetic." },
    { id: "zero-times", title: "Zero timestamps", summary: "Blank the creation and modification times in every track header." },
    { id: "mvhd-unknown-duration", title: "Unknown movie duration", summary: "Movie header to version 1 with duration all-ones." },
    { id: "video-elst-plus-one", title: "Video edit list +1", summary: "Lengthen the video edit list by one tick." },
    { id: "decoy-audio", title: "Decoy audio track", summary: "Hidden copy of the audio track." },
    { id: "decoy-video", title: "Decoy video track", summary: "Experimental decoy video track." },
    { id: "clean-metadata", title: "Clean metadata", summary: "Replace tags with encoder tag." },
    { id: "trailing-pad", title: "Trailing padding", summary: "Padding after media data starting with VOID." },
  ];

  const ALL_PATCHES = CATALOG.map((p) => p.id);
  const REFERENCE = ALL_PATCHES.filter((id) => id !== "decoy-video");

  const DEFAULT_PATCH = {
    enabled: REFERENCE,
    inflate: 10,
    dummySize: null,
    encoderTag: "Lavf59.27.100",
    trailingBytes: 184_100,
  };

  const DUMMY_SIZE_BY_CODEC = { avc1: 8, avc3: 8, hvc1: 16, hev1: 16, vp09: 4, av01: 4, mp4v: 8 };
  const MAX_MOOV_BYTES = 512 * 1024 * 1024;

  class OqmError extends Error {}

  class Box {
    constructor(type, opts = {}) {
      this.type = type;
      this.payload = opts.payload ?? new Uint8Array(0);
      this.children = opts.children ?? null;
    }
    body() {
      if (this.children === null) return this.payload;
      return concat(this.children.map((c) => c.serialize()));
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
      const next = (this.children ?? []).find((c) => c.type === type);
      return next ? next.find(...rest) : null;
    }
    findAll(type) {
      return (this.children ?? []).filter((c) => c.type === type);
    }
    walk() {
      const out = [this];
      for (const c of this.children ?? []) out.push(...c.walk());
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
    const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  }
  function view(data) {
    return new DataView(data.buffer, data.byteOffset, data.byteLength);
  }
  const u32 = (b, at) => view(b).getUint32(at);
  const u64 = (b, at) => Number(view(b).getBigUint64(at));

  function parseBoxes(data, start = 0, end = data.length) {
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
          if (next < 0 || next > 0xffffffff) throw new OqmError("Offsets past 4 GB.");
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
  function buildDecoy(source, inflate, dummySize, mdatPayloadLength, mdatPayloadOffset, handler) {
    const clone = source.copy();
    clone.children = (clone.children ?? []).filter((c) => c.type !== "tref");
    const stbl = clone.find("mdia", "minf", "stbl");
    const stsz = stbl?.find("stsz"), stts = stbl?.find("stts"), stsc = stbl?.find("stsc");
    const co = stbl?.find("stco") ?? stbl?.find("co64");
    if (!stbl || !stsz || !stts || !stsc || !co) throw new OqmError("Missing sample tables.");
    const uniform = u32(stsz.payload, 4);
    const count = u32(stsz.payload, 8);
    let extra = count * Math.max(inflate - 1, 0);
    const wide = co.type === "co64";
    const chunks = u32(co.payload, 4);
    if (chunks === 0) throw new OqmError("Track has no data.");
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
  async function readTopLevel(file) {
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

  async function patchVideo(file, opts = DEFAULT_PATCH) {
    const on = new Set(opts.enabled);
    const top = await readTopLevel(file);
    if (top.length === 0 || !top.some((b) => b.type === "ftyp")) throw new OqmError("Not an MP4/MOV file.");
    if (top.some((b) => b.type === "moof")) throw new OqmError("Fragmented MP4 not supported.");
    const ftypInfo = top.find((b) => b.type === "ftyp");
    const moovInfo = top.find((b) => b.type === "moov");
    const mdats = top.filter((b) => b.type === "mdat");
    if (!moovInfo) throw new OqmError("Missing moov box.");
    if (mdats.length !== 1) throw new OqmError("Expected single mdat box.");
    if (moovInfo.size > MAX_MOOV_BYTES) throw new OqmError("moov box too large.");
    const mdat = mdats[0];

    const ftyp = new Uint8Array(await file.slice(ftypInfo.start, ftypInfo.start + ftypInfo.size).arrayBuffer());
    const moovBytes = new Uint8Array(await file.slice(moovInfo.start, moovInfo.start + moovInfo.size).arrayBuffer());
    const original = parseBoxes(moovBytes)[0];
    if (!original || original.type !== "moov") throw new OqmError("Invalid moov.");
    const moov = original.copy();

    const oldPayloadOffset = mdat.start + mdat.header;
    const mdatLength = mdat.size - mdat.header;
    const applied = [], skipped = [], notes = [];
    const mark = (id, ok = true, why = "") => {
      if (on.has(id)) (ok ? applied : skipped).push(ok ? id : `${id} (${why})`);
    };

    const traks = moov.findAll("trak");
    const video = traks.find((t) => handlerType(t) === "vide");
    const audio = traks.find((t) => handlerType(t) === "soun");
    if (!video) throw new OqmError("No video track found.");
    const mvhd = moov.find("mvhd");
    if (!mvhd) throw new OqmError("Missing mvhd.");

    if (on.has("zero-times")) {
      for (const trak of traks) {
        zeroTimes(trak.find("tkhd"));
        zeroTimes(trak.find("mdia", "mdhd"));
      }
      mark("zero-times");
    }
    if (on.has("video-elst-plus-one")) mark("video-elst-plus-one", videoElstPlusOne(video, mvhd), "no usable edit list");

    const dummySize = opts.dummySize || DUMMY_SIZE_BY_CODEC[sampleEntryType(video)] || 8;
    const decoyIds = [];
    const addDecoy = (source, handler, label, insertAfter) => {
      const { clone, real, dummy } = buildDecoy(source, opts.inflate, dummySize, mdatLength, oldPayloadOffset, handler);
      const newId = Math.max(...moov.findAll("trak").map(trackId)) + 1;
      setTrackId(clone, newId);
      moov.children.splice(moov.children.indexOf(insertAfter) + 1, 0, clone);
      setNextTrackId(mvhd, newId + 1);
      decoyIds.push(newId);
      notes.push(`${label}: ${real + dummy} samples`);
    };

    if (on.has("decoy-audio")) {
      if (!audio) mark("decoy-audio", false, "no audio track");
      else { addDecoy(audio, "SoundHandler", "decoy-audio", audio); mark("decoy-audio"); }
    }
    if (on.has("decoy-video")) {
      const all = moov.findAll("trak");
      addDecoy(video, "VideoHandler", "decoy-video", all[all.length - 1]);
      mark("decoy-video");
    }
    if (on.has("mvhd-unknown-duration")) { mvhdUnknownDuration(mvhd); mark("mvhd-unknown-duration"); }
    if (on.has("clean-metadata")) {
      moov.children = moov.children.filter((c) => c.type !== "udta");
      moov.children.push(minimalUdta(opts.encoderTag));
      mark("clean-metadata");
    }

    const padding = on.has("strip-free") ? [] : top.filter((b) => b.type === "free" || b.type === "skip");
    const paddingLength = padding.reduce((s, b) => s + b.size, 0);
    const moovLength = moov.serialize().length;
    const mdatHeaderSize = mdatLength + 8 > 0xffffffff ? 16 : 8;
    const delta = ftyp.length + moovLength + paddingLength + mdatHeaderSize - oldPayloadOffset;
    if (delta) shiftChunkOffsets(moov, delta);
    const newMoov = moov.serialize();
    applied.unshift("faststart");

    const mdatHeader = new Uint8Array(mdatHeaderSize);
    const hv = view(mdatHeader);
    mdatHeader.set(ascii("mdat"), 4);
    if (mdatHeaderSize === 16) { hv.setUint32(0, 1); hv.setBigUint64(8, BigInt(mdatLength + 16)); }
    else hv.setUint32(0, mdatLength + 8);

    const pad = on.has("trailing-pad") ? trailingPad(opts.trailingBytes) : new Uint8Array(0);
    mark("trailing-pad");
    mark("strip-free");

    const parts = [ftyp, newMoov, ...padding.map((b) => file.slice(b.start, b.start + b.size)), mdatHeader, file.slice(oldPayloadOffset, oldPayloadOffset + mdatLength)];
    if (pad.length) parts.push(pad);
    const blob = new Blob(parts, { type: "video/mp4" });
    return { blob, applied, skipped, notes, checks: [] };
  }

  // === 2. SILENT TAIL MODULU ===
  const ST_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
  const ST_SILENT_FRAME = Uint8Array.of(33, 16, 4, 96, 140, 28);
  const ST_CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "stbl", "edts", "dinf"]);

  const stRequireThat = (ok, detail) => {
    if (!ok) throw new OqmError(`Silent-tail: ${detail}. Use a clean MP4 with one AAC-LC stereo audio track.`);
  };
  const stRead = (b, at, width = 4) => {
    stRequireThat(at >= 0 && at + width <= b.length, "truncated header");
    const value = width === 8 ? Number(view(b).getBigUint64(at)) : view(b).getUint32(at);
    stRequireThat(Number.isSafeInteger(value), "unsupported large integer");
    return value;
  };
  const stWrite = (b, at, value, width = 4) => {
    stRequireThat(Number.isSafeInteger(value) && value >= 0 && (width === 8 || value < 0xffffffff), "header value overflow");
    if (width === 8) view(b).setBigUint64(at, BigInt(value));
    else view(b).setUint32(at, value);
  };
  const stWords = (...values) => {
    const b = new Uint8Array(values.length * 4);
    values.forEach((v, i) => stWrite(b, i * 4, v));
    return b;
  };
  const stChild = (box, ...path) => {
    const b = box.find(...path);
    stRequireThat(b, `missing ${path.join("/")}`);
    return b;
  };
  function stParseBoxes(data, depth = 0) {
    stRequireThat(depth < 16, "movie index nesting too deep");
    const boxes = [];
    for (let at = 0; at < data.length;) {
      stRequireThat(at + 8 <= data.length, "truncated child box");
      const size = stRead(data, at);
      const type = String.fromCharCode(...data.slice(at + 4, at + 8));
      stRequireThat(size >= 8 && at + size <= data.length, "unsupported or truncated child box");
      const payload = data.slice(at + 8, at + size);
      boxes.push(new Box(type, ST_CONTAINERS.has(type) ? { children: stParseBoxes(payload, depth + 1) } : { payload }));
      at += size;
    }
    return boxes;
  }
  const stCloneBox = (box) => new Box(box.type, box.children ? { children: box.children.map(stCloneBox) } : { payload: box.payload.slice() });
  const stTableCount = (box, stride) => {
    const b = box.payload, n = stRead(b, 4);
    stRequireThat(stRead(b, 0) === 0 && b.length === 8 + n * stride && n <= 5_000_000, `invalid ${box.type} table`);
    return n;
  };
  function stFields(box) {
    const b = box.payload;
    stRequireThat(b[0] === 0 || b[0] === 1, "unsupported header version");
    const width = b[0] === 1 ? 8 : 4;
    const offset = box.type === "tkhd" ? (width === 8 ? 28 : 20) : (width === 8 ? 24 : 16);
    return { offset, width, duration: stRead(b, offset, width), scale: box.type === "tkhd" ? 0 : stRead(b, offset - 4) };
  }
  function stDescriptor(data, start) {
    stRequireThat(start < data.length, "missing AAC descriptor");
    let pos = start + 1, length = 0;
    for (let i = 0; i < 4; i++) {
      stRequireThat(pos < data.length, "truncated AAC descriptor");
      const value = data[pos++];
      length = length * 128 + (value & 127);
      if (!(value & 128)) {
        stRequireThat(pos + length <= data.length, "invalid AAC descriptor length");
        return { tag: data[start], start: pos, end: pos + length };
      }
    }
    throw new OqmError("Silent-tail: invalid AAC descriptor.");
  }
  const stPackDescriptor = (tag, b) => concat([
    Uint8Array.of(tag, 128 | (b.length >> 21), 128 | ((b.length >> 14) & 127), 128 | ((b.length >> 7) & 127), b.length & 127),
    b,
  ]);
  function stAudioDescription(stsd) {
    const data = stsd.payload;
    stRequireThat(data.length >= 44 && stRead(data, 0) === 0 && stRead(data, 4) === 1, "unsupported audio sample descriptions");
    const sample = data.slice(8);
    stRequireThat(
      String.fromCharCode(...sample.slice(4, 8)) === "mp4a" &&
      stRead(sample, 0) === sample.length &&
      sample[16] === 0 && sample[17] === 0 && sample[24] === 0 && sample[25] === 2,
      "audio must be unencrypted AAC stereo"
    );
    const entries = stParseBoxes(sample.slice(36));
    const esds = entries.find((b) => b.type === "esds");
    stRequireThat(esds && !entries.some((b) => b.type === "sinf" || b.type === "wave"), "unsupported AAC description");
    const e = esds.payload;
    stRequireThat(stRead(e, 0) === 0, "unsupported esds flags");
    const decoder = stDescriptor(e, 4);
    stRequireThat(decoder.tag === 3 && decoder.end - decoder.start >= 3 && e[decoder.start + 2] === 0, "unsupported ES descriptor");
    let rateIndex = -1;
    const rebuilt = [];
    for (let pos = decoder.start + 3; pos < decoder.end;) {
      const item = stDescriptor(e.subarray(0, decoder.end), pos);
      if (item.tag !== 4) rebuilt.push(e.slice(pos, item.end));
      else {
        stRequireThat(item.end - item.start >= 13 && e[item.start] === 64, "audio must be AAC");
        const nested = [];
        for (let at = item.start + 13; at < item.end;) {
          const sub = stDescriptor(e.subarray(0, item.end), at);
          if (sub.tag !== 5) nested.push(e.slice(at, sub.end));
          else {
            const config = e.slice(sub.start, sub.end);
            stRequireThat(rateIndex < 0 && config.length >= 2 && (config[0] >> 3) === 2 && (config[1] & 127) === 16, "audio must be AAC-LC stereo");
            rateIndex = ((config[0] & 7) << 1) | (config[1] >> 7);
            const bits = Array.from(config.slice(2), (b) => b.toString(2).padStart(8, "0")).join("");
            stRequireThat(rateIndex < ST_RATES.length && (!bits.includes("1") || /^01010110111001010*$/.test(bits)), "unsupported AAC configuration");
            const rate = rateIndex.toString(2).padStart(4, "0");
            let replacement = "00010" + rate + "0000000000001" + rate + "00000001000000000000000010000";
            replacement = replacement.padEnd(Math.ceil(replacement.length / 8) * 8, "0") + "00000000";
            nested.push(stPackDescriptor(5, Uint8Array.from(replacement.match(/.{8}/g), (b) => parseInt(b, 2))));
          }
          at = sub.end;
        }
        rebuilt.push(stPackDescriptor(4, concat([e.slice(item.start, item.start + 13), ...nested])));
      }
      pos = item.end;
    }
    stRequireThat(rateIndex >= 0, "missing AAC configuration");
    esds.payload = concat([e.slice(0, 4), stPackDescriptor(3, concat([e.slice(decoder.start, decoder.start + 3), ...rebuilt])), e.slice(decoder.end)]);
    const replacement = new Box("mp4a", { payload: concat([sample.slice(8, 36), ...entries.map((b) => b.serialize())]) }).serialize();
    return { sampleRate: ST_RATES[rateIndex], payload: concat([stWords(0, 2), sample, replacement]) };
  }

  async function patchSilentTail(file) {
    const top = await readTopLevel(file), moovs = top.filter((b) => b.type === "moov"), mdats = top.filter((b) => b.type === "mdat");
    stRequireThat(
      top.length > 0 && top.length < 10000 && top[top.length - 1].start + top[top.length - 1].size === file.size &&
      !top.some((b) => ["moof", "sidx", "mfra", "ssix"].includes(b.type)),
      "unsupported file layout or already patched file"
    );
    stRequireThat(moovs.length === 1 && mdats.length > 0 && moovs[0].header === 8 && moovs[0].size <= 32 * 1024 * 1024, "unsupported movie index");
    const info = moovs[0], raw = new Uint8Array(await file.slice(info.start, info.start + info.size).arrayBuffer());
    const root = stParseBoxes(raw)[0], tracks = root.findAll("trak");
    const kind = (t) => String.fromCharCode(...stChild(t, "mdia", "hdlr").payload.slice(8, 12));
    const audioTracks = tracks.filter((t) => kind(t) === "soun");
    stRequireThat(audioTracks.length === 1 && tracks.filter((t) => kind(t) === "vide").length === 1, "requires one video and one audio track");
    const audio = audioTracks[0], media = stChild(audio, "mdia"), minf = stChild(media, "minf"), stbl = stChild(minf, "stbl");
    const dref = stChild(minf, "dinf", "dref").payload, refs = stParseBoxes(dref.slice(8));
    stRequireThat(stRead(dref, 0) === 0 && stRead(dref, 4) === refs.length && refs.length && refs.every((r) => r.type === "url " && stRead(r.payload, 0) === 1), "external media references unsupported");
    const allowed = new Set(["stsd", "stsz", "stsc", "stts", "stco", "co64", "sbgp", "sgpd", "subs", "free", "skip", "ctts", "stss", "stps", "sdtp", "stdp"]);
    stRequireThat(stbl.children.every((c) => allowed.has(c.type)), "unsupported audio sample table");
    const stsd = stChild(stbl, "stsd"), description = stAudioDescription(stsd);
    const stsz = stChild(stbl, "stsz"), sizes = stsz.payload, uniform = stRead(sizes, 4), samples = stRead(sizes, 8);
    stRequireThat(stRead(sizes, 0) === 0 && samples > 0 && samples <= 5_000_000 && sizes.length === 12 + (uniform ? 0 : samples * 4), "invalid sample sizes");
    const sizeAt = (i) => uniform || stRead(sizes, 12 + 4 * i);
    const stsc = stChild(stbl, "stsc"), runs = stTableCount(stsc, 12);
    stRequireThat(!(stbl.find("stco") && stbl.find("co64")), "duplicate chunk tables");
    const offsets = stbl.find("stco") ?? stChild(stbl, "co64"), oldWidth = offsets.type === "co64" ? 8 : 4, chunks = stTableCount(offsets, oldWidth);
    const firstChunk = (i) => stRead(stsc.payload, 8 + 12 * i);
    stRequireThat(runs > 0 && chunks > 0 && firstChunk(0) === 1, "invalid audio chunks");
    for (let i = 0; i < runs; i++) {
      stRequireThat(
        firstChunk(i) <= chunks && (i === 0 || firstChunk(i) > firstChunk(i - 1)) &&
        stRead(stsc.payload, 12 + 12 * i) > 0 && stRead(stsc.payload, 16 + 12 * i) === 1,
        "invalid audio chunk mapping"
      );
    }
    let run = 0, sampled = 0;
    for (let i = 0; i < chunks; i++) {
      if (run + 1 < runs && firstChunk(run + 1) === i + 1) run++;
      const n = stRead(stsc.payload, 12 + 12 * run);
      stRequireThat(sampled + n <= samples, "invalid sample count");
      let bytes = 0;
      for (let j = 0; j < n; j++) {
        const size = sizeAt(sampled++);
        stRequireThat(size > 0, "empty audio sample");
        bytes += size;
      }
      const at = stRead(offsets.payload, 8 + i * oldWidth, oldWidth);
      stRequireThat(mdats.some((m) => at >= m.start + m.header && at + bytes <= m.start + m.size), "audio chunk outside media data");
    }
    stRequireThat(sampled === samples, "incomplete audio mapping");
    const stts = stChild(stbl, "stts"), timings = stTableCount(stts, 8), timing = [];
    let audioDuration = 0, timed = 0;
    for (let i = 0; i < timings; i++) {
      const count = stRead(stts.payload, 8 + 8 * i), delta = stRead(stts.payload, 12 + 8 * i);
      stRequireThat(count > 0 && delta > 0, "invalid audio timing");
      timing.push([count, delta]);
      timed += count;
      audioDuration += count * delta;
    }
    stRequireThat(timed === samples, "audio timing/sample mismatch");
    const mdhd = stChild(media, "mdhd"), mvhd = stChild(root, "mvhd"), tkhd = stChild(audio, "tkhd");
    const ah = stFields(mdhd), mh = stFields(mvhd), th = stFields(tkhd), rate = description.sampleRate;
    stRequireThat(
      ah.scale > 0 && mh.scale > 0 && ah.duration > 0 &&
      Math.abs(ah.duration - audioDuration) <= Math.ceil(2048 * ah.scale / rate) &&
      (tkhd.payload[3] & 1) && th.duration > 0,
      "inconsistent audio duration"
    );
    const tailFrames = Math.max(10, Math.ceil(0.35 * rate / 1024));
    for (const item of stbl.children) {
      const p = item.payload;
      if (item.type === "sbgp") {
        stRequireThat(p[0] === 0 || p[0] === 1, "unsupported audio groups");
        const header = p[0] === 1 ? 12 : 8, groups = stRead(p, header);
        stRequireThat(p.length === header + 4 + groups * 8, "invalid audio groups");
        let covered = 0;
        for (let i = 0; i < groups; i++) covered += stRead(p, header + 4 + i * 8);
        stRequireThat(covered <= samples, "invalid grouped sample count");
        const extra = samples - covered + tailFrames;
        if (groups && stRead(p, p.length - 4) === 0) stWrite(p, p.length - 8, stRead(p, p.length - 8) + extra);
        else item.payload = concat([p.slice(0, header), stWords(groups + 1), p.slice(header + 4), stWords(extra, 0)]);
      } else if (item.type === "ctts") {
        const n = stTableCount(item, 8);
        let covered = 0;
        for (let i = 0; i < n; i++) {
          covered += stRead(p, 8 + i * 8);
          stRequireThat(stRead(p, 12 + i * 8) === 0, "unsupported audio composition offsets");
        }
        stRequireThat(covered === samples, "incomplete composition table");
        item.payload = concat([stWords(0, n + 1), p.slice(8), stWords(tailFrames, 0)]);
      } else if (item.type === "stss" || item.type === "stps") {
        const n = stTableCount(item, 4);
        let previous = 0;
        for (let i = 0; i < n; i++) {
          const value = stRead(p, 8 + i * 4);
          stRequireThat(value > previous && value <= samples, "invalid audio sync table");
          previous = value;
        }
        item.payload = concat([stWords(0, n + tailFrames), p.slice(8), stWords(...Array.from({ length: tailFrames }, (_, i) => samples + i + 1))]);
      } else if (item.type === "sdtp" || item.type === "stdp") {
        const stride = item.type === "sdtp" ? 1 : 2;
        stRequireThat(p.length === 4 + stride * samples, "invalid dependency table");
        item.payload = concat([p, new Uint8Array(stride * tailFrames)]);
      }
    }
    const audioTail = Math.floor(tailFrames * 1024 * ah.scale / rate);
    const movieTail = Math.round(audioTail * mh.scale / ah.scale);
    stRequireThat(movieTail > 0, "invalid silent tail duration");
    let editExtra = movieTail;
    const edts = audio.find("edts");
    if (edts) {
      const elst = stChild(edts, "elst"), p = elst.payload, width = p[0] === 1 ? 8 : 4, count = stRead(p, 4), stride = 2 * width + 4;
      stRequireThat((p[0] === 0 || p[0] === 1) && (count === 1 || count === 2) && p.length === 8 + count * stride, "unsupported audio edit list");
      const at = 8 + (count - 1) * stride, segment = stRead(p, at, width), mediaTime = stRead(p, at + width, width);
      stRequireThat(stRead(p, at + 2 * width) === 65536 && Math.abs(th.duration - segment - (count === 2 ? stRead(p, 8, width) : 0)) <= 1, "inconsistent audio edit list");
      if (count === 2) stRequireThat(p.slice(8 + width, 8 + 2 * width).every((b) => b === 255) && stRead(p, 8 + 2 * width) === 65536, "unsupported empty edit");
      const difference = (audioDuration - mediaTime) * mh.scale - segment * ah.scale;
      stRequireThat(Math.abs(difference) <= Math.ceil(2048 * ah.scale / rate) * mh.scale, "unsupported priming trim");
      editExtra += Math.max(0, Math.ceil(difference / ah.scale));
      stWrite(p, at, segment + editExtra, width);
    } else {
      stRequireThat(Math.abs(th.duration - Math.round(audioDuration * mh.scale / ah.scale)) <= 1, "inconsistent untrimmed audio");
    }
    stWrite(tkhd.payload, th.offset, th.duration + editExtra, th.width);
    stWrite(mdhd.payload, ah.offset, ah.duration + audioTail, ah.width);
    for (let i = 0; i < tailFrames; i++) {
      const delta = Math.floor((i + 1) * 1024 * ah.scale / rate) - Math.floor(i * 1024 * ah.scale / rate);
      stRequireThat(delta > 0 && delta <= 0xffffffff, "invalid tail timing");
      if (timing[timing.length - 1][1] === delta) timing[timing.length - 1][0]++;
      else timing.push([1, delta]);
    }
    stts.payload = concat([stWords(0, timing.length), ...timing.map((t) => stWords(...t))]);
    const newSizes = new Uint8Array(12 + 4 * (samples + tailFrames));
    stWrite(newSizes, 8, samples + tailFrames);
    for (let i = 0; i < samples + tailFrames; i++) stWrite(newSizes, 12 + 4 * i, i < samples ? sizeAt(i) : ST_SILENT_FRAME.length);
    stsz.payload = newSizes;
    const tailExtra = tailFrames - 8, first = file.size + 8, second = first + tailExtra * ST_SILENT_FRAME.length, width = oldWidth === 8 || second > 0xffffffff ? 8 : 4;
    const newOffsets = new Uint8Array(8 + (chunks + 2) * width);
    stWrite(newOffsets, 4, chunks + 2);
    for (let i = 0; i < chunks + 2; i++) stWrite(newOffsets, 8 + i * width, i < chunks ? stRead(offsets.payload, 8 + i * oldWidth, oldWidth) : i === chunks ? first : second, width);
    offsets.type = width === 8 ? "co64" : "stco";
    offsets.payload = newOffsets;
    const oldStsc = stsc.payload.slice(8);
    const rebuildStsc = (desc) => concat([stWords(0, runs + 2), oldStsc, stWords(chunks + 1, tailExtra, 1, chunks + 2, 8, desc)]);
    stsc.payload = rebuildStsc(1);
    const clone = stCloneBox(audio);
    stsc.payload = rebuildStsc(2);
    stsd.payload = description.payload;
    const idAt = (t) => stChild(t, "tkhd").payload[0] === 1 ? 20 : 12;
    const ids = tracks.map((t) => stRead(stChild(t, "tkhd").payload, idAt(t)));
    stRequireThat(ids.every(Boolean) && new Set(ids).size === ids.length, "duplicate track identifiers");
    const nextId = Math.max(...ids) + 1;
    stWrite(stChild(clone, "tkhd").payload, idAt(clone), nextId);
    const nextOffset = mvhd.payload[0] === 1 ? 108 : 96, oldNext = stRead(mvhd.payload, nextOffset);
    stWrite(mvhd.payload, nextOffset, Math.max(nextId + 1, oldNext === 0xffffffff ? 0 : oldNext));
    if (mh.duration > 0 && !(mh.width === 4 && mh.duration === 0xffffffff)) {
      let longest = mh.duration;
      for (const t of tracks) {
        const f = stFields(stChild(t, "tkhd"));
        if (f.duration > 0 && !(f.width === 4 && f.duration === 0xffffffff)) longest = Math.max(longest, f.duration);
      }
      stWrite(mvhd.payload, mh.offset, longest, mh.width);
    }
    root.children.splice(root.children.indexOf(audio) + 1, 0, clone);
    const parts = [];
    for (const box of top) {
      if (box === info) {
        parts.push(stWords(box.size), new TextEncoder().encode("free"), file.slice(box.start + 8, box.start + box.size));
      } else {
        const h = new Uint8Array(await file.slice(box.start, box.start + 4).arrayBuffer());
        if (stRead(h, 0) === 0) {
          stRequireThat(box.size < 0xffffffff, "oversized zero-length box");
          parts.push(stWords(box.size), file.slice(box.start + 4, box.start + box.size));
        } else {
          parts.push(file.slice(box.start, box.start + box.size));
        }
      }
    }
    const silence = new Uint8Array(ST_SILENT_FRAME.length * tailFrames);
    for (let i = 0; i < tailFrames; i++) silence.set(ST_SILENT_FRAME, i * ST_SILENT_FRAME.length);
    parts.push(new Box("mdat", { payload: silence }).serialize(), root.serialize());
    return {
      blob: new Blob(parts, { type: "video/mp4" }),
      applied: ["silent-tail-v1"],
      skipped: [],
      notes: [`Experimental: ${tailFrames} silent AAC packets appended (~${(tailFrames * 1024 / rate).toFixed(3)}s); audio duplicated.`],
      checks: [
        { name: "Original media kept at original offsets", ok: true, detail: "original media copied from the input Blob" },
        { name: "Intentional audio tail", ok: false, warn: true, detail: `adds ~${(tailFrames * 1024 / rate).toFixed(3)}s; inspect sync and looping locally` },
      ],
    };
  }

  async function silentTail(file) {
    try {
      return await patchSilentTail(file);
    } catch (error) {
      if (error instanceof OqmError) throw error;
      throw new OqmError("Silent-tail: unsupported or malformed MP4. Use a clean AAC-LC stereo export.");
    }
  }

  // === 3. PIPELINE MODULU ===
  async function runPipeline(file, options = {}) {
    const method = options.method ?? "silent-tail";
    if (method === "silent-tail") {
      return await silentTail(file);
    }
    const patchOpts = { ...DEFAULT_PATCH, ...(options.patch ?? {}) };
    return await patchVideo(file, patchOpts);
  }

  window.OQM = {
    CATALOG,
    DEFAULT_PATCH,
    OqmError,
    readTopLevel,
    patchVideo,
    silentTail,
    runPipeline,
  };
})();
