export const KIND_LABEL = { image: "이미지", dccon: "디시콘", video: "동영상" };

/** Turns the extractor's markers into the text a person pastes. */
export function renderText(page, view, { links }) {
  const media = new Map(view.media.map((item) => [String(item.id), item]));
  const body = view.text
    .replace(/\uE003(\d+)\uE004/g, (_, id) => {
      const item = media.get(id);
      return item ? `[${KIND_LABEL[item.kind]} ${item.id}${item.alt ? `: ${item.alt}` : ""}]` : "";
    })
    .replace(/\uE000([^\uE001]*)\uE001([^\uE002]*)\uE002/g, (_, label, url) => {
      if (!links) return label;
      if (!label) return `<${url}>`;
      return label === url ? url : `[${label}](${url.replace(/\(/g, "%28").replace(/\)/g, "%29")})`;
    });
  return `제목: ${page.title}\nURL: ${page.url}\n가져온 시각: ${page.capturedAt}\n\n${body}\n`;
}

/** Cuts at a line break where possible. Joining the parts gives back the text. */
export function splitText(text, limit) {
  const parts = [];
  let start = 0;
  while (text.length - start > limit) {
    let end = text.lastIndexOf("\n", start + limit - 1) + 1;
    if (end <= start + limit / 2) {
      end = start + limit;
      const code = text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end--;
    }
    parts.push(text.slice(start, end));
    start = end;
  }
  parts.push(text.slice(start));
  return parts;
}
