import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { renderText, splitText } from "../extension/format.js";

const page = { title: "제목", url: "https://example.com/a", capturedAt: "2026-12-26T00:00:00.000Z" };
const view = {
  text: "앞 \uE000링크\uE001https://example.com/b_(c)\uE002 \uE0031\uE004 \uE0032\uE004",
  media: [{ id: 1, kind: "image", url: "https://example.com/1.png", alt: "" }, { id: 2, kind: "dccon", url: "https://example.com/2", alt: "개추" }],
};

test("extension: links and media markers become readable text", () => {
  const text = renderText(page, view, { links: true });
  assert.match(text, /\[링크\]\(https:\/\/example\.com\/b_%28c%29\) \[이미지 1\] \[디시콘 2: 개추\]/);
  assert.doesNotMatch(text, /[\uE000-\uE009]/);
});

test("extension: link addresses can be left out without losing their labels", () => {
  const text = renderText(page, view, { links: false });
  assert.match(text, /앞 링크 \[이미지 1\]/);
  assert.doesNotMatch(text, /b_/);
});

test("extension: parts join back into exactly the same text", () => {
  const long = `${"가나다라 ".repeat(30)}\n`.repeat(20) + "😀".repeat(500);
  for (const limit of [101, 1000]) {
    const parts = splitText(long, limit);
    assert.equal(parts.join(""), long);
    assert.ok(parts.every((part) => part.length <= limit && !/^[\udc00-\udfff]/.test(part)));
  }
});

test("extension: broad site access stays optional and nothing is collected", () => {
  const manifest = JSON.parse(readFileSync(new URL("../extension/manifest.json", import.meta.url), "utf8"));
  assert.equal(manifest.host_permissions, undefined);
  assert.deepEqual(manifest.optional_host_permissions, ["<all_urls>"]);
  assert.deepEqual(manifest.browser_specific_settings.gecko.data_collection_permissions, { required: ["none"] });
});

test("extension: sheet labels use the same names as the text", async () => {
  const { labelFor } = await import("../extension/media.js");
  assert.equal(labelFor([{ id: 3, kind: "video" }]), "동영상 3");
  assert.equal(labelFor([{ id: 4, kind: "dccon" }, { id: 9, kind: "dccon" }]), "디시콘 4, 9");
});
