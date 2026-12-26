// Injected into the open page. The last expression is the injection result.
//
// Nothing here is specific to one site except the small DCinside section: the
// walker keeps every visible sentence and only drops page furniture in the
// "main" view, which the person can switch off by choosing the whole page.
//
// Links and media are written with private-use markers so that the reader can
// show or hide addresses without walking the page again:
//   \uE000 text \uE001 url \uE002      \uE003 media id \uE004
// Layout uses markers too, so that whitespace from the page's source can be
// told apart from spacing that carries meaning. tidy() and finish() consume them:
//   \uE005 kept space   \uE006 kept tab   \uE007 kept line break
//   \uE008 block edge (new line)          \uE009 paragraph edge (blank line)
(() => {
  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "LINK", "META", "HEAD", "INPUT", "SELECT", "TEXTAREA", "OBJECT", "EMBED", "AUDIO", "CANVAS", "PROGRESS", "METER", "DATALIST"]);
  const FURNITURE = "nav, footer, aside, dialog, [role=navigation], [role=banner], [role=contentinfo], [role=complementary], [role=search], [role=dialog], [role=alertdialog], [aria-modal=true], ins.adsbygoogle, [data-dc-ad-slot], [id^=ad_nv]";
  const LAZY = ["data-original", "data-src", "data-lazy-src", "data-url", "data-gif", "data-mp4"];
  const clean = (value) => String(value || "").replace(/[\uE000-\uE009]/g, "");
  const oneLine = (value) => clean(value).replace(/\s+/g, " ").trim();
  const isWeb = (url) => /^https?:/i.test(url);
  const absolute = (value, base) => {
    try { return new URL(value, base).href; } catch { return ""; }
  };
  // Images live in the page's realm or an iframe's, so compare tag names.
  const tagOf = (node) => (node.localName || "").toUpperCase();
  const styleOf = (node) => node.ownerDocument.defaultView?.getComputedStyle(node);

  const BLOCK = "\uE008";
  const PARAGRAPH = "\uE009";
  const keep = (text) => text.replace(/ /g, "\uE005").replace(/\t/g, "\uE006").replace(/\n/g, "\uE007");
  const finish = (text) => text.replace(/\uE005/g, " ").replace(/\uE006/g, "\t").replace(/\uE007/g, "\n");
  const tidy = (text) => text
    .replace(/[ \t\n\u00a0\uE008\uE009]+/g, (space) => {
      if (space.includes(PARAGRAPH) || space.split("\n").length > 2) return "\n\n";
      return space.includes("\n") || space.includes(BLOCK) ? "\n" : " ";
    })
    .trim();

  const createReader = ({ dropFurniture }) => {
    const media = [];
    const byUrl = new Map();
    const counts = { image: 0, dccon: 0, video: 0 };

    const addMedia = (kind, url, alt) => {
      const known = byUrl.get(url);
      if (known) return `\uE003${known.id}\uE004`;
      const item = { id: media.length + 1, kind, url, alt: oneLine(alt).slice(0, 200) };
      counts[kind]++;
      media.push(item);
      byUrl.set(url, item);
      return `\uE003${item.id}\uE004`;
    };

    const isDccon = (node, url) => {
      if (/\bdccon\b|written_dccon/i.test(node.getAttribute("class") || "")) return true;
      try {
        const { hostname, pathname } = new URL(url);
        return (hostname === "dcinside.com" || hostname.endsWith(".dcinside.com")) && /dccon/i.test(pathname);
      } catch { return false; }
    };

    const image = (node) => {
      const base = node.ownerDocument.baseURI;
      const alt = node.getAttribute("alt") || node.getAttribute("title") || "";
      const lazy = LAZY.map((name) => node.getAttribute(name)).find(Boolean);
      const shown = node.currentSrc || node.src || "";
      const placeholder = !shown || shown.startsWith("data:image/svg") || shown.startsWith("data:image/gif")
        || (node.complete && node.naturalWidth > 0 && node.naturalWidth <= 2);
      const url = placeholder && lazy ? absolute(lazy, base) : shown;
      if (!url || !(isWeb(url) || url.startsWith("data:image/") || url.startsWith("blob:"))) return alt ? ` ${clean(alt)} ` : "";
      const dccon = isDccon(node, url);
      const box = node.getBoundingClientRect();
      const natural = Math.max(node.naturalWidth || 0, node.naturalHeight || 0);
      const largest = Math.max(box.width, box.height) || natural;
      // Emoji and icons read better as their names than as attachments.
      if (!dccon && largest && largest < 40) return alt ? ` ${clean(alt)} ` : "";
      return ` ${addMedia(dccon ? "dccon" : "image", url, alt)} `;
    };

    const video = (node) => {
      const base = node.ownerDocument.baseURI;
      const source = node.currentSrc || node.getAttribute("src") || node.querySelector("source")?.getAttribute("src")
        || LAZY.map((name) => node.getAttribute(name)).find(Boolean) || "";
      const url = source ? absolute(source, base) : "";
      const alt = node.getAttribute("alt") || node.getAttribute("title") || node.getAttribute("aria-label") || "";
      if (isWeb(url)) return ` ${addMedia(isDccon(node, url) ? "dccon" : "video", url, alt)} `;
      const poster = node.getAttribute("poster");
      if (poster && isWeb(absolute(poster, base))) return ` ${addMedia("image", absolute(poster, base), alt || "동영상 미리보기")} `;
      return " [동영상] ";
    };

    const children = (node, context) => {
      let nodes = node.childNodes;
      if (node.shadowRoot) nodes = node.shadowRoot.childNodes;
      else if (tagOf(node) === "SLOT" && node.assignedNodes) {
        const assigned = node.assignedNodes({ flatten: true });
        if (assigned.length) nodes = assigned;
      }
      let text = "";
      for (const child of nodes) text += walk(child, context);
      return text;
    };

    const prefixLines = (text, first, rest) => keep(first) + tidy(text).replace(/[\n\uE007]/g, (end) => end + keep(rest));

    const table = (node, context) => {
      const rows = Array.from(node.rows || []);
      const nested = node.querySelector("table");
      const wide = rows.some((row) => row.cells.length > 1);
      // Layout tables hold whole documents in their cells; keep them as blocks.
      if (nested || !wide || rows.some((row) => Array.from(row.cells).some((cell) => cell.querySelector("p + p, ul, ol, pre, h1, h2, h3")))) {
        return BLOCK + children(node, context) + BLOCK;
      }
      const lines = rows
        .filter((row) => styleOf(row)?.display !== "none")
        .map((row) => `| ${Array.from(row.cells, (cell) => tidy(children(cell, context)).replace(/[\s\uE007]*[\n\uE007][\s\uE007]*/g, " / ").replace(/[\\|]/g, "\\$&")).join(" | ")} |`);
      if (lines.length > 1) lines.splice(1, 0, `|${" --- |".repeat(rows[0].cells.length)}`);
      const caption = node.caption ? `${oneLine(node.caption.textContent)}\n` : "";
      return PARAGRAPH + caption + lines.join("\n") + PARAGRAPH;
    };

    const walk = (node, context) => {
      if (node.nodeType === 3) {
        const text = clean(node.data);
        return context.pre ? text : text.replace(/[ \t\r\n\f]+/g, " ");
      }
      if (node.nodeType === 11) return children(node, context);
      if (node.nodeType !== 1) return "";
      const tag = tagOf(node);
      if (SKIP.has(tag) || node.id === "mcp-clipper") return "";
      if (tag === "BR") return "\n";
      if (tag === "HR") return `${PARAGRAPH}---${PARAGRAPH}`;
      if (dropFurniture && node.matches(FURNITURE)) return "";
      if (dropFurniture && tag === "HEADER" && !node.closest("article, main, [role=main]")) return "";
      const style = styleOf(node);
      if (style && style.display === "none") return "";
      if (style && (style.visibility === "hidden" || style.visibility === "collapse") && !node.children.length) return "";
      if (tag === "IMG") return image(node);
      if (tag === "VIDEO") return video(node);
      if (tag === "SVG") return node.querySelector("title") ? ` ${oneLine(node.querySelector("title").textContent)} ` : "";
      if (tag === "MATH") return ` ${oneLine(node.querySelector("annotation")?.textContent || node.textContent)} `;
      if (tag === "IFRAME" || tag === "FRAME") {
        let inner = null;
        try { inner = node.contentDocument; } catch { /* another origin */ }
        if (inner?.body) return PARAGRAPH + children(inner.body, context) + PARAGRAPH;
        const box = node.getBoundingClientRect();
        return isWeb(node.src) && box.width > 120 && box.height > 80 && !dropFurniture ? `${PARAGRAPH}[다른 사이트의 삽입 화면] ${node.src}${PARAGRAPH}` : "";
      }
      if (tag === "TABLE") return table(node, context);
      if (tag === "PRE") {
        const code = children(node, { ...context, pre: true }).replace(/^\n+|\s+$/g, "");
        return code ? `${PARAGRAPH}\`\`\`${keep(`\n${code}\n`)}\`\`\`${PARAGRAPH}` : "";
      }
      const text = children(node, context);
      if (!/[^\s\uE008\uE009]/.test(text)) return text;
      if (tag === "CODE" && !context.pre && !text.includes("\n")) return `\`${text.trim()}\``;
      const level = /^H([1-6])$/.exec(tag);
      if (level) return `${PARAGRAPH}${"#".repeat(Number(level[1]))} ${tidy(text).replace(/\s*\n\s*/g, " ")}${PARAGRAPH}`;
      if (tag === "A") {
        const url = node.href;
        const label = tidy(text);
        if (typeof url !== "string" || !isWeb(url) || url.split("#")[0] === location.href.split("#")[0] || !label.replace(/\uE003\d+\uE004/g, "").trim()) {
          return style?.display === "block" ? BLOCK + text + BLOCK : text;
        }
        const wrapped = label.includes("\n")
          ? `${label} \uE000\uE001${url}\uE002`
          : `${/^\s/.test(text) ? " " : ""}\uE000${label}\uE001${url}\uE002${/\s$/.test(text) ? " " : ""}`;
        return style && /^(block|flex|grid|list-item)$/.test(style.display) ? BLOCK + wrapped + BLOCK : wrapped;
      }
      if (tag === "LI") {
        const siblings = node.parentElement?.localName === "ol" ? Array.from(node.parentElement.children).filter((child) => child.localName === "li") : null;
        const marker = siblings ? `${(node.parentElement.start || 1) + siblings.indexOf(node)}. ` : "- ";
        return BLOCK + prefixLines(text, marker, "  ") + BLOCK;
      }
      if (tag === "BLOCKQUOTE") return PARAGRAPH + prefixLines(text, "> ", "> ") + PARAGRAPH;
      if (tag === "P") return PARAGRAPH + text + PARAGRAPH;
      if (style && /^(block|flex|grid|flow-root|list-item|table|table-row|table-caption)$/.test(style.display)) return BLOCK + text + BLOCK;
      if (style && /^(inline-block|inline-flex|inline-grid|table-cell)$/.test(style.display)) return ` ${text} `;
      return text;
    };

    return {
      read: (root) => finish(tidy(walk(root, { pre: false }))),
      result: (text) => ({ text, media, counts }),
    };
  };

  const plainLength = (text) => text.replace(/\uE001[^\uE002]*\uE002|[\uE000-\uE009]/g, "").length;

  const wholeView = () => {
    const reader = createReader({ dropFurniture: false });
    return reader.result(reader.read(document.body));
  };

  const dcinsideView = () => {
    const host = location.hostname;
    if (host !== "dcinside.com" && !host.endsWith(".dcinside.com")) return null;
    const body = document.querySelector(".write_div");
    if (!body) return null;
    const reader = createReader({ dropFurniture: true });
    const pick = (selector, root = document) => oneLine(root.querySelector(selector)?.textContent);
    const who = (node) => node ? oneLine(node.dataset.nick || node.textContent) + (node.dataset.ip ? ` (${clean(node.dataset.ip)})` : "") : "";
    const head = document.querySelector(".gallview_head") || document;
    const info = [who(head.querySelector(".gall_writer")), oneLine(head.querySelector(".gall_date")?.title) || pick(".gall_date", head), pick(".gall_count", head), pick(".gall_reply_num", head)];
    const lines = [`# ${[pick(".title_headtext", head), pick(".title_subject", head) || oneLine(document.title)].filter(Boolean).join(" ")}`, info.filter(Boolean).join(" | "), "", reader.read(body), ""];
    const comments = [];
    for (const item of document.querySelectorAll(".cmt_list li.ub-content")) {
      if (item.classList.contains("dory")) continue;
      const parts = Array.from(item.querySelectorAll(".usertxt, .coment_dccon_img, .coment_dccon_txt")).filter((part) => part.closest("li.ub-content") === item);
      if (!parts.length) continue;
      const text = parts.map((part) => reader.read(part)).join(" ").replace(/\n+/g, " / ");
      comments.push(`${item.closest(".reply_list") ? "  - ↳ " : "- "}${who(item.querySelector(".gall_writer")) || "?"} [${pick(".date_time", item)}]: ${text}`);
    }
    const total = pick("[id^=comment_total_]");
    lines.push(`## 댓글 (화면에 있는 ${comments.length}개${total ? ` / 전체 ${total}개` : ""})`, ...comments);
    return reader.result(lines.join("\n").replace(/\n{3,}/g, "\n\n").trim());
  };

  const mainView = () => {
    const site = dcinsideView();
    if (site) return site;
    const mains = Array.from(document.querySelectorAll("main, [role=main]")).filter((node) => styleOf(node)?.display !== "none" && !node.parentElement?.closest("main, [role=main]"));
    const read = (roots) => {
      const reader = createReader({ dropFurniture: true });
      return reader.result(roots.map((root) => reader.read(root)).filter(Boolean).join("\n\n"));
    };
    const pruned = read([document.body]);
    if (!mains.length) return pruned;
    const main = read(mains);
    // Some sites leave comments outside <main>; then the smaller root loses them.
    return plainLength(main.text) >= plainLength(pruned.text) * 0.6 ? main : pruned;
  };

  const selectionView = () => {
    const selection = getSelection();
    if (!selection || selection.isCollapsed || !String(selection).trim()) return null;
    // Cloned nodes have no computed style until they are attached, so the copy
    // sits off screen while it is read.
    const holder = document.createElement("div");
    holder.style.cssText = "position:absolute;left:-99999px;top:0;width:800px";
    for (let i = 0; i < selection.rangeCount; i++) holder.append(selection.getRangeAt(i).cloneContents());
    document.body.append(holder);
    try {
      const reader = createReader({ dropFurniture: false });
      const text = reader.read(holder);
      return text ? reader.result(text) : null;
    } finally {
      holder.remove();
    }
  };

  const whole = wholeView();
  const main = mainView();
  return {
    title: oneLine(document.title) || location.hostname,
    url: location.href,
    capturedAt: new Date().toISOString(),
    views: { selection: selectionView(), main: main.text ? main : whole, whole },
  };
})();
