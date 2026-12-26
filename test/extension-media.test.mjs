import test from "node:test";
import assert from "node:assert/strict";
import { sampleTimes, sampleFrameIndexes, fitCell, sliceTall, SheetPacker } from "../extension/media.js";

test("video samples start at zero and never seek to the end", () => {
  assert.deepEqual(sampleTimes(2, 4), [0, 0.5, 1, 1.5]);
  assert.deepEqual(sampleTimes(2, 1), [0]);
  assert.deepEqual(sampleTimes(2, 0), []);
  for (const duration of [0.001, 2.4, 10000]) {
    const times = sampleTimes(duration, 9);
    assert.equal(times.length, 9);
    times.forEach((time, i) => {
      assert.ok(time >= 0 && time < duration);
      assert.ok(Math.abs(time / duration - i / 9) < 1e-12);
    });
  }
});

test("unknown and nonpositive durations only request the initial frame", () => {
  for (const duration of [0, -1, NaN, Infinity, -Infinity]) {
    assert.deepEqual(sampleTimes(duration, 9), [0]);
  }
});

test("animation samples span the track without repeats or padding", () => {
  assert.deepEqual(sampleFrameIndexes(0, 9), []);
  assert.deepEqual(sampleFrameIndexes(7, 0), []);
  assert.deepEqual(sampleFrameIndexes(7, 1), [0]);
  assert.deepEqual(sampleFrameIndexes(3, 9), [0, 1, 2]);
  assert.deepEqual(sampleFrameIndexes(101, 5), [0, 25, 50, 75, 100]);
  for (let frames = 1; frames <= 100; frames++) {
    for (let count = 1; count <= 9; count++) {
      const indexes = sampleFrameIndexes(frames, count);
      assert.equal(indexes.length, Math.min(frames, count));
      assert.equal(indexes[0], 0);
      if (indexes.length > 1) assert.equal(indexes.at(-1), frames - 1);
      indexes.forEach((index, i) => {
        assert.ok(Number.isInteger(index));
        if (i) assert.ok(index > indexes[i - 1]);
      });
    }
  }
});

test("still cells preserve aspect, omit label height and never upscale", () => {
  assert.deepEqual(fitCell(1520, 760, "image", 1), {
    width: 760, height: 380, columns: 1, rows: 1, tileWidth: 760, tileHeight: 380,
  });
  assert.deepEqual(fitCell(800, 1600, "video", 1), {
    width: 500, height: 1000, columns: 1, rows: 1, tileWidth: 500, tileHeight: 1000,
  });
  assert.deepEqual(fitCell(400, 800, "dccon", 1), {
    width: 100, height: 200, columns: 1, rows: 1, tileWidth: 100, tileHeight: 200,
  });
  for (const kind of ["dccon", "image", "video"]) {
    const small = fitCell(37, 50, kind, 1);
    assert.equal(small.width, 37);
    assert.equal(small.height, 50);
    assert.equal(fitCell(20000, 3, kind, 1).height, 1);
  }
});

test("scene cells hold every tile in at most three columns", () => {
  for (const [kind, limit] of [["dccon", 160], ["image", 320], ["video", 320]]) {
    for (let frames = 2; frames <= 9; frames++) {
      const cell = fitCell(600, 1200, kind, frames);
      assert.ok(cell.columns >= 1 && cell.columns <= 3);
      assert.equal(cell.rows, Math.ceil(frames / cell.columns));
      assert.equal(cell.tileWidth, limit / 2);
      assert.equal(cell.tileHeight, limit);
      assert.equal(cell.width, cell.tileWidth * cell.columns);
      assert.equal(cell.height, cell.tileHeight * cell.rows);
      const small = fitCell(61, 19, kind, frames);
      assert.equal(small.tileWidth, 61);
      assert.equal(small.tileHeight, 19);
    }
  }
});

test("only ratios strictly above 2.5 are cut", () => {
  for (const height of [50, 249, 250]) {
    assert.deepEqual(sliceTall(100, height), [{ y: 0, height }]);
  }
  assert.ok(sliceTall(100, 251).length > 1);
});

test("tall slices cover every source row exactly once, even for odd dimensions", () => {
  for (const [width, height] of [[3, 17], [101, 253], [731, 19013], [1520, 50001]]) {
    const parts = sliceTall(width, height);
    let y = 0;
    for (const part of parts) {
      assert.equal(part.y, y);
      assert.ok(Number.isInteger(part.height) && part.height > 0);
      assert.ok(part.height / width <= 1.3);
      const cell = fitCell(width, part.height, "image", 1);
      assert.equal(cell.width, Math.min(width, 760));
      assert.ok(cell.height <= 1000);
      y += part.height;
    }
    assert.equal(y, height);
    assert.deepEqual(fitCell(width, height, "image", 1), fitCell(width, parts[0].height, "image", 1));
  }
});

const layout = { width: 100, maxHeight: 100, gap: 4, labelHeight: 10 };

test("packing uses the tallest labeled cell and allows exact fits on both axes", () => {
  const packer = new SheetPacker(layout);
  assert.deepEqual(packer.add({ width: 50, height: 40 }), { sheet: 0, x: 0, y: 0 });
  assert.deepEqual(packer.add({ width: 46, height: 5 }), { sheet: 0, x: 54, y: 0 });
  assert.deepEqual(packer.add({ width: 100, height: 36 }), { sheet: 0, x: 0, y: 54 });
  assert.deepEqual(packer.add({ width: 100, height: 90 }), { sheet: 1, x: 0, y: 0 });
});

test("a taller neighbor can require a new sheet even when the row has room", () => {
  const packer = new SheetPacker(layout);
  packer.add({ width: 100, height: 40 });
  assert.deepEqual(packer.add({ width: 40, height: 10 }), { sheet: 0, x: 0, y: 54 });
  assert.deepEqual(packer.add({ width: 40, height: 37 }), { sheet: 1, x: 0, y: 0 });
  assert.deepEqual(packer.add({ width: 40, height: 10 }), { sheet: 1, x: 44, y: 0 });
});

test("oversize cells fail without consuming space or shifting sheet numbers", () => {
  const packer = new SheetPacker(layout);
  packer.add({ width: 50, height: 40 });
  assert.throws(() => packer.add({ width: 101, height: 1 }), RangeError);
  assert.throws(() => packer.add({ width: 1, height: 91 }), RangeError);
  assert.deepEqual(packer.add({ width: 46, height: 40 }), { sheet: 0, x: 54, y: 0 });
});

test("two full-width webtoon slices fit per row without a sheet count cap", () => {
  const packer = new SheetPacker({ width: 1536, maxHeight: 1536, gap: 12, labelHeight: 24 });
  const cell = fitCell(760, 988, "image", 1);
  for (let i = 0; i < 201; i++) {
    assert.deepEqual(packer.add(cell), { sheet: Math.floor(i / 2), x: i % 2 * 772, y: 0 });
  }
});
