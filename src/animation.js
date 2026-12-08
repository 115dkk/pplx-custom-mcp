// Animation inspection, GIF decoding, frame-sheet rendering, and PNG encoding.

const GIF_MAX_SCREEN_PIXELS = 4_194_304;
const PNG_SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function u16(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function u32be(bytes, offset) {
  return (((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0);
}

function skipSubBlocks(bytes, offset) {
  while (offset < bytes.length) {
    const size = bytes[offset++];
    if (size === 0) return offset;
    if (offset + size > bytes.length) return -1;
    offset += size;
  }
  return -1;
}

function parseGif(bytes, includeData = false) {
  try {
    if (!(bytes instanceof Uint8Array) || bytes.length < 13) return null;
    const signature = String.fromCharCode(...bytes.subarray(0, 6));
    if (signature !== "GIF87a" && signature !== "GIF89a") return null;
    const logicalWidth = u16(bytes, 6);
    const logicalHeight = u16(bytes, 8);
    const packed = bytes[10];
    let offset = 13;
    if (packed & 0x80) {
      offset += 3 * (1 << ((packed & 7) + 1));
      if (offset > bytes.length) return null;
    }

    const frames = [];
    let gce = null;
    let maxX = 0;
    let maxY = 0;
    let startMs = 0;
    let ended = false;
    while (offset < bytes.length) {
      const marker = bytes[offset++];
      if (marker === 0x3b) {
        ended = true;
        break;
      }
      if (marker === 0x21) {
        if (offset >= bytes.length) break;
        const label = bytes[offset++];
        if (label === 0xf9) {
          if (offset + 6 > bytes.length) break;
          const size = bytes[offset++];
          if (size !== 4 || offset + 5 > bytes.length) break;
          const gcePacked = bytes[offset];
          const delayCs = u16(bytes, offset + 1);
          const transparent = !!(gcePacked & 1);
          gce = {
            disposal: (gcePacked >> 2) & 7,
            delayMs: (delayCs <= 1 ? 10 : delayCs) * 10,
            transparentIndex: transparent ? bytes[offset + 3] : null,
          };
          offset += 4;
          if (bytes[offset++] !== 0) break;
        } else {
          const next = skipSubBlocks(bytes, offset);
          if (next < 0) break;
          offset = next;
        }
        continue;
      }
      if (marker !== 0x2c || offset + 9 > bytes.length) break;

      const x = u16(bytes, offset);
      const y = u16(bytes, offset + 2);
      const width = u16(bytes, offset + 4);
      const height = u16(bytes, offset + 6);
      const imagePacked = bytes[offset + 8];
      offset += 9;
      let localPalette = null;
      if (imagePacked & 0x80) {
        const size = 3 * (1 << ((imagePacked & 7) + 1));
        if (offset + size > bytes.length) break;
        if (includeData) localPalette = bytes.slice(offset, offset + size);
        offset += size;
      }
      if (offset >= bytes.length) break;
      const minCodeSize = bytes[offset++];
      const dataOffset = offset;
      const next = skipSubBlocks(bytes, offset);
      if (next < 0) break;
      offset = next;

      const delayMs = gce?.delayMs ?? 100;
      const frame = {
        x, y, width, height, delayMs, startMs,
        disposal: gce?.disposal ?? 0,
        transparentIndex: gce?.transparentIndex ?? null,
        interlaced: !!(imagePacked & 0x40),
      };
      if (includeData) {
        frame.minCodeSize = minCodeSize;
        frame.dataOffset = dataOffset;
        frame.dataEnd = offset;
        frame.localPalette = localPalette;
      }
      frames.push(frame);
      startMs += delayMs;
      maxX = Math.max(maxX, x + width);
      maxY = Math.max(maxY, y + height);
      gce = null;
    }

    if (!frames.length && !ended) return null;
    const width = logicalWidth || maxX;
    const height = logicalHeight || maxY;
    return {
      width,
      height,
      frameCount: frames.length,
      durationMs: startMs,
      totalPixels: frames.reduce((sum, frame) => sum + frame.width * frame.height, 0),
      frames,
      logicalWidth,
      logicalHeight,
      globalPalette: includeData && (packed & 0x80)
        ? bytes.slice(13, 13 + 3 * (1 << ((packed & 7) + 1)))
        : null,
    };
  } catch {
    return null;
  }
}

/**
 * Cheap header walk (no LZW). Returns null if bytes are not a well-formed GIF header.
 */
export function inspectGif(bytes) {
  const parsed = parseGif(bytes, false);
  if (!parsed) return null;
  const { logicalWidth, logicalHeight, globalPalette, ...result } = parsed;
  return result;
}

/** Detect GIF, animated WebP, or APNG without decoding pixels. */
export function detectAnimation(bytes) {
  try {
    if (!(bytes instanceof Uint8Array)) return "";
    const gif = inspectGif(bytes);
    if (gif?.frameCount >= 2) return "gif";
    if (bytes.length >= 21 && String.fromCharCode(...bytes.subarray(0, 4)) === "RIFF"
      && String.fromCharCode(...bytes.subarray(8, 12)) === "WEBP") {
      if (String.fromCharCode(...bytes.subarray(12, 16)) === "VP8X" && (bytes[20] & 0x02)) return "webp";
      let offset = 12;
      while (offset + 8 <= bytes.length) {
        const type = String.fromCharCode(...bytes.subarray(offset, offset + 4));
        const size = bytes[offset + 4] | (bytes[offset + 5] << 8) | (bytes[offset + 6] << 16) | (bytes[offset + 7] << 24);
        if (type === "ANIM") return "webp";
        if (size < 0 || offset + 8 + size > bytes.length) break;
        offset += 8 + size + (size & 1);
      }
    }
    if (bytes.length >= 20 && PNG_SIGNATURE.every((value, index) => bytes[index] === value)) {
      let offset = 8;
      while (offset + 12 <= bytes.length) {
        const length = u32be(bytes, offset);
        const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
        if (type === "acTL") return "apng";
        if (type === "IDAT" || offset + 12 + length > bytes.length) break;
        offset += 12 + length;
      }
    }
  } catch { /* malformed input is not animated */ }
  return "";
}

function readSubBlockBytes(bytes, offset, end) {
  const chunks = [];
  let total = 0;
  while (offset < end && offset < bytes.length) {
    const size = bytes[offset++];
    if (!size) break;
    const available = Math.min(size, bytes.length - offset, end - offset);
    if (available <= 0) break;
    chunks.push(bytes.subarray(offset, offset + available));
    total += available;
    offset += size;
    if (available < size) break;
  }
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const chunk of chunks) {
    out.set(chunk, cursor);
    cursor += chunk.length;
  }
  return out;
}

function decodeLzw(data, minCodeSize, pixelLimit) {
  if (minCodeSize < 2 || minCodeSize > 8 || pixelLimit <= 0) return null;
  const clear = 1 << minCodeSize;
  const end = clear + 1;
  const prefix = new Uint16Array(4096);
  const suffix = new Uint8Array(4096);
  const stack = new Uint8Array(4097);
  const output = new Uint8Array(pixelLimit);
  for (let i = 0; i < clear; i++) suffix[i] = i;
  let codeSize = minCodeSize + 1;
  let codeMask = (1 << codeSize) - 1;
  let nextCode = end + 1;
  let oldCode = -1;
  let first = 0;
  let outPos = 0;
  let datum = 0;
  let bits = 0;
  let inPos = 0;
  const inLength = data.length;
  while (outPos < pixelLimit) {
    while (bits < codeSize) {
      if (inPos >= inLength) return output.subarray(0, outPos);
      datum |= data[inPos++] << bits;
      bits += 8;
    }
    let code = datum & codeMask;
    datum >>>= codeSize;
    bits -= codeSize;
    if (code === clear) {
      codeSize = minCodeSize + 1;
      codeMask = (1 << codeSize) - 1;
      nextCode = end + 1;
      oldCode = -1;
      continue;
    }
    if (code === end) break;
    if (oldCode < 0) {
      if (code >= clear) break;
      output[outPos++] = code;
      first = code;
      oldCode = code;
      continue;
    }
    const inputCode = code;
    let top = 0;
    if (code >= nextCode) {
      if (code !== nextCode) break;
      stack[top++] = first;
      code = oldCode;
    }
    while (code > end) {
      stack[top++] = suffix[code];
      code = prefix[code];
    }
    if (code >= clear) break;
    first = code;
    stack[top++] = first;
    while (top > 0 && outPos < pixelLimit) output[outPos++] = stack[--top];
    if (nextCode < 4096) {
      prefix[nextCode] = oldCode;
      suffix[nextCode] = first;
      nextCode++;
      if (nextCode === codeMask + 1 && codeSize < 12) {
        codeSize++;
        codeMask = (1 << codeSize) - 1;
      }
    }
    oldCode = inputCode;
  }
  return output.subarray(0, outPos);
}

function interlaceRows(height) {
  const rows = [];
  for (const [start, step] of [[0, 8], [4, 8], [2, 4], [1, 2]]) {
    for (let y = start; y < height; y += step) rows.push(y);
  }
  return rows;
}

function chooseSamples(info, maxFrames, lastFrame) {
  const count = Math.min(maxFrames, info.frameCount, lastFrame + 1);
  if (count <= 0) return [];
  const coveredMs = info.frames[lastFrame].startMs + info.frames[lastFrame].delayMs;
  const chosen = [];
  const used = new Set();
  for (let k = 0; k < count; k++) {
    const time = k * coveredMs / count;
    let index = lastFrame;
    for (let i = 0; i <= lastFrame; i++) {
      const frame = info.frames[i];
      if (time >= frame.startMs && time < frame.startMs + frame.delayMs) { index = i; break; }
    }
    if (!used.has(index)) { used.add(index); chosen.push(index); }
  }
  if (chosen.length < count) {
    if (count === 1) {
      if (!used.has(0)) chosen.push(0);
    } else {
      for (let k = 0; k < count * 3 && chosen.length < count; k++) {
        const index = Math.round(k * lastFrame / (count - 1));
        if (!used.has(index)) { used.add(index); chosen.push(index); }
      }
      for (let index = 0; index <= lastFrame && chosen.length < count; index++) {
        if (!used.has(index)) { used.add(index); chosen.push(index); }
      }
    }
  }
  return chosen.sort((a, b) => a - b);
}

const DIGITS = [
  "111101101101111", "010110010010111", "111001111100111", "111001111001111", "101101111001001",
  "111100111001111", "111100111101111", "111001001001001", "111101111101111", "111101111001111",
];

function drawSceneNumber(rgb, width, height, x, y, number, scale) {
  const text = String(number);
  const innerW = text.length * 3 * scale + (text.length - 1) * scale;
  const boxW = innerW + scale * 2;
  const boxH = 5 * scale + scale * 2;
  for (let py = y; py < Math.min(height, y + boxH); py++) {
    for (let px = x; px < Math.min(width, x + boxW); px++) {
      const at = (py * width + px) * 3;
      rgb[at] = rgb[at + 1] = rgb[at + 2] = 0;
    }
  }
  let cursor = x + scale;
  for (const char of text) {
    const bits = DIGITS[Number(char)];
    for (let row = 0; row < 5; row++) for (let col = 0; col < 3; col++) {
      if (bits[row * 3 + col] !== "1") continue;
      for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) {
        const px = cursor + col * scale + dx;
        const py = y + scale + row * scale + dy;
        if (px >= width || py >= height) continue;
        const at = (py * width + px) * 3;
        rgb[at] = rgb[at + 1] = rgb[at + 2] = 255;
      }
    }
    cursor += 4 * scale;
  }
}

function paletteEncode(rgb) {
  const colors = new Map();
  const indices = new Uint8Array(rgb.length / 3);
  const palette = [];
  for (let i = 0, pixel = 0; i < rgb.length; i += 3, pixel++) {
    const key = (rgb[i] << 16) | (rgb[i + 1] << 8) | rgb[i + 2];
    let index = colors.get(key);
    if (index === undefined) {
      if (colors.size >= 256) return null;
      index = colors.size;
      colors.set(key, index);
      palette.push(rgb[i], rgb[i + 1], rgb[i + 2]);
    }
    indices[pixel] = index;
  }
  return { indices, palette: Uint8Array.from(palette) };
}


function paletteWords(palette) {
  const count = Math.min(256, Math.floor(palette.length / 3));
  const words = new Uint32Array(256);
  for (let i = 0; i < count; i++) {
    words[i] = (0xff000000 | (palette[i * 3 + 2] << 16) | (palette[i * 3 + 1] << 8) | palette[i * 3]) >>> 0;
  }
  return { words, count };
}

function compositeFrame(canvas, screenWidth, screenHeight, frame, decoded, colors, rows) {
  const x0 = Math.max(0, -frame.x);
  const x1 = Math.min(frame.width, screenWidth - frame.x);
  if (x1 <= x0) return;
  const { words, count } = colors;
  const transparent = frame.transparentIndex ?? -1;
  for (let streamY = 0; streamY < frame.height; streamY++) {
    const destY = frame.y + (rows ? rows[streamY] : streamY);
    if (destY < 0 || destY >= screenHeight) continue;
    const sourceRow = streamY * frame.width;
    if (sourceRow >= decoded.length) break;
    const limit = Math.min(x1, decoded.length - sourceRow);
    const destRow = destY * screenWidth + frame.x;
    for (let localX = x0; localX < limit; localX++) {
      const colorIndex = decoded[sourceRow + localX];
      if (colorIndex === transparent || colorIndex >= count) continue;
      canvas[destRow + localX] = words[colorIndex];
    }
  }
}

function axisBounds(sourceLength, targetLength) {
  const bounds = new Int32Array(targetLength + 1);
  for (let i = 0; i <= targetLength; i++) bounds[i] = Math.floor(i * sourceLength / targetLength);
  for (let i = 1; i <= targetLength; i++) if (bounds[i] <= bounds[i - 1]) bounds[i] = bounds[i - 1] + 1;
  return bounds;
}

// Draws the canvas into one sheet cell over a white background (GIF alpha is 0 or 255).
// Upscaling and 1:1 use nearest neighbour; downscaling averages integer source boxes.
function renderCell(canvas, width, height, sheet, sheetWidth, left, top, cellWidth, cellHeight) {
  if (cellWidth >= width && cellHeight >= height) {
    for (let y = 0; y < cellHeight; y++) {
      const sourceRow = Math.floor(y * height / cellHeight) * width;
      let dest = ((top + y) * sheetWidth + left) * 3;
      for (let x = 0; x < cellWidth; x++) {
        const word = canvas[sourceRow + Math.floor(x * width / cellWidth)];
        if (word >>> 24) {
          sheet[dest] = word & 255;
          sheet[dest + 1] = (word >>> 8) & 255;
          sheet[dest + 2] = (word >>> 16) & 255;
        } else {
          sheet[dest] = sheet[dest + 1] = sheet[dest + 2] = 255;
        }
        dest += 3;
      }
    }
    return;
  }
  const xs = axisBounds(width, cellWidth);
  const ys = axisBounds(height, cellHeight);
  const sums = new Uint32Array(cellWidth * 3);
  for (let oy = 0; oy < cellHeight; oy++) {
    sums.fill(0);
    const sy0 = ys[oy];
    const sy1 = Math.min(height, ys[oy + 1]);
    for (let sy = sy0; sy < sy1; sy++) {
      const row = sy * width;
      for (let ox = 0, at = 0; ox < cellWidth; ox++, at += 3) {
        const sx1 = Math.min(width, xs[ox + 1]);
        let r = 0, g = 0, b = 0;
        for (let sx = xs[ox]; sx < sx1; sx++) {
          const word = canvas[row + sx];
          if (word >>> 24) {
            r += word & 255;
            g += (word >>> 8) & 255;
            b += (word >>> 16) & 255;
          } else {
            r += 255; g += 255; b += 255;
          }
        }
        sums[at] += r;
        sums[at + 1] += g;
        sums[at + 2] += b;
      }
    }
    const rowsUsed = Math.max(1, sy1 - sy0);
    let dest = ((top + oy) * sheetWidth + left) * 3;
    for (let ox = 0, at = 0; ox < cellWidth; ox++, at += 3) {
      const area = rowsUsed * Math.max(1, Math.min(width, xs[ox + 1]) - xs[ox]);
      sheet[dest++] = Math.round(sums[at] / area);
      sheet[dest++] = Math.round(sums[at + 1] / area);
      sheet[dest++] = Math.round(sums[at + 2] / area);
    }
  }
}

/** Decode a GIF and build a numbered frame-sheet PNG of sampled frames. */
export async function buildGifFrameSheet(bytes, opts = {}) {
  try {
    const parsed = parseGif(bytes, true);
    if (!parsed || parsed.frameCount < 2 || !parsed.width || !parsed.height
      || parsed.width * parsed.height > GIF_MAX_SCREEN_PIXELS) return null;
    const maxFrames = Math.max(2, Math.min(16, Number(opts.maxFrames) || 9));
    const pixelBudget = opts.pixelBudget === undefined ? Infinity : Math.max(0, Number(opts.pixelBudget) || 0);
    const maxSheetEdge = Math.max(64, Number(opts.maxSheetEdge) || 1024);
    let pixels = 0;
    let lastFrame = 0;
    for (let i = 0; i < parsed.frameCount; i++) {
      const cost = parsed.frames[i].width * parsed.frames[i].height;
      if (i > 0 && pixels + cost > pixelBudget) break;
      pixels += cost;
      lastFrame = i;
    }
    const selected = chooseSamples(parsed, maxFrames, lastFrame);
    if (!selected.length) return null;

    // Lay the sheet out up front so each sampled frame is drawn into its cell as soon as it is composed.
    // Each cell has a label band above it, so the scene number never covers the frame itself.
    const cols = Math.ceil(Math.sqrt(selected.length));
    const plannedRows = Math.ceil(selected.length / cols);
    const gap = 6;
    const maxBand = 7 * 3;
    let scale = Math.min(
      1,
      (maxSheetEdge - gap * (cols + 1)) / (cols * parsed.width),
      (maxSheetEdge - gap * (plannedRows + 1) - plannedRows * maxBand) / (plannedRows * parsed.height),
    );
    if (!(scale > 0)) return null;
    if (Math.max(parsed.width, parsed.height) < 160 && scale === 1
      && gap * (cols + 1) + cols * parsed.width * 2 <= maxSheetEdge
      && gap * (plannedRows + 1) + plannedRows * (parsed.height * 2 + maxBand) <= maxSheetEdge) scale = 2;
    const cellWidth = Math.max(1, Math.floor(parsed.width * scale));
    const cellHeight = Math.max(1, Math.floor(parsed.height * scale));
    const labelScale = cellWidth >= 160 ? 3 : 2;
    const band = 7 * labelScale;
    const rowPitch = band + cellHeight + gap;
    const sheetWidth = gap * (cols + 1) + cols * cellWidth;
    const plannedHeight = gap + plannedRows * rowPitch;
    const sheet = new Uint8Array(sheetWidth * plannedHeight * 3);
    sheet.fill(128);

    const wanted = new Set(selected);
    const maxSelected = selected.at(-1);
    const canvas = new Uint32Array(parsed.width * parsed.height);
    const globalColors = parsed.globalPalette ? paletteWords(parsed.globalPalette) : null;
    const drawn = [];
    let decodedPixels = 0;
    for (let index = 0; index <= maxSelected; index++) {
      const frame = parsed.frames[index];
      const colors = frame.localPalette ? paletteWords(frame.localPalette) : globalColors;
      if (!colors) break;
      const before = frame.disposal === 3 ? canvas.slice() : null;
      const compressed = readSubBlockBytes(bytes, frame.dataOffset, frame.dataEnd);
      const decoded = decodeLzw(compressed, frame.minCodeSize, frame.width * frame.height);
      // A frame with no pixel data ends the usable part of a damaged file; frames before it still count.
      if (!decoded || !decoded.length) break;
      decodedPixels += frame.width * frame.height;
      compositeFrame(canvas, parsed.width, parsed.height, frame, decoded, colors,
        frame.interlaced ? interlaceRows(frame.height) : null);
      if (wanted.has(index)) {
        const slot = drawn.length;
        const left = gap + (slot % cols) * (cellWidth + gap);
        const top = gap + band + Math.floor(slot / cols) * rowPitch;
        renderCell(canvas, parsed.width, parsed.height, sheet, sheetWidth, left, top, cellWidth, cellHeight);
        drawSceneNumber(sheet, sheetWidth, plannedHeight, left, top - band, slot + 1, labelScale);
        drawn.push(index);
      }
      if (frame.disposal === 2) {
        const x0 = Math.max(0, frame.x), x1 = Math.min(parsed.width, frame.x + frame.width);
        const y0 = Math.max(0, frame.y), y1 = Math.min(parsed.height, frame.y + frame.height);
        if (x1 > x0) for (let y = y0; y < y1; y++) canvas.fill(0, y * parsed.width + x0, y * parsed.width + x1);
      } else if (before) {
        canvas.set(before);
      }
    }
    if (!drawn.length) return null;
    const rows = Math.ceil(drawn.length / cols);
    const sheetHeight = gap + rows * rowPitch;
    const pixelsRgb = sheet.subarray(0, sheetWidth * sheetHeight * 3);
    const indexed = paletteEncode(pixelsRgb);
    const png = indexed
      ? await encodePng(sheetWidth, sheetHeight, indexed.indices, { palette: indexed.palette })
      : await encodePng(sheetWidth, sheetHeight, pixelsRgb);
    const coveredMs = parsed.frames[lastFrame].startMs + parsed.frames[lastFrame].delayMs;
    return {
      png,
      mimeType: "image/png",
      width: sheetWidth,
      height: sheetHeight,
      cols,
      rows,
      frameCount: parsed.frameCount,
      durationMs: parsed.durationMs,
      frames: drawn.map((index) => ({ index, timeMs: parsed.frames[index].startMs })),
      coveredMs,
      truncated: lastFrame < parsed.frameCount - 1,
      decodedPixels,
    };
  } catch {
    return null;
  }
}

let crcTable;
function crc32(bytes) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBytes = Uint8Array.from(type, (char) => char.charCodeAt(0));
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(typeBytes, 4);
  out.set(data, 8);
  const crcInput = new Uint8Array(4 + data.length);
  crcInput.set(typeBytes);
  crcInput.set(data, 4);
  view.setUint32(8 + data.length, crc32(crcInput));
  return out;
}

