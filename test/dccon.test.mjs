import test from "node:test";
import assert from "node:assert/strict";
import {
  extractDcconRefs, createDcconRegistry, dcinsideCommentMemoToText, dcconIdsInText,
  fetchDcinsideComments, selectContentImageUrls, fetchAndFormat,
} from "../src/index.js";
import { installFetch } from "./helpers/harness.mjs";

const BASE = "https://gall.dcinside.com/board/view/?id=x&no=1";
// The dccon host is joined from parts so code scanning does not read these test URLs as
// hostname patterns; they reach regular expressions only as HTML being parsed.
const DCCON_HOST = ["dcimg5", "dcinside", "com"].join(".");
const dccon = (no) => `https://${DCCON_HOST}/dccon.php?no=${no}`;
const A = dccon("AAA");
const B = dccon("BBB");
const BMP4 = `${B}8dc8c7e0`;
const C = dccon("CCC");
const VIDEO = `<video class="written_dccon" data-src="${B}" conalt="개추"><source src="${BMP4}" type="video/mp4"></video>`;

test("dccon: desktop and mobile refs use exact attributes and ignore placeholders", () => {
  const html = `<img class="written_dccon" src="${A.replace("https:", "")}" title="073">${VIDEO}
    <img src="https://nstatic.dcinside.com/dc/m/img/dccon_loading_nobg.png" data-original="${C}&amp;x=1" class="written_dccon lazy" alt="정지">
    <img src="https://nstatic.dcinside.com/dc/m/img/dccon_loading_nobg.png" data-original="https://nstatic.dcinside.com/dc/m/img/dccon_loading_nobg.png" data-gif=${B} data-mp4=${BMP4} class="written_dccon lazy" alt="움직임">`;
  const refs = extractDcconRefs(html, BASE);
  assert.equal(refs.length, 4);
  assert.equal(refs[0].url, A);
  assert.equal(refs[0].title, "073");
  assert.equal(refs[1].gif_url, B);
  assert.equal(refs[1].mp4_url, BMP4);
  assert.equal(refs[2].url, `${C}&x=1`);
  assert.equal(refs[3].url, B);
  assert.equal(refs[3].animated, true);
});

test("dccon: registry deduplicates no values and preserves registration order", () => {
  const registry = createDcconRegistry();
  assert.equal(registry.add({ title: "a", url: A }, { source: "body" }), "D1");
  assert.equal(registry.add({ title: "later", url: `https://other.invalid/x?no=AAA`, animated: true }, { source: "comment" }), "D1");
  assert.equal(registry.add({ title: "b", url: B }, { source: "comment", comment_no: "2" }), "D2");
  assert.deepEqual(registry.list().map((item) => item.id), ["D1", "D2"]);
  assert.equal(registry.get("D1").source, "body");
  assert.equal(registry.get("D1").animated, true);
});

test("dccon: comment memo emits both video and image markers without handler text", () => {
  const registry = createDcconRegistry();
  const memo = `<video class="written_dccon" data-src="${B}" alt="개추" onmousedown="secret_handler('${B}')"><source src="${BMP4}"></video><img class="written_dccon" src="${C}" title="개추">`;
  assert.equal(dcinsideCommentMemoToText(memo, registry), "[디시콘 D1: 개추 (움짤)] [디시콘 D2: 개추]");
});

test("dccon: comment dory advertisement is excluded", async () => {
  const page = `<input name="e_s_n_o" value="0123456789abcdef"><script>var _GALLTYPE_='G'</script>`;
  const stub = installFetch([{ url: "https://gall.dcinside.com/board/comment/", method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ total_cnt: 2, comments: [
    { no: 0, name: "댓글돌이", memo: '<div class="comment_dory clean"><img src="x">광고</div>' },
    { no: 1, name: "사람", memo: "정상" },
  ] }) }]);
  try {
    const data = await fetchDcinsideComments(BASE, page, new Map(), undefined, {});
    assert.equal(data.items.length, 1);
    assert.equal(data.items[0].memo, "정상");
  } finally { stub.restore(); }
});

