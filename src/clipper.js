// A bookmark that copies the post the person is already reading. Some sites
// refuse this Worker, so the person opens the page and hands the text to any AI.
// Everything runs in their browser: nothing is sent here or anywhere else.
//
// The client code is kept as text because bundlers may rewrite functions in
// ways that break Function#toString. Write it without line comments.
export const CLIPPER_SOURCE = String.raw`(() => {
  const one = (root, selector) => root.querySelector(selector);
  const squeeze = (text) => text.replace(/[ \t\u00a0]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  const flat = (node) => node ? squeeze(node.textContent).replace(/\s+/g, " ") : "";
  const BLOCK = /^(P|DIV|LI|UL|OL|BLOCKQUOTE|H[1-6]|TR|TABLE|SECTION|ARTICLE|PRE)$/;
  const SKIP = /^(SCRIPT|STYLE|NOSCRIPT|IFRAME|BUTTON|TEMPLATE|TEXTAREA|INPUT|SELECT)$/;
  const read = (node) => {
    if (node.nodeType === 3) return node.data.replace(/\s+/g, " ");
    if (node.nodeType !== 1 || SKIP.test(node.tagName)) return "";
    if (node.matches("[data-dc-ad-slot], [id^='ad_nv'], .coment_dccon_info")) return "";
    if (node.tagName === "BR") return "\n";
    if (node.tagName === "IMG" || node.tagName === "VIDEO") {
      const name = node.getAttribute("alt") || node.getAttribute("title") || "";
      if (/dccon/i.test(node.className + " " + (node.getAttribute("src") || ""))) return "[디시콘" + (name ? ": " + name : "") + "]";
      return node.tagName === "VIDEO" ? "[동영상]" : "[이미지]";
    }
    const text = Array.from(node.childNodes, read).join("");
    if (node.tagName === "A" && /^https?:/.test(node.href) && text.trim() && !text.includes(node.href)) return text + " (" + node.href + ")";
    return BLOCK.test(node.tagName) ? "\n" + text + "\n" : text;
  };
  const dcinside = () => {
    const body = one(document, ".write_div");
    if (!/(^|\.)dcinside\.com$/.test(location.hostname) || !body) return "";
    const head = one(document, ".gallview_head") || document;
    const writer = one(head, ".gall_writer");
    const date = one(head, ".gall_date");
    const lines = [
      "# " + [flat(one(head, ".title_headtext")), flat(one(head, ".title_subject")) || document.title].filter(Boolean).join(" "),
      "URL: " + location.href,
      [writer && (writer.dataset.nick || "") + (writer.dataset.ip ? " (" + writer.dataset.ip + ")" : ""),
        date && (date.title || flat(date)), flat(one(head, ".gall_count")), flat(one(head, ".gall_reply_num"))].filter(Boolean).join(" | "),
      "",
      squeeze(read(body)),
    ];
    const items = Array.from(document.querySelectorAll(".cmt_list li.ub-content")).filter((item) => !item.classList.contains("dory"));
    const comments = [];
    for (const item of items) {
      const content = one(item, ".usertxt, .comment_dccon");
      if (!content) continue;
      const author = one(item, ".gall_writer");
      const name = author ? (author.dataset.nick || flat(author)) + (author.dataset.ip ? " (" + author.dataset.ip + ")" : "") : "?";
      const texts = Array.from(item.querySelectorAll(".usertxt, .comment_dccon")).filter((node) => node.closest("li.ub-content") === item);
      const text = squeeze(texts.map(read).join(" ")).replace(/\n+/g, " / ");
      comments.push((item.closest(".reply_list") ? "  - ↳ " : "- ") + name + " [" + flat(one(item, ".date_time")) + "]: " + text);
    }
    const total = flat(one(document, "[id^='comment_total_']")) || String(comments.length);
    lines.push("", "## 댓글 (화면에 있는 " + comments.length + "개 / 전체 " + total + "개)", ...comments);
    return lines.join("\n");
  };
  const anyPage = () => {
    const picked = String(getSelection()).trim();
    const root = one(document, "article") || one(document, "main") || document.body;
    return "# " + document.title + "\nURL: " + location.href + "\n\n" + (picked || squeeze(root.innerText));
  };
  const result = String(getSelection()).trim() ? anyPage() : dcinside() || anyPage();

  const old = document.getElementById("mcp-clipper");
  if (old) old.remove();
  const host = document.createElement("div");
  host.id = "mcp-clipper";
  host.style.cssText = "all:initial;position:fixed;z-index:2147483647;top:16px;right:16px";
  const root = host.attachShadow({ mode: "open" });
  const make = (tag, css, text) => {
    const node = document.createElement(tag);
    node.style.cssText = css;
    if (text) node.textContent = text;
    return node;
  };
  const font = "font:14px/1.5 system-ui,sans-serif;";
  const button = font + "min-height:40px;padding:0 16px;border-radius:8px;cursor:pointer;border:1px solid #1f5f4a;";
  const panel = make("div", font + "box-sizing:border-box;width:min(420px,calc(100vw - 32px));padding:16px;border-radius:14px;background:#fff;color:#1b1f1d;box-shadow:0 8px 32px rgba(0,0,0,.28)");
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", "글 복사");
  const status = make("p", font + "margin:0 0 8px;font-weight:600", result.length.toLocaleString() + "자를 정리했습니다.");
  status.setAttribute("role", "status");
  const area = make("textarea", "box-sizing:border-box;width:100%;height:180px;padding:8px;border:1px solid #b9c2be;border-radius:8px;background:#fff;color:#1b1f1d;font:13px/1.5 system-ui,sans-serif");
  area.readOnly = true;
  area.value = result;
  area.setAttribute("aria-label", "정리한 글");
  const row = make("div", "display:flex;gap:8px;margin-top:12px");
  const copy = make("button", button + "background:#1f5f4a;color:#fff", "복사");
  const close = make("button", button + "background:#fff;color:#1f5f4a", "닫기");
  const done = () => { status.textContent = "복사했습니다. AI 채팅에 붙여 넣으십시오."; };
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(result);
      done();
    } catch {
      area.focus();
      area.select();
      if (document.execCommand("copy")) done();
      else status.textContent = "복사하지 못했습니다. 선택된 글을 직접 복사하십시오.";
    }
  };
  close.onclick = () => host.remove();
  row.append(copy, close);
  panel.append(status, area, row);
  root.append(panel);
  document.documentElement.append(host);
  copy.focus();
})()`;

