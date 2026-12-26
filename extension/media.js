import { KIND_LABEL } from "./format.js";

const SHEET = { width: 1536, maxHeight: 1536, gap: 12, labelHeight: 24 };
const SCENES = 9;

export function sampleTimes(duration, count) {
  if (!Number.isFinite(duration) || duration <= 0) return [0];
  return Array.from({ length: count }, (_, i) => duration * (i / count));
}

export function sampleFrameIndexes(frameCount, count) {
  const n = Math.min(frameCount, count);
  if (n <= 0) return [];
  if (n === 1) return [0];
  return Array.from({ length: n }, (_, i) => Math.round(i * (frameCount - 1) / (n - 1)));
}

function sliceHeight(width, height) {
  if (!(width >= 1 && height >= 1 && Number.isFinite(width) && Number.isFinite(height))) {
    throw new RangeError("Invalid image dimensions");
  }
  if (height <= width * 2.5) return height;
  // Balance the cuts so the last label doesn't end up on a sliver.
  const count = Math.ceil(height / Math.floor(width * 1.3));
  return Math.ceil(height / count);
}

export function sliceTall(width, height) {
  const step = sliceHeight(width, height);
  const slices = [];
  for (let y = 0; y < height; y += step) slices.push({ y, height: Math.min(step, height - y) });
  return slices;
}

export function fitCell(width, height, kind, frameCount = 1) {
  const scenes = frameCount > 1;
  const dccon = kind === "dccon";
  const columns = scenes ? Math.min(3, Math.ceil(Math.sqrt(frameCount))) : 1;
  const rows = scenes ? Math.ceil(frameCount / columns) : 1;
  if (!scenes) height = sliceHeight(width, height);
  const maxWidth = scenes ? (dccon ? 160 : 320) : (dccon ? 200 : 760);
  const maxHeight = !scenes && !dccon ? 1000 : maxWidth;
  const scale = Math.min(1, maxWidth / width, maxHeight / height);
  const tileWidth = Math.max(1, Math.round(width * scale));
  const tileHeight = Math.max(1, Math.round(height * scale));
  return { width: columns * tileWidth, height: rows * tileHeight, columns, rows, tileWidth, tileHeight };
}

export class SheetPacker {
  constructor({ width, maxHeight, gap, labelHeight } = SHEET) {
    this.width = width;
    this.maxHeight = maxHeight;
    this.gap = gap;
    this.labelHeight = labelHeight;
    this.sheet = this.x = this.y = this.rowHeight = 0;
  }

  add({ width, height }) {
    const fullHeight = this.labelHeight + height;
    if (!(width > 0 && width <= this.width && height > 0 && fullHeight <= this.maxHeight)) {
      throw new RangeError("Cell does not fit on a sheet");
    }
    if (this.x + width > this.width) {
      this.x = 0;
      this.y += this.rowHeight + this.gap;
      this.rowHeight = 0;
    }
    if (this.y + fullHeight > this.maxHeight) {
      this.sheet++;
      this.x = this.y = this.rowHeight = 0;
    }
    const position = { sheet: this.sheet, x: this.x, y: this.y };
    this.x += width + this.gap;
    this.rowHeight = Math.max(this.rowHeight, fullHeight);
    return position;
  }
}

function abortable(promise, signal, dispose) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    // Some native decoders can finish after cancellation but cannot be stopped.
    Promise.resolve(promise).then(value => {
      if (signal.aborted) dispose?.(value);
      else resolve(value);
    }, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

async function download(url, { signal }) {
  const response = await fetch(url, { credentials: "include", signal });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.blob();
}

async function prefetch(url, fetchBlob, parent) {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(new Error("Fetch timed out after 30s")), 30_000);
  const signal = AbortSignal.any([parent, timeout.signal]);
  try {
    if (!url) throw new Error("Missing media URL");
    return { blob: await abortable(fetchBlob(url, { signal }), signal) };
  } catch (error) {
    // Observe rejections now, including downloads the consumer never reaches.
    return { error };
  } finally {
    clearTimeout(timer);
  }
}