test("dccon: content selector handles videos, mobile scope, prefix duplicates, and exclusions", () => {
  const original = "https://dcimg6.dcinside.co.kr/viewimage.php?id=x&no=ORIGINAL";
  const thumb = "https://dcimg2.dcinside.co.kr/viewimage.php?id=x&no=ORIGINALddb0fe";
  const gif = "https://dcimg6.dcinside.co.kr/viewimage.php?id=x&no=GIF";
  const outside = "https://dccdn11.dcinside.co.kr/viewimage.php?no=OUTSIDE";
  const desktop = `<meta property="og:image" content="${thumb}"><div class="write_div"><video data-src="${gif}"><source src="x.mp4"></video><img class="written_dccon" src="${A}"><img src="${original}"></div>`;
  assert.deepEqual(selectContentImageUrls(desktop, BASE, { max_images: 5 }), [gif, original], "document order");
  const mobile = `<img data-original="${outside}"><div class="thum-txtin"><img class="gif-mp4 lazy" data-original="loading.png" data-gif="${gif}"></div>`;
  assert.deepEqual(selectContentImageUrls(mobile, "https://m.dcinside.com/board/x/1", { max_images: 5 }), [gif]);
});

test("dccon: fetch selection follows page markers and max_dccons", async () => {
  const view = `<html><head><title>x</title></head><body><input name="e_s_n_o" value="0123456789abcdef"><script>var _GALLTYPE_='G'</script><div class="write_div"><p>본문은 충분히 긴 합성 테스트 문장입니다. 페이지 추출에 필요한 길이를 채웁니다.</p><img class="written_dccon" src="${A}" title="본문콘"></div></body></html>`;
  const comments = JSON.stringify({ total_cnt: 1, comments: [{ no: 1, name: "사람", memo: `<img class="written_dccon" src="${C}" title="댓글콘">` }] });
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  const stub = installFetch([
    { url: A, body: png, headers: { "content-type": "application/octet-stream" } },
    { url: C, body: png, headers: { "content-type": "application/octet-stream" } },
    { url: "https://gall.dcinside.com/board/comment/", method: "POST", body: comments, headers: { "content-type": "application/json" } },
    { url: "https://gall.dcinside.com/board/view/", body: view },
  ]);
  try {
    const result = await fetchAndFormat(BASE, "", { use_cache: false, include_images: false, include_dccons: true, max_dccons: 1 });
    assert.equal(result.imageContent.filter((block) => block.type === "image").length, 1);
    assert.match(result.text, /첨부하지 않은 디시콘 1개/);
    assert.equal(result.result.structured.dccons.length, 2);
    assert.deepEqual(result.result.structured.comments[0].dccons, ["D2"]);
    assert.equal(new Headers(stub.matching("dccon.php")[0].headers).get("Referer"), "https://gall.dcinside.com/");
    const textOnly = await fetchAndFormat(BASE, "", { use_cache: false, include_images: false, include_dccons: false });
    assert.equal(textOnly.imageContent.length, 0);
    assert.doesNotMatch(textOnly.text, /첨부하지 않은 디시콘/, "text-only callers get markers, not the URL list");
    assert.match(textOnly.text, /\[디시콘 D2: 댓글콘\]/);
  } finally { stub.restore(); }
});

test("dccon: lazy img data-src gives each dccon its own id and URL", () => {
  const placeholder = "https://nstatic.dcinside.com/dc/m/img/dccon_loading_nobg.png";
  const html = `<img class="written_dccon" src="${placeholder}" data-src="${A}"><img class="written_dccon" src="${placeholder}" data-src="${C}">`;
  const registry = createDcconRegistry();
  for (const ref of extractDcconRefs(html, BASE)) registry.add(ref, { source: "body" });
  assert.deepEqual(registry.list().map((item) => [item.id, item.url]), [["D1", A], ["D2", C]]);
  const blank = createDcconRegistry();
  assert.equal(blank.add({ title: "x" }), "D1");
  assert.equal(blank.add({ title: "y" }), "D2", "refs without a URL are never merged");
});

test("dccon: a later reference fills a missing URL and upgrades a still to the animated source", () => {
  const registry = createDcconRegistry();
  assert.equal(registry.add({ title: "mp4", mp4_url: `${A}&type=mp4` }, { source: "body" }), "D1");
  assert.equal(registry.add({ title: "gif", url: A, gif_url: A, animated: true }, { source: "comment" }), "D1");
  assert.equal(registry.get("D1").url, A);
  assert.equal(registry.get("D1").animated, true);
});

test("dccon: marker ids cut at a page boundary are not read as shorter ids", () => {
  assert.deepEqual(dcconIdsInText("a [디시콘 D2: 개추] b [디시콘 D3 (움짤)] c [디시콘 D4] d [디시콘 D1"), ["D2", "D3", "D4"]);
});
