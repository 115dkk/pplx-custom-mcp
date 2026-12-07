// Tiny deterministic GIF writer for decoder tests. It emits literal codes and
// clears the dictionary frequently, so no compressor is needed.

function bytes16(value) { return [value & 255, (value >> 8) & 255]; }

function paletteInfo(palette) {
  const colors = Math.max(2, Math.min(256, Math.ceil((palette?.length || 0) / 3)));
  const bits = Math.max(1, Math.ceil(Math.log2(colors)));
  const size = 1 << bits;
  const out = new Uint8Array(size * 3);
  if (palette) out.set(palette.subarray(0, out.length));
  return { out, sizeBits: bits - 1 };
}

function interlace(indices, width, height) {
  const out = new Uint8Array(indices.length);
  let cursor = 0;
  for (const [start, step] of [[0, 8], [4, 8], [2, 4], [1, 2]]) {
    for (let y = start; y < height; y += step) {
      out.set(indices.subarray(y * width, (y + 1) * width), cursor);
      cursor += width;
    }
  }
  return out;
}

function literalLzw(indices) {
  const clear = 256, end = 257, codeSize = 9;
  const codes = [];
  for (let i = 0; i < indices.length; i += 200) {
    codes.push(clear);
    for (const value of indices.subarray(i, i + 200)) codes.push(value);
  }
  codes.push(end);
  const out = [];
  let accumulator = 0, bitCount = 0;
  for (const code of codes) {
    accumulator |= code << bitCount;
    bitCount += codeSize;
    while (bitCount >= 8) {
      out.push(accumulator & 255);
      accumulator >>>= 8;
      bitCount -= 8;
    }
  }
  if (bitCount) out.push(accumulator & 255);
  return Uint8Array.from(out);
}

// Real GIF LZW: the dictionary grows, code widths widen up to 12 bits, and a
// full table triggers a clear. Code-width timing follows the common encoder
// rule (widen before inserting the first entry that needs the wider code).
function compressLzw(indices, minCodeSize) {
  const clear = 1 << minCodeSize, end = clear + 1;
  let codeSize = minCodeSize + 1, nextCode = end + 1;
  let table = new Map();
  const out = [];
  let accumulator = 0, bitCount = 0;
  const emit = (code) => {
    accumulator |= code << bitCount;
    bitCount += codeSize;
    while (bitCount >= 8) {
      out.push(accumulator & 255);
      accumulator >>>= 8;
      bitCount -= 8;
    }
  };
  emit(clear);
  let current = indices[0];
  for (let i = 1; i < indices.length; i++) {
    const key = current * 256 + indices[i];
    const found = table.get(key);
    if (found !== undefined) { current = found; continue; }
    emit(current);
    if (nextCode === 4096) {
      emit(clear);
      nextCode = end + 1;
      codeSize = minCodeSize + 1;
      table = new Map();
    } else {
      if (nextCode >= (1 << codeSize)) codeSize++;
      table.set(key, nextCode++);
    }
    current = indices[i];
  }
  emit(current);
  emit(end);
  if (bitCount) out.push(accumulator & 255);
  return Uint8Array.from(out);
}

function subBlocks(data) {
  const out = [];
  for (let i = 0; i < data.length; i += 255) {
    const chunk = data.subarray(i, i + 255);
    out.push(chunk.length, ...chunk);
  }
  out.push(0);
  return out;
}

export function writeGif({ width, height, globalPalette, loop = false, frames }) {
  const global = paletteInfo(globalPalette || Uint8Array.of(0, 0, 0, 255, 255, 255));
  const out = [
    ...Buffer.from("GIF89a", "ascii"),
    ...bytes16(width), ...bytes16(height),
    0x80 | 0x70 | global.sizeBits, 0, 0,
    ...global.out,
  ];
  if (loop) out.push(0x21, 0xff, 11, ...Buffer.from("NETSCAPE2.0", "ascii"), 3, 1, 0, 0, 0);
  for (const frame of frames) {
    const transparent = frame.transparentIndex !== undefined;
    const packed = ((frame.disposal || 0) << 2) | (transparent ? 1 : 0);
    out.push(0x21, 0xf9, 4, packed, ...bytes16(frame.delayCs || 0), frame.transparentIndex || 0, 0);
    const local = frame.palette ? paletteInfo(frame.palette) : null;
    out.push(0x2c, ...bytes16(frame.x || 0), ...bytes16(frame.y || 0), ...bytes16(frame.width), ...bytes16(frame.height));
    out.push((local ? 0x80 | local.sizeBits : 0) | (frame.interlaced ? 0x40 : 0));
    if (local) out.push(...local.out);
    const pixels = frame.interlaced ? interlace(frame.indices, frame.width, frame.height) : frame.indices;
    const minCodeSize = frame.minCodeSize || 8;
    out.push(minCodeSize);
    const encoded = subBlocks(frame.lzw === "full" ? compressLzw(pixels, minCodeSize) : literalLzw(pixels));
    for (let i = 0; i < encoded.length; i += 8192) out.push(...encoded.slice(i, i + 8192));
  }
  out.push(0x3b);
  return Uint8Array.from(out);
}
