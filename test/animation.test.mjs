import test from "node:test";
import assert from "node:assert/strict";
import { inflateSync } from "node:zlib";
import { performance } from "node:perf_hooks";
import { inspectGif, detectAnimation, buildGifFrameSheet } from "../src/animation.js";
import { writeGif } from "./helpers/gif-writer.mjs";
import { loadImages } from "../src/index.js";
import { installFetch } from "./helpers/harness.mjs";

const PALETTE = Uint8Array.of(0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255);

function solid(width, height, index) { return new Uint8Array(width * height).fill(index); }

function readPng(bytes) {
  let offset = 8, width, height, type, palette, compressed = [];
  while (offset + 12 <= bytes.length) {
    const length = new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0);
    const name = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    if (name === "IHDR") { const v = new DataView(data.buffer, data.byteOffset, data.byteLength); width = v.getUint32(0); height = v.getUint32(4); type = data[9]; }
    if (name === "PLTE") palette = data;
    if (name === "IDAT") compressed.push(data);
    offset += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(compressed.map((part) => Buffer.from(part))));
  const bpp = type === 3 ? 1 : 3, stride = width * bpp;
  const pixels = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const value = raw[y * (stride + 1) + 1 + x];
      pixels[y * stride + x] = filter === 2 ? (value + (y ? pixels[(y - 1) * stride + x] : 0)) & 255 : value;
    }
  }
  const rgb = new Uint8Array(width * height * 3);
  if (type === 3) for (let i = 0; i < pixels.length; i++) rgb.set(palette.subarray(pixels[i] * 3, pixels[i] * 3 + 3), i * 3);
  else rgb.set(pixels);
  return { width, height, rgb };
}

function pixel(png, x, y) { return [...png.rgb.subarray((y * png.width + x) * 3, (y * png.width + x) * 3 + 3)]; }

function threeFrameGif(width = 20, height = 20) {
  return writeGif({ width, height, globalPalette: PALETTE, frames: [
    { width, height, indices: solid(width, height, 1), delayCs: 10 },
    { width, height, indices: solid(width, height, 2), delayCs: 20 },
    { width, height, indices: solid(width, height, 3), delayCs: 30 },
  ] });
}

test("animation: three full frames form a timed three-cell sheet", async () => {
  const gif = threeFrameGif();
  const info = inspectGif(gif);
  assert.equal(info.durationMs, 600);
  const sheet = await buildGifFrameSheet(gif, { maxFrames: 9 });
  assert.deepEqual(sheet.frames, [{ index: 0, timeMs: 0 }, { index: 1, timeMs: 100 }, { index: 2, timeMs: 300 }]);
  assert.equal(sheet.cols, 2);
  assert.equal(sheet.rows, 2);
  const png = readPng(sheet.png);
  // 20px frames are doubled to 40px cells; each row starts with a 14px label band.
  const centers = [[26, 40], [72, 40], [26, 100]].map(([x, y]) => pixel(png, x, y));
  assert.deepEqual(centers, [[255, 0, 0], [0, 255, 0], [0, 0, 255]]);
  assert.deepEqual(pixel(png, 6, 6), [0, 0, 0], "scene number sits in the band above the cell");
  assert.deepEqual(pixel(png, 6, 20), [255, 0, 0], "the label does not cover the frame");
});

test("animation: delta frames, transparency, disposal 2 and disposal 3 compose", async () => {
  const w = 20, h = 20;
  const delta = solid(8, 8, 1); delta[0] = 0;
  const gif = writeGif({ width: w, height: h, globalPalette: PALETTE, frames: [
    { width: w, height: h, indices: solid(w, h, 3), delayCs: 10 },
    { x: 2, y: 2, width: 8, height: 8, indices: delta, delayCs: 10, transparentIndex: 0 },
    { x: 10, y: 2, width: 8, height: 8, indices: solid(8, 8, 2), delayCs: 10, disposal: 2 },
    { x: 2, y: 10, width: 8, height: 8, indices: solid(8, 8, 1), delayCs: 10, disposal: 3 },
    { x: 10, y: 10, width: 8, height: 8, indices: solid(8, 8, 2), delayCs: 10 },
  ] });
  const sheet = await buildGifFrameSheet(gif, { maxFrames: 5 });
  const png = readPng(sheet.png);
  const cell = 40, gap = 6;
  const band = 14;
  const origin = (i) => [gap + (i % 3) * (cell + gap), gap + band + Math.floor(i / 3) * (band + cell + gap)];
  let [x, y] = origin(1);
  assert.deepEqual(pixel(png, x + 4, y + 24), [0, 0, 255], "transparent delta preserves blue");
  assert.deepEqual(pixel(png, x + 12, y + 12), [255, 0, 0]);
  [x, y] = origin(4);
  assert.deepEqual(pixel(png, x + 24, y + 6), [255, 255, 255], "disposal 2 clears to transparent white");
  assert.deepEqual(pixel(png, x + 6, y + 24), [0, 0, 255], "disposal 3 restored prior blue");
});