async function sniff(blob) {
  const bytes = new Uint8Array(await blob.slice(0, 1024).arrayBuffer());
  const header = String.fromCharCode(...bytes);
  if (header.startsWith("GIF8")) return "image/gif";
  if (header.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (header.startsWith("RIFF") && header.startsWith("WEBP", 8)) return "image/webp";
  if (header.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (header.startsWith("\x1a\x45\xdf\xa3")) return "video/webm";
  if (header.startsWith("ftyp", 4)) {
    const brand = header.slice(8, 12);
    if (["avif", "avis"].includes(brand)) return "image/avif";
    if (!["heic", "heix", "mif1", "msf1"].includes(brand)) return "video/mp4";
  }
  if (/<svg[\s>]/i.test(header)) return "image/svg+xml";
  return blob.type;
}

function checkSize(width, height) {
  if (!width || !height) throw new Error("No drawable frame");
  if (width <= 2 || height <= 2) throw new Error("tracking pixel");
}

async function stillImage(blob, signal) {
  let bitmap;
  try {
    bitmap = await abortable(createImageBitmap(blob), signal, image => image.close());
  } catch {
    signal.throwIfAborted();
    const source = new Image();
    const url = URL.createObjectURL(blob);
    const close = () => {
      source.removeAttribute("src");
      URL.revokeObjectURL(url);
    };
    try {
      source.src = url;
      await abortable(source.decode(), signal);
      return { source, width: source.naturalWidth, height: source.naturalHeight, close };
    } catch (error) {
      close();
      throw error;
    }
  }
  return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() };
}

function release(canvas) {
  canvas.width = canvas.height = 0;
}

// Stage just the scaled tiles: a later decode failure must not leave a partial grid.
function sceneGrid(width, height, kind, count) {
  checkSize(width, height);
  const cell = fitCell(width, height, kind, count);
  const { columns, tileWidth, tileHeight } = cell;
  const source = new OffscreenCanvas(cell.width, cell.height);
  const ctx = source.getContext("2d");
  const size = Math.min(16, tileWidth, tileHeight);
  ctx.font = `bold ${Math.ceil(size * 0.75)}px sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  return {
    source, cell, count,
    draw(frame, i) {
      const x = (i % columns) * tileWidth;
      const y = Math.floor(i / columns) * tileHeight;
      ctx.drawImage(frame, x, y, tileWidth, tileHeight);
      ctx.fillStyle = "black";
      ctx.fillRect(x, y, size, size);
      ctx.fillStyle = "white";
      ctx.fillText(String(i + 1), x + size / 2, y + size / 2, size);
    },
    close: () => release(source),
  };
}

async function animation(blob, kind, signal) {
  let decoder, grid;
  try {
    decoder = new ImageDecoder({ data: blob.stream(), type: blob.type, preferAnimation: true });
    // Streaming tracks can report a provisional frame count before EOF.
    await abortable(Promise.all([decoder.tracks.ready, decoder.completed]), signal);
    const count = decoder.tracks.selectedTrack.frameCount;
    if (count < 2) return null;
    const indexes = sampleFrameIndexes(count, SCENES);
    for (const [i, frameIndex] of indexes.entries()) {
      const { image } = await abortable(decoder.decode({ frameIndex }), signal, result => result.image.close());
      try {
        grid ??= sceneGrid(image.displayWidth, image.displayHeight, kind, indexes.length);
        grid.draw(image, i);
        grid.duration = (image.timestamp + (image.duration ?? 0)) / 1e6;
      } finally {
        image.close();
      }
    }
    return grid;
  } catch {
    grid?.close();
    signal.throwIfAborted();
    return null;
  } finally {
    decoder?.close();
  }
}

function waitForFrame(video, signal, start) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    const timer = setTimeout(() => finish(new Error("Video frame timed out after 10s")), 10_000);
    function finish(error) {
      clearTimeout(timer);
      listeners.abort();
      if (error) reject(error);
      else resolve();
    }
    function ready() {
      if (!video.seeking && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) finish();
    }
    signal.addEventListener("abort", () => finish(signal.reason), options);
    video.addEventListener("error", () => finish(new Error(video.error?.message || "Video decode failed")), options);
    for (const event of ["loadeddata", "canplay", "seeked"]) video.addEventListener(event, ready, options);
    try {
      start();
    } catch (error) {
      finish(error);
    }
  });
}

async function videoFrames(blob, kind, signal) {
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  const url = URL.createObjectURL(blob);
  let grid;
  try {
    await waitForFrame(video, signal, () => { video.src = url; });
    const times = sampleTimes(video.duration, SCENES);
    grid = sceneGrid(video.videoWidth, video.videoHeight, kind, times.length);
    grid.duration = video.duration;
    for (const [i, time] of times.entries()) {
      if (i > 0) await waitForFrame(video, signal, () => { video.currentTime = time; });
      grid.draw(video, i);
    }
    return grid;
  } catch (error) {
    grid?.close();
    throw error;
  } finally {
    video.removeAttribute("src");
    video.load();
    URL.revokeObjectURL(url);
  }
}

async function decode(blob, items, signal) {
  const type = await sniff(blob);
  signal.throwIfAborted();
  if (type !== blob.type) blob = blob.slice(0, blob.size, type);
  const { kind } = items[0];
  if (type === "video/mp4" || type === "video/webm" || items.some(item => item.kind === "video")) {
    return videoFrames(blob, kind, signal);
  }
  if (globalThis.ImageDecoder && ["image/gif", "image/webp", "image/png"].includes(type)) {
    const grid = await animation(blob, kind, signal);
    if (grid) return grid;
  }
  return stillImage(blob, signal);
}

export function labelFor(items) {
  const groups = new Map();
  for (const { id, kind } of items) {
    const name = KIND_LABEL[kind];
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(id);
  }
  return Array.from(groups, ([name, ids]) => `${name} ${ids.join(", ")}`).join(" · ");
}

class SheetWriter {
  packer = new SheetPacker();
  sheetCount = 0;
  used = 0;
  members = new Set();
  failures = new Map();

  constructor(signal, onSheet) {
    this.signal = signal;
    this.onSheet = onSheet;
  }

  fail(items, error) {
    for (const item of items) {
      if (!this.failures.has(item)) this.failures.set(item, error?.message || String(error));
    }
  }

  close() {
    if (this.canvas) release(this.canvas);
    this.canvas = null;
    this.used = 0;
    this.members.clear();
  }

  async flush() {
    if (!this.canvas) return;
    try {
      if (!this.members.size) return;
      const width = SHEET.width, height = this.used;
      if (height < SHEET.maxHeight) {
        const cropped = new OffscreenCanvas(width, height);
        cropped.getContext("2d").drawImage(this.canvas, 0, 0);
        release(this.canvas);
        this.canvas = cropped;
      }
      const blob = await abortable(this.canvas.convertToBlob({ type: "image/png" }), this.signal);
      const ids = Array.from(this.members, item => item.id);
      await abortable(this.onSheet?.({ blob, width, height, ids, index: this.sheetCount }), this.signal);
      this.sheetCount++;
    } catch (error) {
      this.signal.throwIfAborted();
      this.fail(this.members, error);
    } finally {
      this.close();
    }
  }

  async place(items, label, cell, source, sy, sh) {
    this.signal.throwIfAborted();
    const previous = this.packer.sheet;
    const { sheet, x, y } = this.packer.add(cell);
    if (sheet !== previous) await this.flush();
    this.signal.throwIfAborted();
    if (!this.canvas) {
      this.canvas = new OffscreenCanvas(SHEET.width, SHEET.maxHeight);
      const ctx = this.canvas.getContext("2d");
      ctx.fillStyle = "white";
      ctx.fillRect(0, 0, SHEET.width, SHEET.maxHeight);
      ctx.fillStyle = "black";
      ctx.font = "bold 16px sans-serif";
      ctx.textBaseline = "middle";
    }
    const ctx = this.canvas.getContext("2d");
    const top = y + SHEET.labelHeight;
    ctx.drawImage(source, 0, sy, source.naturalWidth ?? source.width, sh, x, top, cell.width, cell.height);
    ctx.fillText(label, x, y + SHEET.labelHeight / 2, cell.width);
    this.used = Math.max(this.used, top + cell.height);
    for (const item of items) this.members.add(item);
  }

  async draw(items, media) {
    const label = labelFor(items);
    const { source, width, height, cell, count, duration } = media;
    if (cell) {
      const seconds = Number.isFinite(duration) && duration > 0 ? `, ${duration.toFixed(1)}초` : "";
      await this.place(items, `${label} (장면 ${count}개${seconds})`, cell, source, 0, cell.height);
      return;
    }
    checkSize(width, height);
    const slices = sliceTall(width, height);
    for (const [i, slice] of slices.entries()) {
      const part = slices.length > 1 ? ` (${i + 1}/${slices.length})` : "";
      const size = fitCell(width, slice.height, items[0].kind);
      await this.place(items, label + part, size, source, slice.y, slice.height);
    }
  }
}

export async function buildSheets(items, { signal, onProgress, onSheet, fetchBlob = download } = {}) {
  const stop = new AbortController();
  const active = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  const writer = new SheetWriter(active, onSheet);
  try {
    active.throwIfAborted();
    const byUrl = new Map();
    for (const item of items) {
      if (!byUrl.has(item.url)) byUrl.set(item.url, []);
      byUrl.get(item.url).push(item);
    }
    const groups = [...byUrl.values()];
    const total = groups.length;
    const pending = [];
    let next = 0;
    function fillQueue() {
      while (pending.length < 3 && next < total) {
        pending.push(prefetch(groups[next++][0].url, fetchBlob, active));
      }
    }
    fillQueue();
    for (const [i, group] of groups.entries()) {
      const result = await pending.shift();
      active.throwIfAborted();
      fillQueue();
      try {
        if ("error" in result) throw result.error;
        const media = await decode(result.blob, group, active);
        try {
          await writer.draw(group, media);
        } finally {
          media.close();
        }
      } catch (error) {
        active.throwIfAborted();
        writer.fail(group, error);
      }
      if (onProgress) await abortable(onProgress({ done: i + 1, total }), active);
    }
    await writer.flush();
    active.throwIfAborted();
    const failed = Array.from(writer.failures, ([{ id, kind }, reason]) => ({ id, kind, reason }));
    return { failed, sheetCount: writer.sheetCount };
  } catch (error) {
    if (signal?.aborted) throw new DOMException("Sheet generation aborted", "AbortError");
    throw error;
  } finally {
    stop.abort();
    writer.close();
  }
}