export const CLIPPER_BOOKMARK = `javascript:${encodeURIComponent(`${CLIPPER_SOURCE};void 0`).replace(/'/g, "%27")}`;

const PAGE = `<!DOCTYPE html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>글 복사 북마크</title>
<style>
:root { color-scheme: light dark; --ink: #1b1f1d; --muted: #56605b; --page: #f6f8f7; --accent: #1f5f4a; --on-accent: #fff; }
@media (prefers-color-scheme: dark) { :root { --ink: #e8edea; --muted: #a3aea8; --page: #151917; --accent: #8fd3b8; --on-accent: #10231c; } }
body { margin: 0; background: var(--page); color: var(--ink); font: 17px/1.7 system-ui, sans-serif; word-break: keep-all; overflow-wrap: anywhere; }
main { max-width: 36rem; margin: 0 auto; padding: 4rem 1.25rem; }
h1 { margin: 0 0 1rem; font-size: 1.75rem; line-height: 1.3; }
.bookmark { display: inline-block; margin: 1rem 0; padding: .75rem 1.5rem; border-radius: 10px; background: var(--accent); color: var(--on-accent); font-weight: 600; text-decoration: none; cursor: grab; }
.bookmark:focus-visible { outline: 3px solid var(--ink); outline-offset: 3px; }
li { margin: .5rem 0; }
.note { color: var(--muted); font-size: .95rem; }
</style>
</head>
<body>
<main>
<h1>읽고 있는 글을 AI에게 넘기기</h1>
<p>아래 버튼을 북마크 도구 모음으로 끌어다 놓으십시오.</p>
<a class="bookmark" href="${CLIPPER_BOOKMARK}">글 복사</a>
<ol>
<li>파이어폭스에서 북마크 도구 모음이 보이지 않으면 Ctrl+Shift+B를 누르십시오.</li>
<li>디시인사이드 글을 열고 댓글이 나타날 때까지 기다리십시오.</li>
<li>북마크의 '글 복사'를 누르고, 나타난 창에서 '복사'를 누르십시오.</li>
<li>AI 채팅에 붙여 넣으십시오.</li>
</ol>
<p class="note">화면에 있는 댓글만 복사합니다. 댓글이 여러 페이지면 페이지마다 다시 누르십시오. 다른 사이트에서는 선택한 글이나 본문을 복사합니다.</p>
<p class="note">글은 브라우저 안에서만 정리하며, 이 서버로 보내지 않습니다.</p>
</main>
</body>
</html>`;

/** Serves the install page, or null when the request is for something else. */
export function clipperResponse(request, url) {
  if (request.method !== "GET" || url.pathname !== "/clip") return null;
  return new Response(PAGE, { headers: { "Content-Type": "text/html; charset=utf-8", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" } });
}