test("animation: interlaced rows decode in display order", async () => {
  const indices = new Uint8Array(20 * 20);
  for (let y = 0; y < 20; y++) indices.fill(y < 10 ? 1 : 2, y * 20, (y + 1) * 20);
  const gif = writeGif({ width: 20, height: 20, globalPalette: PALETTE, frames: [
    { width: 20, height: 20, indices, delayCs: 10, interlaced: true },
    { width: 20, height: 20, indices: solid(20, 20, 3), delayCs: 10 },
  ] });
  const png = readPng((await buildGifFrameSheet(gif, { maxFrames: 2 })).png);
  assert.deepEqual(pixel(png, 26, 25), [255, 0, 0]);
  assert.deepEqual(pixel(png, 26, 50), [0, 255, 0]);
});

test("animation: zero and one centisecond delays normalize to 100 ms", () => {
  const gif = writeGif({ width: 2, height: 2, globalPalette: PALETTE, frames: [
    { width: 2, height: 2, indices: solid(2, 2, 1), delayCs: 0 },
    { width: 2, height: 2, indices: solid(2, 2, 2), delayCs: 1 },
  ] });
  assert.deepEqual(inspectGif(gif).frames.map((frame) => frame.delayMs), [100, 100]);
});

test("animation: pixel budget truncates after the first frame", async () => {
  const sheet = await buildGifFrameSheet(threeFrameGif(30, 30), { pixelBudget: 1 });
  assert.equal(sheet.truncated, true);
  assert.ok(sheet.coveredMs < sheet.durationMs);
});

test("animation: single frame, truncation, garbage, WebP and APNG detection", async () => {
  const single = writeGif({ width: 2, height: 2, globalPalette: PALETTE, frames: [{ width: 2, height: 2, indices: solid(2, 2, 1), delayCs: 10 }] });
  assert.equal(await buildGifFrameSheet(single), null);
  assert.equal(detectAnimation(single), "");
  assert.doesNotThrow(() => inspectGif(single.subarray(0, single.length - 3)));
  assert.equal(await buildGifFrameSheet(Uint8Array.of(1, 2, 3)), null);
  const webp = new Uint8Array(21); webp.set(Buffer.from("RIFF")); webp.set(Buffer.from("WEBPVP8X"), 8); webp[20] = 2;
  assert.equal(detectAnimation(webp), "webp");
  const apng = new Uint8Array(8 + 12 + 12); apng.set(Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10)); new DataView(apng.buffer).setUint32(8, 0); apng.set(Buffer.from("acTL"), 12);
  assert.equal(detectAnimation(apng), "apng");
});

function noisyFrames(width, height, count, colors) {
  // Deterministic noise with runs: repeated strings exercise the KwKwK case, and
  // a 4-bit minimum code size makes the table fill and reset many times.
  let seed = 12345;
  const rand = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  return Array.from({ length: count }, (_, f) => {
    const indices = new Uint8Array(width * height);
    for (let i = 0; i < indices.length; i++) indices[i] = rand() < 0.6 && i ? indices[i - 1] : Math.floor(rand() * (f ? colors : 4));
    return { width, height, indices, delayCs: 10, lzw: "full", minCodeSize: 4 };
  });
}

test("animation: real LZW streams with widening codes and table resets decode exactly", async () => {
  const width = 300, height = 200;
  const palette = new Uint8Array(16 * 3).map((_, i) => (i * 37) & 255);
  const frames = noisyFrames(width, height, 2, 16);
  const sheet = await buildGifFrameSheet(writeGif({ width, height, globalPalette: palette, frames }));
  assert.equal(sheet.decodedPixels, width * height * 2);
  const png = readPng(sheet.png);
  for (let slot = 0; slot < 2; slot++) {
    const left = 6 + slot * (width + 6), top = 6 + 21;
    let mismatches = 0;
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const index = frames[slot].indices[y * width + x];
      const expected = [...palette.subarray(index * 3, index * 3 + 3)];
      if (pixel(png, left + x, top + y).some((value, c) => value !== expected[c])) mismatches++;
    }
    assert.equal(mismatches, 0, `frame ${slot} pixels`);
  }
});

