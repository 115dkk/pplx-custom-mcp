import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import {
  fixture,
  fixtureJson,
  installFetch,
} from "../test/helpers/harness.mjs";

// Load the Worker extractors without requiring the MCP SDK in a Go checkout.
const src = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const start = src.indexOf("const VERSION");
const end = src.indexOf("const DATE_REGEX");
if (start < 0 || end <= start) throw Error("Worker module boundaries changed");
const names = `extractMetadata,htmlToText,extractSitePage,extractLinksFromMarkdown,
 extractNamuMirrorData,fetchDcinsideComments,createDcconRegistry,extractRedditPostData,
 buildRedditArchiveListing,extractHackerNewsItemData,extractHackerNewsFrontPageData,
 extractSourceForgeAlluraData,extractStackExchangeQuestionData,stackExchangeFeedToApiShape,
 extractSteamStoreData,NEWS_DOMAINS,MEDIAWIKI_DOMAINS`;
const js = await import(
  "data:text/javascript;base64," +
    Buffer.from(src.slice(start, end) + `\nexport {${names}}`).toString(
      "base64",
    )
);
const dir = new URL("../cli/testdata/goldens/", import.meta.url);
mkdirSync(dir, { recursive: true });
const save = (name, value) =>
  writeFileSync(
    new URL(`${name}.json`, dir),
    JSON.stringify(value, null, 2) + "\n",
  );
writeFileSync(
  new URL("../../internal/reader/domains.json", dir),
  JSON.stringify(
    { news: js.NEWS_DOMAINS, mediawiki: js.MEDIAWIKI_DOMAINS },
    null,
    2,
  ) + "\n",
);
const lines = (text) =>
  text
    .split(/\n+/)
    .map((x) => x.trim())
    .filter(Boolean);