/** Encode RGB or indexed pixels as a PNG using CompressionStream. */
export async function encodePng(width, height, data, { palette } = /** @type {{ palette?: Uint8Array }} */ ({})) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) throw new Error("Invalid PNG dimensions");
  const indexed = palette instanceof Uint8Array;
  const stride = width * (indexed ? 1 : 3);
  if (!(data instanceof Uint8Array) || data.length !== stride * height) throw new Error("Invalid PNG pixel data");
  if (indexed && (!palette.length || palette.length > 768 || palette.length % 3)) throw new Error("Invalid PNG palette");
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (stride + 1);
    raw[row] = indexed || y === 0 ? 0 : 2;
    for (let x = 0; x < stride; x++) {
      const value = data[y * stride + x];
      raw[row + 1 + x] = (!indexed && y > 0) ? ((value - data[(y - 1) * stride + x]) & 0xff) : value;
    }
  }
  const stream = new Blob([raw]).stream().pipeThrough(new CompressionStream("deflate"));
  const compressed = new Uint8Array(await new Response(stream).arrayBuffer());
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = indexed ? 3 : 2;
  const chunks = [pngChunk("IHDR", ihdr)];
  if (indexed) chunks.push(pngChunk("PLTE", palette));
  chunks.push(pngChunk("IDAT", compressed), pngChunk("IEND", new Uint8Array()));
  const total = PNG_SIGNATURE.length + chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const png = new Uint8Array(total);
  png.set(PNG_SIGNATURE);
  let offset = PNG_SIGNATURE.length;
  for (const chunk of chunks) { png.set(chunk, offset); offset += chunk.length; }
  return png;
}
