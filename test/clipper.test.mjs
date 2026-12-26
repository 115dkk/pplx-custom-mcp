import test from "node:test";
import assert from "node:assert/strict";

import { CLIPPER_BOOKMARK, CLIPPER_SOURCE, clipperResponse } from "../src/clipper.js";

const get = (path, method = "GET") => {
  const url = `https://worker.example${path}`;
  return clipperResponse(new Request(url, { method }), new URL(url));
};

test("clipper: the bookmark decodes back to valid JavaScript", () => {
  const code = decodeURIComponent(CLIPPER_BOOKMARK.replace(/^javascript:/, ""));
  assert.equal(code, `${CLIPPER_SOURCE};void 0`);
  assert.doesNotThrow(() => new Function(code));
  assert.doesNotMatch(CLIPPER_BOOKMARK, /["'<>\s]/, "must be safe inside an href attribute");
});

test("clipper: the bookmark never sends the page anywhere", () => {
  assert.doesNotMatch(CLIPPER_SOURCE, /\bfetch\b|XMLHttpRequest|sendBeacon|WebSocket|new Image|\.cookie|localStorage/);
});

test("clipper: only GET /clip serves the install page", async () => {
  const response = get("/clip");
  assert.match(response.headers.get("content-type"), /text\/html/);
  assert.ok((await response.text()).includes(CLIPPER_BOOKMARK));
  assert.equal(get("/clip", "POST"), null);
  assert.equal(get("/other"), null);
});