function golden(name, url, page, body, comments = [], dccons = []) {
  const meta = { ...page.structured, ...page.meta };
  if (!meta.title || !body.length) throw Error(`Empty JS reference: ${name}`);
  const links = js.extractLinksFromMarkdown(page.text, url).map((x) => x.url);
  save(name, {
    url,
    title: meta.title,
    author: meta.author,
    body,
    comments,
    links,
    dccons,
  });
}
const cases = [
  ["generic-article", "https://example.com/blog/no-headless"],
  [
    "dcinside-view",
    "https://gall.dcinside.com/board/view/?id=programming&no=1234567",
    "dcinside",
  ],
  ["mediawiki-article", "https://k-wiki.kr/wiki/엣지_컴퓨팅", "mediawiki"],
  ["wikipedia-article", "https://en.wikipedia.org/wiki/Anycast", "mediawiki"],
  ["namu-article", "https://namu.wiki/w/서버리스", "namu"],
  ["namu-mirror-article", "https://namu.wiki/w/거울%20시험", "mirror"],
  ["news-htmlbody", "https://www.khan.co.kr/article/1", "news"],
  ["news-jsonld", "https://www.yna.co.kr/view/AKR20260730000100001", "news"],
  ["youtube-player", "https://www.youtube.com/watch?v=abc123", "youtube"],
  ["steam-app", "https://store.steampowered.com/app/2200310/"],
];
for (const [name, url, kind] of cases) {
  const html = fixture(name + ".html"),
    reg = js.createDcconRegistry();
  let page,
    comments = [];
  if (kind === "mirror") {
    page = js.extractNamuMirrorData(html, url);
    page.meta = { title: page.title };
  } else if (kind) {
    page = js.extractSitePage(url, html, kind, "balanced", {
      dccon_registry: reg,
    });
  } else {
    page = {
      meta: js.extractMetadata(html),
      text: js.htmlToText(html, "balanced", {
        base_url: url,
        include_links: true,
      }),
    };
    if (name === "steam-app")
      page.meta.title = js.extractSteamStoreData(
        url,
        html,
        page.text,
        page.meta,
      ).name;
  }
  if (kind === "dcinside") {
    const stub = installFetch([
      {
        url: "https://gall.dcinside.com/board/comment/",
        body: fixture("dcinside-comments.json"),
      },
    ]);
    try {
      const thread = await js.fetchDcinsideComments(
        url,
        html,
        new Map(),
        undefined,
        { dccon_registry: reg },
      );
      comments = thread.items.map((c) => ({
        author: c.name,
        depth: c.depth,
        text: c.memo.replace(/\[디시콘 (D\d+):[^\]]+\]/g, "[디시콘 $1]"),
      }));
    } finally {
      stub.restore();
    }
  }
  let body = lines(page.text).filter(
    (s) =>
      !/^(# |Site: |Author: |Published: |Channel: |Keywords: |최근 수정 시각: |Source: |Section: |Updated: )/.test(
        s,
      ),
  );
  if (name === "steam-app") body = body.slice(body.indexOf("About This Game"));
  if (kind === "namu" || name === "generic-article") body.shift(); // <head> title, not body
  if (kind === "news") body = body.filter((x) => !x.startsWith("Summary: "));
  golden(
    name,
    url,
    page,
    body,
    comments,
    reg.list().map(({ id, title, url }) => ({ id, title, url })),
  );
}
for (const archive of [false, true]) {
  const post = archive
    ? js.buildRedditArchiveListing(
        fixtureJson("reddit-archive-post.json").data[0],
        fixtureJson("reddit-archive-comments.json").data,
      )
    : fixtureJson("reddit-post.json");
  const url = post[0].data.children[0].data.url;
  const page = js.extractRedditPostData(url, JSON.stringify(post));
  golden(
    archive ? "reddit-archive" : "reddit-post",
    url,
    page,
    lines(page.text.split("Top comments")[0])
      .slice(2)
      .filter((x) => !x.startsWith("[C") && !x.includes("comments:")),
    page.structured.comments.map((c) => ({ author: c.author, text: c.body })),
  );
}
{
  const url = "https://news.ycombinator.com/item?id=9007";
  const p = js.extractHackerNewsItemData(url, fixtureJson("hn-item.json"));
  const comments = [
    ...p.text.matchAll(
      /^( *)\[C\d+\] (\S+) \([^\n]+?\): ([\s\S]*?)(?=^ *\[C\d+\] |(?![\s\S]))/gm,
    ),
  ].map(([, indent, author, text]) => ({
    author,
    depth: indent.length / 2,
    text: text.trim(),
  }));
  if (comments.length !== p.structured.comments_shown)
    throw Error("HN comment format changed");
  golden(
    "hn-item",
    url,
    p,
    lines(p.text.split("Top comments:")[0]).slice(2),
    comments,
  );
  const front = js.extractHackerNewsFrontPageData(
    "https://news.ycombinator.com/",
    fixtureJson("hn-front.json"),
  );
  golden(
    "hn-front",
    "https://news.ycombinator.com/",
    front,
    lines(front.text).slice(1),
  );
}
for (const feed of [false, true]) {
  const url =
    "https://stackoverflow.com/questions/" +
    (feed ? "11227809" : "100/example");
  const { question, answers } = feed
    ? js.stackExchangeFeedToApiShape(fixture("stackexchange-feed.xml"))
    : {
        question: fixtureJson("stackexchange-question.json"),
        answers: fixtureJson("stackexchange-answers.json"),
      };
  const p = js.extractStackExchangeQuestionData(url, question, answers);
  const items = p.text.split(/\[A\d+\][^\n]+\n/);
  golden(
    feed ? "stackexchange-feed" : "stackexchange-question",
    url,
    p,
    lines(items[0].split("Answers (sorted")[0]).slice(2),
    p.structured.answers.map((a, i) => ({
      author: a.author,
      text: items[i + 1].trim(),
    })),
  );
}
{
  const url = "https://sourceforge.net/p/exampleproj/wiki/Home/";
  const p = js.extractSourceForgeAlluraData(
    url,
    fixtureJson("sourceforge-wiki.json"),
  );
  golden("sourceforge-wiki", url, p, lines(p.text).slice(2));
}