const GIF_URL = "https://images.example.test/anim.gif";

async function loadOne(gif, opts) {
  const stub = installFetch([{ url: GIF_URL, body: Buffer.from(gif), headers: { "content-type": "image/gif" } }]);
  try {
    return await loadImages([{ url: GIF_URL, kind: "url" }], { baseUrl: GIF_URL, ...opts });
  } finally { stub.restore(); }
}

test("animation: a budget too small for two frames sends the original GIF with a note", async () => {
  const { entries } = await loadOne(threeFrameGif(30, 30), { pixelBudget: 1000 });
  assert.equal(entries[0].block.mimeType, "image/gif");
  assert.match(entries[0].note, /프레임 예산 소진/);
  assert.match(entries[0].caption, /원본 GIF/);
});

test("animation: a GIF over the still-image size cap is never forwarded unconverted", async () => {
  // Literal codes take 9 bits per pixel, so two 1300x1250 frames exceed 3.5 MB.
  const frame = { width: 1300, height: 1250, indices: solid(1300, 1250, 1), delayCs: 10 };
  const gif = writeGif({ width: 1300, height: 1250, globalPalette: PALETTE, frames: [frame, { ...frame, indices: solid(1300, 1250, 2) }] });
  assert.ok(gif.length > 3_500_000);
  const original = await loadOne(gif, { animation: "original" });
  assert.equal(original.entries[0].block, undefined);
  assert.match(original.entries[0].note, /용량 초과/);
  const sheet = await loadOne(gif, { animation: "frames" });
  assert.equal(sheet.entries[0].block.mimeType, "image/png");
  assert.equal(sheet.entries[0].info.source_bytes, gif.length);
});

test("animation: a frame with no pixel data ends the sheet instead of drawing a blank scene", async () => {
  const frames = [
    { width: 20, height: 20, indices: solid(20, 20, 1), delayCs: 10 },
    { width: 20, height: 20, indices: new Uint8Array(0), delayCs: 10 },
    { width: 20, height: 20, indices: solid(20, 20, 3), delayCs: 10 },
  ];
  const partial = await buildGifFrameSheet(writeGif({ width: 20, height: 20, globalPalette: PALETTE, frames }));
  assert.deepEqual(partial.frames.map((frame) => frame.index), [0]);
  assert.equal(partial.decodedPixels, 400);
  const broken = writeGif({ width: 20, height: 20, globalPalette: PALETTE, frames: [frames[1], frames[0]] });
  assert.equal(await buildGifFrameSheet(broken), null);
});

test("animation: past the per-call sheet limit, animated GIFs go out as originals", async () => {
  const gif = threeFrameGif(30, 30);
  const second = "https://images.example.test/second.gif";
  const stub = installFetch([
    { url: GIF_URL, body: Buffer.from(gif), headers: { "content-type": "image/gif" } },
    { url: second, body: Buffer.from(gif), headers: { "content-type": "image/gif" } },
  ]);
  try {
    const { entries } = await loadImages([{ url: GIF_URL, kind: "url" }, { url: second, kind: "url" }], { baseUrl: GIF_URL, maxSheets: 1 });
    assert.deepEqual(entries.map((entry) => entry.block.mimeType), ["image/png", "image/gif"]);
    assert.match(entries[1].note, /장면 시트 한도/);
  } finally { stub.restore(); }
});

for (const [label, width, height, frames] of [["large", 1480, 864, 8], ["dccon", 200, 200, 25]]) {
  test(`animation performance record: ${label}`, async () => {
    const gif = writeGif({ width, height, globalPalette: PALETTE, frames: Array.from({ length: frames }, (_, i) => ({ width, height, indices: solid(width, height, i % 3 + 1), delayCs: 10 })) });
    const start = performance.now();
    const sheet = await buildGifFrameSheet(gif);
    const elapsedNs = (performance.now() - start) * 1e6;
    console.log(`animation ${label}: ${(elapsedNs / sheet.decodedPixels).toFixed(2)} ns/px, ${sheet.png.length} PNG bytes`);
    assert.ok(sheet.png.length > 100);
  });
}
