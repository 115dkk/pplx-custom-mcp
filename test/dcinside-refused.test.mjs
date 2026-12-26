// DCinside refuses automated clients through Cloudflare. The refusal cannot be
// talked around, so the fetcher must stop asking and tell the model what to do.

import test from "node:test";
import assert from "node:assert/strict";

import { fetchPageWithFallbacks, isCloudflareInterstitial } from "../src/index.js";
import { installFetch, OFFLINE } from "./helpers/harness.mjs";

const POST = "https://gall.dcinside.com/board/view/?id=programming&no=1";
const page = (title) => `<html><head><title>${title}</title></head><body><noscript>Enable JavaScript and cookies to continue</noscript></body></html>`;
const isDcinside = (url) => ["gall.dcinside.com", "m.dcinside.com"].includes(new URL(url).hostname);
const FALLBACKS_EMPTY = [
  { url: "https://api.perplexity.ai/", body: '{"output":[],"results":[]}', headers: { "content-type": "application/json" } },
  { url: "https://archive.org/", body: '{"archived_snapshots":{}}', headers: { "content-type": "application/json" } },
  { url: "https://web.archive.org/", status: 404, body: "" },
];

for (const title of ["Just a moment...", "Attention Required! | Cloudflare"]) {
  test(`dcinside refused (${title}): one request, no challenge text, actionable guidance`, async () => {
    const stub = installFetch([{ url: isDcinside, status: 403, body: page(title) }, ...FALLBACKS_EMPTY]);
    try {
      const result = await fetchPageWithFallbacks(POST, "pplx-test", { ...OFFLINE });
      assert.equal(stub.calls.filter((c) => isDcinside(c.url)).length, 1);
      assert.equal(result.ok, false);
      assert.equal(result.source, "none");
      assert.deepEqual(result.meta, {});
      assert.match(result.text, /자동 접근을 거부/);
      assert.match(result.text, /브라우저로 열어/);
      assert.doesNotMatch(result.text, /Just a moment|Attention Required|Enable JavaScript/);
    } finally {
      stub.restore();
    }
  });
}

test("dcinside: an ordinary 403 still tries the mobile URL", async () => {
  const stub = installFetch([{ url: isDcinside, status: 403, body: page("오류") }, ...FALLBACKS_EMPTY]);
  try {
    await fetchPageWithFallbacks(POST, "pplx-test", { ...OFFLINE });
    assert.ok(stub.calls.some((c) => c.url.startsWith("https://m.dcinside.com/")));
  } finally {
    stub.restore();
  }
});

test("a page that merely uses the phrase as its title is not an interstitial", () => {
  assert.equal(isCloudflareInterstitial(200, page("Just a moment...")), false);
  assert.equal(isCloudflareInterstitial(403, page("Attention required: 공지")), false);
});
