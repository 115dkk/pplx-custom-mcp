import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { inspectGif, detectAnimation, buildGifFrameSheet } from "./animation.js";

// ── Config ──────────────────────────────────────────────────────────

const VERSION = "1.6.0";
const CHROME_MAJOR = 157;
const DESKTOP_CHROME_UA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_MAJOR}.0.0.0 Safari/537.36`;
const IOS_SAFARI_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1";

const PERPLEXITY_TIMEOUT_MS = 30_000;
const FETCH_PER_ATTEMPT_MS = 8_000;
const FETCH_TOTAL_BUDGET_MS = 25_000;
const FETCH_DEADLINE_MS = 40_000;
const TOOL_DEADLINE_MS = 50_000;
const FETCH_MAX_CHARS_DEFAULT = 8_000;
const FETCH_MAX_CHARS_LIMIT = 32_000;
const FETCH_URL_MAX_LENGTH = 4_096;
// A hostile or misconfigured origin must not make a 128 MB Worker buffer an
// unbounded response before the extractor has a chance to trim it.
const FETCH_RESPONSE_MAX_BYTES = 4 * 1024 * 1024;
const SERVER_REDIRECT_LIMIT = 5;
const SPA_SHELL_THRESHOLD = 200;
const SIMPLE_CHALLENGE_BODY_SCAN_LIMIT = 80_000;
// looksBlocked strips inline script/style from this much source, then inspects
// the first BLOCK_SCAN_LIMIT characters of what is left.
const BLOCK_SCAN_SOURCE_LIMIT = 200_000;
const BLOCK_SCAN_LIMIT = 4_000;
const CLIENT_REDIRECT_LIMIT = 2;
const CACHE_TTL_SECONDS_DEFAULT = 300;
const FETCH_MANY_LIMIT = 5;
const SEARCH_FETCH_TOP_K_LIMIT = 5;
const STEAM_ADULT_AGE = { day: "1", month: "January", year: "1988" };

// note: robots.txt intentionally not honored — this is a fetch utility, not a crawler.
const USER_AGENTS = [
  // Googlebot first: many SPA sites pre-render for SEO.
  "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
  // Desktop Chrome.
  DESKTOP_CHROME_UA,
  // iOS Safari (mobile-light variants of paywalled/heavy sites).
  IOS_SAFARI_UA,
];

// Perplexity documents this as its user-requested fetch identity. Unlike the
// indexing bot, it generally ignores robots.txt. NamuWiki currently serves
// /w/?rev= to this UA while refusing /raw/?rev= even from a local browser.
const NAMU_USER_AGENTS = [
  "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Perplexity-User/1.0; +https://perplexity.ai/perplexity-user)",
  ...USER_AGENTS,
];

const DCINSIDE_USER_AGENTS = [
  "dcinside.app",
  "dcinside.app",
  DESKTOP_CHROME_UA,
  IOS_SAFARI_UA,
];

const REDDIT_USER_AGENTS = [
  DESKTOP_CHROME_UA,
  IOS_SAFARI_UA,
  `perplexity-mcp/${VERSION} public Reddit JSON fallback`,
];

const CLEANING_MODES = ["strict", "balanced", "raw-ish"];
const SITE_PRESETS = ["auto", "none", "steam", "reddit", "dcinside", "namu", "mediawiki", "sage", "sourceforge", "youtube", "github", "news"];
const SOURCE_PROFILES = ["general", "community", "official", "academic", "reviews", "korean_forums", "news", "steam"];

const DOCUMENT_EXT_RE = /\.(pdf|doc|docx|ppt|pptx|xls|xlsx|csv|tsv)(?:[?#]|$)/i;
const DOCUMENT_CONTENT_RE = /(application\/pdf|application\/msword|application\/vnd\.openxmlformats|application\/vnd\.ms-|application\/octet-stream|text\/csv|text\/tab-separated-values)/i;

function isNonPublicIpv4(hostname) {
  const parts = hostname.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) return false;
  const octets = parts.map(Number);
  if (octets.some((part) => part > 255)) return true;
  const [a, b, c] = octets;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

function isNonPublicIpv6(hostname) {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host.includes(":")) return false;
  const halves = host.split("::");
  if (halves.length > 2) return true;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves[1] ? halves[1].split(":") : [];
  if (halves.length === 1 && left.length !== 8) return true;
  const fill = halves.length === 2 ? 8 - left.length - right.length : 0;
  if (fill < 0) return true;
  const rawGroups = [...left, ...Array(fill).fill("0"), ...right];
  if (rawGroups.length !== 8 || rawGroups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return true;
  const groups = rawGroups.map((group) => Number.parseInt(group, 16));
  const allZero = groups.every((group) => group === 0);
  const loopback = groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1;
  const ipv4Mapped = groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
  return (
    allZero ||
    loopback ||
    ipv4Mapped ||
    (groups[0] & 0xfe00) === 0xfc00 || // unique-local fc00::/7
    (groups[0] & 0xffc0) === 0xfe80 || // link-local fe80::/10
    (groups[0] & 0xff00) === 0xff00 || // multicast ff00::/8
    (groups[0] === 0x2001 && groups[1] === 0x0db8) || // documentation
    (groups[0] === 0x2001 && groups[1] === 0x0002) || // benchmarking
    groups[0] === 0x2002 // 6to4 can encode non-public IPv4 targets
  );
}

function isSafeFetchUrl(value) {
  try {
    if (String(value).length > FETCH_URL_MAX_LENGTH) return false;
    const target = new URL(value);
    if (target.protocol !== "http:" && target.protocol !== "https:") return false;
    if (target.username || target.password) return false;
    const hostname = target.hostname.toLowerCase().replace(/\.$/, "");
    if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost")) return false;
    if (isNonPublicIpv4(hostname) || isNonPublicIpv6(hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

/** @type {Array<[string, string, string[], string[], string[]?]>} */
const NEWS_SOURCE_ROWS = [
  ["News1", "KR", ["ko"], ["news1.kr"], ["뉴스1"]],
  ["Newsis", "KR", ["ko"], ["newsis.com"], ["뉴시스"]],
  ["Yonhap News Agency", "KR", ["ko"], ["yna.co.kr"], ["Yonhap", "Yonhap News", "연합뉴스"]],
  ["Kyunghyang Shinmun", "KR", ["ko"], ["khan.co.kr"], ["Khan", "Kyunghyang", "경향신문"]],
  ["Kukmin Ilbo", "KR", ["ko"], ["kmib.co.kr"], ["국민일보"]],
  ["The Dong-A Ilbo", "KR", ["ko"], ["donga.com"], ["Dong-A Ilbo", "Donga", "동아일보"]],
  ["Munhwa Ilbo", "KR", ["ko"], ["munhwa.com"], ["문화일보"]],
  ["Seoul Shinmun", "KR", ["ko"], ["seoul.co.kr"], ["서울신문"]],
  ["Segye Ilbo", "KR", ["ko"], ["segye.com"], ["세계일보"]],
  ["Chosun Ilbo", "KR", ["ko"], ["chosun.com"], ["Chosun", "조선일보"]],
  ["JoongAng Ilbo", "KR", ["ko"], ["joongang.co.kr"], ["JoongAng", "중앙일보"]],
  ["The Hankyoreh", "KR", ["ko"], ["hani.co.kr"], ["Hankyoreh", "한겨레"]],
  ["Hankook Ilbo", "KR", ["ko"], ["hankookilbo.com"], ["한국일보"]],
  ["Money Today", "KR", ["ko"], ["mt.co.kr"], ["머니투데이"]],
  ["Maeil Business Newspaper", "KR", ["ko"], ["mk.co.kr"], ["Maeil Business", "매일경제"]],
  ["Seoul Economic Daily", "KR", ["ko"], ["sedaily.com"], ["Seoul Economy", "서울경제"]],
  ["Asia Economy", "KR", ["ko"], ["asiae.co.kr"], ["아시아경제"]],
  ["Edaily", "KR", ["ko"], ["edaily.co.kr"], ["이데일리"]],
  ["The Korea Economic Daily", "KR", ["ko"], ["hankyung.com"], ["Hankyung", "한국경제"]],
  ["Herald Economy", "KR", ["ko"], ["heraldcorp.com"], ["헤럴드경제"]],
  ["Sports Donga", "KR", ["ko"], ["sports.donga.com"], ["스포츠동아"]],
  ["Sports Seoul", "KR", ["ko"], ["sportsseoul.com"], ["스포츠서울"]],
  ["Sports Chosun", "KR", ["ko"], ["sports.chosun.com"], ["스포츠조선"]],
  ["Sports Kyunghyang", "KR", ["ko"], ["sports.khan.co.kr"], ["스포츠경향"]],
  ["Ilgan Sports", "KR", ["ko"], ["isplus.com"], ["일간스포츠"]],
  ["Kyeonggi Ilbo", "KR", ["ko"], ["kyeonggi.com"], ["경기일보"]],
  ["Kyeongin Ilbo", "KR", ["ko"], ["kyeongin.com"], ["경인일보"]],
  ["Gyeonggi Shinmun", "KR", ["ko"], ["kgnews.co.kr"], ["경기신문"]],
  ["Kiho Ilbo", "KR", ["ko"], ["kihoilbo.co.kr"], ["기호일보"]],
  ["Kangwon Ilbo", "KR", ["ko"], ["kwnews.co.kr"], ["강원일보"]],
  ["Kangwon Domin Ilbo", "KR", ["ko"], ["kado.net"], ["강원도민일보"]],
  ["Daejeon Ilbo", "KR", ["ko"], ["daejonilbo.com"], ["대전일보"]],
  ["Joongdo Ilbo", "KR", ["ko"], ["joongdo.co.kr"], ["중도일보"]],
  ["Chungcheong Today", "KR", ["ko"], ["cctoday.co.kr"], ["충청투데이"]],
  ["Jungbu Maeil", "KR", ["ko"], ["jbnews.com"], ["중부매일"]],
  ["Maeil Shinmun", "KR", ["ko"], ["imaeil.com"], ["매일신문"]],
  ["Yeongnam Ilbo", "KR", ["ko"], ["yeongnam.com"], ["영남일보"]],
  ["Kyongbuk Ilbo", "KR", ["ko"], ["kyongbuk.co.kr"], ["경북일보"]],
  ["Busan Ilbo", "KR", ["ko"], ["busan.com"], ["부산일보"]],
  ["Kookje Shinmun", "KR", ["ko"], ["kookje.co.kr"], ["국제신문"]],
  ["Gyeongsang Ilbo", "KR", ["ko"], ["ksilbo.co.kr"], ["경상일보"]],
  ["Ulsan Maeil", "KR", ["ko"], ["iusm.co.kr"], ["울산매일"]],
  ["Gyeongnam Shinmun", "KR", ["ko"], ["knnews.co.kr"], ["경남신문"]],
  ["Gyeongnam Domin Ilbo", "KR", ["ko"], ["idomin.com"], ["경남도민일보"]],
  ["Kwangju Ilbo", "KR", ["ko"], ["kwangju.co.kr"], ["광주일보"]],
  ["Jeonnam Ilbo", "KR", ["ko"], ["jnilbo.com"], ["전남일보"]],
  ["Jeonbuk Ilbo", "KR", ["ko"], ["jjan.kr"], ["전북일보"]],
  ["Jeonbuk Domin Ilbo", "KR", ["ko"], ["domin.co.kr"], ["전북도민일보"]],
  ["Jeju Ilbo", "KR", ["ko"], ["jejunews.com"], ["제주일보"]],
  ["Halla Ilbo", "KR", ["ko"], ["ihalla.com"], ["한라일보"]],
  ["KBS", "KR", ["ko"], ["kbs.co.kr"], ["KBS News", "한국방송공사"]],
  ["MBC", "KR", ["ko"], ["imbc.com", "mbc.co.kr"], ["MBC News", "문화방송"]],
  ["SBS", "KR", ["ko"], ["sbs.co.kr"], ["SBS News"]],
  ["EBS", "KR", ["ko"], ["ebs.co.kr"], []],
  ["JTBC", "KR", ["ko"], ["jtbc.co.kr"], []],
  ["MBN", "KR", ["ko"], ["mbn.co.kr"], []],
  ["TV Chosun", "KR", ["ko"], ["tvchosun.com"], ["TV조선"]],
  ["Channel A", "KR", ["ko"], ["ichannela.com"], ["채널A"]],
  ["YTN", "KR", ["ko"], ["ytn.co.kr"], []],
  ["Yonhap News TV", "KR", ["ko"], ["yonhapnewstv.co.kr"], ["연합뉴스TV"]],
  ["KNN", "KR", ["ko"], ["knn.co.kr"], []],
  ["TBC", "KR", ["ko"], ["tbc.co.kr"], []],
  ["KBC", "KR", ["ko"], ["ikbc.co.kr"], []],
  ["TJB", "KR", ["ko"], ["tjb.co.kr"], []],
  ["UBC", "KR", ["ko"], ["ubc.co.kr"], []],
  ["JTV", "KR", ["ko"], ["jtv.co.kr"], []],
  ["CJB", "KR", ["ko"], ["cjb.co.kr"], []],
  ["G1", "KR", ["ko"], ["g1tv.co.kr"], ["G1 TV"]],
  ["JIBS", "KR", ["ko"], ["jibs.co.kr"], []],
  ["Gyeongin Broadcasting", "KR", ["ko"], ["ifm.kr"], ["경인방송"]],
  ["OBS", "KR", ["ko"], ["obsnews.co.kr"], ["OBS Gyeongin TV", "OBS경인TV"]],
  ["Financial Times", "GB", ["en"], ["ft.com"], ["FT.com", "파이낸셜 타임즈"]],
  ["The Times", "GB", ["en"], ["thetimes.com", "times.co.uk"], ["더 타임즈"]],
  ["The Guardian", "GB", ["en"], ["theguardian.com"], ["Guardian", "더 가디언"]],
  ["BBC", "GB", ["en"], ["bbc.com", "bbc.co.uk"], ["BBC News"]],
  ["The Independent", "GB", ["en"], ["independent.co.uk"], ["Independent"]],
  ["Reuters", "GB", ["en"], ["reuters.com"], ["로이터"]],
  ["The Telegraph", "GB", ["en"], ["telegraph.co.uk"], ["Daily Telegraph"]],
  ["The Economist", "GB", ["en"], ["economist.com"], []],
  ["ITV", "GB", ["en"], ["itv.com"], ["ITV News"]],
  ["Channel 4", "GB", ["en"], ["channel4.com"], ["Channel 4 News"]],
  ["Channel 5", "GB", ["en"], ["channel5.com"], []],
  ["Sky News", "GB", ["en"], ["sky.com"], []],
  ["Wired", "GB", ["en"], ["wired.com"], []],
  ["The New York Times", "US", ["en"], ["nytimes.com"], ["New York Times", "NYTimes", "NYT", "뉴욕 타임즈"]],
  ["The Wall Street Journal", "US", ["en"], ["wsj.com"], ["Wall Street Journal", "WSJ", "월스트리트 저널"]],
  ["The Washington Post", "US", ["en"], ["washingtonpost.com"], ["Washington Post", "WaPo", "워싱턴 포스트"]],
  ["Time", "US", ["en"], ["time.com"], ["Time Magazine", "Time.com"]],
  ["CNN", "US", ["en"], ["cnn.com"], []],
  ["Associated Press", "US", ["en"], ["apnews.com"], ["AP News", "AP"]],
  ["The Atlantic", "US", ["en"], ["theatlantic.com"], []],
  ["Bloomberg", "US", ["en"], ["bloomberg.com"], []],
  ["Forbes", "US", ["en"], ["forbes.com"], []],
  ["ABC News", "US", ["en"], ["abcnews.go.com"], []],
  ["CBS News", "US", ["en"], ["cbsnews.com"], []],
  ["PBS", "US", ["en"], ["pbs.org"], ["PBS NewsHour"]],
  ["NBC News", "US", ["en"], ["nbcnews.com"], []],
  ["MSNBC", "US", ["en"], ["msnbc.com"], []],
  ["NPR", "US", ["en"], ["npr.org"], []],
  ["CNBC", "US", ["en"], ["cnbc.com"], []],
  ["The New Yorker", "US", ["en"], ["newyorker.com"], []],
  ["Politico", "US", ["en"], ["politico.com"], []],
  ["The Hill", "US", ["en"], ["thehill.com"], []],
  ["Fox News", "US", ["en"], ["foxnews.com"], []],
  ["The Globe and Mail", "CA", ["en"], ["theglobeandmail.com"], []],
  ["CBC", "CA", ["en"], ["cbc.ca"], ["CBC News"]],
  ["Neue Zurcher Zeitung", "CH", ["de"], ["nzz.ch"], ["NZZ", "노이에 취르허 차이퉁"]],
  ["Le Monde", "FR", ["fr"], ["lemonde.fr"], ["르몽드"]],
  ["AFP", "FR", ["fr"], ["afp.com"], ["Agence France-Presse"]],
  ["Le Figaro", "FR", ["fr"], ["lefigaro.fr"], []],
  ["France 24", "FR", ["fr", "en"], ["france24.com"], []],
  ["Liberation", "FR", ["fr"], ["liberation.fr"], ["Libération"]],
  ["Deutsche Welle", "DE", ["de", "en"], ["dw.com"], ["DW"]],
  ["ZDF", "DE", ["de"], ["zdf.de"], []],
  ["ARD", "DE", ["de"], ["ard.de", "tagesschau.de"], ["Tagesschau"]],
  ["Frankfurter Allgemeine Zeitung", "DE", ["de"], ["faz.net"], ["FAZ", "Frankfurter Allgemeine"]],
  ["Der Spiegel", "DE", ["de"], ["spiegel.de"], ["Spiegel"]],
  ["Die Zeit", "DE", ["de"], ["zeit.de"], []],
  ["El Pais", "ES", ["es"], ["elpais.com"], ["El País"]],
  ["El Mundo", "ES", ["es"], ["elmundo.es"], []],
  ["Al Jazeera", "QA", ["en", "ar"], ["aljazeera.com"], ["알 자지라"]],
  ["Haaretz", "IL", ["en", "he"], ["haaretz.com"], []],
  ["The Jerusalem Post", "IL", ["en"], ["jpost.com"], ["Jerusalem Post"]],
  ["Kyodo News", "JP", ["ja", "en"], ["kyodonews.net", "kyodo.co.jp"], ["교도통신"]],
  ["NHK", "JP", ["ja"], ["nhk.or.jp"], []],
  ["Yomiuri Shimbun", "JP", ["ja"], ["yomiuri.co.jp"], ["Yomiuri", "요미우리"]],
  ["Asahi Shimbun", "JP", ["ja"], ["asahi.com"], ["Asahi", "아사히"]],
  ["Mainichi Shimbun", "JP", ["ja"], ["mainichi.jp"], ["Mainichi", "마이니치"]],
  ["Nikkei", "JP", ["ja"], ["nikkei.com"], ["니혼게이자이"]],
  ["Nippon TV", "JP", ["ja"], ["ntv.co.jp"], ["닛폰 테레비"]],
  ["TV Asahi", "JP", ["ja"], ["tv-asahi.co.jp"], ["테레비 아사히"]],
  ["TBS", "JP", ["ja"], ["tbs.co.jp"], ["TBS TV"]],
  ["TV Tokyo", "JP", ["ja"], ["tv-tokyo.co.jp"], ["테레비 도쿄"]],
  ["Fuji TV", "JP", ["ja"], ["fujitv.co.jp"], ["후지 테레비"]],
  ["South China Morning Post", "HK", ["en"], ["scmp.com"], ["SCMP"]],
  ["The Straits Times", "SG", ["en"], ["straitstimes.com"], ["Straits Times"]],
  ["CNA", "SG", ["en"], ["channelnewsasia.com"], ["Channel NewsAsia"]],
  ["ABC Australia", "AU", ["en"], ["abc.net.au"], ["Australian Broadcasting Corporation"]],
  ["SBS Australia", "AU", ["en"], ["sbs.com.au"], []],
  ["The Times of India", "IN", ["en"], ["timesofindia.indiatimes.com", "indiatimes.com"], ["Times of India"]],
];

const NEWS_AUTO_ALIAS_DENYLIST = new Set(["time"]);

const NEWS_SOURCES = NEWS_SOURCE_ROWS.map(([site, country, languages, domains, aliases = []]) => ({
  site,
  country,
  languages,
  domains,
  aliases: [...new Set([site, ...aliases, ...domains])].filter((alias) => !NEWS_AUTO_ALIAS_DENYLIST.has(String(alias).toLowerCase())),
}));

const NEWS_DOMAINS = [...new Set(NEWS_SOURCES.flatMap((source) => source.domains))];
// Sites that render MediaWiki markup, so #mw-content-text / .mw-parser-output
// extraction applies. Matching is suffix-based, which covers every language
// subdomain (en.wikipedia.org, ko.wikipedia.org, …) from one entry.
// A miss is cheap: extractMediaWikiArticleData returns null when the expected
// containers are absent and the page falls back to generic extraction.
const MEDIAWIKI_DOMAINS = [
  "k-wiki.kr",
  // Wikimedia family
  "wikipedia.org",
  "wikimedia.org",
  "wiktionary.org",
  "wikiquote.org",
  "wikibooks.org",
  "wikisource.org",
  "wikinews.org",
  "wikiversity.org",
  "wikivoyage.org",
  "wikidata.org",
  // Large MediaWiki hosts
  "fandom.com",
  "miraheze.org",
  "wiki.gg",
  "gamepedia.com",
  // Korean MediaWiki wikis
  "librewiki.net",
  "lunawiki.kr",
];
const SAGE_DOMAINS = ["journals.sagepub.com"];
const SOURCEFORGE_DOMAINS = ["sourceforge.net"];

const NEWS_PROFILE_DOMAINS = [
  "reuters.com",
  "apnews.com",
  "bbc.com",
  "nytimes.com",
  "wsj.com",
  "washingtonpost.com",
  "bloomberg.com",
  "cnn.com",
  "theguardian.com",
  "ft.com",
  "yna.co.kr",
  "newsis.com",
  "news1.kr",
  "khan.co.kr",
  "chosun.com",
  "joongang.co.kr",
  "hani.co.kr",
  "hankyung.com",
  "mk.co.kr",
  "ytn.co.kr",
];

const SEARCH_PROFILE_DEFAULTS = {
  community: {
    search_domain_filter: ["reddit.com", "quora.com", "stackexchange.com", "stackoverflow.com", "news.ycombinator.com", "youtube.com"],
    note: "community profile: forum/Q&A/social domains",
  },
  official: {
    search_domain_filter: ["-reddit.com", "-quora.com", "-medium.com", "-substack.com", "-youtube.com"],
    note: "official profile: excludes common user-generated domains",
  },
  academic: {
    search_domain_filter: ["arxiv.org", "nih.gov", "nature.com", "science.org", "springer.com", "ieee.org", ".edu"],
    note: "academic profile: papers, journals, .edu, and research institutions",
  },
  reviews: {
    search_domain_filter: ["steamcommunity.com", "store.steampowered.com", "metacritic.com", "opencritic.com", "youtube.com", "reddit.com"],
    note: "reviews profile: stores, review aggregators, video/community reviews",
  },
  korean_forums: {
    country: "KR",
    search_language_filter: ["ko"],
    search_domain_filter: ["dcinside.com", "fmkorea.com", "ruliweb.com", "theqoo.net", "clien.net", "ppomppu.co.kr", "arca.live", "inven.co.kr"],
    note: "korean_forums profile: Korean community domains",
  },
  news: {
    search_domain_filter: NEWS_PROFILE_DOMAINS,
    note: "news profile: mainstream news domains",
  },
  steam: {
    search_domain_filter: ["store.steampowered.com", "steamcommunity.com"],
    note: "steam profile: Steam Store and Steam Community",
  },
};

const AUTO_SEARCH_SOURCE_PRESETS = [
  {
    name: "reddit",
    domains: ["reddit.com"],
    terms: [/\breddit\b/i, /레딧/i, /\br\/[A-Za-z0-9_]+\b/i],
    note: "auto source preset: Reddit",
  },
  {
    name: "dcinside",
    domains: ["dcinside.com"],
    languages: ["ko"],
    country: "KR",
    terms: [/\bdcinside\b/i, /디시(?:인사이드)?/i, /마이너\s*갤러리/i],
    note: "auto source preset: DCinside",
  },
  {
    name: "namu",
    domains: ["namu.wiki"],
    languages: ["ko"],
    country: "KR",
    terms: [/\bnamu(?:\s*wiki)?\b/i, /나무위키/i],
    note: "auto source preset: NamuWiki",
  },
  {
    name: "steam",
    domains: ["store.steampowered.com", "steamcommunity.com"],
    terms: [/\bsteam\b/i, /스팀/i, /steampowered/i, /steamcommunity/i],
    note: "auto source preset: Steam",
  },
  {
    name: "youtube",
    domains: ["youtube.com", "youtu.be"],
    terms: [/\byoutube\b/i, /youtu\.be/i, /유튜브/i],
    note: "auto source preset: YouTube",
  },
  {
    name: "github",
    domains: ["github.com"],
    terms: [/\bgithub\b/i, /깃허브/i],
    note: "auto source preset: GitHub",
  },
];

// ── Text cleanup ────────────────────────────────────────────────────

const HTML_ENTITIES = [
  [/&nbsp;|&#160;/g, " "],
  [/&amp;/g, "&"],
  [/&lt;/g, "<"],
  [/&gt;/g, ">"],
  [/&quot;/g, '"'],
  [/&#39;|&apos;/g, "'"],
];

/** @type {Array<[RegExp, string]>} */
const BASE_STRUCTURAL_PATTERNS = [];

/** @type {Array<[RegExp, string]>} */
const BALANCED_STRUCTURAL_PATTERNS = [
  ...BASE_STRUCTURAL_PATTERNS,
  [/<noscript[\s\S]*?<\/noscript>/gi, ""],
  [/<iframe[\s\S]*?<\/iframe>/gi, ""],
  [/<svg[\s\S]*?<\/svg>/gi, ""],
  [/<canvas[\s\S]*?<\/canvas>/gi, ""],
  [/<form[\s\S]*?<\/form>/gi, ""],
  [/<button[\s\S]*?<\/button>/gi, ""],
  [/<select[\s\S]*?<\/select>/gi, ""],
  [/<textarea[\s\S]*?<\/textarea>/gi, ""],
  [/<input\b[^>]*>/gi, ""],
  [/<label[\s\S]*?<\/label>/gi, ""],
  [/<(nav|footer|aside|header)[\s\S]*?<\/\1>/gi, ""],
];

/** @type {Array<[RegExp, string]>} */
const STRICT_STRUCTURAL_PATTERNS = [
  ...BALANCED_STRUCTURAL_PATTERNS,
  [/<dialog[\s\S]*?<\/dialog>/gi, ""],
  [/<menu[\s\S]*?<\/menu>/gi, ""],
];

// Sentence-bounded so a single literal "cookie" mention in body doesn't nuke a paragraph.
/** @type {Array<[RegExp, string]>} */
const JUNK_PATTERNS = [
  [/(we use cookies|cookie policy|accept (all )?cookies|쿠키 (사용|정책|동의))[^.\n]{0,200}\.?/gi, ""],
  [/(subscribe to (our )?newsletter|sign up for[^.\n]{0,80}newsletter|뉴스레터 (구독|신청))[^.\n]{0,200}\.?/gi, ""],
  [/(skip to (main )?content|jump to (content|navigation|search)|메인 콘텐츠로 건너뛰기|toggle the table of contents)/gi, ""],
  [/(share on (facebook|twitter|x|kakao)|공유하기)/gi, ""],
  [/(loading\.\.\.|로딩 중\.\.\.)/gi, ""],
  [/^\s*(홈|메인|home)\s*[>›»][^\n]{1,80}$/gim, ""],
];

const UI_LINE_PATTERNS = [
  /^(accept|accept all|agree|allow|continue|continue reading|dismiss|got it|i agree|load more|log in|login|menu|next|ok|previous|read more|reject|save|search|share|show more|sign in|subscribe)$/i,
  /^(계속|검색|공유|구독|닫기|더보기|동의|모두 동의|메뉴|로그인|수락|신청|아니요|예|이전|저장|취소|확인)$/i,
];

function isLikelyUiLine(line) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 40) return false;
  return UI_LINE_PATTERNS.some((re) => re.test(trimmed));
}

function decodeEntities(s) {
  let out = s;
  for (const [re, rep] of HTML_ENTITIES) out = out.replace(re, rep);
  // Numeric entities: &#160; / &#x00A0;
  out = out.replace(/&#(\d+);/g, (_, code) => {
    try { return String.fromCodePoint(parseInt(code, 10)); } catch { return " "; }
  });
  out = out.replace(/&#x([0-9a-fA-F]+);/g, (_, code) => {
    try { return String.fromCodePoint(parseInt(code, 16)); } catch { return " "; }
  });
  return out;
}

function normalizeCleaningMode(mode) {
  return CLEANING_MODES.includes(mode) ? mode : "balanced";
}

function findHtmlTagStart(lower, tagName, fromIndex) {
  const marker = `<${tagName}`;
  let index = lower.indexOf(marker, fromIndex);
  while (index >= 0) {
    const boundary = lower[index + marker.length] || "";
    if (!boundary || /[\s/>]/.test(boundary)) return index;
    index = lower.indexOf(marker, index + marker.length);
  }
  return -1;
}

function findHtmlTagEnd(lower, tagName, fromIndex) {
  const marker = `</${tagName}`;
  let index = lower.indexOf(marker, fromIndex);
  while (index >= 0) {
    const boundary = lower[index + marker.length] || "";
    if (!boundary || /[\s>]/.test(boundary)) {
      const end = lower.indexOf(">", index + marker.length);
      return end >= 0 ? end + 1 : -1;
    }
    index = lower.indexOf(marker, index + marker.length);
  }
  return -1;
}

function stripHtmlElementBlocks(value, tagNames) {
  const source = String(value || "");
  const lower = source.toLowerCase();
  let output = "";
  let cursor = 0;
  while (cursor < source.length) {
    let start = -1;
    let tagName = "";
    for (const candidateTag of tagNames) {
      const candidateStart = findHtmlTagStart(lower, candidateTag, cursor);
      if (candidateStart >= 0 && (start < 0 || candidateStart < start)) {
        start = candidateStart;
        tagName = candidateTag;
      }
    }
    if (start < 0) break;
    const openEnd = lower.indexOf(">", start + tagName.length + 1);
    if (openEnd < 0) break;
    const closeEnd = findHtmlTagEnd(lower, tagName, openEnd + 1);
    output += source.slice(cursor, start);
    cursor = closeEnd >= 0 ? closeEnd : openEnd + 1;
  }
  return output + source.slice(cursor);
}

function stripRawTextElements(value) {
  return stripHtmlElementBlocks(value, ["script", "style"]);
}

function structuralPatternsForMode(mode) {
  const normalized = normalizeCleaningMode(mode);
  if (normalized === "raw-ish") return BASE_STRUCTURAL_PATTERNS;
  if (normalized === "strict") return STRICT_STRUCTURAL_PATTERNS;
  return BALANCED_STRUCTURAL_PATTERNS;
}

function cleanText(s, mode = "balanced") {
  if (!s) return "";
  let out = String(s).replace(/\r\n?/g, "\n");
  const normalized = normalizeCleaningMode(mode);
  if (normalized !== "raw-ish") {
    for (const [re, rep] of JUNK_PATTERNS) out = out.replace(re, rep);
  }
  if (normalized === "strict" || normalized === "balanced") {
    out = out
      .split("\n")
      .filter((line) => !isLikelyUiLine(line))
      .join("\n");
  }
  // Collapse whitespace-only lines and tab/space runs.
  out = out.replace(/[ \t]+/g, " ");
  out = out.replace(/\n[ \t]+/g, "\n");
  out = out.replace(/\n{3,}/g, "\n\n");
  return out.trim();
}

function normalizeLinkHref(href, baseUrl = "") {
  const raw = decodeEntities(String(href || "")).trim();
  if (!raw || /^(?:javascript|data|blob):/i.test(raw)) return "";
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return raw;
  if (!baseUrl) return raw;
  try {
    return new URL(raw, baseUrl).toString();
  } catch {
    return raw;
  }
}

function markdownLinkText(text) {
  return String(text || "")
    .replace(/\s+/g, " ")
    .replace(/[\[\]]/g, "")
    .trim();
}

// Links are shown with percent-encoded UTF-8 decoded: a link to 대한민국 reads
// as itself instead of %EB%8C%80%ED%95%9C..., which on a Korean wiki page cuts
// the body several-fold. This only changes display. The URL parser re-encodes
// the same bytes, so the readable link fetches the same resource.
//
// Only runs of non-ASCII escapes are decoded. ASCII escapes (%20 %2F %3F %23
// %25 ...) keep their meaning as path, query and fragment boundaries. A run
// that is not valid UTF-8 (legacy EUC-KR) stays encoded, and so does one that
// decodes to a control, format (bidi override, zero-width) or space character,
// so a link can neither change meaning nor disguise where it points.
const NON_ASCII_ESCAPE_RUN_RE = /(?:%[89a-f][0-9a-f])+/gi;
const HIDDEN_URL_CHAR_RE = /[\p{C}\p{Z}]/u;

function readableUrl(url) {
  return String(url || "").replace(NON_ASCII_ESCAPE_RUN_RE, (run) => {
    let decoded;
    try {
      decoded = decodeURIComponent(run);
    } catch {
      return run;
    }
    return HIDDEN_URL_CHAR_RE.test(decoded) ? run : decoded;
  });
}

function markdownLinkUrl(url) {
  return readableUrl(url).replace(/</g, "%3C").replace(/>/g, "%3E").trim();
}

// A label that is itself a URL (an anchor with no text, or text that repeats
// its href) gets the same readable form as the destination.
function readableLinkLabel(label) {
  const text = String(label || "");
  return /^\s*[a-z][a-z0-9+.-]*:\/\//i.test(text) ? readableUrl(text) : text;
}

function markdownLink(label, url) {
  const safeUrl = markdownLinkUrl(url);
  const safeLabel = markdownLinkText(readableLinkLabel(label)) || safeUrl;
  return safeUrl ? `[${safeLabel}](<${safeUrl}>)` : safeLabel;
}

// A Markdown link destination is either <...>, which may contain parentheses
// (NamuWiki titles such as 미러(웹사이트) often do), or a bare run with no
// whitespace or ')'. Group 1: preceding char, 2: label, 3: <...> form, 4: bare.
const MARKDOWN_LINK_RE = /(^|[^!])\[([^\]\n]{1,400})\]\(\s*(?:<([^<>\n]+)>|([^)\s]+))(?:\s+["'][^"']*["'])?\s*\)/g;
const MARKDOWN_LINK_OR_IMAGE_RE = /!?\[([^\]\n]{0,400})\]\(\s*(?:<[^<>\n]+>|[^)\s]+)(?:\s+["'][^"']*["'])?\s*\)/g;
const ANGLE_AUTOLINK_RE = /<((?:https?:\/\/|mailto:|tel:)[^>\s]+)>/gi;

// Index of the '>' that closes the tag opening at `start`, skipping any '>'
// inside a quoted attribute value, or -1. One forward pass.
function findTagOpenEnd(source, start) {
  let quote = "";
  for (let i = start + 1; i < source.length; i++) {
    const char = source[i];
    if (quote) {
      if (char === quote) quote = "";
    } else if (char === "\"" || char === "'") {
      quote = char;
    } else if (char === ">") {
      return i;
    }
  }
  return -1;
}

function anchorToMarkdown(rawAttrs, inner, includeLinks, baseUrl) {
  const label = fragmentToText(inner);
  if (!includeLinks) return ` ${label || inner} `;
  const href = normalizeLinkHref(parseAttributes(rawAttrs).href, baseUrl);
  if (!href) return ` ${label || inner} `;
  return ` ${markdownLink(label || href, href)} `;
}

// Anchors are found by scanning forward rather than with a regular expression.
// Attribute values may contain '>' (Brunch writes data-tiara-action-name="본문
// 하단 > 키워드 클릭"), which cuts a [^>]* pattern short and leaks the rest of
// the attribute into the link label, while a quote-aware pattern backtracks
// quadratically on malformed markup.
function htmlLinksToMarkdown(html, { include_links = false, base_url = "" } = {}) {
  const source = String(html || "");
  const lower = source.toLowerCase();
  const output = [];
  let cursor = 0;
  while (cursor < source.length) {
    const start = findHtmlTagStart(lower, "a", cursor);
    if (start < 0) break;
    const openEnd = findTagOpenEnd(source, start);
    if (openEnd < 0) break;
    const closeEnd = findHtmlTagEnd(lower, "a", openEnd + 1);
    if (closeEnd < 0) break;
    const closeStart = lower.lastIndexOf("</a", closeEnd);
    output.push(
      source.slice(cursor, start),
      anchorToMarkdown(source.slice(start + 2, openEnd), source.slice(openEnd + 1, closeStart), include_links, base_url)
    );
    cursor = closeEnd;
  }
  output.push(source.slice(cursor));
  return output.join("");
}

function stripMarkdownLinks(text) {
  return String(text || "")
    .replace(MARKDOWN_LINK_OR_IMAGE_RE, "$1")
    .replace(ANGLE_AUTOLINK_RE, "$1");
}

function cleanMarkdownText(markdown, mode = "balanced", opts = {}) {
  let out = String(markdown || "").replace(/\r\n?/g, "\n");
  out = htmlLinksToMarkdown(out, opts);
  if (opts.include_links === false) out = stripMarkdownLinks(out);
  return cleanText(out, mode);
}

function extractLinksFromMarkdown(text, baseUrl = "", limit = 80) {
  const links = [];
  const seen = new Set();
  const add = (label, href) => {
    const url = readableUrl(normalizeLinkHref(href, baseUrl));
    if (!url || seen.has(url)) return;
    seen.add(url);
    links.push({ text: markdownLinkText(readableLinkLabel(label)) || url, url });
  };

  let rest = String(text || "");
  for (const match of rest.matchAll(MARKDOWN_LINK_RE)) {
    add(match[2], match[3] ?? match[4]);
    if (links.length >= limit) return links;
  }
  // The later passes see only text outside Markdown links, so a destination
  // is not picked up again, cut short at its first parenthesis.
  rest = rest.replace(MARKDOWN_LINK_RE, "$1 ");
  for (const match of rest.matchAll(ANGLE_AUTOLINK_RE)) {
    add(match[1], match[1]);
    if (links.length >= limit) return links;
  }
  rest = rest.replace(ANGLE_AUTOLINK_RE, " ");
  for (const match of rest.matchAll(/\bhttps?:\/\/[^\s<>()\]]+/gi)) {
    add(match[0], match[0].replace(/[.,;:!?]+$/g, ""));
    if (links.length >= limit) return links;
  }
  return links;
}

function stripHtmlTagsQuoteAware(input) {
  const source = String(input || "");
  const output = [];
  let textStart = 0;
  let i = 0;

  while (i < source.length) {
    if (source[i] !== "<") {
      i++;
      continue;
    }

    const after = source.slice(i + 1, i + 9).toLowerCase();
    if (after.startsWith("!--")) {
      output.push(source.slice(textStart, i), " ");
      const end = source.indexOf("-->", i + 4);
      if (end < 0) return output.join("");
      i = end + 3;
      textStart = i;
      continue;
    }
    if (["https:", "http:", "mailto:", "tel:", "ftp:"].some((scheme) => after.startsWith(scheme))) {
      i++;
      continue;
    }
    if (!/[a-zA-Z!/?]/.test(source[i + 1] || "")) {
      i++;
      continue;
    }

    output.push(source.slice(textStart, i));
    const tagStart = i;
    i++;
    let quote = "";
    while (i < source.length) {
      const char = source[i];
      if (quote) {
        if (char === quote) quote = "";
      } else if (char === "\"" || char === "'") {
        quote = char;
      } else if (char === ">") {
        output.push(" ");
        i++;
        textStart = i;
        break;
      }
      i++;
    }
    if (i >= source.length && textStart <= tagStart) {
      const remainder = source.slice(tagStart);
      output.push(remainder.includes(">") ? remainder.replace(/<[^>]+>/g, " ") : remainder);
      textStart = source.length;
    }
  }
  output.push(source.slice(textStart));
  return output.join("");
}

function htmlToText(html, mode = "balanced", opts = {}) {
  let out = stripRawTextElements(String(html || "").replace(/\r\n?/g, "\n"));
  for (const [re, rep] of structuralPatternsForMode(mode)) out = out.replace(re, rep);
  out = htmlLinksToMarkdown(out, opts);
  out = out.replace(/<br\s*\/?>/gi, "\n");
  out = out.replace(/<\/(p|div|li|h[1-6]|tr|article|section)>/gi, "\n");
  out = stripHtmlTagsQuoteAware(out);
  out = decodeEntities(out);
  return cleanText(out, mode);
}

// ── Metadata extraction (SPA fallback) ──────────────────────────────

function tagAttribute(tag, attrName) {
  const re = new RegExp(`${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\\x60]+))`, "i");
  const match = tag.match(re);
  return match ? decodeEntities(match[1] ?? match[2] ?? match[3] ?? "").trim() : "";
}

function findMetaContent(html, keys) {
  const keySet = new Set(keys.map((k) => k.toLowerCase()));
  for (const match of html.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = match[0];
    const name = (tagAttribute(tag, "name") || tagAttribute(tag, "property") || tagAttribute(tag, "itemprop")).toLowerCase();
    if (keySet.has(name)) return tagAttribute(tag, "content");
  }
  return "";
}

function findMetaContents(html, keys) {
  const keySet = new Set(keys.map((k) => k.toLowerCase()));
  const values = [];
  for (const match of html.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = match[0];
    const name = (tagAttribute(tag, "name") || tagAttribute(tag, "property") || tagAttribute(tag, "itemprop")).toLowerCase();
    if (!keySet.has(name)) continue;
    const content = tagAttribute(tag, "content");
    if (content) values.push(content);
  }
  return [...new Set(values)];
}

function findLinkHref(html, rel) {
  for (const match of html.matchAll(/<link\b[^>]*>/gi)) {
    const tag = match[0];
    const relValue = tagAttribute(tag, "rel").toLowerCase();
    if (relValue.split(/\s+/).includes(rel.toLowerCase())) return tagAttribute(tag, "href");
  }
  return "";
}

function extractMetadata(html) {
  const meta = {
    title: "",
    description: "",
    jsonLd: "",
    noscript: "",
    canonical: "",
    author: "",
    published: "",
    modified: "",
    siteName: "",
    type: "",
  };

  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (titleMatch) meta.title = decodeEntities(titleMatch[1]).replace(/\s+/g, " ").trim();

  if (!meta.title) meta.title = findMetaContent(html, ["og:title", "twitter:title"]);
  meta.description = findMetaContent(html, ["og:description", "twitter:description", "description"]);
  meta.canonical = findLinkHref(html, "canonical");
  meta.author = findMetaContent(html, ["author", "article:author"]);
  meta.published = findMetaContent(html, ["article:published_time", "datePublished", "date", "pubdate", "publishdate"]);
  meta.modified = findMetaContent(html, ["article:modified_time", "dateModified", "lastmod", "last-modified"]);
  meta.siteName = findMetaContent(html, ["og:site_name", "application-name"]);
  meta.type = findMetaContent(html, ["og:type"]);

  const jsonLdMatches = [...html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script\s*>/gi)];
  if (jsonLdMatches.length) {
    const parts = [];
    for (const m of jsonLdMatches) {
      try {
        const parsed = JSON.parse(m[1].trim());
        const pickText = (v) => {
          if (typeof v === "string") return v;
          if (Array.isArray(v)) return v.map(pickText).filter(Boolean).join(" ");
          if (v && typeof v === "object") {
            if (!meta.author && typeof v.author === "object" && typeof v.author.name === "string") meta.author = v.author.name;
            if (!meta.published && typeof v.datePublished === "string") meta.published = v.datePublished;
            if (!meta.modified && typeof v.dateModified === "string") meta.modified = v.dateModified;
            if (!meta.type && typeof v["@type"] === "string") meta.type = v["@type"];
            return ["headline", "name", "description", "articleBody", "text"]
              .map((k) => v[k]).filter((x) => typeof x === "string").join(" ");
          }
          return "";
        };
        const text = pickText(parsed);
        if (text) parts.push(text);
      } catch { /* skip malformed */ }
    }
    meta.jsonLd = parts.join("\n").trim();
  }

  const noscriptMatches = [...html.matchAll(/<noscript[^>]*>([\s\S]*?)<\/noscript>/gi)];
  if (noscriptMatches.length) {
    meta.noscript = noscriptMatches.map((m) => htmlToText(m[1])).join("\n").trim();
  }

  return meta;
}

// ── Direct fetch with UA rotation + JS bypass ───────────────────────

const HARD_CHALLENGE_RE = /(g-recaptcha|hcaptcha|cf-turnstile|data-sitekey|arkoselabs|funcaptcha|solve captcha|enter the characters|press and hold)/i;
const SIMPLE_CHALLENGE_RE = /\b(continue|verify|proceed|start|confirm|submit|unlock|i am human|i'm human|not a robot)\b|(?:계속|확인|입장|인증|검증|제출|시작|로봇이 아닙니다|사람입니다)/i;

function parseAttributes(raw) {
  const attrs = {};
  const attrRe = /([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>`]+)))?/g;
  let match;
  while ((match = attrRe.exec(raw || ""))) {
    const name = match[1].toLowerCase();
    const value = match[2] ?? match[3] ?? match[4] ?? "";
    attrs[name] = decodeEntities(value).trim();
  }
  return attrs;
}

function fragmentToText(html) {
  return decodeEntities(
    stripRawTextElements(html)
      .replace(/<[^>]+>/g, " ")
  ).replace(/\s+/g, " ").trim();
}

function getSetCookieHeaders(headers) {
  if (typeof headers.getSetCookie === "function") {
    const values = headers.getSetCookie();
    if (Array.isArray(values) && values.length) return values;
  }
  const combined = headers.get("set-cookie");
  return combined ? combined.split(/,(?=\s*[^;,=\s]+=)/g) : [];
}

function storeResponseCookies(cookieJar, headers) {
  if (!cookieJar) return;
  for (const setCookie of getSetCookieHeaders(headers)) {
    const pair = setCookie.split(";")[0]?.trim();
    if (!pair) continue;
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1);
    if (/;\s*max-age=0(?:\D|$)/i.test(setCookie) || /;\s*expires=thu,\s*01 jan 1970/i.test(setCookie)) {
      cookieJar.delete(name);
    } else {
      cookieJar.set(name, value);
    }
  }
}

function cookieHeader(cookieJar) {
  if (!cookieJar || cookieJar.size === 0) return "";
  return [...cookieJar.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
}

// Header sets a real browser sends alongside a navigation request. Several
// Cloudflare-fronted sites (namu.wiki among them) answer 403 to a request that
// carries only a browser User-Agent but none of the fetch-metadata or client
// hints that browser would also send — the mismatch is the signal, not the UA.
//
// The hints have to agree with the UA: Googlebot and app UAs send neither
// Sec-Fetch-* nor sec-ch-ua, and Safari sends Sec-Fetch-* but no client hints.
// Claiming Chrome hints under a Googlebot UA is a worse tell than sending none.
const NAVIGATION_ACCEPT =
  "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8";

// Fetch metadata differs per request kind; sending navigation metadata on an
// XHR is itself a mismatch, so each call site declares what it is doing.
const SEC_FETCH_BY_KIND = {
  navigate: {
    "Sec-Fetch-Dest": "document",
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Site": "none",
    "Sec-Fetch-User": "?1",
    "Upgrade-Insecure-Requests": "1",
  },
  form: {
    "Sec-Fetch-Dest": "document",
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Site": "same-origin",
    "Sec-Fetch-User": "?1",
    "Upgrade-Insecure-Requests": "1",
  },
  xhr: {
    "Sec-Fetch-Dest": "empty",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Site": "same-origin",
  },
};

function chromeSecChUa(major) {
  const chars = [" ", "(", ":", "-", ".", "/", ")", ";", "=", "?", "_"];
  const versions = ["8", "99", "24"];
  const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
  const grease = [`Not${chars[major % 11]}A${chars[(major + 1) % 11]}Brand`, versions[major % 3]];
  const chromium = ["Chromium", String(major)];
  const chrome = ["Google Chrome", String(major)];
  const order = orders[major % 6];
  const list = Array(3);
  list[order[0]] = grease;
  list[order[1]] = chromium;
  list[order[2]] = chrome;
  return list.map(([brand, version]) => `"${brand}";v="${version}"`).join(", ");
}

const CHROME_CLIENT_HINTS = {
  "sec-ch-ua": chromeSecChUa(CHROME_MAJOR),
  "sec-ch-ua-mobile": "?0",
  "sec-ch-ua-platform": '"Windows"',
};

function browserRequestHeaders(ua, kind) {
  const agent = String(ua || "");
  // Crawlers and in-app clients send neither fetch metadata nor client hints.
  if (/googlebot|bingbot|bot\/|dcinside\.app|perplexity-mcp/i.test(agent)) return {};
  const secFetch = SEC_FETCH_BY_KIND[kind] || SEC_FETCH_BY_KIND.navigate;
  // Client hints are Chromium-only; Safari sends fetch metadata but no hints.
  if (/\bChrome\/\d+/.test(agent) && !/\bMobile\b/.test(agent)) {
    return { ...secFetch, ...CHROME_CLIENT_HINTS };
  }
  return { ...secFetch };
}

/** @param {"navigate"|"form"|"xhr"} [kind] */
function fetchHeaders(ua, cookieJar, extra = {}, kind = "navigate") {
  /** @type {Record<string, string>} */
  const headers = {
    "User-Agent": ua,
    Accept: NAVIGATION_ACCEPT,
    "Accept-Language": "ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7",
    "Cache-Control": "no-cache",
    ...browserRequestHeaders(ua, kind),
    ...extra,
  };
  const cookies = cookieHeader(cookieJar);
  if (cookies) headers.Cookie = cookies;
  return headers;
}

function charsetFromContentType(contentType) {
  const match = String(contentType || "").match(/charset\s*=\s*["']?([^;"'\s]+)/i);
  const raw = (match?.[1] || "utf-8").toLowerCase();
  if (raw === "ks_c_5601-1987" || raw === "x-windows-949" || raw === "cp949") return "euc-kr";
  return raw;
}

async function readTextResponse(res, contentType) {
  const reader = res.body?.getReader?.();
  let bytes;
  if (reader) {
    const chunks = [];
    let total = 0;
    while (total < FETCH_RESPONSE_MAX_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      const remaining = FETCH_RESPONSE_MAX_BYTES - total;
      const chunk = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(chunk);
      total += chunk.byteLength;
      if (chunk.byteLength < value.byteLength || total >= FETCH_RESPONSE_MAX_BYTES) {
        try { await reader.cancel(); } catch { /* response is already closed */ }
        break;
      }
    }
    bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
  } else {
    const buffer = await res.arrayBuffer();
    bytes = new Uint8Array(buffer, 0, Math.min(buffer.byteLength, FETCH_RESPONSE_MAX_BYTES));
  }
  const charset = charsetFromContentType(contentType);
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

async function readBinaryResponse(res, maxBytes) {
  const reader = res.body?.getReader?.();
  if (!reader) {
    const buffer = await res.arrayBuffer();
    return {
      buffer: buffer.slice(0, maxBytes),
      truncated: buffer.byteLength > maxBytes,
    };
  }

  const chunks = [];
  let total = 0;
  let truncated = false;
  while (total <= maxBytes) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value?.byteLength) continue;
    const remaining = maxBytes + 1 - total;
    const chunk = value.byteLength > remaining ? value.subarray(0, remaining) : value;
    chunks.push(chunk);
    total += chunk.byteLength;
    if (chunk.byteLength < value.byteLength || total > maxBytes) {
      truncated = true;
      try { await reader.cancel(); } catch { /* response is already closed */ }
      break;
    }
  }

  const kept = Math.min(total, maxBytes);
  const bytes = new Uint8Array(kept);
  let offset = 0;
  for (const chunk of chunks) {
    if (offset >= kept) break;
    const part = chunk.subarray(0, kept - offset);
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return { buffer: bytes.buffer, truncated: truncated || total > maxBytes };
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

async function fetchWithSafeRedirects(url, init = {}, cookieJar = null, cookieOrigin = "") {
  let currentUrl = String(url);
  let method = String(init.method || "GET").toUpperCase();
  let body = init.body;
  const baseHeaders = new Headers(init.headers || {});

  for (let redirectCount = 0; ; redirectCount++) {
    if (!isSafeFetchUrl(currentUrl)) {
      throw new Error("Unsafe redirect target was blocked.");
    }
    const current = new URL(currentUrl);
    const headers = new Headers(baseHeaders);
    const mayUseCookies = !!cookieOrigin && current.origin === cookieOrigin;
    if (mayUseCookies) {
      const cookies = cookieHeader(cookieJar);
      if (cookies) headers.set("Cookie", cookies);
      else headers.delete("Cookie");
    } else {
      headers.delete("Cookie");
      headers.delete("Authorization");
      headers.delete("Proxy-Authorization");
      headers.delete("Origin");
      if (headers.has("Sec-Fetch-Site")) headers.set("Sec-Fetch-Site", "cross-site");
    }

    const response = await fetch(currentUrl, {
      ...init,
      method,
      body,
      headers,
      redirect: "manual",
    });
    if (mayUseCookies) storeResponseCookies(cookieJar, response.headers);

    const location = response.headers.get("location");
    if (!REDIRECT_STATUSES.has(response.status) || !location) return response;
    if (redirectCount >= SERVER_REDIRECT_LIMIT) {
      try { await response.body?.cancel?.(); } catch { /* ignore */ }
      throw new Error(`Too many redirects (max ${SERVER_REDIRECT_LIMIT}).`);
    }

    let nextUrl;
    try {
      nextUrl = new URL(location, currentUrl).toString();
    } catch {
      try { await response.body?.cancel?.(); } catch { /* ignore */ }
      throw new Error("Invalid redirect target was blocked.");
    }
    if (!isSafeFetchUrl(nextUrl)) {
      try { await response.body?.cancel?.(); } catch { /* ignore */ }
      throw new Error("Unsafe redirect target was blocked.");
    }

    if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST")) {
      method = "GET";
      body = undefined;
      baseHeaders.delete("Content-Type");
      baseHeaders.delete("Content-Length");
    }
    try { await response.body?.cancel?.(); } catch { /* ignore */ }
    currentUrl = nextUrl;
  }
}

function isSteamStoreUrl(url) {
  try {
    const { hostname } = new URL(url);
    return hostname === "store.steampowered.com" || hostname.endsWith(".store.steampowered.com");
  } catch {
    return false;
  }
}

function seedSteamAdultCookies(cookieJar) {
  cookieJar.set("birthtime", "568022401");
  cookieJar.set("lastagecheckage", `${STEAM_ADULT_AGE.day}-${STEAM_ADULT_AGE.month}-${STEAM_ADULT_AGE.year}`);
  cookieJar.set("wants_mature_content", "1");
  cookieJar.set("mature_content", "1");
}

function looksSteamAgeGate(pageUrl, body) {
  if (!isSteamStoreUrl(pageUrl)) return false;
  const lower = body.slice(0, 120_000).toLowerCase();
  return (
    new URL(pageUrl).pathname.includes("/agecheck") ||
    lower.includes("agecheck_form") ||
    lower.includes("please enter your birth date") ||
    lower.includes("enter your birth date to continue") ||
    lower.includes("age gate")
  );
}

function buildSimpleChallengeSubmission(pageUrl, html) {
  const scanHtml = html.slice(0, SIMPLE_CHALLENGE_BODY_SCAN_LIMIT);
  if (HARD_CHALLENGE_RE.test(scanHtml)) return null;

  const page = new URL(pageUrl);
  const formMatches = [...scanHtml.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi)].slice(0, 5);
  for (const match of formMatches) {
    const formAttrs = parseAttributes(match[1]);
    const formHtml = match[2];
    if (/<input\b[^>]*type=["']?(password|file)["']?/i.test(formHtml)) continue;

    const buttonLabels = [
      ...[...formHtml.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/gi)].map((m) => fragmentToText(m[2])),
      ...[...formHtml.matchAll(/<input\b([^>]*)>/gi)]
        .map((m) => parseAttributes(m[1]))
        .filter((attrs) => ["submit", "button", "image"].includes((attrs.type || "text").toLowerCase()))
        .map((attrs) => attrs.value || attrs["aria-label"] || attrs.name || ""),
    ].filter(Boolean);

    const intentText = [fragmentToText(formHtml), ...buttonLabels].join(" ");
    const searchLikeText = intentText.toLowerCase();
    if (/\b(search this journal|search all journals|enter search terms|advanced search)\b/.test(searchLikeText)) continue;
    if (/\bsearch\b/.test(searchLikeText) && !/\b(continue|verify|proceed|confirm|unlock|human|robot)\b/.test(searchLikeText)) continue;
    if (!SIMPLE_CHALLENGE_RE.test(intentText)) continue;

    const method = (formAttrs.method || "GET").toUpperCase();
    if (method !== "GET" && method !== "POST") continue;

    let target;
    try {
      target = new URL(formAttrs.action || pageUrl, pageUrl);
    } catch {
      continue;
    }
    if (target.origin !== page.origin) continue;

    const params = new URLSearchParams();
    let submitAdded = false;

    for (const inputMatch of formHtml.matchAll(/<input\b([^>]*)>/gi)) {
      const attrs = parseAttributes(inputMatch[1]);
      const type = (attrs.type || "text").toLowerCase();
      const name = attrs.name;
      if (!name) continue;
      if (["button", "file", "image", "password", "reset"].includes(type)) continue;
      if (["checkbox", "radio"].includes(type) && !("checked" in attrs)) continue;
      if (type === "submit") {
        if (!submitAdded) {
          params.append(name, attrs.value || buttonLabels[0] || "submit");
          submitAdded = true;
        }
        continue;
      }
      params.append(name, attrs.value || "");
    }

    for (const buttonMatch of formHtml.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/gi)) {
      if (submitAdded) break;
      const attrs = parseAttributes(buttonMatch[1]);
      const type = (attrs.type || "submit").toLowerCase();
      if (type !== "submit" || !attrs.name) continue;
      params.append(attrs.name, attrs.value || fragmentToText(buttonMatch[2]) || "submit");
      submitAdded = true;
    }

    return {
      method,
      target,
      params,
      label: buttonLabels.find((label) => SIMPLE_CHALLENGE_RE.test(label)) || buttonLabels[0] || "submit",
    };
  }

  return null;
}

function buildSteamAgeSubmission(pageUrl, html) {
  const scanHtml = html.slice(0, SIMPLE_CHALLENGE_BODY_SCAN_LIMIT);
  const page = new URL(pageUrl);
  const formMatches = [...scanHtml.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi)].slice(0, 6);
  const formMatch = formMatches.find((match) => {
    const attrs = parseAttributes(match[1]);
    const text = `${attrs.id || ""} ${attrs.name || ""} ${attrs.action || ""} ${match[2]}`;
    return /agecheck|agegate|ageYear|ageMonth|birth/i.test(text);
  });
  const formAttrs = formMatch ? parseAttributes(formMatch[1]) : {};
  const formHtml = formMatch ? formMatch[2] : "";

  let target;
  try {
    target = new URL(formAttrs.action || pageUrl, pageUrl);
  } catch {
    target = page;
  }
  if (!isSteamStoreUrl(target.toString())) return null;

  const method = (formAttrs.method || "POST").toUpperCase();
  const params = new URLSearchParams();

  for (const inputMatch of formHtml.matchAll(/<input\b([^>]*)>/gi)) {
    const attrs = parseAttributes(inputMatch[1]);
    const type = (attrs.type || "text").toLowerCase();
    if (!attrs.name || ["button", "file", "image", "password", "reset"].includes(type)) continue;
    if (["checkbox", "radio"].includes(type) && !("checked" in attrs)) continue;
    params.append(attrs.name, attrs.value || "");
  }

  for (const selectMatch of formHtml.matchAll(/<select\b([^>]*)>([\s\S]*?)<\/select>/gi)) {
    const attrs = parseAttributes(selectMatch[1]);
    if (!attrs.name || params.has(attrs.name)) continue;
    const selected = selectMatch[2].match(/<option\b(?=[^>]*\bselected\b)([^>]*)>/i)
      || selectMatch[2].match(/<option\b([^>]*)>/i);
    const optionAttrs = selected ? parseAttributes(selected[1]) : {};
    params.append(attrs.name, optionAttrs.value || fragmentToText(selected?.[0] || ""));
  }

  params.set("ageDay", STEAM_ADULT_AGE.day);
  params.set("ageMonth", STEAM_ADULT_AGE.month);
  params.set("ageYear", STEAM_ADULT_AGE.year);

  return {
    method: method === "GET" ? "GET" : "POST",
    target,
    params,
    label: `Steam age gate ${STEAM_ADULT_AGE.year}-${STEAM_ADULT_AGE.month}-${STEAM_ADULT_AGE.day}`,
  };
}

async function submitSteamAgeCheck(originalUrl, pageUrl, html, ua, signal, cookieJar) {
  seedSteamAdultCookies(cookieJar);
  const submission = buildSteamAgeSubmission(pageUrl, html);
  if (!submission) return null;

  const headers = fetchHeaders(ua, cookieJar, {
    Referer: pageUrl,
    Origin: new URL(pageUrl).origin,
  }, "form");
  let requestUrl = submission.target.toString();
  const init = {
    method: submission.method,
    headers,
    redirect: "follow",
    signal,
  };

  if (submission.method === "GET") {
    const target = new URL(requestUrl);
    for (const [name, value] of submission.params) target.searchParams.set(name, value);
    requestUrl = target.toString();
  } else {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    init.body = submission.params.toString();
  }

  const res = await fetchWithSafeRedirects(requestUrl, init, cookieJar, new URL(pageUrl).origin);
  let body = "";
  try { body = await readTextResponse(res, res.headers.get("content-type") || ""); } catch { /* ignore */ }
  let result = { status: res.status, body, finalUrl: res.url || requestUrl, label: submission.label };

  if (looksSteamAgeGate(result.finalUrl, result.body)) {
    const retry = await fetchOnce(originalUrl, ua, signal, cookieJar, "steam");
    result = { ...retry, label: `${submission.label}; retried original URL` };
  }

  return result;
}

async function submitSimpleChallenge(pageUrl, html, ua, signal, cookieJar) {
  const submission = buildSimpleChallengeSubmission(pageUrl, html);
  if (!submission) return null;

  const extraHeaders = { Referer: pageUrl };
  if (submission.method === "POST") extraHeaders.Origin = new URL(pageUrl).origin;
  const headers = fetchHeaders(ua, cookieJar, extraHeaders, "form");
  let requestUrl = submission.target.toString();
  const init = {
    method: submission.method,
    headers,
    redirect: "follow",
    signal,
  };

  if (submission.method === "GET") {
    const target = new URL(requestUrl);
    for (const [name, value] of submission.params) target.searchParams.append(name, value);
    requestUrl = target.toString();
  } else {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    init.body = submission.params.toString();
  }

  const res = await fetchWithSafeRedirects(requestUrl, init, cookieJar, new URL(pageUrl).origin);
  let body = "";
  try { body = await readTextResponse(res, res.headers.get("content-type") || ""); } catch { /* ignore */ }
  return { status: res.status, body, finalUrl: res.url || requestUrl, label: submission.label };
}

async function fetchOnce(url, ua, signal, cookieJar, sitePreset = "auto") {
  const res = await fetchWithSafeRedirects(url, {
    method: "GET",
    headers: fetchHeaders(ua, cookieJar, sitePresetHeaders(sitePreset)),
    signal,
  }, cookieJar, new URL(url).origin);
  const status = res.status;
  const finalUrl = res.url || url;
  const contentType = res.headers.get("content-type") || "";
  const contentLength = res.headers.get("content-length") || "";
  let body = "";
  if (isTextualResponse(finalUrl, contentType)) {
    try { body = await readTextResponse(res, contentType); } catch { /* ignore */ }
  } else {
    try { await res.body?.cancel?.(); } catch { /* ignore */ }
  }
  return { status, body, finalUrl, contentType, contentLength };
}

function looksBlocked(status, body, pageUrl = "") {
  if ([403, 419, 429, 430, 503].includes(status)) return true;
  if (isDcinsideAuthOrSinkUrl(pageUrl)) return true;
  // Common challenge/verification page markers (HTTP 200 with bot-block content).
  //
  // Scan rendered markup only. Inline config blobs name captcha providers as
  // ordinary settings — Wikipedia ships
  // "wgConfirmEditCaptchaNeededForGenericEdit":"hcaptcha" in its <head> — and
  // matching those threw away a perfectly good page, then paid for the
  // Perplexity fallback to fetch it again. Challenge pages carry their markers
  // in visible text and element attributes, which survive this strip.
  const lower = body
    .slice(0, BLOCK_SCAN_SOURCE_LIMIT)
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ")
    .slice(0, BLOCK_SCAN_LIMIT)
    .toLowerCase();
  return (
    lower.includes("just a moment") ||
    lower.includes("checking your browser") ||
    lower.includes("attention required") ||
    lower.includes("access denied") ||
    lower.includes("please wait for verification") ||
    lower.includes("please enable javascript") ||
    lower.includes("are you a robot") ||
    /(g-recaptcha|hcaptcha|cf-turnstile|data-sitekey|solve captcha|enter the characters|captcha[^<]{0,80}(challenge|required|verify|verification))/i.test(lower) ||
    lower.includes("dcinside.pandalive.co.kr") ||
    lower.includes("/auth/login") ||
    /reddit[^<]{0,40}(verification|please wait)/i.test(lower)
  );
}

// Cloudflare's own challenge or block page, as opposed to anything the site
// wrote. Its title and noscript text say nothing about the requested document.
function isCloudflareInterstitial(status, body) {
  if (![403, 429, 503].includes(status)) return false;
  const title = String(body || "").slice(0, BLOCK_SCAN_SOURCE_LIMIT).match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] || "";
  return /^\s*(?:just a moment|attention required!\s*\|\s*cloudflare)/i.test(title);
}

function hasMeaningfulHtmlContent(html, text) {
  if (text.length >= SPA_SHELL_THRESHOLD) return true;
  if (text.length < 40) return false;
  return /<(article|main|p|h1|h2|section)\b/i.test(html);
}

function resolveSitePreset(url, requested = "auto") {
  if (requested && requested !== "auto") return requested;
  try {
    const host = new URL(url).hostname.replace(/^www\./, "");
    if (host === "store.steampowered.com" || host.endsWith(".steampowered.com")) return "steam";
    if (host === "reddit.com" || host.endsWith(".reddit.com")) return "reddit";
    if (host === "dcinside.com" || host.endsWith(".dcinside.com")) return "dcinside";
    if (host === "namu.wiki" || host.endsWith(".namu.wiki")) return "namu";
    if (isMediaWikiHost(host)) return "mediawiki";
    if (isSageHost(host)) return "sage";
    if (isSourceForgeHost(host)) return "sourceforge";
    if (host === "youtube.com" || host.endsWith(".youtube.com") || host === "youtu.be") return "youtube";
    if (host === "github.com" || host.endsWith(".github.com")) return "github";
    if (isNewsHost(host)) return "news";
  } catch { /* keep generic */ }
  return "auto";
}

function hostMatchesDomain(host, domain) {
  const normalized = String(host || "").replace(/^www\./, "").toLowerCase();
  const target = String(domain || "").replace(/^www\./, "").toLowerCase();
  return !!target && (normalized === target || normalized.endsWith(`.${target}`));
}

function findNewsSourceByHost(host) {
  return NEWS_SOURCES.find((source) => source.domains.some((domain) => hostMatchesDomain(host, domain))) || null;
}

function isNewsHost(host) {
  return !!findNewsSourceByHost(host);
}

function isMediaWikiHost(host) {
  return MEDIAWIKI_DOMAINS.some((domain) => hostMatchesDomain(host, domain));
}

function isSageHost(host) {
  return SAGE_DOMAINS.some((domain) => hostMatchesDomain(host, domain));
}

function isSourceForgeHost(host) {
  return SOURCEFORGE_DOMAINS.some((domain) => hostMatchesDomain(host, domain));
}

function isSourceForgeUrl(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, "");
    return isSourceForgeHost(host);
  } catch {
    return false;
  }
}

function buildSourceForgeRestUrl(url) {
  try {
    const u = new URL(url);
    if (!isSourceForgeHost(u.hostname.replace(/^www\./, ""))) return "";
    if (!/^\/p\/[^/]+\/[^/]+(?:\/|$)/i.test(u.pathname)) return "";
    const rest = new URL(u.toString());
    rest.pathname = u.pathname.replace(/^\/p\//i, "/rest/p/");
    rest.search = "";
    rest.hash = "";
    return rest.toString();
  } catch {
    return "";
  }
}

function isDcinsideUrl(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, "");
    return host === "dcinside.com" || host.endsWith(".dcinside.com");
  } catch {
    return false;
  }
}

function buildDcinsideMobileUrl(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, "");
    if (host === "m.dcinside.com") return u.toString();
    if (!(host === "gall.dcinside.com" || host.endsWith(".dcinside.com"))) return "";
    const id = u.searchParams.get("id");
    const no = u.searchParams.get("no");
    if (!id || !no || !/\/board\/view\/?/i.test(u.pathname)) return "";
    return `https://m.dcinside.com/board/${encodeURIComponent(id)}/${encodeURIComponent(no)}`;
  } catch {
    return "";
  }
}

function isRedditUrl(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, "");
    return host === "reddit.com" || host.endsWith(".reddit.com");
  } catch {
    return false;
  }
}

function isNamuWikiUrl(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, "");
    return host === "namu.wiki" || host.endsWith(".namu.wiki");
  } catch {
    return false;
  }
}

// NamuWiki's /raw/ route is explicitly refused by some mediated fetchers even
// when the user requested one document. Our own direct attempt still gets the
// exact /raw/ URL first and never consults robots.txt. If that attempt is
// blocked, ask remote fallbacks for the equivalent readable /w/ document
// instead of letting a route-specific robots rule erase the whole result.
function namuReadableDocumentUrl(url) {
  try {
    const u = new URL(url);
    if (!isNamuWikiUrl(u.toString())) return u.toString();
    const match = u.pathname.match(/^\/raw\/(.+)$/i);
    if (!match) return u.toString();
    u.pathname = `/w/${match[1]}`;
    return u.toString();
  } catch {
    return url;
  }
}

function namuMirrorUrl(url) {
  try {
    const original = new URL(url);
    if (original.hostname !== "namu.wiki" && original.hostname !== "www.namu.wiki") return null;
    if (original.searchParams.has("rev")) return null;
    if (!/^\/(?:w|raw)\/(.+)$/.test(original.pathname)) return null;
    const readableUrl = namuReadableDocumentUrl(original.toString());
    const match = new URL(readableUrl).pathname.match(/^\/w\/(.+)$/);
    if (!match) return null;
    return `https://www.namu.moe/w/${match[1]}`;
  } catch {
    return null;
  }
}

// Historical revisions are unusually fragile: namu.wiki blocks /raw/?rev=
// outright and may also reject /w/?rev= from a mediated fetcher.  The English
// NamuWiki frontend exposes the same revision identity. Keep both identities
// here so the remote fetch can use that working frontend while the search
// fallback retains the Korean document URL. sameDocument() below still
// requires rev to match, preventing a silent fallback to today's page.
function namuRemoteDocumentUrls(url) {
  const readableUrl = namuReadableDocumentUrl(url);
  try {
    const u = new URL(readableUrl);
    if (!isNamuWikiUrl(u.toString()) || !/^\/w\//i.test(u.pathname) || !u.searchParams.has("rev")) {
      return [readableUrl];
    }

    if (u.hostname === "en.namu.wiki") return [u.toString()];
    const alternate = new URL(u);
    alternate.hostname = "en.namu.wiki";
    return [...new Set([u.toString(), alternate.toString()])];
  } catch {
    return [readableUrl];
  }
}

function isMediaWikiUrl(url) {
  try {
    return isMediaWikiHost(new URL(url).hostname);
  } catch {
    return false;
  }
}

function isSageUrl(url) {
  try {
    return isSageHost(new URL(url).hostname);
  } catch {
    return false;
  }
}

function isNewsUrl(url) {
  try {
    return isNewsHost(new URL(url).hostname);
  } catch {
    return false;
  }
}

function buildRedditJsonUrl(url) {
  try {
    const u = new URL(url);
    if (!isRedditUrl(url)) return "";
    let path = u.pathname.replace(/\/+$/g, "");
    if (!path) return "";

    if (!/\.json$/i.test(path)) {
      const commentsMatch = path.match(/^\/(?:r\/[^/]+\/)?comments\/[a-z0-9]+(?:\/[^/]+)?/i);
      if (!commentsMatch) return "";
      path = `${path}.json`;
    }

    const out = new URL(`https://www.reddit.com${path}`);
    out.searchParams.set("raw_json", "1");
    return out.toString();
  } catch {
    return "";
  }
}

function buildSageFullTextUrl(url) {
  try {
    if (!isSageUrl(url)) return "";
    const u = new URL(url);
    const match = u.pathname.match(/^\/doi\/(?!full\/|pdf\/|epub\/|abs\/)(.+)$/i);
    if (!match) return "";
    u.pathname = `/doi/full/${match[1]}`;
    return u.toString();
  } catch {
    return "";
  }
}

function userAgentsForSitePreset(preset) {
  if (preset === "reddit") return REDDIT_USER_AGENTS;
  if (preset === "namu") return NAMU_USER_AGENTS;
  return preset === "dcinside" ? DCINSIDE_USER_AGENTS : USER_AGENTS;
}

function fetchUrlForAttempt(url, preset, attemptIndex) {
  if (preset === "namu") {
    const readableUrl = namuReadableDocumentUrl(url);
    try {
      if (/^\/raw\//i.test(new URL(url).pathname) && /^\/w\//i.test(new URL(readableUrl).pathname)) {
        return { url: readableUrl, kind: "namu-readable" };
      }
    } catch { /* URL was validated by the caller. */ }
    return { url, kind: "original" };
  }
  if (preset === "reddit") {
    const jsonUrl = buildRedditJsonUrl(url);
    if (jsonUrl && (attemptIndex > 0 || /\.json\/?$/i.test(new URL(url).pathname))) {
      return { url: jsonUrl, kind: "reddit-json" };
    }
    return { url, kind: "original" };
  }
  if (preset === "sage") {
    const fullTextUrl = buildSageFullTextUrl(url);
    if (fullTextUrl && attemptIndex > 0) return { url: fullTextUrl, kind: "sage-fulltext" };
    return { url, kind: "original" };
  }
  if (preset !== "dcinside") return { url, kind: "original" };
  const mobileUrl = buildDcinsideMobileUrl(url);
  if (mobileUrl && mobileUrl !== url && attemptIndex > 0) {
    return { url: mobileUrl, kind: "dcinside-mobile" };
  }
  return { url, kind: mobileUrl === url ? "dcinside-mobile" : "original" };
}

function applySitePresetCookies(cookieJar, preset) {
  if (preset === "steam") seedSteamAdultCookies(cookieJar);
  if (preset === "reddit") cookieJar.set("over18", "1");
}

function sitePresetHeaders(preset) {
  if (preset === "dcinside") {
    return {
      "Accept-Language": "ko-KR,ko;q=0.95,en-US;q=0.8,en;q=0.7",
      Referer: "https://www.dcinside.com/",
    };
  }
  if (preset === "namu") return { "Accept-Language": "ko-KR,ko;q=0.95,en-US;q=0.8,en;q=0.7" };
  if (preset === "mediawiki") return { "Accept-Language": "ko-KR,ko;q=0.95,en-US;q=0.8,en;q=0.7" };
  if (preset === "sage") return { "Accept-Language": "en-US,en;q=0.95,ko;q=0.7" };
  if (preset === "sourceforge") return { Accept: "application/json,text/html;q=0.9,*/*;q=0.8", "Accept-Language": "en-US,en;q=0.95,ko;q=0.7" };
  if (preset === "news") return { "Accept-Language": "ko-KR,ko;q=0.95,en-US;q=0.8,en;q=0.7" };
  if (preset === "steam") return { "Accept-Language": "en-US,en;q=0.9,ko;q=0.7" };
  if (preset === "reddit") {
    return {
      Accept: "application/json,text/html;q=0.9,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9,ko;q=0.7",
    };
  }
  if (preset === "github" || preset === "youtube") return { "Accept-Language": "en-US,en;q=0.9,ko;q=0.7" };
  return {};
}

function isDocumentUrl(url) {
  return DOCUMENT_EXT_RE.test(url);
}

function isDocumentResponse(url, contentType) {
  return isDocumentUrl(url) || DOCUMENT_CONTENT_RE.test(contentType || "");
}

function isTextualResponse(url, contentType) {
  const ct = (contentType || "").toLowerCase();
  if (!ct) return !isDocumentUrl(url);
  return /text\/|html|xml|json|javascript|x-www-form-urlencoded/.test(ct) && !isDocumentResponse(url, ct);
}

function safeResolveUrl(baseUrl, candidate) {
  try {
    const target = new URL(decodeEntities(candidate).trim(), baseUrl);
    if (isSafeFetchUrl(target.toString())) return target.toString();
  } catch { /* invalid URL */ }
  return "";
}

// Interstitial redirect pages say "redirecting…" and little else; a page with
// an article on it is not one, whatever its scripts do.
const CLIENT_REDIRECT_PAGE_TEXT_LIMIT = 600;

function roughVisibleTextLength(html) {
  return stripHtmlTagsQuoteAware(stripRawTextElements(html)).replace(/\s+/g, " ").trim().length;
}

// Bodies of inline <script> elements, found with the same index-based tag
// scanner as stripHtmlElementBlocks rather than a regular expression.
function inlineScriptBodies(html) {
  const source = String(html || "");
  const lower = source.toLowerCase();
  const bodies = [];
  let cursor = 0;
  while (cursor < source.length) {
    const start = findHtmlTagStart(lower, "script", cursor);
    if (start < 0) break;
    const openEnd = lower.indexOf(">", start + "<script".length);
    if (openEnd < 0) break;
    const closeEnd = findHtmlTagEnd(lower, "script", openEnd + 1);
    if (closeEnd < 0) break;
    const closeStart = lower.lastIndexOf("</script", closeEnd);
    bodies.push(source.slice(openEnd + 1, closeStart));
    cursor = closeEnd;
  }
  return bodies;
}

function extractClientRedirect(baseUrl, html) {
  for (const match of html.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = match[0];
    if (tagAttribute(tag, "http-equiv").toLowerCase() !== "refresh") continue;
    const content = tagAttribute(tag, "content");
    const urlMatch = content.match(/url\s*=\s*([^;]+)/i);
    if (urlMatch) {
      const target = safeResolveUrl(baseUrl, urlMatch[1].replace(/^['"]|['"]$/g, ""));
      if (target) return { url: target, kind: "meta-refresh" };
    }
  }

  // A script assignment is only a redirect when it is the page's whole job.
  // Tistory blogs put `window.location.href = '/search' + '/' + query` in the
  // search box's onkeypress handler, and following that replaced every post
  // with the blog's empty search page. So: inline <script> bodies only, the
  // literal must be the entire right-hand side, and the page itself must be
  // close to empty, as interstitials are.
  const jsPatterns = [
    /(?:window\.)?location(?:\.href)?\s*=\s*["']([^"']+)["'][ \t]*(?=;|}|$|(?:\r\n?|\n)(?!\s*[+\-*\/%.,?:|&(\[]))/i,
    /(?:window\.)?location\.replace\(\s*["']([^"']+)["']\s*\)/i,
    /document\.location\s*=\s*["']([^"']+)["'][ \t]*(?=;|}|$|(?:\r\n?|\n)(?!\s*[+\-*\/%.,?:|&(\[]))/i,
  ];
  const scan = html.slice(0, 40_000);
  const scripts = inlineScriptBodies(scan).join("\n");
  if (!scripts) return null;
  for (const re of jsPatterns) {
    const match = scripts.match(re);
    if (!match) continue;
    // Naver escapes slashes inside the literal: 'https:\/\/m.blog.naver.com\/…'.
    const target = safeResolveUrl(baseUrl, match[1].replace(/\\\//g, "/"));
    if (!target) continue;
    if (roughVisibleTextLength(html) > CLIENT_REDIRECT_PAGE_TEXT_LIMIT) return null;
    return { url: target, kind: "javascript-redirect" };
  }
  return null;
}

function isDcinsideAuthOrSinkUrl(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, "");
    return (
      host === "msign.dcinside.com" ||
      host.endsWith(".pandalive.co.kr") ||
      (host === "m.dcinside.com" && /^\/auth\/login\/?$/i.test(u.pathname)) ||
      (host.endsWith(".dcinside.com") && /\/login\/?$/i.test(u.pathname))
    );
  } catch {
    return false;
  }
}

function shouldFollowClientRedirect(baseUrl, targetUrl, preset) {
  if (!isSafeFetchUrl(targetUrl)) return false;
  if (preset === "dcinside" && isDcinsideUrl(baseUrl) && isDcinsideAuthOrSinkUrl(targetUrl)) return false;
  if (preset === "news" && isNewsRedirectSinkUrl(targetUrl, baseUrl)) return false;
  return true;
}

function isNewsRedirectSinkUrl(url, baseUrl = "") {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, "");
    if (host.endsWith("kmib.co.kr") && /^\/article\/keyword\.asp$/i.test(u.pathname) && !u.searchParams.get("kwd")) return true;
    if (isNewsHost(host) && baseUrl) {
      const base = new URL(baseUrl);
      const basePath = base.pathname.replace(/\/+$/g, "") || "/";
      const targetPath = u.pathname.replace(/\/+$/g, "") || "/";
      const dropsToHome = targetPath === "/" || /^\/(?:news\/)?home$/i.test(targetPath);
      const dropsToDocument = /^\/pdf$/i.test(targetPath);
      if ((dropsToHome || dropsToDocument) && basePath !== "/" && base.hostname.replace(/^www\./, "") === host) return true;
    }
  } catch { /* invalid URL */ }
  return false;
}

// Never delete the containers an article body normally lives in.
const ARTICLE_CONTAINER_TAGS = ["article", "main", "body"];
// Tag names that are chrome regardless of their attributes (news pages only).
const NEWS_NOISE_TAGS_RE = /^(aside|nav|footer|header|figure|figcaption)$/i;
// Elements that never contribute text and can go before any attribute analysis.
const BOILERPLATE_INERT_TAGS = ["script", "style", "noscript", "iframe", "svg", "canvas", "form", "button", "select", "textarea"];
// Defensive stop only; real pages never approach it.
const BOILERPLATE_MAX_REMOVALS = 5000;

// MediaWiki, SAGE and news pages all need the same operation: walk the markup
// and delete whole elements whose id/class/role marks them as chrome. The three
// call sites differ only in which attribute pattern counts as noise, which
// container tags must never be deleted, and whether some tag names are noise on
// their own.
//
// Scanning moves strictly forward. An earlier version restarted from index 0
// after every removal and gave up after 80-100 passes, so a page carrying more
// boilerplate than that kept the remainder in its extracted body.
/**
 * @param {string} html
 * @param {{ attrPattern: RegExp, keepTags?: string[], noiseTagPattern?: RegExp|null, includeAriaLabel?: boolean }} options
 */
function stripBoilerplateElements(html, { attrPattern, keepTags = [], noiseTagPattern = null, includeAriaLabel = false }) {
  let out = stripHtmlElementBlocks(html, BOILERPLATE_INERT_TAGS)
    .replace(/<input\b[^>]*>/gi, "");

  const openTagRe = /<([a-z][\w:-]*)\b([^>]*)>/gi;
  let removals = 0;
  let match;
  while ((match = openTagRe.exec(out)) && removals < BOILERPLATE_MAX_REMOVALS) {
    const tagName = match[1].toLowerCase();
    if (keepTags.includes(tagName)) continue;

    const attrs = parseAttributes(match[2]);
    const attrText = [attrs.id, attrs.class, attrs.role, includeAriaLabel ? attrs["aria-label"] : ""]
      .map((value) => value || "")
      .join(" ");
    const tagIsNoise = !!noiseTagPattern && noiseTagPattern.test(tagName);
    if (!tagIsNoise && !attrPattern.test(attrText)) continue;

    const element = extractElementFromOpenTag(out, match.index, tagName);
    if (!element.length) continue; // malformed markup; never risk a stuck loop
    out = out.slice(0, match.index) + out.slice(match.index + element.length);
    // Everything before match.index is unchanged and already scanned, so resume
    // exactly where the removed element used to start.
    openTagRe.lastIndex = match.index;
    removals++;
  }
  return out;
}

function findElementByClass(html, className) {
  const openTagRe = /<([a-z][\w:-]*)\b([^>]*)>/gi;
  let match;
  while ((match = openTagRe.exec(html))) {
    const attrs = parseAttributes(match[2]);
    const classes = (attrs.class || "").split(/\s+/);
    if (!classes.includes(className)) continue;

    const tagName = match[1].toLowerCase();
    const tagRe = new RegExp(`<\\/?${tagName}\\b[^>]*>`, "gi");
    tagRe.lastIndex = match.index;
    let depth = 0;
    let tagMatch;
    while ((tagMatch = tagRe.exec(html))) {
      const tag = tagMatch[0];
      const closing = /^<\//.test(tag);
      const selfClosing = /\/\s*>$/.test(tag);
      if (closing) {
        depth--;
      } else if (!selfClosing) {
        depth++;
      }
      if (depth === 0) return html.slice(match.index, tagRe.lastIndex);
    }
    return html.slice(match.index);
  }
  return "";
}

function findTagByClass(html, className) {
  const openTagRe = /<([a-z][\w:-]*)\b([^>]*)>/gi;
  let match;
  while ((match = openTagRe.exec(html))) {
    const attrs = parseAttributes(match[2]);
    if ((attrs.class || "").split(/\s+/).includes(className)) return match[0];
  }
  return "";
}

function findElementById(html, id) {
  const openTagRe = /<([a-z][\w:-]*)\b([^>]*)>/gi;
  let match;
  while ((match = openTagRe.exec(html))) {
    const attrs = parseAttributes(match[2]);
    if (attrs.id !== id) continue;

    const tagName = match[1].toLowerCase();
    const tagRe = new RegExp(`<\\/?${tagName}\\b[^>]*>`, "gi");
    tagRe.lastIndex = match.index;
    let depth = 0;
    let tagMatch;
    while ((tagMatch = tagRe.exec(html))) {
      const tag = tagMatch[0];
      const closing = /^<\//.test(tag);
      const selfClosing = /\/\s*>$/.test(tag);
      if (closing) {
        depth--;
      } else if (!selfClosing) {
        depth++;
      }
      if (depth === 0) return html.slice(match.index, tagRe.lastIndex);
    }
    return html.slice(match.index);
  }
  return "";
}

function extractElementFromOpenTag(html, openIndex, tagName) {
  const tagRe = new RegExp(`<\\/?${tagName}\\b[^>]*>`, "gi");
  tagRe.lastIndex = openIndex;
  let depth = 0;
  let tagMatch;
  while ((tagMatch = tagRe.exec(html))) {
    const tag = tagMatch[0];
    const closing = /^<\//.test(tag);
    const selfClosing = /\/\s*>$/.test(tag);
    if (closing) {
      depth--;
    } else if (!selfClosing) {
      depth++;
    }
    if (depth === 0) return html.slice(openIndex, tagRe.lastIndex);
  }
  return html.slice(openIndex);
}

function findElementsByTagName(html, tagName, limit = 12) {
  const out = [];
  const re = new RegExp(`<${tagName}\\b[^>]*>`, "gi");
  let match;
  while ((match = re.exec(html)) && out.length < limit) {
    out.push(extractElementFromOpenTag(html, match.index, tagName.toLowerCase()));
  }
  return out;
}

function findElementsByAttributePattern(html, attrName, pattern, limit = 24) {
  const out = [];
  const openTagRe = /<([a-z][\w:-]*)\b([^>]*)>/gi;
  let match;
  while ((match = openTagRe.exec(html)) && out.length < limit) {
    const attrs = parseAttributes(match[2]);
    if (!pattern.test(attrs[attrName] || "")) continue;
    out.push(extractElementFromOpenTag(html, match.index, match[1].toLowerCase()));
  }
  return out;
}

function textByClass(html, className) {
  const element = findElementByClass(html, className);
  return element ? htmlToText(element, "strict") : "";
}

function extractDcinsideArticleData(url, html, mode = "balanced", opts = {}) {
  if (!isDcinsideUrl(url)) return null;
  const bodyHtml = findElementByClass(html, "write_div");
  if (!bodyHtml) return null;

  const title = [textByClass(html, "title_headtext"), textByClass(html, "title_subject")]
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  const writerTag = findTagByClass(html, "gall_writer");
  const writerAttrs = writerTag ? parseAttributes(writerTag.replace(/^<[a-z][\w:-]*\b/i, "").replace(/>$/, "")) : {};
  const author = writerAttrs["data-nick"] || textByClass(html, "nickname");
  const dateTag = findTagByClass(html, "gall_date");
  const dateAttrs = dateTag ? parseAttributes(dateTag.replace(/^<[a-z][\w:-]*\b/i, "").replace(/>$/, "")) : {};
  const published = dateAttrs.title || textByClass(html, "gall_date");
  const stats = [
    textByClass(html, "gall_count"),
    textByClass(html, "gall_reply_num"),
    textByClass(html, "gall_comment"),
  ].filter(Boolean).join(" ");
  let articleHtml = stripRawTextElements(bodyHtml)
    .replace(/<div\b[^>]*id=["'](?:ad_nv_slot|zzbang_div)["'][\s\S]*?<\/div\s*>/gi, "");
  if (opts.dccon_registry) articleHtml = replaceDcconsInHtml(articleHtml, opts.dccon_registry, { source: "body" });
  let articleText = htmlToText(articleHtml, mode, { include_links: opts.include_links !== false, base_url: url });
  // Image-centric posts have almost no body text — keep them instead of
  // discarding (which would drop to noisy generic extraction). Only bail
  // when there is no text, no title, and no real content image.
  const hasContentImage = /viewimage\.php|dcimg\d+\.dcinside/i.test(articleHtml);
  if (!articleText || articleText.length < 40) {
    if (!title && !hasContentImage) return null;
    if (!articleText) articleText = hasContentImage ? "(본문은 주로 이미지입니다)" : "";
  }

  let galleryId = "";
  let postNo = "";
  try {
    const u = new URL(url);
    galleryId = u.searchParams.get("id") || u.pathname.match(/\/board\/([^/]+)\/(\d+)/)?.[1] || "";
    postNo = u.searchParams.get("no") || u.pathname.match(/\/board\/([^/]+)\/(\d+)/)?.[2] || "";
  } catch { /* keep empty */ }

  const heading = [
    title ? `# ${title}` : "",
    [author ? `Author: ${author}` : "", published ? `Published: ${published}` : "", stats].filter(Boolean).join(" | "),
  ].filter(Boolean).join("\n");

  return {
    text: [heading, articleText].filter(Boolean).join("\n\n"),
    structured: compactObject({
      type: "dcinside_post",
      gallery_id: galleryId,
      post_no: postNo,
      title,
      author,
      published,
      stats,
    }),
  };
}

// ── DCinside comments (AJAX replication, no browser needed) ─────────
// DCinside renders the article body server-side but loads the comment
// thread via a separate XHR POST to /board/comment/. A plain fetch never
// runs that JS, so comments are missing. We replicate the XHR directly.
const DCINSIDE_DESKTOP_UA = DESKTOP_CHROME_UA;
const DCINSIDE_COMMENT_ENDPOINT = "https://gall.dcinside.com/board/comment/";
const DCINSIDE_COMMENT_MAX_PAGES = 8;
const DCINSIDE_COMMENT_MAX_ITEMS = 400;
const DCINSIDE_COMMENT_PER_PAGE = 100;
const DCINSIDE_COMMENT_REQUEST_TIMEOUT_MS = 6_000;

function dcinsideIdNo(url) {
  try {
    const u = new URL(url);
    const pathPair = u.pathname.match(/\/board\/([^/]+)\/(\d+)/);
    const id = u.searchParams.get("id") || pathPair?.[1] || "";
    const no = u.searchParams.get("no") || pathPair?.[2] || "";
    return { id, no };
  } catch {
    return { id: "", no: "" };
  }
}

function dcinsideGallType(url, html) {
  const m = html && html.match(/_GALLTYPE_["']?\s*[:=]\s*["']?([A-Z]{1,3})\b/);
  if (m) return m[1];
  let path = "";
  try { path = new URL(url).pathname; } catch { /* ignore */ }
  if (/\/mgallery\//i.test(path)) return "M";
  if (/\/mini\//i.test(path)) return "MI";
  if (/\/person\//i.test(path)) return "P";
  return "G";
}

function dcinsideViewUrl(id, no, gallType) {
  const seg = gallType === "M" ? "mgallery/board"
    : gallType === "MI" ? "mini/board"
    : gallType === "P" ? "person/board"
    : "board";
  return `https://gall.dcinside.com/${seg}/view/?id=${encodeURIComponent(id)}&no=${encodeURIComponent(no)}`;
}

function extractDcinsideEsno(html) {
  if (!html) return "";
  const m = html.match(/name=["']e_s_n_o["'][^>]*\bvalue=["']([^"']+)["']/i)
    || html.match(/\bvalue=["']([^"']+)["'][^>]*name=["']e_s_n_o["']/i)
    || html.match(/e_s_n_o["']?\s*[:=]\s*["']([0-9a-f]{16,})["']/i);
  return m ? m[1] : "";
}

function isDcconAttributes(tagName, attrs) {
  return (attrs.class || "").split(/\s+/).includes("written_dccon")
    || ["src", "data-src", "data-original", "data-gif", "data-mp4"].some((name) => /dccon\.php/i.test(attrs[name] || ""));
}

function extractDcconRefs(html, baseUrl) {
  const refs = [];
  const sourceByStart = new Map();
  for (const match of String(html || "").matchAll(/<source\b([^>]*)>/gi)) sourceByStart.set(match.index, parseAttributes(match[1]));
  const tagRe = /<(img|video)\b([^>]*)>/gi;
  let match;
  while ((match = tagRe.exec(String(html || "")))) {
    const tagName = match[1].toLowerCase();
    const attrs = parseAttributes(match[2]);
    if (!isDcconAttributes(tagName, attrs)) continue;
    const resolve = (value) => {
      const abs = value ? safeResolveUrl(baseUrl, value) : "";
      // Lazy-loading placeholders live on nstatic; they are never the dccon itself.
      return abs && new URL(abs).hostname.toLowerCase() !== "nstatic.dcinside.com" ? abs : "";
    };
    let sourceUrl = "";
    if (tagName === "video") {
      const close = String(html).slice(tagRe.lastIndex).search(/<\/video\s*>/i);
      const end = close < 0 ? String(html).length : tagRe.lastIndex + close;
      for (const [at, sourceAttrs] of sourceByStart) {
        if (at >= tagRe.lastIndex && at < end) { sourceUrl = resolve(sourceAttrs.src); break; }
      }
    }
    const gifUrl = resolve(attrs["data-gif"] || (tagName === "video" ? attrs["data-src"] : ""));
    const mp4Url = resolve(attrs["data-mp4"] || sourceUrl);
    const original = resolve(attrs["data-original"]);
    const src = resolve(attrs.src);
    const stillUrl = tagName === "img"
      ? [original, resolve(attrs["data-src"]), src].find((candidate) => /dccon\.php/i.test(candidate)) || ""
      : "";
    const title = (attrs.title || attrs.alt || attrs.conalt || "").trim();
    refs.push(compactObject({
      title,
      url: gifUrl || stillUrl,
      gif_url: gifUrl || undefined,
      mp4_url: mp4Url || undefined,
      still_url: stillUrl || undefined,
      animated: gifUrl || mp4Url || tagName === "video" ? true : undefined,
    }));
  }
  return refs;
}

function createDcconRegistry() {
  const items = [];
  const byKey = new Map();
  const keyFor = (ref) => {
    const candidate = ref.url || ref.mp4_url || "";
    if (!candidate) return "";
    try { return new URL(candidate).searchParams.get("no") || candidate; } catch { return candidate; }
  };
  return {
    add(ref, { source, comment_no } = /** @type {{ source?: string, comment_no?: string }} */ ({})) {
      const key = keyFor(ref);
      if (key && byKey.has(key)) {
        const existing = items[byKey.get(key)];
        if (ref.url && (!existing.url || (ref.gif_url && !existing.animated))) existing.url = ref.url;
        if (ref.animated) existing.animated = true;
        if (!existing.title && ref.title) existing.title = ref.title;
        if (!existing.mp4_url && ref.mp4_url) existing.mp4_url = ref.mp4_url;
        return existing.id;
      }
      const item = compactObject({ id: `D${items.length + 1}`, title: ref.title, url: ref.url, mp4_url: ref.mp4_url, animated: ref.animated, source, comment_no });
      if (key) byKey.set(key, items.length);
      items.push(item);
      return item.id;
    },
    get(id) { return items.find((item) => item.id === id); },
    list() { return items.map((item) => ({ ...item })); },
  };
}

// Markers read "[디시콘 D2: 제목]" or "[디시콘 D2]"; requiring ":" or "]" after the id keeps a
// marker cut at a page boundary ("[디시콘 D1" from D12) from naming a different dccon.
const DCCON_MARKER_RE = /\[디시콘 (D\d+)(?=[:\]\s])/g;

function dcconIdsInText(text) {
  return [...String(text || "").matchAll(DCCON_MARKER_RE)].map((match) => match[1]);
}

function dcconMarker(ref, registry, context = {}) {
  const id = registry?.add(ref, context);
  const prefix = id ? `디시콘 ${id}` : "디시콘";
  const title = ref.title ? `: ${ref.title}` : "";
  return `[${prefix}${title}${ref.animated ? " (움짤)" : ""}]`;
}

function replaceDcconsInHtml(html, registry, context = {}) {
  let out = String(html || "");
  out = out.replace(/<video\b([^>]*)>[\s\S]*?<\/video\s*>/gi, (element, rawAttrs) => {
    const attrs = parseAttributes(rawAttrs);
    if (!isDcconAttributes("video", attrs)) return element;
    const ref = extractDcconRefs(element, "https://gall.dcinside.com/")[0];
    return ref ? ` ${dcconMarker(ref, registry, context)} ` : " ";
  });
  out = out.replace(/<img\b([^>]*)>/gi, (element, rawAttrs) => {
    const attrs = parseAttributes(rawAttrs);
    if (!isDcconAttributes("img", attrs)) return element;
    const ref = extractDcconRefs(element, "https://gall.dcinside.com/")[0];
    return ref ? ` ${dcconMarker(ref, registry, context)} ` : " ";
  });
  return out;
}

function dcinsideCommentMemoToText(memo, registry) {
  if (!memo) return "";
  let out = String(memo);
  out = out.replace(/<video\b([^>]*)>[\s\S]*?<\/video\s*>/gi, (element, rawAttrs) => {
    const attrs = parseAttributes(rawAttrs);
    if (!isDcconAttributes("video", attrs)) return " [동영상] ";
    const ref = extractDcconRefs(element, "https://gall.dcinside.com/")[0];
    return ref ? ` ${dcconMarker(ref, registry, { source: "comment" })} ` : " ";
  });
  out = out.replace(/<img\b([^>]*)>/gi, (tag, rawAttrs) => {
    const attrs = parseAttributes(rawAttrs);
    if (isDcconAttributes("img", attrs)) {
      const ref = extractDcconRefs(tag, "https://gall.dcinside.com/")[0];
      return ref ? ` ${dcconMarker(ref, registry, { source: "comment" })} ` : " ";
    }
    const hint = attrs.title || attrs.alt;
    return hint ? ` [이미지:${hint}] ` : " [이미지] ";
  });
  out = out.replace(/<br\s*\/?>/gi, " ");
  out = out.replace(/<[^>]+>/g, " ");
  out = decodeEntities(out);
  return out.replace(/\s+/g, " ").trim();
}

async function fetchDcinsideViewToken(idNo, gallType, cookieJar, signal) {
  let currentUrl = dcinsideViewUrl(idNo.id, idNo.no, gallType);
  for (let redirects = 0; redirects <= 2; redirects++) {
    if (signal?.aborted) throw new Error("시간 예산 소진");
    const requestController = new AbortController();
    let timedOut = false;
    const requestTimer = setTimeout(() => {
      timedOut = true;
      requestController.abort();
    }, DCINSIDE_COMMENT_REQUEST_TIMEOUT_MS);
    const onAbort = () => requestController.abort();
    signal?.addEventListener("abort", onAbort);
    try {
      const res = await fetch(currentUrl, {
        method: "GET",
        headers: fetchHeaders(DCINSIDE_DESKTOP_UA, cookieJar, { Referer: "https://www.dcinside.com/" }),
        signal: requestController.signal,
        redirect: "follow",
      });
      storeResponseCookies(cookieJar, res.headers);
      if (!res.ok) {
        await res.body?.cancel();
        return { esno: "", gallType };
      }
      const pageHtml = await readTextResponse(res, res.headers.get("content-type") || "");
      const esno = extractDcinsideEsno(pageHtml);
      if (esno) return { esno, gallType: dcinsideGallType(res.url || currentUrl, pageHtml) };
      const redirect = extractClientRedirect(res.url || currentUrl, pageHtml);
      if (!redirect || !isDcinsideUrl(redirect.url) || isDcinsideAuthOrSinkUrl(redirect.url)) {
        return { esno: "", gallType };
      }
      currentUrl = redirect.url;
      gallType = dcinsideGallType(currentUrl, pageHtml);
    } catch (err) {
      if (signal?.aborted) throw new Error("시간 예산 소진");
      if (timedOut || err?.name === "AbortError") throw new Error("시간 초과");
      throw err;
    } finally {
      clearTimeout(requestTimer);
      signal?.removeEventListener("abort", onAbort);
    }
  }
  return { esno: "", gallType };
}

async function fetchDcinsideCommentPage(idNo, gallType, esno, cookieJar, page, signal) {
  if (signal?.aborted) return { error: "시간 예산 소진" };
  const params = new URLSearchParams({
    id: idNo.id,
    no: idNo.no,
    cmt_id: idNo.id,
    cmt_no: idNo.no,
    e_s_n_o: esno,
    comment_page: String(page),
    sort: "",
    _GALLTYPE_: gallType,
  });
  const headers = fetchHeaders(DCINSIDE_DESKTOP_UA, cookieJar, {
    "X-Requested-With": "XMLHttpRequest",
    "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
    Accept: "application/json, text/javascript, */*; q=0.01",
    Origin: "https://gall.dcinside.com",
    Referer: dcinsideViewUrl(idNo.id, idNo.no, gallType),
  }, "xhr");
  const requestController = new AbortController();
  let timedOut = false;
  const requestTimer = setTimeout(() => {
    timedOut = true;
    requestController.abort();
  }, DCINSIDE_COMMENT_REQUEST_TIMEOUT_MS);
  const onAbort = () => requestController.abort();
  signal?.addEventListener("abort", onAbort);
  try {
    const res = await fetch(DCINSIDE_COMMENT_ENDPOINT, {
      method: "POST",
      headers,
      body: params.toString(),
      signal: requestController.signal,
      redirect: "follow",
    });
    storeResponseCookies(cookieJar, res.headers);
    if (!res.ok) {
      await res.body?.cancel();
      return { error: `HTTP ${res.status}` };
    }
    const textBody = await readTextResponse(res, res.headers.get("content-type") || "");
    try {
      return { data: JSON.parse(textBody) };
    } catch {
      return { error: `JSON이 아닌 응답: ${textBody.slice(0, 40)}` };
    }
  } catch (err) {
    if (signal?.aborted) return { error: "시간 예산 소진" };
    if (timedOut || err?.name === "AbortError") return { error: "시간 초과" };
    return { error: String(err).slice(0, 160) };
  } finally {
    clearTimeout(requestTimer);
    signal?.removeEventListener("abort", onAbort);
  }
}

async function fetchDcinsideComments(url, html, cookieJar, signal, opts = {}) {
  if (!isDcinsideUrl(url)) return null;
  const idNo = dcinsideIdNo(url);
  if (!idNo.id || !idNo.no) return null;
  let gallType = dcinsideGallType(url, html);
  let esno = extractDcinsideEsno(html);
  const items = [];
  let total = 0;
  let refreshedToken = false;
  let retries = 0;

  const failure = (error) => ({
    total: total || items.length,
    items,
    truncated: items.length >= DCINSIDE_COMMENT_MAX_ITEMS,
    error,
  });

  if (!esno) {
    try {
      const token = await fetchDcinsideViewToken(idNo, gallType, cookieJar, signal);
      esno = token.esno;
      gallType = token.gallType;
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err));
    }
  }
  if (!esno) return failure("e_s_n_o 토큰을 찾지 못함");

  for (let page = 1; page <= DCINSIDE_COMMENT_MAX_PAGES; page++) {
    let pageRetried = false;
    let data;
    while (true) {
      if (signal?.aborted) return failure("시간 예산 소진");
      const result = await fetchDcinsideCommentPage(idNo, gallType, esno, cookieJar, page, signal);
      let error = result.error;
      data = result.data;
      // The site answers an empty thread with total_cnt 0 and an out-of-range
      // page with an empty list, so any other reply without a list is a refusal.
      if (!error) {
        const pageTotal = Number(data?.total_cnt);
        const list = data?.comments;
        if (!Array.isArray(list) && !(page === 1 && pageTotal === 0)) {
          error = "댓글 목록이 없는 응답";
        } else if (page === 1 && pageTotal > 0 && !list.length) {
          error = `댓글 수는 ${pageTotal}인데 목록이 비어 있음`;
        }
      }
      if (!error) break;
      if (signal?.aborted) return failure("시간 예산 소진");
      if (pageRetried || retries >= 2) return failure(error);
      if (!refreshedToken) {
        refreshedToken = true;
        // A refresh that fails still leaves the current token worth one retry.
        try {
          const token = await fetchDcinsideViewToken(idNo, gallType, cookieJar, signal);
          if (token.esno) {
            esno = token.esno;
            gallType = token.gallType;
          }
        } catch {
          if (signal?.aborted) return failure("시간 예산 소진");
        }
      }
      pageRetried = true;
      retries++;
    }

    const comments = Array.isArray(data?.comments) ? data.comments : [];
    if (Number.isFinite(Number(data?.total_cnt))) total = Number(data.total_cnt);
    if (page === 1 && total === 0 && !comments.length) return null;
    for (const c of comments) {
      if (!c || c.del_yn === "Y" || c.is_delete === "1") continue;
      const name = decodeEntities(String(c.name || "")).trim();
      if (/\bcomment_dory\b/i.test(String(c.memo || "")) || ((!c.no || String(c.no) === "0") && name === "댓글돌이")) continue;
      const memo = dcinsideCommentMemoToText(c.memo, opts.dccon_registry);
      const body = memo || (c.vr_type || c.voice ? "[보이스 리플]" : "");
      if (!body) continue;
      const dccons = dcconIdsInText(body);
      items.push(compactObject({
        no: String(c.no || ""),
        depth: Number(c.depth) || 0,
        name,
        ip: c.ip ? String(c.ip) : "",
        user_id: c.user_id ? String(c.user_id) : "",
        date: String(c.reg_date || "").trim(),
        memo: body,
        dccons: dccons.length ? dccons : undefined,
      }));
      if (items.length >= DCINSIDE_COMMENT_MAX_ITEMS) break;
    }
    if (items.length >= DCINSIDE_COMMENT_MAX_ITEMS) break;
    if (comments.length === 0) break;
    if (total && page * DCINSIDE_COMMENT_PER_PAGE >= total) break;
  }
  if (!items.length) return null;
  return {
    total: total || items.length,
    items,
    truncated: items.length >= DCINSIDE_COMMENT_MAX_ITEMS,
  };
}

function formatDcinsideComments(data) {
  if (!data || !Array.isArray(data.items) || !data.items.length) return "";
  const lines = [`## 댓글 (${data.total})`];
  let topIndex = 0;
  for (const c of data.items) {
    const who = `${c.name || "익명"}${c.ip ? `(${c.ip})` : c.user_id ? `(${c.user_id})` : ""}`;
    const when = c.date ? ` ${c.date}` : "";
    if (c.depth > 0) {
      lines.push(`   └ ${who}${when}: ${c.memo}`);
    } else {
      topIndex++;
      lines.push(`${topIndex}. ${who}${when}: ${c.memo}`);
    }
  }
  if (data.truncated) lines.push(`… (이하 생략, 총 ${data.total}개)`);
  if (data.error) lines.push(`… (일부 댓글을 불러오지 못했습니다: ${data.error})`);
  return lines.join("\n");
}

// ── Content image selection + MCP image blocks ─────────────────────
// htmlToText strips every <img>, so image context never reaches the model.
// We pick genuine content images (not UI chrome / emoticons), fetch them,
// and return them as MCP image blocks for multimodal clients to see.
const IMAGE_FETCH_BUDGET_MS = 12_000;
const IMAGE_MAX_BYTES = 3_500_000;
const IMAGE_TOTAL_MAX_BYTES = 9_000_000;
const IMAGE_DEFAULT_MAX = 2;
const DCCON_DEFAULT_MAX = 6;
const DCCON_MAX = 12;
const ANIMATION_DEFAULT_FRAMES = 9;
const ANIMATION_PIXEL_BUDGET = 8_000_000;
const ANIMATION_MAX_SOURCE_BYTES = 8_000_000;
// Rendering and PNG-encoding a sheet costs CPU beyond the decoded pixels, so perplexity_fetch
// builds at most this many; the rest go out as the original GIF. perplexity_fetch_image runs as
// its own invocation and is limited only by the pixel budget.
const ANIMATION_MAX_SHEETS_PER_FETCH = 3;
const FETCH_IMAGE_MAX_URLS = 6;
const IMAGE_SUPPORTED_MIME_RE = /^image\/(jpeg|png|gif|webp)$/;
// UI chrome, spacers, icons, and logos are not article content. Dccons are handled separately.
const IMAGE_URL_DENY_RE =
  /nstatic\.dcinside|wstatic\.dcinside|\/dccon\/|\/dc\/w\/images\/|noimg|blank\.gif|spacer|1x1|\bloading\b|\bicon\b|\blogo\b|button|btn_|emoticon|sprite/i;

function selectContentImageUrls(html, baseUrl, opts = {}) {
  if (!html) return [];
  const max = Math.max(1, Math.min(Number(opts.max_images) || IMAGE_DEFAULT_MAX, 10));
  const dcinside = isDcinsideUrl(baseUrl);
  let scope = html;
  if (dcinside) {
    const articleBody = findElementByClass(html, "write_div") || findElementByClass(html, "thum-txtin");
    if (articleBody) scope = articleBody;
  }
  const urls = [];
  const seen = new Set();
  const push = (raw) => {
    if (!raw || raw.startsWith("data:") || raw.includes("${")) return;
    const abs = safeResolveUrl(baseUrl, raw);
    if (!abs || !isSafeFetchUrl(abs)) return;
    if (/\.svg(?:[?#]|$)/i.test(abs)) return;
    if (IMAGE_URL_DENY_RE.test(abs)) return;
    if (dcinside && /viewimage\.php/i.test(abs)) {
      try {
        const target = new URL(abs);
        const no = target.searchParams.get("no") || "";
        for (let i = urls.length - 1; i >= 0; i--) {
          const previous = new URL(urls[i]);
          if (!/viewimage\.php/i.test(previous.pathname)) continue;
          const previousNo = previous.searchParams.get("no") || "";
          const [shorter, longer] = no.length <= previousNo.length ? [no, previousNo] : [previousNo, no];
          if (shorter && longer.startsWith(shorter) && longer.length - shorter.length <= 8) {
            if (no.length < previousNo.length) { seen.delete(urls[i].split("#")[0]); urls.splice(i, 1); }
            else return;
          }
        }
      } catch { /* URL was already validated */ }
    }
    const key = abs.split("#")[0];
    if (seen.has(key)) return;
    seen.add(key);
    urls.push(abs);
  };
  // og:image / twitter:image is usually the headline image — try it first.
  push(findMetaContent(html, ["og:image", "twitter:image", "twitter:image:src"]));
  // Images and DCinside's <video> animations are taken in document order, so a 움짤 between
  // stills is not pushed behind every still on the page.
  const mediaRe = dcinside ? /<img\b([^>]*)>|<video\b([^>]*)>[\s\S]*?<\/video\s*>/gi : /<img\b([^>]*)>/gi;
  for (const m of scope.matchAll(mediaRe)) {
    if (m[2] !== undefined) {
      const videoAttrs = parseAttributes(m[2]);
      if (!isDcconAttributes("video", videoAttrs)) push(videoAttrs["data-src"]);
      if (urls.length >= max * 4) break;
      continue;
    }
    const attrs = parseAttributes(m[1]);
    if (dcinside && isDcconAttributes("img", attrs)) continue;
    // Lazy-loading pages commonly put a transparent placeholder in `src` and
    // the real image in data-original/data-src/srcset. Prefer the real source.
    const srcset = attrs["data-srcset"] || attrs.srcset;
    const srcsetCandidate = srcset
      ? srcset.split(",").map((part) => part.trim().split(/\s+/)[0]).filter(Boolean).at(-1)
      : "";
    const gifMp4 = (attrs.class || "").split(/\s+/).includes("gif-mp4");
    push(
      (gifMp4 ? attrs["data-gif"] : "")
      || attrs["data-original"]
      || attrs["data-src"]
      || attrs["data-lazy-src"]
      || attrs["data-url"]
      || srcsetCandidate
      || attrs.src
    );
    if (urls.length >= max * 4) break;
  }
  // DCinside: prefer genuinely uploaded post images (viewimage.php) when present.
  if (dcinside) {
    const real = urls.filter((u) => /viewimage\.php/i.test(u));
    if (real.length) return real.slice(0, max);
  }
  return urls.slice(0, max);
}

// DCinside serves images as application/octet-stream, so trust the bytes.
function sniffImageMime(bytes) {
  if (!bytes || bytes.length < 12) return "";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return "image/gif";
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
  return "";
}

function arrayBufferToBase64(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  // Native base64 (V8 ships Uint8Array.prototype.toBase64) is far cheaper than btoa over a
  // binary string, and image blocks are the largest strings this server builds.
  const native = /** @type {{ toBase64?: () => string }} */ (/** @type {unknown} */ (bytes)).toBase64;
  if (typeof native === "function") return native.call(bytes);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function imageReferer(url, baseUrl, referer) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host === "dcinside.com" || host.endsWith(".dcinside.com") || host === "dcinside.co.kr" || host.endsWith(".dcinside.co.kr")) {
      return "https://gall.dcinside.com/";
    }
  } catch { /* validated later */ }
  return referer || baseUrl || "";
}

function durationSeconds(ms) { return `${(ms / 1000).toFixed(2)}초`; }

function imageDescription(item, animated, sheet, info) {
  const label = item.kind === "dccon"
    ? `디시콘 ${item.dccon_id}${item.title ? ` 「${item.title}」` : ""}${animated ? " 움짤" : ""}`
    : item.kind === "url" ? (animated ? "움짤" : "이미지") : (animated ? "본문 움짤" : "본문 이미지");
  if (!animated) return label;
  const detail = `(GIF ${info.frame_count}프레임, ${durationSeconds(info.duration_ms)})`;
  return sheet ? `${label}${detail} → 장면 ${info.frame_times_ms.length}개 시트` : `${label}${detail} → 원본 GIF(첫 프레임만 보일 수 있음)`;
}

async function loadImages(items, {
  baseUrl, referer, animation = "frames", maxFrames = ANIMATION_DEFAULT_FRAMES, signal,
  pixelBudget = ANIMATION_PIXEL_BUDGET, maxSheets = Infinity,
} = /** @type {{ baseUrl?: string, referer?: string, animation?: string, maxFrames?: number, signal?: AbortSignal, pixelBudget?: number, maxSheets?: number }} */ ({})) {
  const notes = [];
  const entries = [];
  let remainingPixels = pixelBudget;
  let sheetsLeft = maxSheets;
  let totalBytes = 0;

  const download = async (item) => {
    if (!isSafeFetchUrl(item.url)) return { item, error: `비공개/유효하지 않은 이미지 URL 생략: ${item.url}` };
    try {
      const res = await fetchWithSafeRedirects(item.url, {
        headers: {
          "User-Agent": DCINSIDE_DESKTOP_UA,
          Referer: imageReferer(item.url, baseUrl, referer),
          Accept: "image/webp,image/png,image/jpeg,image/gif,*/*;q=0.8",
        }, signal,
      });
      if (!res.ok) return { item, error: `이미지 HTTP ${res.status}: ${item.url}` };
      const headerMime = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
      const { buffer, truncated } = await readBinaryResponse(res, ANIMATION_MAX_SOURCE_BYTES);
      return { item, bytes: new Uint8Array(buffer), headerMime, truncated };
    } catch (error) {
      return { item, error: `이미지 로드 실패(${error?.name === "AbortError" ? "timeout" : "error"}): ${item.url}` };
    }
  };

  const skip = (item, reason, note = `${reason}: ${item.url}`) => { notes.push(note); entries.push({ item, note: reason }); };

  // Budgets are spent in item order, and only the output is kept: the source bytes are
  // released as soon as an item is processed.
  const processDownload = async (downloaded) => {
    const { item } = downloaded;
    if (downloaded.error) { notes.push(downloaded.error); entries.push({ item, note: downloaded.error }); return; }
    const source = downloaded.bytes;
    const mime = sniffImageMime(source) || (IMAGE_SUPPORTED_MIME_RE.test(downloaded.headerMime) ? downloaded.headerMime : "");
    if (!mime) {
      skip(item, /video\/mp4/i.test(downloaded.headerMime) ? "MP4는 이미지 블록으로 보낼 수 없음" : `미지원/비이미지(${downloaded.headerMime || "unknown"})`);
      return;
    }
    if (downloaded.truncated || (mime !== "image/gif" && source.length > IMAGE_MAX_BYTES)) {
      skip(item, `용량 초과(${Math.round((mime === "image/gif" ? ANIMATION_MAX_SOURCE_BYTES : IMAGE_MAX_BYTES) / 1024)}KB+)`);
      return;
    }

    let output = source;
    let outputMime = mime;
    let sheet = null;
    const gifInfo = mime === "image/gif" ? inspectGif(source) : null;
    const animated = !!(gifInfo?.frameCount >= 2);
    let note = "";
    if (animated && animation === "frames") {
      // A sheet needs at least two decoded frames; the first frame is decoded even past the budget,
      // so check both up front instead of overshooting on a large GIF.
      const firstTwo = gifInfo.frames.slice(0, 2).reduce((sum, frame) => sum + frame.width * frame.height, 0);
      const affordable = firstTwo <= remainingPixels;
      if (affordable && sheetsLeft > 0) sheet = await buildGifFrameSheet(source, { maxFrames, pixelBudget: remainingPixels });
      if (sheet) {
        output = sheet.png;
        outputMime = sheet.mimeType;
        remainingPixels = Math.max(0, remainingPixels - sheet.decodedPixels);
        sheetsLeft--;
      } else {
        const reason = !affordable ? "프레임 예산 소진"
          : sheetsLeft <= 0 ? `장면 시트 한도(호출당 ${maxSheets}개) 초과, perplexity_fetch_image로 받을 수 있음`
            : "장면 시트를 만들지 못함";
        note = `${reason}: 원본 GIF라 첫 프레임만 보일 수 있음`;
        notes.push(`${note}: ${item.url}`);
      }
    } else if (!animated && ["webp", "apng"].includes(detectAnimation(source))) {
      note = "애니메이션 WebP/APNG는 첫 프레임만 보일 수 있음";
      notes.push(`${note}: ${item.url}`);
    }
    if (output === source && source.length > IMAGE_MAX_BYTES) {
      // Large GIFs are accepted only so they can be re-encoded; never forward one unconverted.
      skip(item, `용량 초과(${Math.round(IMAGE_MAX_BYTES / 1024)}KB+), 장면 시트 없이 원본을 보낼 수 없음`);
      return;
    }
    if (totalBytes + output.length > IMAGE_TOTAL_MAX_BYTES) {
      skip(item, "이미지 총 용량 한도 도달, 이후 생략", "이미지 총 용량 한도 도달, 이후 생략");
      return;
    }
    totalBytes += output.length;
    const info = compactObject({
      url: item.url, mime_type: outputMime, bytes: output.length,
      kind: item.kind === "dccon" ? "dccon" : undefined,
      dccon_id: item.dccon_id, title: item.title,
      animated: animated || undefined,
      source_mime_type: animated ? mime : undefined,
      source_bytes: animated ? source.length : undefined,
      frame_count: animated ? gifInfo.frameCount : undefined,
      duration_ms: animated ? gifInfo.durationMs : undefined,
      frame_times_ms: sheet ? sheet.frames.map((frame) => frame.timeMs) : undefined,
      truncated: sheet ? sheet.truncated : undefined,
      covered_ms: sheet ? sheet.coveredMs : undefined,
    });
    let caption = imageDescription(item, animated, !!sheet, info);
    if (sheet) {
      caption += `\n장면 순서: 왼쪽→오른쪽, 위→아래(칸마다 번호). 시각: ${info.frame_times_ms.map((time) => `${(time / 1000).toFixed(2)}s`).join(", ")}`;
      if (sheet.truncated) caption += `. 프레임 예산 때문에 앞 ${(sheet.coveredMs / 1000).toFixed(2)}초까지만 들어 있습니다.`;
    }
    entries.push({ item, block: { type: "image", data: arrayBufferToBase64(output), mimeType: outputMime }, info, caption, note });
  };

  // Three downloads run at once, but each one holds its limiter slot until it has been
  // processed in item order, so at most three source images are in memory. The limiter is
  // FIFO, so the next item to process always already holds a slot.
  const limiter = createLimiter(3);
  let turn = Promise.resolve();
  await Promise.all((items || []).map((item) => {
    let release;
    const previous = turn;
    turn = new Promise((resolve) => { release = resolve; });
    return limiter.run(async () => {
      const downloaded = await download(item);
      await previous;
      try {
        await processDownload(downloaded);
      } catch {
        skip(item, "이미지 처리 실패");
      } finally {
        release();
      }
    });
  }));
  return { entries, notes };
}

async function collectImageBlocks(urls, baseUrl, signal, opts = {}) {
  const loaded = await loadImages((urls || []).map((url) => ({ url, kind: "content" })), {
    baseUrl, signal, animation: opts.animation, maxFrames: opts.max_frames, pixelBudget: opts.pixelBudget,
  });
  const successful = loaded.entries.filter((entry) => entry.block);
  return {
    blocks: successful.flatMap((entry, index) => [{ type: "text", text: `Image ${index + 1}/${successful.length}: ${entry.caption}` }, entry.block]),
    images: successful.map((entry) => entry.info),
    entries: loaded.entries,
    notes: loaded.notes,
  };
}

function redditMarkdownToText(markdown, opts = {}) {
  return cleanMarkdownText(markdown, "balanced", opts);
}

function redditCreatedIso(createdUtc) {
  if (!createdUtc || !Number.isFinite(Number(createdUtc))) return "";
  try {
    return new Date(Number(createdUtc) * 1000).toISOString();
  } catch {
    return "";
  }
}

function collectRedditComments(listing, out = [], limit = 20, depth = 0, opts = {}) {
  if (!listing || out.length >= limit || depth > 4) return out;
  const children = listing?.data?.children || [];
  for (const child of children) {
    if (out.length >= limit) break;
    if (child?.kind !== "t1") continue;
    const data = child.data || {};
    const body = redditMarkdownToText(data.body || "", opts);
    if (body && body !== "[deleted]" && body !== "[removed]") {
      out.push({
        author: data.author ? `u/${data.author}` : "",
        score: Number.isFinite(Number(data.score)) ? Number(data.score) : undefined,
        created: redditCreatedIso(data.created_utc),
        body,
      });
    }
    if (data.replies && typeof data.replies === "object") {
      collectRedditComments(data.replies, out, limit, depth + 1, opts);
    }
  }
  return out;
}

function extractRedditPostData(url, body, opts = {}) {
  if (!isRedditUrl(url) || !body) return null;

  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }

  const post = Array.isArray(parsed)
    ? parsed[0]?.data?.children?.find((child) => child?.kind === "t3")?.data
    : parsed?.data?.children?.find((child) => child?.kind === "t3")?.data;
  if (!post) return null;

  const linkOpts = { include_links: opts.include_links !== false, base_url: url };
  const title = redditMarkdownToText(post.title || "", { include_links: false, base_url: url });
  const selfText = redditMarkdownToText(post.selftext || "", linkOpts);
  const published = redditCreatedIso(post.created_utc);
  const permalink = post.permalink ? safeResolveUrl("https://www.reddit.com/", post.permalink) : "";
  const subreddit = post.subreddit_name_prefixed || (post.subreddit ? `r/${post.subreddit}` : "");
  const author = post.author ? `u/${post.author}` : "";
  const comments = Array.isArray(parsed) ? collectRedditComments(parsed[1], [], 20, 0, linkOpts) : [];
  const linkUrl = post.url && post.url !== permalink && !post.is_self ? post.url : "";

  const facts = [
    subreddit ? `Subreddit: ${subreddit}` : "",
    author ? `Author: ${author}` : "",
    Number.isFinite(Number(post.score)) ? `Score: ${Number(post.score)}` : "",
    Number.isFinite(Number(post.num_comments)) ? `Comments: ${Number(post.num_comments)}` : "",
    Number.isFinite(Number(post.upvote_ratio)) ? `Upvote ratio: ${Number(post.upvote_ratio)}` : "",
    published ? `Published: ${published}` : "",
  ].filter(Boolean).join(" | ");

  const commentText = comments.length
    ? [
        "Top comments:",
        ...comments.map((comment, index) => {
          const score = Number.isFinite(Number(comment.score)) ? ` (${comment.score})` : "";
          return `[C${index + 1}] ${comment.author || "unknown"}${score}: ${comment.body}`;
        }),
      ].join("\n\n")
    : "";

  const text = [
    title ? `# ${title}` : "",
    facts,
    linkUrl ? `Link: ${linkUrl}` : "",
    selfText,
    commentText,
  ].filter(Boolean).join("\n\n");

  if (!text.trim()) return null;

  return {
    text,
    meta: compactObject({
      title,
      description: selfText.slice(0, 500),
      canonical: permalink || url,
      author,
      published,
      siteName: "Reddit",
      type: "reddit_post",
    }),
    structured: compactObject({
      type: "reddit_post",
      id: post.id,
      name: post.name,
      subreddit,
      title,
      author,
      published,
      score: Number.isFinite(Number(post.score)) ? Number(post.score) : undefined,
      upvote_ratio: Number.isFinite(Number(post.upvote_ratio)) ? Number(post.upvote_ratio) : undefined,
      num_comments: Number.isFinite(Number(post.num_comments)) ? Number(post.num_comments) : undefined,
      permalink: permalink || undefined,
      link_url: linkUrl || undefined,
      is_self: !!post.is_self,
      comments: comments.length ? comments : undefined,
    }),
  };
}

const ARCHIVE_RATE_LIMIT_MAX_WAIT_S = 5;

const ARCHIVE_API_USER_AGENTS = [
  `perplexity-mcp/${VERSION} (+https://github.com/115dkk/pplx-custom-mcp)`,
  USER_AGENTS[0],
];

function redditPostIdFromUrl(url) {
  if (!isRedditUrl(url)) return "";
  try {
    return (new URL(url).pathname.match(/^\/(?:(?:r|u|user)\/[^/]+\/)?comments\/([a-z0-9]+)(?:\/|$)/i)?.[1] || "").toLowerCase();
  } catch {
    return "";
  }
}

function buildRedditArchiveListing(post, commentsTree) {
  return [
    { kind: "Listing", data: { children: [{ kind: "t3", data: post }] } },
    { kind: "Listing", data: { children: Array.isArray(commentsTree) ? commentsTree : [] } },
  ];
}

function archiveTimestampIso(value) {
  if (value === "" || value === null || value === undefined) return "";
  const number = Number(value);
  if (Number.isFinite(number)) return new Date(number > 1e12 ? number : number * 1000).toISOString();
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

async function fetchRedditArchive(url, opts = {}, signal) {
  const id = redditPostIdFromUrl(url);
  if (!id) return null;
  const postsUrl = `https://arctic-shift.photon-reddit.com/api/posts/ids?ids=${encodeURIComponent(id)}`;
  const commentsUrl = `https://arctic-shift.photon-reddit.com/api/comments/tree?link_id=${encodeURIComponent(id)}&limit=200`;
  // Arctic Shift sits behind Cloudflare, which judges Worker subrequests by
  // their headers; a second identity is tried before giving up.
  const read = async (target) => {
    let lastStatus = 0;
    let waitedForWindow = false;
    for (let i = 0; i < ARCHIVE_API_USER_AGENTS.length; i++) {
      const response = await fetch(target, { headers: { Accept: "application/json", "User-Agent": ARCHIVE_API_USER_AGENTS[i] }, signal });
      if (response.ok) return response.json();
      lastStatus = response.status;
      try { await response.body?.cancel?.(); } catch { /* already closed */ }
      if (response.status !== 429) continue;
      // The limit is a per-minute window per IP, shared with everyone else on
      // Cloudflare's egress IPs. Another identity does not help; waiting does,
      // but only when the window ends within a few seconds.
      const reset = Number(response.headers.get("x-ratelimit-reset") ?? response.headers.get("retry-after"));
      if (waitedForWindow || !Number.isFinite(reset) || reset < 0 || reset > ARCHIVE_RATE_LIMIT_MAX_WAIT_S) break;
      waitedForWindow = true;
      await sleep(reset * 1_000 + 250);
      i--;
    }
    throw new Error(`HTTP ${lastStatus}`);
  };
  const [postsResult, commentsResult] = await Promise.allSettled([read(postsUrl), read(commentsUrl)]);
  // A failed request is not a missing post; let the caller report why.
  if (postsResult.status !== "fulfilled") throw postsResult.reason;
  const post = postsResult.value?.data?.[0];
  if (!post || String(post.id || "").toLowerCase() !== id) return null;
  const comments = commentsResult.status === "fulfilled" && Array.isArray(commentsResult.value?.data)
    ? commentsResult.value.data
    : [];
  const listing = buildRedditArchiveListing(post, comments);
  const page = extractRedditPostData(url, JSON.stringify(listing), opts);
  if (!page) return null;
  const archivedAt = archiveTimestampIso(post._meta?.retrieved_2nd_on ?? post.retrieved_on);
  return { ...page, archivedAt, apiUrl: postsUrl };
}

async function tryRedditArchive(url, opts, warnings, attemptTotal, deadline) {
  if (opts.site_preset !== "reddit") return null;
  const remaining = deadline ? Number(deadline.remaining()) : 10_000;
  if (!Number.isFinite(remaining) || remaining < 3_000) return null;
  const timeout = Math.min(10_000, remaining);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  const onAbort = () => controller.abort();
  opts.signal?.addEventListener?.("abort", onAbort, { once: true });
  try {
    const page = await fetchRedditArchive(url, opts, controller.signal);
    if (!page) {
      warnings.push("Arctic Shift: 이 글의 아카이브 없음");
      return null;
    }
    warnings.push(`Reddit 직접 fetch가 차단되어 Arctic Shift 아카이브로 대체: ${page.apiUrl} — 점수와 댓글은 수집 시점 기준입니다.`);
    return {
      ok: true,
      partial: true,
      source: "reddit-archive",
      text: `[Reddit이 Worker 접근을 차단해 Arctic Shift 아카이브로 대체 (점수·댓글은 수집 시점 기준, 무료)]\n\n${page.text}`,
      attempt: attemptTotal + 1,
      warnings,
      meta: page.meta,
      structured: { ...page.structured, archived_source: "arctic-shift", archived_at: page.archivedAt || undefined },
      finalUrl: url,
      status: 200,
    };
  } catch (err) {
    warnings.push(`Arctic Shift 아카이브 fetch 실패: ${err?.name === "AbortError" ? "timeout" : String(err).slice(0, 160)}`);
    return null;
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener?.("abort", onAbort);
  }
}

function extractBalancedJson(text, startIndex) {
  const source = String(text || "");
  if (source[startIndex] !== "{") return null;
  let depth = 0;
  let quote = "";
  let escaped = false;
  for (let index = startIndex; index < source.length; index++) {
    const char = source[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === quote) quote = "";
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(source.slice(startIndex, index + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function youtubeVideoId(url) {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
    if (host === "youtu.be") return parsed.pathname.split("/").filter(Boolean)[0] || "";
    if (!(host === "youtube.com" || host === "m.youtube.com")) return "";
    if (parsed.pathname === "/watch") return parsed.searchParams.get("v") || "";
    return parsed.pathname.match(/^\/shorts\/([^/?#]+)/)?.[1] || "";
  } catch {
    return "";
  }
}

function formatVideoDuration(seconds) {
  const total = Math.max(0, Number(seconds) || 0);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const remainder = Math.floor(total % 60);
  return hours
    ? `${hours}:${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`
    : `${minutes}:${String(remainder).padStart(2, "0")}`;
}

function extractYouTubeVideoData(url, html, mode = "balanced", opts = {}) {
  const urlVideoId = youtubeVideoId(url);
  if (!urlVideoId) return null;
  const match = /ytInitialPlayerResponse\s*=\s*\{/.exec(String(html || ""));
  if (!match) return null;
  const startIndex = match.index + match[0].lastIndexOf("{");
  const player = extractBalancedJson(html, startIndex);
  const details = player?.videoDetails;
  if (!details) return null;
  const microformat = player?.microformat?.playerMicroformatRenderer || {};
  const videoId = details.videoId || urlVideoId;
  const title = cleanText(details.title || "", mode);
  const description = cleanText(details.shortDescription || "", mode);
  const published = microformat.publishDate || microformat.uploadDate || "";
  const keywords = Array.isArray(details.keywords) ? details.keywords : [];
  const lengthSeconds = Number(details.lengthSeconds);
  const facts = [
    details.author ? `Channel: ${details.author}` : "",
    published ? `Published: ${published}` : "",
    Number.isFinite(lengthSeconds) ? `Length: ${formatVideoDuration(lengthSeconds)}` : "",
    details.viewCount != null ? `Views: ${details.viewCount}` : "",
    microformat.category ? `Category: ${microformat.category}` : "",
  ].filter(Boolean).join(" | ");
  const text = [
    title ? `# ${title}` : "",
    facts,
    keywords.length ? `Keywords: ${keywords.slice(0, 15).join(", ")}` : "",
    description,
  ].filter(Boolean).join("\n\n");
  return {
    text,
    meta: compactObject({
      title,
      description: description.slice(0, 500),
      canonical: `https://www.youtube.com/watch?v=${videoId}`,
      author: details.author,
      published,
      siteName: "YouTube",
      type: "video",
    }),
    structured: compactObject({
      type: "youtube_video",
      video_id: videoId,
      title,
      channel: details.author,
      channel_id: details.channelId,
      published,
      length_seconds: Number.isFinite(lengthSeconds) ? lengthSeconds : undefined,
      view_count: Number.isFinite(Number(details.viewCount)) ? Number(details.viewCount) : undefined,
      category: microformat.category,
      keywords: keywords.length ? keywords : undefined,
    }),
  };
}

function isNamuActualHeading(line) {
  const trimmed = line.trim();
  if (!/^\d+(?:\.\d+)*\.\s+\S/.test(trimmed)) return false;
  const tocMarkers = trimmed.match(/\b\d+(?:\.\d+)*\s+\.\s+/g) || [];
  return tocMarkers.length <= 1;
}

function isNamuTocLine(line) {
  const trimmed = line.trim();
  if (trimmed.length < 30) return false;
  const tocMarkers = trimmed.match(/\b\d+(?:\.\d+)*\s+\.\s+/g) || [];
  return tocMarkers.length >= 3;
}

function cleanNamuWikiText(text) {
  if (!text) return "";

  let out = text
    .replace(/\s*\[편집\]/g, "")
    .replace(/IP 우회 수단[\s\S]{0,800}?문의하시길 바랍니다\.?/g, "")
    .replace(/\[?\s*펼치기\s*·\s*접기\s*\]?/g, "");

  let lines = out
    .split(/\n+/)
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter(Boolean);

  const categoryIndex = lines.findIndex((line) => /^분류(?:\s|$)/.test(line));
  if (categoryIndex >= 0) {
    const firstHeadingAfterCategory = lines.findIndex((line, index) => index > categoryIndex && isNamuActualHeading(line));
    if (firstHeadingAfterCategory > categoryIndex) {
      lines = [
        ...lines.slice(0, categoryIndex),
        ...lines.slice(firstHeadingAfterCategory),
      ];
    }
  }

  const dropLine = (line) => (
    /^(최근 변경 최근 토론 특수 기능|최근 변경|최근 토론|특수 기능|토론 역사|편집|역사|토론|분류|닫기)$/.test(line) ||
    /^\d+$/.test(line) ||
    /^IP 우회 수단/.test(line) ||
    /^\(VPN이나 iCloud/.test(line) ||
    /^잘못된 IDC 대역 차단/.test(line) ||
    /^나무위키는 백과사전이 아니며/.test(line) ||
    /^이 저작물은/.test(line) ||
    isNamuTocLine(line)
  );

  return lines
    .filter((line) => !dropLine(line))
    .join("\n\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractNamuWikiData(url, html, mode = "balanced", opts = {}) {
  if (!isNamuWikiUrl(url)) return null;
  const text = cleanNamuWikiText(htmlToText(html, mode, { include_links: opts.include_links !== false, base_url: url }));
  if (!text || text.length < 40) return null;

  let title = "";
  try {
    const u = new URL(url);
    const rawTitle = decodeURIComponent(u.pathname.replace(/^\/w\//, "").split("/")[0] || "");
    title = rawTitle || "";
  } catch { /* keep empty */ }

  return {
    text,
    structured: compactObject({
      type: "namu_wiki_article",
      title,
    }),
  };
}

function namuMirrorArticleHtml(html) {
  const articleMatch = String(html || "").match(/<article\b[^>]*>([\s\S]*?)<\/article\s*>/i);
  if (!articleMatch) return "";
  let articleHtml = articleMatch[1];
  // Category/license are observed inside article on some mirror pages despite
  // being outside the document body semantically. Stop before either region.
  const trailer = articleHtml.search(/<(?:div|footer)\b[^>]*class\s*=\s*["'][^"']*\b(?:category|license)\b/i);
  if (trailer >= 0) articleHtml = articleHtml.slice(0, trailer);
  articleHtml = stripBoilerplateElements(articleHtml, { attrPattern: /(?:^|\s)toc(?:\s|$)/i });

  const escapeHtml = (value) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return articleHtml.replace(/<pre\b([^>]*)>\s*<code\b([^>]*)>([\s\S]*?)<\/code>\s*<\/pre>/gi, (block, preAttrs, codeAttrs, encoded) => {
    const decoded = decodeEntities(stripHtmlTagsQuoteAware(encoded)).replace(/\r\n?/g, "\n").trim();
    if (/^#!if\b/i.test(decoded)) return "";
    // A directive block that still carries template logic is the body of an
    // unexpanded template (its parameters are already lost), not content.
    if (/^#!/.test(decoded) && /\{\{\{#!if\b|^\s*#!if\b|^\s*##/im.test(decoded)) return "";
    if (/^#!syntax\b/i.test(decoded)) {
      const code = decoded.replace(/^#!syntax\b[^\n]*(?:\n|$)/i, "");
      return code ? `<pre${preAttrs}><code${codeAttrs}>${escapeHtml(code)}</code></pre>` : "";
    }
    if (/^#!(?:wiki|folding|html)\b/i.test(decoded)) {
      // Wiki/folding boxes hold ordinary prose and tables. Emit them as text so
      // the residue cleanup below applies, instead of shielding them as code.
      const retained = decoded.replace(/^#!(?:wiki|folding|html)\b[^\n]*(?:\n|$)/i, "").trim();
      return retained ? `<div>${escapeHtml(retained).replace(/\n/g, "<br>")}</div>` : "";
    }
    // Any other directive (#!style CSS and the like) is presentation, not text.
    if (/^#!/.test(decoded)) return "";
    return block;
  });
}

function cleanNamuMirrorResidue(text) {
  let out = String(text || "").replace(/\r\n?/g, "\n");
  // HTML residue is handled before the generic wiki openers so its payload can
  // survive while any tags inside it are removed.
  out = out.replace(/\{\{\{#!html\s+([\s\S]*?)\}\}\}/gi, (_, value) => stripHtmlTagsQuoteAware(value));
  out = out
    .replace(/\{\{\{#!(?:wiki|folding)\b[^\n]*?\b(?:dark-)?style\s*=\s*(["'])(?:(?!\1)[^\n])*?\1[ \t]*/gi, "")
    .replace(/\{\{\{#!(?:wiki|folding|if)\b[^\n]*(?:\n|$)/gi, "")
    .replace(/\{\{\{#!syntax[ \t]+\S+[ \t]?/gi, "")
    // Text colour ({{{#red text}}}, {{{#fff,#000 text}}}) and size ({{{+1 text}}}) markup keep their text.
    .replace(/\{\{\{#(?:[0-9a-f]{3,8}|[a-z]+)(?:,\s*#(?:[0-9a-f]{3,8}|[a-z]+))?[ \t]/gi, "")
    .replace(/\{\{\{[+-][1-5][ \t]/g, "")
    .replace(/\}\}\}+/g, "")
    // NamuMark table cell/row/table attributes the mirror left unrendered.
    .replace(/<(?:(?:table\s?|row|col)?(?:bg)?color|(?:table\s?)?(?:width|height|align|bordercolor|class))=[^<>\n]*>/gi, "")
    .replace(/<(?:nopad|-\d+|[|^v]?\|\d+|[:()])>/gi, "")
    .replace(/\[br\]/gi, "\n")
    .replace(/\[\[([^|\]\n]+)\|([^\]\n]*)\]\]/g, "$2")
    .replace(/\[\[([^\]\n]+)\]\]/g, "$1")
    .replace(/'''([^'\n]+)'''/g, "$1")
    .replace(/''([^'\n]+)''/g, "$1")
    .split("\n")
    .filter((line) => !/^\s*#!if\b/i.test(line))
    .join("\n");
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

function extractNamuMirrorData(html, originalUrl, mode = "balanced", opts = {}) {
  if (!namuMirrorUrl(originalUrl)) return null;
  const source = String(html || "");
  const titleElement = findElementByClass(source, "wikiTitle");
  const title = titleElement
    ? htmlToText(titleElement, "raw-ish", { include_links: false }).replace(/\s+/g, " ").trim()
    : "";
  const modifiedElement = findElementByClass(source, "last-modified");
  const modifiedText = modifiedElement ? htmlToText(modifiedElement, "raw-ish", { include_links: false }) : "";
  const lastModified = modifiedText.match(/\b(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2})\b/)?.[1] || "";
  const articleHtml = namuMirrorArticleHtml(source);
  const missing = source.includes("해당 문서를 찾을 수 없습니다.") || !articleHtml;
  if (missing) return { text: "", title, lastModified, missing: true };

  const codeBlocks = [];
  const protectedArticleHtml = articleHtml.replace(
    /<pre\b[^>]*>\s*<code\b[^>]*>([\s\S]*?)<\/code>\s*<\/pre>/gi,
    (_, encoded) => {
      const token = `NAMU_MIRROR_CODE_BLOCK_${codeBlocks.length}_TOKEN`;
      codeBlocks.push(decodeEntities(stripHtmlTagsQuoteAware(encoded)).replace(/\r\n?/g, "\n"));
      return `<p>${token}</p>`;
    },
  );
  let body = htmlToText(protectedArticleHtml, mode, {
    include_links: opts.include_links !== false,
    base_url: originalUrl,
  });
  body = cleanNamuMirrorResidue(body).replace(/\n{3,}/g, "\n\n");
  body = body.replace(/NAMU_MIRROR_CODE_BLOCK_(\d+)_TOKEN/g, (_, index) => codeBlocks[Number(index)] || "").trim();
  // Do not run cleanNamuWikiText here: it flattens every non-empty line into
  // paragraph spacing, which needlessly damages genuine <pre><code> blocks.
  const text = [title ? `# ${title}` : "", lastModified ? `최근 수정 시각: ${lastModified} (KST)` : "", body]
    .filter(Boolean)
    .join("\n\n");
  return { text, title, lastModified, missing: false };
}

const MEDIAWIKI_BOILERPLATE_ATTR_RE = /(?:^|[\s_-])(mw-editsection|toc|catlinks|printfooter|navbox|metadata|ambox|headAlert|noprint|thumb|tright|tleft|floatright|floatleft|gallery)(?:$|[\s_-])/i;

function stripMediaWikiBoilerplateHtml(html) {
  // No regex shortcut for mw-editsection: MediaWiki nests bracket spans inside
  // it (`<span class=mw-editsection><span>[</span><a><span>edit</span>…`), so a
  // non-greedy `[sS]*?</span>` stops at the first inner close tag and leaves an
  // orphaned "edit" beside every heading. Depth-aware removal handles it.
  return stripBoilerplateElements(html, { attrPattern: MEDIAWIKI_BOILERPLATE_ATTR_RE });
}

// Table-of-contents heading, in the languages the registry actually covers.
const MEDIAWIKI_TOC_HEADING_RE = /^(목차|Contents|Table of contents)$/i;
// Section edit affordances: "[편집]", "[edit]", "[edit | edit source]".
const MEDIAWIKI_EDIT_MARKER_RE = /^\[\s*(편집(?:\s*\|\s*원본 편집)?|edit(?:\s*\|\s*edit source)?)\s*\]$/i;
// Skin chrome that survives as bare one-word lines. Deliberately conservative:
// "History", "Contents", "Tools" and "Search" are all plausible section
// headings, so only phrases that cannot be article headings belong here.
const MEDIAWIKI_UI_LINE_RE =
  /^(편집|원본 편집|문서|토론|읽기|역사|보기|도구|이동|검색|edit source|view source|view history|jump to content)$/i;

function cleanMediaWikiText(text) {
  const out = [];
  let inToc = false;
  for (const rawLine of String(text || "").replace(/\r\n?/g, "\n").split(/\n+/)) {
    const line = rawLine.replace(/[ \t]+/g, " ").trim();
    if (!line) continue;
    if (MEDIAWIKI_TOC_HEADING_RE.test(line)) {
      inToc = true;
      continue;
    }
    if (inToc && /^\d+(?:\.\d+)*\s+\S/.test(line)) continue;
    if (inToc) inToc = false;
    if (MEDIAWIKI_EDIT_MARKER_RE.test(line)) continue;
    if (MEDIAWIKI_UI_LINE_RE.test(line)) continue;
    out.push(line);
  }
  return out.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
}

// "Anycast - Wikipedia" -> "Wikipedia". Wikimedia sites do not emit
// og:site_name, so the <title> suffix is the only in-page signal.
function mediaWikiSiteName(meta, url) {
  if (meta.siteName) return meta.siteName;
  const fromTitle = String(meta.title || "").match(/\s+[-–—|]\s+([^-–—|]{2,40})\s*$/)?.[1]?.trim();
  if (fromTitle) return fromTitle;
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function extractMediaWikiArticleData(url, html, mode = "balanced", opts = {}) {
  if (!isMediaWikiUrl(url)) return null;
  const meta = extractMetadata(html);
  const title = htmlToText(findElementById(html, "firstHeading"), "strict")
    || (meta.title || "").replace(/\s+-\s+[^-]+$/g, "").trim();
  const bodyHtml = findElementById(html, "mw-content-text") || findElementByClass(html, "mw-parser-output");
  if (!bodyHtml) return null;

  const body = cleanMediaWikiText(htmlToText(stripMediaWikiBoilerplateHtml(bodyHtml), mode, { include_links: opts.include_links !== false, base_url: url }));
  if (!body || body.length < 80) return null;

  const site = mediaWikiSiteName(meta, url);
  const header = [
    title ? `# ${title}` : "",
    site ? `Site: ${site}` : "",
  ].filter(Boolean).join("\n");

  return {
    text: [header, body].filter(Boolean).join("\n\n"),
    meta: {
      ...meta,
      title: title || meta.title,
      siteName: site || meta.siteName,
      type: "mediawiki_article",
    },
    structured: compactObject({
      type: "mediawiki_article",
      site,
      title,
      canonical: meta.canonical,
    }),
  };
}

const SAGE_BODY_ATTR_RE = /(hlFld[-_\s]?(Abstract|Fulltext|FullText)|article[-_\s]?(body|content|fulltext|full-text)|NLM_article-body|abstractSection|abstractInFull|core-container|publicationContent)/i;
const SAGE_BOILERPLATE_ATTR_RE = /(?:^|[\s_-])(access|alert|article-tools|author-information|banner|breadcrumb|collection|cookie|download|figures|footer|header|issue-item|metrics|modal|navbar|permissions|popup|recommended|related|rights|share|sidebar|social|table-of-contents|toc|toolbar)(?:$|[\s_-])/i;

function stripSageBoilerplateHtml(html) {
  return stripBoilerplateElements(html, {
    attrPattern: SAGE_BOILERPLATE_ATTR_RE,
    keepTags: ARTICLE_CONTAINER_TAGS,
    includeAriaLabel: true,
  });
}

function cleanSageArticleText(text) {
  const lines = String(text || "")
    .replace(/\r\n?/g, "\n")
    .split(/\n+/)
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter(Boolean);

  const out = [];
  const seen = new Set();
  for (const line of lines) {
    const normalized = line.replace(/\s+/g, " ").trim();
    if (!normalized) continue;
    if (out.length > 8 && /^(Cite|Share options?|Information, rights and permissions|Metrics and citations|Figures and tables)$/i.test(normalized)) break;
    if (/^(Skip to main content|Intended for healthcare professionals|Search this journal|Search all journals|Enter search terms|Search Search|Advanced search|Access\/Profile Access|View access options|View profile|Create profile|Cart 0|Close Drawer Menu|Open Drawer Menu|Menu)$/i.test(normalized)) continue;
    if (/^(Contents|PDF\/EPUB|More|Cite|Share options?|Information, rights and permissions|Metrics and citations|Figures and tables|Request permissions|Add email alerts|Create email alert)$/i.test(normalized)) continue;
    if (/^(Crossref|PubMed|Web of Science|Google Scholar|Email Link|FacebookX \(formerly Twitter\)LinkedInWeChat|Copy Citation|Direct import|Download to reference manager|Select your citation manager software:.*)$/i.test(normalized)) continue;
    if (/^(All Articles|View all authors and affiliations|View all publications by this author|View All Journal Metrics)$/i.test(normalized)) continue;
    if (/^(OR|Open access|Research article|More from|Related articles?|Recommended|Advertisement|Advertising)$/i.test(normalized)) continue;
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
  }

  return out.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
}

function extractSageArticleData(url, html, mode = "balanced", opts = {}) {
  if (!isSageUrl(url)) return null;
  const meta = extractMetadata(html);
  const title = findMetaContent(html, ["citation_title", "dc.Title", "og:title", "twitter:title"])
    || (meta.title || "").replace(/\s*\|\s*SAGE.*$/i, "").trim();
  const journal = findMetaContent(html, ["citation_journal_title", "dc.Source"]) || meta.siteName || "SAGE Journals";
  const doi = findMetaContent(html, ["citation_doi", "dc.Identifier"]).replace(/^doi:\s*/i, "");
  const published = findMetaContent(html, ["citation_publication_date", "dc.Date", "article:published_time"]) || meta.published;
  const authors = findMetaContents(html, ["citation_author", "dc.Creator"]).join(", ");

  const candidates = [
    findElementByClass(html, "hlFld-Abstract"),
    findElementByClass(html, "hlFld-Fulltext"),
    findElementByClass(html, "hlFld-FullText"),
    findElementByClass(html, "articleFullText"),
    findElementByClass(html, "NLM_article-body"),
    findElementByClass(html, "abstractSection"),
    ...findElementsByAttributePattern(html, "id", SAGE_BODY_ATTR_RE, 12),
    ...findElementsByAttributePattern(html, "class", SAGE_BODY_ATTR_RE, 24),
    findElementsByTagName(html, "article", 4)[0],
    findElementsByTagName(html, "main", 2)[0],
  ].filter(Boolean);

  let best = "";
  let bestScore = 0;
  for (const candidate of candidates) {
    const text = cleanSageArticleText(htmlToText(stripSageBoilerplateHtml(candidate), mode, { include_links: opts.include_links !== false, base_url: url }));
    const hasAbstract = /\bAbstract\b/i.test(text);
    const hasReferences = /\bReferences\b/i.test(text);
    const score = text.length + (hasAbstract ? 1500 : 0) + (hasReferences ? 800 : 0);
    if (score > bestScore) {
      best = text;
      bestScore = score;
    }
  }

  if (!best || best.length < 300) return null;
  if (/^(Sage Journals: Discover world-class research|Just a moment)/i.test(title)) return null;
  if (/(IP you are accessing the site with .* has been blocked|Block reason:|Performing security verification|requires? CAPTCHA)/i.test(best)) return null;

  const header = [
    title ? `# ${title}` : "",
    [
      journal ? `Journal: ${journal}` : "",
      authors ? `Authors: ${authors}` : "",
      doi ? `DOI: ${doi}` : "",
      published ? `Published: ${published}` : "",
    ].filter(Boolean).join(" | "),
  ].filter(Boolean).join("\n");

  return {
    text: [header, best].filter(Boolean).join("\n\n"),
    meta: {
      ...meta,
      title: title || meta.title,
      author: authors || meta.author,
      published: published || meta.published,
      siteName: journal || meta.siteName,
      type: "scholarly_article",
    },
    structured: compactObject({
      type: "scholarly_article",
      publisher: "SAGE Journals",
      journal,
      title,
      authors,
      doi,
      published,
      canonical: meta.canonical,
    }),
  };
}

function doiFromSageUrl(url) {
  try {
    const u = new URL(url);
    const match = u.pathname.match(/^\/doi\/(?:full\/|pdf\/|epub\/|abs\/)?(.+)$/i);
    return match ? decodeURIComponent(match[1]).replace(/\/+$/g, "") : "";
  } catch {
    return "";
  }
}

function cleanPmcArticleText(text) {
  const lines = String(text || "")
    .replace(/\r\n?/g, "\n")
    .split(/\n+/)
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter(Boolean);
  const out = [];
  const seen = new Set();
  for (const line of lines) {
    const normalized = line.replace(/\s+/g, " ").trim();
    if (!normalized) continue;
    if (/^(Skip to main content|An official website of the United States government|Here'?s how you know|Official websites use \.gov|Secure \.gov websites use HTTPS|NCBI Literature Resources|MeSH PMC Bookshelf Disclaimer)$/i.test(normalized)) continue;
    if (/^(Find articles\b|Author information|Article notes|Copyright and License information|Associated Data|Supplementary Materials)$/i.test(normalized)) continue;
    if (/^(Corresponding author\.?|Correspondence:|Corresponding Author:)/i.test(normalized)) continue;
    if (/^(Received|Accepted|Published online)\s+\d{4}/i.test(normalized)) continue;
    if (/^(©|\(c\)|Copyright)\s+/i.test(normalized)) continue;
    if (/^This article is distributed under the terms of the Creative Commons/i.test(normalized)) continue;
    if (/^(Abstract|Plain language summary)$/.test(normalized) && out.some((item) => item === normalized)) continue;
    if (/^(Similar articles|Cited by|Publication types|MeSH terms|Related information|LinkOut - more resources|Full text links)$/i.test(normalized)) break;
    if (/^(Copy|Download|Share|Save|Email|Send to|Display options|Format|PubMed|PMC|Bookshelf|Search|Log in)$/i.test(normalized)) continue;
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
  }
  const firstAbstract = out.findIndex((line) => /^(Abstract|Plain language summary)$/i.test(line));
  const trimmed = firstAbstract > 0 && firstAbstract < 30 ? out.slice(firstAbstract) : out;
  return trimmed.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
}

function extractPmcArticleData(url, html, mode = "balanced", opts = {}) {
  const meta = extractMetadata(html);
  const title = findMetaContent(html, ["citation_title", "dc.Title", "og:title", "twitter:title"]) || meta.title || "";
  const journal = findMetaContent(html, ["citation_journal_title", "dc.Source"]) || meta.siteName || "PubMed Central";
  const doi = findMetaContent(html, ["citation_doi", "dc.Identifier"]).replace(/^doi:\s*/i, "");
  const published = findMetaContent(html, ["citation_publication_date", "dc.Date", "article:published_time"]) || meta.published;
  const authors = findMetaContents(html, ["citation_author", "dc.Creator"]).join(", ");
  const pmcid = findMetaContent(html, ["citation_pmcid"]) || new URL(url).pathname.match(/\/articles\/(PMC\d+)/i)?.[1] || "";

  const candidates = [
    findElementById(html, "main-content"),
    findElementById(html, "mc"),
    findElementByClass(html, "article"),
    findElementByClass(html, "jats-article"),
    findElementsByTagName(html, "article", 4)[0],
    findElementsByTagName(html, "main", 2)[0],
  ].filter(Boolean);

  let best = "";
  let bestScore = 0;
  for (const candidate of candidates) {
    const text = cleanPmcArticleText(htmlToText(candidate, mode, { include_links: opts.include_links !== false, base_url: url }));
    const score = text.length + (/\bAbstract\b/i.test(text) ? 1500 : 0) + (/\bReferences\b/i.test(text) ? 800 : 0);
    if (score > bestScore) {
      best = text;
      bestScore = score;
    }
  }
  if (!best || best.length < 500) return null;

  const header = [
    title ? `# ${title}` : "",
    [
      journal ? `Journal: ${journal}` : "",
      authors ? `Authors: ${authors}` : "",
      doi ? `DOI: ${doi}` : "",
      pmcid ? `PMCID: ${pmcid}` : "",
      published ? `Published: ${published}` : "",
    ].filter(Boolean).join(" | "),
  ].filter(Boolean).join("\n");

  return {
    text: [header, best].filter(Boolean).join("\n\n"),
    meta: {
      ...meta,
      title: title || meta.title,
      author: authors || meta.author,
      published: published || meta.published,
      siteName: journal || meta.siteName,
      type: "scholarly_article",
    },
    structured: compactObject({
      type: "scholarly_article",
      publisher: "PubMed Central",
      journal,
      title,
      authors,
      doi,
      pmcid,
      published,
      canonical: meta.canonical || url,
    }),
  };
}

async function fetchSageViaPmc(url, mode, signal, opts = {}) {
  const doi = doiFromSageUrl(url);
  if (!doi) return null;
  const idUrl = `https://www.ncbi.nlm.nih.gov/pmc/utils/idconv/v1.0/?ids=${encodeURIComponent(doi)}&format=json&tool=perplexity-mcp`;
  const idRes = await fetch(idUrl, {
    headers: {
      Accept: "application/json",
      "User-Agent": `perplexity-mcp/${VERSION}`,
    },
    signal,
  });
  if (!idRes.ok) return null;
  const idData = await idRes.json();
  const pmcid = idData?.records?.find((record) => record.pmcid)?.pmcid;
  if (!pmcid) return null;

  const pmcUrl = `https://pmc.ncbi.nlm.nih.gov/articles/${encodeURIComponent(pmcid)}/`;
  const res = await fetch(pmcUrl, {
    headers: {
      "User-Agent": `perplexity-mcp/${VERSION}`,
      "Accept-Language": "en-US,en;q=0.95,ko;q=0.7",
    },
    signal,
  });
  const contentType = res.headers.get("content-type") || "";
  const contentLength = res.headers.get("content-length") || "";
  if (!isTextualResponse(res.url || pmcUrl, contentType)) return null;
  const html = await readTextResponse(res, contentType);
  const article = extractPmcArticleData(res.url || pmcUrl, html, mode, opts);
  if (!article) return null;
  return {
    ...article,
    html,
    status: res.status,
    finalUrl: res.url || pmcUrl,
    contentType,
    contentLength,
  };
}

function sourceForgePageTitleFromUrl(url) {
  try {
    const parts = new URL(url).pathname.split("/").filter(Boolean);
    const title = parts.slice(3).join("/");
    return title ? decodeURIComponent(title.replace(/\/+$/g, "")) : parts[2] || "SourceForge wiki";
  } catch {
    return "SourceForge wiki";
  }
}

function sourceForgePageUrl(baseUrl, pageTitle) {
  try {
    const u = new URL(baseUrl);
    const parts = u.pathname.split("/").filter(Boolean);
    if (parts.length < 3 || parts[0] !== "p") return "";
    u.pathname = `/${parts.slice(0, 3).map(encodeURIComponent).join("/")}/${encodeURIComponent(pageTitle)}/`;
    u.search = "";
    u.hash = "";
    return u.toString();
  } catch {
    return "";
  }
}

function extractSourceForgeAlluraData(url, data, mode = "balanced", opts = {}) {
  const title = data?.title || sourceForgePageTitleFromUrl(url);
  const modified = data?.mod_date || "";
  const discussionThreadUrl = data?.discussion_thread_url || "";
  let body = "";

  if (typeof data?.text === "string" && data.text.trim()) {
    const markdown = data.text.replace(/^\s*\[TOC\]\s*$/gmi, "");
    body = cleanMarkdownText(markdown, mode, {
      include_links: opts.include_links !== false,
      base_url: url,
    });
  } else if (Array.isArray(data?.pages)) {
    body = data.pages
      .map((page) => {
        const pageUrl = sourceForgePageUrl(url, page);
        return pageUrl && opts.include_links !== false ? `- ${markdownLink(page, pageUrl)}` : `- ${page}`;
      })
      .join("\n");
  }

  if (!body || body.length < 20) return null;
  const header = [
    title ? `# ${title}` : "",
    [modified ? `Modified: ${modified}` : "", "Source: SourceForge Allura REST API"].filter(Boolean).join(" | "),
  ].filter(Boolean).join("\n");

  return {
    text: [header, body].filter(Boolean).join("\n\n"),
    meta: {
      title,
      modified,
      canonical: url,
      siteName: "SourceForge",
      type: "sourceforge_wiki_page",
    },
    structured: compactObject({
      type: "sourceforge_wiki_page",
      title,
      modified,
      canonical: url,
      discussion_thread_url: discussionThreadUrl,
      labels: Array.isArray(data?.labels) ? data.labels : undefined,
      attachments: Array.isArray(data?.attachments) ? data.attachments.map((a) => a?.url || a?.filename || a?.name).filter(Boolean) : undefined,
      page_count: Array.isArray(data?.pages) ? data.pages.length : undefined,
    }),
  };
}

async function fetchSourceForgeAllura(url, mode, signal, opts = {}) {
  const restUrl = buildSourceForgeRestUrl(url);
  if (!restUrl) return null;
  const res = await fetch(restUrl, {
    headers: {
      Accept: "application/json",
      "Accept-Language": "en-US,en;q=0.95,ko;q=0.7",
      "User-Agent": `perplexity-mcp/${VERSION} SourceForge Allura REST fetch`,
    },
    redirect: "follow",
    signal,
  });
  const contentType = res.headers.get("content-type") || "";
  const contentLength = res.headers.get("content-length") || "";
  const raw = await readTextResponse(res, contentType);
  if (!res.ok || !/json/i.test(contentType)) return null;
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  const page = extractSourceForgeAlluraData(url, data, mode, opts);
  if (!page) return null;
  return {
    ...page,
    html: raw,
    status: res.status,
    finalUrl: url,
    restUrl: res.url || restUrl,
    contentType,
    contentLength,
  };
}

function flattenJsonLd(value, out = []) {
  if (!value) return out;
  if (Array.isArray(value)) {
    for (const item of value) flattenJsonLd(item, out);
    return out;
  }
  if (typeof value === "object") {
    out.push(value);
    if (value["@graph"]) flattenJsonLd(value["@graph"], out);
  }
  return out;
}

function jsonLdTypeMatches(value, re) {
  const type = value?.["@type"] || value?.type;
  if (Array.isArray(type)) return type.some((item) => re.test(String(item)));
  return re.test(String(type || ""));
}

function normalizeNewsAuthor(author) {
  if (!author) return "";
  if (typeof author === "string") return cleanText(author, "strict");
  if (Array.isArray(author)) return author.map(normalizeNewsAuthor).filter(Boolean).join(", ");
  if (typeof author === "object") return cleanText(author.name || author.alternateName || "", "strict");
  return "";
}

function plainNewsText(value, mode = "balanced", opts = {}) {
  const raw = String(value || "");
  if (!raw) return "";
  return /<[^>]+>/.test(raw) ? htmlToText(raw, mode, opts) : cleanText(decodeEntities(raw), mode);
}

function extractNewsJsonLdData(html, mode = "balanced", opts = {}) {
  const scripts = [...html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script\s*>/gi)];
  for (const script of scripts) {
    let parsed;
    const raw = script[1].trim();
    try {
      parsed = JSON.parse(raw);
    } catch {
      try { parsed = JSON.parse(decodeEntities(raw)); } catch { continue; }
    }
    const nodes = flattenJsonLd(parsed);
    const articleCandidates = nodes.filter((node) => jsonLdTypeMatches(node, /^(NewsArticle|Article|ReportageNewsArticle|LiveBlogPosting)$/i))
      .concat(nodes.filter((node) => node.headline || node.articleBody || node.text));
    const article = articleCandidates
      .filter((node, index, self) => self.indexOf(node) === index)
      .sort((a, b) => plainNewsText(b.articleBody || b.text || "", mode, opts).length - plainNewsText(a.articleBody || a.text || "", mode, opts).length)[0];
    if (!article) continue;

    const body = plainNewsText(article.articleBody || article.text || "", mode, opts);
    return {
      title: plainNewsText(article.headline || article.name || "", "strict"),
      description: plainNewsText(article.description || "", "balanced"),
      author: normalizeNewsAuthor(article.author),
      published: article.datePublished || article.dateCreated || "",
      modified: article.dateModified || "",
      section: plainNewsText(article.articleSection || "", "strict"),
      site: normalizeNewsAuthor(article.publisher) || "",
      body,
    };
  }
  return null;
}

function extractChosunFusionData(html, mode = "balanced", opts = {}) {
  const match = html.match(/Fusion\.globalContent\s*=\s*({[\s\S]*?});\s*Fusion\.globalContentConfig=/);
  if (!match) return null;
  let data;
  try {
    data = JSON.parse(match[1]);
  } catch {
    return null;
  }

  const parts = [];
  const appendElement = (element) => {
    if (!element || typeof element !== "object") return;
    if (["text", "header", "subhead"].includes(element.type) && element.content) {
      parts.push(plainNewsText(element.content, mode, opts));
    } else if (element.type === "list" && Array.isArray(element.items)) {
      for (const item of element.items) {
        if (typeof item === "string") parts.push(plainNewsText(item, mode, opts));
        else appendElement(item);
      }
    } else if (element.type === "quote" && element.content) {
      parts.push(plainNewsText(element.content, mode, opts));
    }
  };
  for (const element of data.content_elements || []) appendElement(element);

  const subheadline = plainNewsText(data.subheadlines?.basic || "", "balanced");
  const body = cleanNewsText([subheadline, ...parts].filter(Boolean).join("\n\n"));
  if (!body) return null;

  return {
    title: plainNewsText(data.headlines?.basic || "", "strict"),
    description: plainNewsText(data.description?.basic || "", "balanced"),
    author: normalizeNewsAuthor(data.credits?.by),
    published: data.first_publish_date || data.display_date || "",
    modified: data.last_updated_date || "",
    section: plainNewsText(data.taxonomy?.primary_section?.name || "", "strict"),
    site: data.distributor?.name || "Chosun",
    body,
  };
}

const NEWS_BODY_ATTR_RE = /(article[-_\s]?(body|content|text|view|main)|story[-_\s]?(body|content|text)|news[-_\s]?(body|content|view|text|article)|view[-_\s]?(body|content|article|text)|post[-_\s]?(body|content)|entry[-_\s]?content|articlebody|article_body|articlebodycontents|article_txt|article-text|article_content|articleview|news_view|view_cont|view_con|cont_view|read_body|news_end|newsct_article|dic_area|article_area|art_body|articlecopy|article__content|caas-body)/i;
const NEWS_BOILERPLATE_ATTR_RE = /(?:^|[\s_-])(ad|ads|advert|advertisement|banner|share|sns|social|comment|comments|reply|recommend|recommended|related|newsletter|subscribe|popular|ranking|mostread|most-read|toolbar|toolbox|font|print|email|login|paywall|cookie|breadcrumb|nav|footer|header|aside|popup|modal|promotion|promo|outbrain|taboola|video|photo|caption|byline|author-card)(?:$|[\s_-])/i;

function isNewsBoilerplateLine(line) {
  const normalized = line.replace(/\s+/g, " ").trim();
  if (!normalized) return true;
  return (
    /^(share|save|print|email|copy link|copied|listen|follow|subscribe|sign in|sign up|log in|login|menu|search|comments?|more|read more|show more|close)$/i.test(normalized) ||
    /^(facebook|twitter|x|threads|linkedin|whatsapp|telegram|reddit|kakao|line|pinterest)$/i.test(normalized) ||
    /^(advertisement|advertising|sponsored|promotion|promoted|ad|ads|ADVERTISEMENT)$/i.test(normalized) ||
    /^(related articles?|recommended|most read|popular|latest news|top stories|editor'?s picks?|more from|around the web)$/i.test(normalized) ||
    /^this article is more than\b/i.test(normalized) ||
    /^(your browser does not support the audio element\.?|0:00|기사를 읽어드립니다)$/i.test(normalized) ||
    (/(기사를 읽어드립니다|your browser does not support the audio element)/i.test(normalized) && normalized.length < 180) ||
    /^(입력|수정|업데이트)\s+\d{4}[-.]\d{1,2}[-.]\d{1,2}/i.test(normalized) ||
    (/^[\p{L}\s,·.]+기자$/u.test(normalized) && normalized.length < 60) ||
    /^(카카오톡|페이스북|트위터|엑스|라인|밴드|URL 복사|주소 복사|링크 복사|공유|공유하기|기사공유|보내기|닫기|인쇄|프린트)$/i.test(normalized) ||
    /^(글자 ?크기|본문 ?글자 ?크기|폰트 ?크기|크게|작게|보통|전체메뉴|메뉴|검색|로그인|회원가입|구독|구독신청|댓글|댓글쓰기)$/i.test(normalized) ||
    /^(광고|광고문의|관련기사|추천기사|인기기사|많이 본 뉴스|최신뉴스|주요뉴스|포토뉴스|영상뉴스|오늘의 뉴스|이 시각 추천뉴스)$/i.test(normalized) ||
    /^(본문 바로가기|메인으로|상단으로|건너뛰기|모바일웹|PC버전|지면보기|기자페이지|기자 페이지)$/i.test(normalized) ||
    (/^(copyright|all rights reserved)\b/i.test(normalized) && normalized.length < 220) ||
    (/(무단 전재|무단전재|재배포 금지|전재 및 재배포 금지|저작권자|all rights reserved|copyright)/i.test(normalized) && normalized.length < 220) ||
    (/(newsletter|cookie|privacy policy|terms of service|sign up to|subscribe to|enable javascript)/i.test(normalized) && normalized.length < 220)
  );
}

function stripNewsBoilerplateHtml(html) {
  return stripBoilerplateElements(html, {
    attrPattern: NEWS_BOILERPLATE_ATTR_RE,
    keepTags: ARTICLE_CONTAINER_TAGS,
    noiseTagPattern: NEWS_NOISE_TAGS_RE,
    includeAriaLabel: true,
  });
}

function scoreNewsText(text) {
  const lines = String(text || "").split(/\n+/).map((line) => line.trim()).filter(Boolean);
  const longLines = lines.filter((line) => line.length >= 45).length;
  const shortLines = lines.filter((line) => line.length <= 18).length;
  return longLines * 500 + Math.min(text.length, 20_000) - shortLines * 20;
}

function cleanNewsText(text) {
  if (!text) return "";
  const lines = String(text)
    .replace(/\r\n?/g, "\n")
    .replace(/&hellip;/g, "...")
    .split(/\n+/)
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter(Boolean);

  const drop = (line) => {
    const normalized = line.replace(/\s+/g, " ").trim();
    if (isNewsBoilerplateLine(normalized)) return true;
    return (
      /^(카카오톡|페이스북|트위터|X|URL 복사|이메일|메일|밴드|공유|공유하기|닫기|인쇄|프린트)$/i.test(normalized) ||
      /^(보기 설정|글자 크기|글자크기|글자크기 설정|컬러 모드|라이트|다크|베이지|그린|보통|크게|아주 크게)$/i.test(normalized) ||
      /^(본문 바로가기|본문 요약|ADVERTISEMENT|AD|광고|기사 스크랩|댓글|로그인|회원가입|구독하기|읽는 중)$/i.test(normalized) ||
      /^구글 검색 선호 출처로 추가$/i.test(normalized) ||
      /^Google 검색에서 .*기사를 더 자주 볼 수 있습니다\.?$/i.test(normalized) ||
      /^글자크기 설정 시 다른 기사의 본문도/i.test(normalized) ||
      /^\d+단계$/.test(normalized) ||
      /^중앙일보 지면보기 서비스는$/i.test(normalized) ||
      /^로그인 (후 이용 가능합니다|하시면|하시겠습니까)/i.test(normalized) ||
      /^최근 1개월 내$/i.test(normalized) ||
      /^지면만 열람하실 수 있습니다\.?$/i.test(normalized) ||
      /^무단 전재 및 재배포 금지/i.test(normalized) ||
      /^Copyright\b/i.test(normalized) ||
      /^기자 페이지$/i.test(normalized) ||
      /^좋아요\s*\d*$/i.test(normalized)
    );
  };

  return lines
    .filter((line) => !drop(line))
    .join("\n\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractNewsHtmlBody(html, mode = "balanced", opts = {}) {
  const candidates = [
    findElementById(html, "articleBody"),
    findElementById(html, "artCont"),
    findElementById(html, "articletxt"),
    findElementById(html, "article_body"),
    findElementByClass(html, "article_body"),
    findElementByClass(html, "article-body"),
    findElementByClass(html, "article_txt"),
    findElementByClass(html, "article-content"),
    findElementByClass(html, "article_content"),
    findElementByClass(html, "news_view"),
    findElementByClass(html, "view_cont"),
    ...findElementsByAttributePattern(html, "id", NEWS_BODY_ATTR_RE),
    ...findElementsByAttributePattern(html, "class", NEWS_BODY_ATTR_RE),
    ...findElementsByTagName(html, "article"),
    ...findElementsByTagName(html, "main", 4),
  ];

  let best = "";
  let bestScore = 0;
  for (const candidate of candidates) {
    if (!candidate) continue;
    const text = cleanNewsText(htmlToText(stripNewsBoilerplateHtml(candidate), mode, opts));
    const score = scoreNewsText(text);
    if (score > bestScore) {
      best = text;
      bestScore = score;
    }
  }
  return best;
}

function siteNameFromUrl(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, "");
    const source = findNewsSourceByHost(host);
    if (source?.site) return source.site;
    return host;
  } catch {
    return "";
  }
}

function normalizeNewsHeadlineForDedupe(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/["'“”‘’()[\]{}.,:;!?|｜·…\s_-]+/g, "")
    .trim();
}

function dedupeNewsBodyAgainstTitle(body, title) {
  const normalizedTitle = normalizeNewsHeadlineForDedupe(title);
  if (!normalizedTitle || normalizedTitle.length < 8) return body;

  const lines = String(body || "").split(/\n+/).map((line) => line.trim()).filter(Boolean);
  let removed = 0;
  const filtered = lines.filter((line, index) => {
    if (index > 8 || removed >= 2) return true;
    if (normalizeNewsHeadlineForDedupe(line.replace(/^본문\s+/, "")) !== normalizedTitle) return true;
    removed++;
    return false;
  });
  return filtered.join("\n\n");
}

function extractNewsArticleData(url, html, mode = "balanced", opts = {}) {
  if (!isNewsUrl(url)) return null;
  const meta = extractMetadata(html);
  const linkOpts = { include_links: opts.include_links !== false, base_url: url };
  /** @type {Record<string, any>} */
  const jsonLd = extractNewsJsonLdData(html, mode, linkOpts) || {};
  /** @type {Record<string, any>} */
  const fusion = extractChosunFusionData(html, mode, linkOpts) || {};
  const htmlBody = extractNewsHtmlBody(html, mode, linkOpts);
  const title = fusion.title || jsonLd.title || meta.title || "";
  const body = cleanNewsText(dedupeNewsBodyAgainstTitle(fusion.body || jsonLd.body || htmlBody, title));
  if (!body || body.length < 80) return null;

  const description = fusion.description || jsonLd.description || meta.description || "";
  const author = fusion.author || jsonLd.author || meta.author || "";
  const published = fusion.published || jsonLd.published || meta.published || "";
  const modified = fusion.modified || jsonLd.modified || meta.modified || "";
  const site = fusion.site || jsonLd.site || meta.siteName || siteNameFromUrl(url);
  const section = fusion.section || jsonLd.section || "";

  const header = [
    title ? `# ${title}` : "",
    [
      site ? `Site: ${site}` : "",
      section ? `Section: ${section}` : "",
      author ? `Author: ${author}` : "",
      published ? `Published: ${published}` : "",
      modified ? `Modified: ${modified}` : "",
    ].filter(Boolean).join(" | "),
    description && !body.includes(description.slice(0, 80)) ? `Summary: ${description}` : "",
  ].filter(Boolean).join("\n");

  return {
    text: [header, body].filter(Boolean).join("\n\n"),
    meta: {
      ...meta,
      title: title || meta.title,
      description: description || meta.description,
      author: author || meta.author,
      published: published || meta.published,
      modified: modified || meta.modified,
      siteName: site || meta.siteName,
      type: "news_article",
    },
    structured: compactObject({
      type: "news_article",
      site,
      section,
      title,
      author,
      published,
      modified,
      canonical: meta.canonical,
    }),
  };
}

// ── Site extractor registry ─────────────────────────────────────────
// Exactly one preset is active per fetch, so the old code — six ternaries
// producing six variables, then OR-chains over all of them for text, meta,
// structured and source — was five parallel copies of a single lookup. Adding
// a site meant editing all five, and missing one failed silently.
//
// "source" is the label reported back to the caller: it names the transport
// that produced the body, so presets served by an ordinary HTML fetch stay
// "direct" and only genuinely different paths get their own name.
const SITE_EXTRACTORS = {
  reddit: {
    source: "reddit-json",
    extract: (url, body, mode, opts) => extractRedditPostData(url, body, opts),
  },
  youtube: {
    source: "direct",
    extract: (url, body, mode, opts) => extractYouTubeVideoData(url, body, mode, opts),
  },
  namu: {
    source: "direct",
    extract: (url, body, mode, opts) => extractNamuWikiData(url, body, mode, opts),
  },
  mediawiki: {
    source: "mediawiki",
    extract: (url, body, mode, opts) => extractMediaWikiArticleData(url, body, mode, opts),
  },
  sage: {
    source: "sage",
    extract: (url, body, mode, opts) => extractSageArticleData(url, body, mode, opts),
  },
  news: {
    source: "news",
    extract: (url, body, mode, opts) => extractNewsArticleData(url, body, mode, opts),
  },
  dcinside: {
    source: "direct",
    extract: (url, body, mode, opts) => extractDcinsideArticleData(url, body, mode, opts),
  },
};

// Run the extractor registered for this preset, if any.
function extractSitePage(url, html, preset, mode, opts) {
  const handler = SITE_EXTRACTORS[preset];
  if (!handler) return null;
  const page = handler.extract(url, html, mode, opts);
  return page ? { ...page, source: handler.source } : null;
}

function extractSiteStructuredData(url, html, text, meta, preset) {
  // Only reached when the preset's own extractor returned nothing, in which
  // case re-running that extractor here would return nothing either. Steam is
  // the exception: it has no text extractor, only structured fields lifted
  // off the page.
  return extractSteamStoreData(url, html, text, meta);
}

function compactObject(obj) {
  return Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== "" && value !== null && value !== undefined));
}

function extractSteamStoreData(url, html, text, meta) {
  if (resolveSitePreset(url, "auto") !== "steam") return null;
  const pick = (re) => {
    const match = html.match(re);
    return match ? cleanText(decodeEntities(match[1]), "strict") : "";
  };
  const tagMatches = [...html.matchAll(/<a[^>]+class=["'][^"']*app_tag[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi)]
    .map((m) => cleanText(fragmentToText(m[1]), "strict"))
    .filter(Boolean)
    .slice(0, 12);
  const appIdMatch = url.match(/\/app\/(\d+)/) || html.match(/steam_appid["']?\s*[:=]\s*["']?(\d+)/i);
  const matureNotice = pick(/<div[^>]+class=["'][^"']*(?:mature|agegate|content_descriptor)[^"']*["'][^>]*>([\s\S]{0,1200}?)<\/div>/i);

  return compactObject({
    type: "steam_store",
    app_id: appIdMatch?.[1] || "",
    name: pick(/<div[^>]+class=["']apphub_AppName["'][^>]*>([\s\S]*?)<\/div>/i) || meta.title,
    release_date: pick(/<div[^>]+class=["']date["'][^>]*>([\s\S]*?)<\/div>/i),
    price: pick(/<div[^>]+class=["'][^"']*(?:discount_final_price|game_purchase_price price)[^"']*["'][^>]*>([\s\S]*?)<\/div>/i),
    discount: pick(/<div[^>]+class=["']discount_pct["'][^>]*>([\s\S]*?)<\/div>/i),
    recent_reviews: pick(/Recent Reviews:[\s\S]{0,500}?<span[^>]*>([\s\S]*?)<\/span>/i),
    all_reviews: pick(/All Reviews:[\s\S]{0,500}?<span[^>]*>([\s\S]*?)<\/span>/i),
    tags: tagMatches.length ? tagMatches : undefined,
    mature_content_notice: matureNotice,
  });
}

function metadataSummary(meta) {
  return compactObject({
    title: meta.title,
    description: meta.description,
    canonical: meta.canonical,
    author: meta.author,
    published: meta.published,
    modified: meta.modified,
    site: meta.siteName,
    type: meta.type,
  });
}

/** @param {{ result?: Record<string, any>, meta?: Record<string, any> }} [input] */
function assessDateSignals({ result, meta } = {}) {
  const published = result?.date || meta?.published || "";
  const updated = result?.last_updated || meta?.modified || "";
  if (published && updated && published !== updated) return `published=${published}; updated=${updated}; confidence=medium`;
  if (published || updated) return `date=${published || updated}; confidence=medium`;
  return "date=unknown; confidence=low";
}

function fetchCacheKey(url, opts) {
  const key = new URL("https://perplexity-mcp-cache.local/fetch");
  key.searchParams.set("v", VERSION);
  key.searchParams.set("url", url);
  key.searchParams.set("mode", normalizeCleaningMode(opts.cleaning_mode));
  key.searchParams.set("preset", resolveSitePreset(url, opts.site_preset || "auto"));
  key.searchParams.set("links", opts.include_links === false ? "0" : "1");
  key.searchParams.set("cmt", opts.include_comments === false ? "0" : "1");
  key.searchParams.set("img", opts.include_images ? `1x${Math.max(1, Math.min(Number(opts.max_images) || IMAGE_DEFAULT_MAX, 10))}` : "0");
  return new Request(key.toString(), { method: "GET" });
}

async function readFetchCache(url, opts) {
  if (opts.use_cache === false || typeof caches === "undefined") return null;
  try {
    const hit = await caches.default.match(fetchCacheKey(url, opts));
    if (!hit) return null;
    const cached = await hit.json();
    return {
      ...cached,
      warnings: [...(cached.warnings || []), "cache hit"],
      debugInfo: { ...(cached.debugInfo || {}), cache: "hit" },
    };
  } catch {
    return null;
  }
}

async function writeFetchCache(url, opts, result) {
  if (opts.use_cache === false || typeof caches === "undefined") return;
  if (!result.ok || result.noCache) return;
  try {
    const ttl = Math.max(30, Math.min(opts.cache_ttl_seconds ?? CACHE_TTL_SECONDS_DEFAULT, 3600));
    const cacheable = { ...result, html: undefined };
    await caches.default.put(
      fetchCacheKey(url, opts),
      new Response(JSON.stringify(cacheable), {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": `public, max-age=${ttl}`,
        },
      })
    );
  } catch { /* cache is best-effort */ }
}

// The fields every degraded result echoes back from the last response we saw.
// Repeated verbatim in six payloads before this existed.
function lastResponseFields(last) {
  return {
    html: last.body,
    status: last.status,
    finalUrl: last.finalUrl,
    contentType: last.contentType,
    contentLength: last.contentLength,
  };
}

// Absolute end time for one fetch; every stage asks how much is left.
function createDeadline(ms) {
  const end = Date.now() + ms;
  return { end, remaining: () => Math.max(0, end - Date.now()) };
}

function createLimiter(max) {
  let active = 0;
  const queue = [];
  const startNext = () => {
    while (active < max && queue.length) {
      const { fn, resolve, reject } = queue.shift();
      active++;
      Promise.resolve()
        .then(fn)
        .then(resolve, reject)
        .finally(() => {
          active--;
          startNext();
        });
    }
  };
  return {
    run(fn) {
      return new Promise((resolve, reject) => {
        queue.push({ fn, resolve, reject });
        startNext();
      });
    },
  };
}

function recordDeadlineStage(deadline, stage, startedAt, ok, note) {
  if (!Array.isArray(deadline?.stages)) return;
  const entry = { stage, ms: Date.now() - startedAt, ok };
  if (note) entry.note = note;
  deadline.stages.push(entry);
}

// Why the direct fetch did not produce a body. Same choice is reused at each
// degradation point so the explanation reflects the strongest observed cause.
function degradationCause(flags) {
  if (flags.steamAgeGate) return "steamAgeGate";
  if (flags.blocked) return "blocked";
  if (flags.timedOut) return "timeout";
  return "shell";
}

const DEGRADATION_TEXT = {
  agentFetch: {
    steamAgeGate: "[Steam 성인 연령 확인으로 직접 fetch 실패 → Perplexity fetch_url로 원문 수신 (비용 ~$0.003-0.008)]",
    blocked: "[봇 차단으로 직접 fetch 실패 → Perplexity fetch_url로 원문 수신 (비용 ~$0.003-0.008)]",
    timeout: "[직접 fetch 시간 초과 → Perplexity fetch_url로 원문 수신 (비용 ~$0.003-0.008)]",
    shell: "[직접 fetch가 SPA 셸만 반환 → Perplexity fetch_url로 원문 수신 (비용 ~$0.003-0.008)]",
  },
  perplexity: {
    steamAgeGate: "[Steam 성인 연령 확인으로 직접 fetch 실패 → Perplexity site: 폴백 사용 (비용 ~$0.005)]",
    blocked: "[봇 차단으로 직접 fetch 실패 → Perplexity site: 폴백 사용 (비용 ~$0.005)]",
    timeout: "[직접 fetch 시간 초과 → Perplexity site: 폴백 사용 (비용 ~$0.005)]",
    shell: "[직접 fetch가 SPA 셸만 반환 → Perplexity site: 폴백 사용 (비용 ~$0.005)]",
  },
  wayback: {
    steamAgeGate: "[Steam 성인 연령 확인으로 직접 fetch 실패 → Wayback Machine 스냅샷 사용 (캡처 {date}, 무료)]",
    blocked: "[봇 차단으로 직접 fetch 실패 → Wayback Machine 스냅샷 사용 (캡처 {date}, 무료)]",
    timeout: "[직접 fetch 시간 초과 → Wayback Machine 스냅샷 사용 (캡처 {date}, 무료)]",
    shell: "[직접 fetch가 SPA 셸만 반환 → Wayback Machine 스냅샷 사용 (캡처 {date}, 무료)]",
  },
  metadata: {
    steamAgeGate: "[경고: Steam 성인 연령 확인 + Perplexity 폴백 실패, 메타데이터만 추출]",
    blocked: "[경고: 봇 차단 + Perplexity 폴백 실패, 메타데이터만 추출]",
    timeout: "[경고: 직접 fetch 시간 초과 + Perplexity 폴백 실패, 메타데이터만 추출]",
    shell: "[경고: JS 렌더링 + Perplexity 폴백 실패, 메타데이터만 추출]",
  },
};

// The caller is a model, so a refusal has to say what is still possible.
const DCINSIDE_REFUSED_TEXT = [
  "[디시인사이드가 자동 접근을 거부해 본문을 가져오지 못했습니다(Cloudflare 검사 페이지). 삭제된 글이라는 뜻은 아닙니다.]",
  "",
  "- 같은 URL을 바로 다시 요청하지 마십시오.",
  "- 이 글이 꼭 필요하면 사용자에게 브라우저로 열어 본문을 붙여 넣거나 화면을 캡처해 달라고 요청하십시오.",
  "- 사용자가 이런 글을 자주 넘겨야 하면, 이 MCP 서버 주소 끝의 /mcp를 /clip으로 바꾼 페이지에서 본문과 댓글을 복사하는 북마크를 설치할 수 있다고 알려 주십시오.",
  "- 주제에 관한 반응이면 충분할 때는 perplexity_search에 auto_source_profile=false를 주고 다른 커뮤니티까지 검색하십시오.",
  "- 읽지 못한 글의 내용을 추측해서 답하지 마십시오.",
].join("\n");

function failureText(flags, status) {
  if (flags.dcinsideRefused) return DCINSIDE_REFUSED_TEXT;
  switch (degradationCause(flags)) {
    case "steamAgeGate":
      return `[경고: Steam 성인 연령 확인 감지(HTTP ${status}) + Perplexity 폴백 실패, 본문 추출 실패]`;
    case "blocked":
      return `[경고: 봇 차단 감지(HTTP ${status}) + Perplexity 폴백 실패, 본문 추출 실패]`;
    case "timeout":
      return `[경고: 직접 fetch 시간 초과(HTTP ${status}) + 폴백 실패, 본문 추출 실패]`;
    default:
      return `[경고: 응답 본문 부족(HTTP ${status}) + Perplexity 폴백 실패]`;
  }
}

function isHackerNewsUrl(url) {
  try {
    return new URL(url).hostname.toLowerCase() === "news.ycombinator.com";
  } catch {
    return false;
  }
}

function hackerNewsApiTarget(url) {
  if (!isHackerNewsUrl(url)) return null;
  const parsed = new URL(url);
  const item = parsed.pathname === "/item" ? parsed.searchParams.get("id") : "";
  if (/^\d+$/.test(item || "")) {
    return { kind: "item", apiUrl: `https://hn.algolia.com/api/v1/items/${item}` };
  }
  const page = parsed.searchParams.get("p");
  if ((parsed.pathname === "/" || parsed.pathname === "/news") && (!page || page === "1")) {
    return { kind: "front_page", apiUrl: "https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage=30" };
  }
  return null;
}

function hackerNewsCommentCount(children) {
  let count = 0;
  for (const child of Array.isArray(children) ? children : []) {
    count += 1 + hackerNewsCommentCount(child?.children);
  }
  return count;
}

// HN separates paragraphs with a bare <p> and never closes it, so the generic
// converter, which breaks lines on closing tags, would run them together.
function hackerNewsHtmlToText(html, mode, linkOpts) {
  return htmlToText(String(html || "").split(/<p>/i).join("\n\n"), mode, linkOpts);
}

function extractHackerNewsItemData(url, json, opts = {}) {
  if (!isHackerNewsUrl(url) || !json || !json.id) return null;
  const mode = opts.cleaning_mode || "balanced";
  const linkOpts = { include_links: opts.include_links !== false, base_url: url };
  const title = cleanText(json.title || (json.author ? `Comment by ${json.author}` : "Hacker News item"), mode);
  const body = hackerNewsHtmlToText(json.text, mode, linkOpts);
  const numComments = hackerNewsCommentCount(json.children);
  const comments = [];

  const visit = (children, depth) => {
    if (depth > 10 || comments.length >= 200) return;
    for (const child of Array.isArray(children) ? children : []) {
      if (comments.length >= 200) break;
      const commentBody = hackerNewsHtmlToText(child?.text, mode, linkOpts);
      if (child?.author != null || child?.text != null) {
        comments.push({
          author: child?.author || "deleted",
          created: child?.created_at || "",
          depth,
          text: commentBody,
        });
      }
      visit(child?.children, depth + 1);
    }
  };
  visit(json.children, 0);

  const facts = [
    "Site: Hacker News",
    `Type: ${json.type || "story"}`,
    json.author ? `Author: ${json.author}` : "",
    Number.isFinite(Number(json.points)) ? `Points: ${Number(json.points)}` : "",
    `Comments: ${numComments}`,
    json.created_at ? `Published: ${json.created_at}` : "",
  ].filter(Boolean).join(" | ");
  const commentLines = comments.map((comment, index) => {
    const indent = "  ".repeat(comment.depth);
    const date = comment.created ? String(comment.created).slice(0, 10) : "unknown date";
    const text = comment.text.replace(/\n/g, `\n${indent}`);
    return `${indent}[C${index + 1}] ${comment.author} (${date}): ${text}`;
  });
  const canonical = `https://news.ycombinator.com/item?id=${json.id}`;
  const storyId = json.story_id;
  const text = [
    `# ${title}`,
    facts,
    json.url ? `Link: ${json.url}` : "",
    json.type === "comment" && storyId && Number(storyId) !== Number(json.id)
      ? `Story: https://news.ycombinator.com/item?id=${storyId}`
      : "",
    body,
    commentLines.length ? `Top comments:\n\n${commentLines.join("\n\n")}` : "",
  ].filter(Boolean).join("\n\n");

  return {
    text,
    meta: compactObject({
      title,
      description: body.slice(0, 500),
      canonical,
      author: json.author,
      published: json.created_at,
      siteName: "Hacker News",
      type: "hn_item",
    }),
    structured: compactObject({
      type: "hn_item",
      id: json.id,
      item_type: json.type,
      title,
      author: json.author,
      points: Number.isFinite(Number(json.points)) ? Number(json.points) : undefined,
      published: json.created_at,
      url: json.url,
      story_id: storyId,
      parent_id: json.parent_id,
      num_comments: numComments,
      // The comment tree is already the body; repeating it here would double
      // the tokens, because the text header prints structured data in full.
      comments_shown: comments.length,
    }),
  };
}

function extractHackerNewsFrontPageData(url, json, opts = {}) {
  if (!isHackerNewsUrl(url) || !Array.isArray(json?.hits)) return null;
  const includeLinks = opts.include_links !== false;
  const items = json.hits.map((hit) => compactObject({
    id: hit.objectID || hit.story_id,
    title: decodeEntities(hit.title || ""),
    url: hit.url,
    points: Number.isFinite(Number(hit.points)) ? Number(hit.points) : undefined,
    author: hit.author,
    num_comments: Number.isFinite(Number(hit.num_comments)) ? Number(hit.num_comments) : undefined,
  })).filter((item) => item.id && item.title);
  const lines = items.map((item, index) => {
    const title = includeLinks && item.url ? markdownLink(item.title, item.url) : item.title;
    const details = `${item.points ?? 0} points by ${item.author || "unknown"}, ${item.num_comments ?? 0} comments`;
    const discussion = includeLinks ? ` — https://news.ycombinator.com/item?id=${item.id}` : "";
    return `${index + 1}. ${title} — ${details}${discussion}`;
  });
  return {
    text: [`# Hacker News front page`, ...lines].join("\n"),
    meta: compactObject({ title: "Hacker News front page", canonical: "https://news.ycombinator.com/", siteName: "Hacker News", type: "hn_front_page" }),
    structured: { type: "hn_front_page", items },
  };
}

function stackExchangeQuestionTarget(url) {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
    const fixed = new Set(["stackoverflow.com", "superuser.com", "serverfault.com", "askubuntu.com", "mathoverflow.net", "stackapps.com"]);
    const allowed = fixed.has(host) || host.endsWith(".stackoverflow.com") || host.endsWith(".stackexchange.com");
    if (!allowed) return null;
    let match = parsed.pathname.match(/^\/(?:questions|q)\/(\d+)(?:\/|$)/);
    if (match) return { site: host, questionId: match[1] };
    match = parsed.pathname.match(/^\/a\/(\d+)(?:\/|$)/);
    return match ? { site: host, answerId: match[1] } : null;
  } catch {
    return null;
  }
}

function unixSecondsIso(value) {
  return Number.isFinite(Number(value)) ? new Date(Number(value) * 1000).toISOString() : "";
}

function extractStackExchangeQuestionData(url, questionJson, answersJson, opts = {}) {
  const target = stackExchangeQuestionTarget(url);
  const question = questionJson?.items?.[0];
  if (!target || !question || questionJson.error_id || answersJson?.error_id) return null;
  const mode = opts.cleaning_mode || "balanced";
  const linkOpts = { include_links: opts.include_links !== false, base_url: question.link || url };
  const title = cleanText(decodeEntities(question.title || ""), mode);
  const body = htmlToText(question.body || "", mode, linkOpts);
  const siteName = target.site === "stackoverflow.com" ? "Stack Overflow" : target.site;
  const published = unixSecondsIso(question.creation_date);
  const answers = Array.isArray(answersJson?.items) ? answersJson.items : [];
  const answerBlocks = answers.map((answer, index) => {
    const author = decodeEntities(answer.owner?.display_name || "unknown");
    const created = unixSecondsIso(answer.creation_date);
    const labels = [answer.is_accepted ? "accepted" : "", answer._linked ? "linked" : ""].filter(Boolean).map((label) => `(${label})`).join(" ");
    const header = `[A${index + 1}]${labels ? ` ${labels}` : ""} score ${Number(answer.score) || 0} · ${author} (${created.slice(0, 10) || "unknown date"}):`;
    return `${header}\n${htmlToText(answer.body || "", mode, linkOpts)}`;
  });
  const facts = [
    `Site: ${siteName}`,
    `Score: ${Number(question.score) || 0}`,
    `Answers: ${Number(question.answer_count) || 0}`,
    Number.isFinite(Number(question.view_count)) ? `Views: ${Number(question.view_count)}` : "",
    Array.isArray(question.tags) && question.tags.length ? `Tags: ${question.tags.join(", ")}` : "",
    published ? `Asked: ${published}` : "",
    question.owner?.display_name ? `Author: ${decodeEntities(question.owner.display_name)}` : "",
  ].filter(Boolean).join(" | ");
  const author = decodeEntities(question.owner?.display_name || "");

  return {
    text: [`# ${title}`, facts, body, answerBlocks.length ? `Answers (sorted by votes):\n\n${answerBlocks.join("\n\n")}` : ""].filter(Boolean).join("\n\n"),
    meta: compactObject({ title, description: body.slice(0, 500), canonical: question.link, author, published, siteName, type: "stackexchange_question" }),
    structured: compactObject({
      type: "stackexchange_question",
      site: target.site,
      question_id: question.question_id,
      title,
      score: question.score,
      answer_count: question.answer_count,
      view_count: question.view_count,
      tags: question.tags,
      is_answered: question.is_answered,
      accepted_answer_id: question.accepted_answer_id,
      author,
      published,
      answers: answers.map((answer) => compactObject({
        answer_id: answer.answer_id,
        score: answer.score,
        is_accepted: answer.is_accepted,
        author: decodeEntities(answer.owner?.display_name || ""),
        created: unixSecondsIso(answer.creation_date),
      })),
      quota_remaining: questionJson.quota_remaining,
    }),
  };
}

// One level of XML escaping, undone in a single pass. decodeEntities runs its
// replacements one after another, so "&amp;lt;" would come out as "<" and the
// code sample "#include &lt;algorithm&gt;" in a feed body would turn into a tag.
const XML_NAMED_ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function unescapeXml(value) {
  return String(value || "").replace(/&(?:#(\d+)|#x([0-9a-fA-F]+)|(amp|lt|gt|quot|apos));/g, (match, dec, hex, named) => {
    if (named) return XML_NAMED_ENTITIES[named];
    try {
      return String.fromCodePoint(dec ? Number(dec) : parseInt(hex, 16));
    } catch {
      return match;
    }
  });
}

// Text inside the first <tag …>…</tag> of an XML chunk, found by index.
function xmlElementText(chunk, tag) {
  const open = chunk.indexOf(`<${tag}`);
  if (open < 0) return "";
  const start = chunk.indexOf(">", open);
  const end = start < 0 ? -1 : chunk.indexOf(`</${tag}>`, start);
  return end < 0 ? "" : chunk.slice(start + 1, end);
}

// Stack Overflow serves a question's Atom feed (the question, then each answer
// with its score and full HTML body) to the Worker while the HTML page sits
// behind a challenge and the keyless API quota of Cloudflare's shared egress
// IPs is spent. Reshaped into the API's question/answers JSON so the same
// extractor applies. The feed has no view count or accepted-answer mark, and
// it holds only the 30 most recent entries.
const STACK_EXCHANGE_FEED_ENTRY_LIMIT = 30;

function stackExchangeFeedToApiShape(xml) {
  const entries = String(xml || "").split("<entry>").slice(1).map((chunk) => chunk.split("</entry>")[0]);
  if (!entries.length) return null;
  const toItem = (entry) => {
    const id = unescapeXml(xmlElementText(entry, "id")).trim();
    const published = Date.parse(xmlElementText(entry, "published"));
    return {
      link: id,
      score: Number(xmlElementText(entry, "re:rank")) || 0,
      title: unescapeXml(xmlElementText(entry, "title")).trim(),
      owner: { display_name: unescapeXml(xmlElementText(xmlElementText(entry, "author"), "name")).trim() },
      creation_date: Number.isFinite(published) ? Math.floor(published / 1000) : undefined,
      // The summary is escaped HTML; one unescape yields the HTML itself.
      body: unescapeXml(xmlElementText(entry, "summary")).trim(),
    };
  };
  const [questionEntry, ...answerEntries] = entries;
  const question = toItem(questionEntry);
  const questionId = Number(question.link.match(/\/q(?:uestions)?\/(\d+)/)?.[1]);
  if (!questionId || !question.body) return null;
  const tags = [...questionEntry.matchAll(/<category\b[^>]*\bterm="([^"]*)"/g)].map((m) => unescapeXml(m[1]));
  const answers = answerEntries
    .map((entry) => {
      const item = toItem(entry);
      return { ...item, answer_id: Number(item.link.match(/#(\d+)$/)?.[1]) || undefined };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, 10);
  return {
    question: { items: [{ ...question, question_id: questionId, tags, answer_count: answerEntries.length }] },
    answers: { items: answers },
    truncated: entries.length >= STACK_EXCHANGE_FEED_ENTRY_LIMIT,
  };
}

async function fetchStackExchangeFeed(target, questionId, signal) {
  const feedUrl = `https://${target.site}/feeds/question/${questionId}`;
  const response = await fetch(feedUrl, {
    headers: fetchHeaders(USER_AGENTS[0], new Map(), { Accept: "application/atom+xml,application/xml;q=0.9,*/*;q=0.8" }),
    signal,
  });
  if (!response.ok) throw new Error(`feed HTTP ${response.status}`);
  const shaped = stackExchangeFeedToApiShape(await response.text());
  if (!shaped) throw new Error("feed had no question entry");
  return {
    ...shaped,
    feedUrl,
    status: response.status,
    contentType: response.headers.get("content-type") || "application/atom+xml",
  };
}

async function fetchJsonApi(url, signal) {
  const response = await fetch(url, { headers: { Accept: "application/json", "User-Agent": DESKTOP_CHROME_UA }, signal });
  const json = await response.json();
  if (!response.ok || json?.error_id || json?.error_name) {
    throw new Error(json?.error_name || `HTTP ${response.status}`);
  }
  return {
    json,
    status: response.status,
    finalUrl: response.url || url,
    contentType: response.headers.get("content-type") || "application/json",
    contentLength: response.headers.get("content-length") || "",
  };
}

async function trySiteApiFirst(url, opts, signal, warnings, debugInfo) {
  if (opts.site_preset !== "auto") return null;
  const hnTarget = hackerNewsApiTarget(url);
  const seTarget = stackExchangeQuestionTarget(url);
  if (!hnTarget && !seTarget) return null;

  try {
    let page;
    let responseInfo;
    let source;
    let urlKind;
    let warning;
    let apiUrl;
    let rawJson;
    if (hnTarget) {
      apiUrl = hnTarget.apiUrl;
      responseInfo = await fetchJsonApi(apiUrl, signal);
      if (!responseInfo) throw new Error("Hacker News item was not found");
      rawJson = responseInfo.json;
      page = hnTarget.kind === "item"
        ? extractHackerNewsItemData(url, rawJson, opts)
        : extractHackerNewsFrontPageData(url, rawJson, opts);
      source = "hn-algolia";
      urlKind = "hn-algolia";
      warning = "Hacker News HTML은 Worker를 차단하므로 Algolia 공식 API로 가져옴";
    } else {
      let questionId = seTarget.questionId;
      let linkedAnswer = null;
      if (seTarget.answerId) {
        apiUrl = `https://api.stackexchange.com/2.3/answers/${seTarget.answerId}?site=${encodeURIComponent(seTarget.site)}&filter=withbody`;
        const linkedResponse = await fetchJsonApi(apiUrl, signal);
        linkedAnswer = linkedResponse?.json?.items?.[0] || null;
        questionId = linkedAnswer?.question_id;
        if (!questionId) throw new Error("linked answer was not found");
      }
      const questionUrl = `https://api.stackexchange.com/2.3/questions/${questionId}?site=${encodeURIComponent(seTarget.site)}&filter=withbody`;
      const answersUrl = `https://api.stackexchange.com/2.3/questions/${questionId}/answers?site=${encodeURIComponent(seTarget.site)}&filter=withbody&sort=votes&order=desc&pagesize=10`;
      apiUrl = questionUrl;
      let questionResponse;
      let answersResponse;
      try {
        [questionResponse, answersResponse] = await Promise.all([fetchJsonApi(questionUrl, signal), fetchJsonApi(answersUrl, signal)]);
      } catch (apiErr) {
        // Keyless quota is per IP, and Cloudflare's egress IPs are shared, so
        // throttle_violation is the usual answer here. The feed needs no key.
        const feed = await fetchStackExchangeFeed(seTarget, questionId, signal);
        warnings.push(`Stack Exchange API 실패(${String(apiErr?.message || apiErr).slice(0, 80)}) → 질문 피드로 대체`);
        if (feed.truncated) warnings.push("Stack Exchange 피드는 최근 30개 항목만 담으므로 오래된 답변이 빠졌을 수 있습니다.");
        page = extractStackExchangeQuestionData(url, feed.question, feed.answers, opts);
        rawJson = { question: feed.question, answers: feed.answers };
        responseInfo = { status: feed.status, finalUrl: feed.feedUrl, contentType: feed.contentType, contentLength: "" };
        apiUrl = feed.feedUrl;
        source = "stackexchange-feed";
        urlKind = "stackexchange-feed";
        warning = "Stack Exchange HTML은 Worker를 차단하므로 질문 피드(Atom)로 가져옴";
      }
      if (source !== "stackexchange-feed") {
        if (!questionResponse || !answersResponse) throw new Error("Stack Exchange question or answers were not found");
        if (linkedAnswer) {
          const linkedId = Number(linkedAnswer.answer_id);
          const answers = answersResponse.json.items || [];
          const index = answers.findIndex((answer) => Number(answer.answer_id) === linkedId);
          const selected = index >= 0 ? answers.splice(index, 1)[0] : linkedAnswer;
          answers.unshift({ ...selected, _linked: true });
        }
        rawJson = { question: questionResponse.json, answers: answersResponse.json };
        responseInfo = questionResponse;
        page = extractStackExchangeQuestionData(url, questionResponse.json, answersResponse.json, opts);
        source = "stackexchange-api";
        urlKind = "stackexchange-api";
        warning = "Stack Exchange HTML은 Worker를 차단하므로 공식 API로 가져옴";
      }
    }
    if (!page) return null;
    warnings.push(warning);
    debugInfo?.attempts?.push({
      ua: 1,
      url: apiUrl,
      urlKind,
      status: responseInfo.status,
      finalUrl: responseInfo.finalUrl,
      contentType: responseInfo.contentType,
      contentLength: responseInfo.contentLength,
      bodyChars: JSON.stringify(rawJson).length,
    });
    const html = JSON.stringify(rawJson);
    return {
      ok: true,
      text: page.text,
      html,
      status: responseInfo.status,
      attempt: 1,
      attempt_total: 1,
      warnings,
      source,
      meta: page.meta,
      finalUrl: url,
      contentType: responseInfo.contentType,
      contentLength: responseInfo.contentLength || String(html.length),
      structured: page.structured,
    };
  } catch (err) {
    warnings.push(`사이트 무료 API 우선 fetch 실패: ${String(err).slice(0, 200)}`);
    return null;
  }
}

// SourceForge blocks its own HTML pages but leaves the Allura REST API open, so
// the wiki JSON is tried before any HTML attempt rather than after.
// Returns a result object, or null to fall through to the normal path.
async function trySourceForgeAlluraRest(url, opts, signal, warnings, debugInfo) {
  const restUrl = buildSourceForgeRestUrl(url);
  if (!restUrl) return null;
  try {
    const page = await fetchSourceForgeAllura(url, opts.cleaning_mode, signal, opts);
    if (!page) return null;
    warnings.push("SourceForge HTML page is bot-blocked; fetched Allura REST wiki JSON instead");
    debugInfo.attempts.push({
      ua: 1,
      url: page.restUrl || restUrl,
      urlKind: "sourceforge-allura-rest",
      status: page.status,
      finalUrl: page.finalUrl || url,
      contentType: page.contentType,
      contentLength: page.contentLength,
      bodyChars: page.html?.length || 0,
    });
    return {
      ok: true,
      text: page.text,
      html: page.html,
      status: page.status,
      attempt: 1,
      attempt_total: 1,
      warnings,
      source: "sourceforge-allura",
      meta: page.meta,
      finalUrl: page.finalUrl,
      contentType: page.contentType,
      contentLength: page.contentLength,
      structured: page.structured,
    };
  } catch (err) {
    warnings.push(`SourceForge Allura REST fallback failed: ${String(err).slice(0, 200)}`);
    return null;
  }
}

// SAGE articles that are open access are mirrored on PubMed Central, reachable
// by DOI when the publisher blocks us. Tried after the direct attempts fail.
async function trySagePmcMirror(url, opts, signal, warnings, attemptTotal) {
  try {
    const article = await fetchSageViaPmc(url, opts.cleaning_mode, signal, opts);
    if (!article) return null;
    warnings.push("SAGE direct fetch blocked; fetched PubMed Central open-access mirror by DOI");
    return {
      ok: true,
      text: article.text,
      html: article.html,
      status: article.status,
      attempt: attemptTotal + 1,
      warnings,
      partial: true,
      source: "sage-pmc",
      meta: article.meta,
      finalUrl: article.finalUrl,
      contentType: article.contentType,
      contentLength: article.contentLength,
      structured: article.structured,
    };
  } catch (err) {
    warnings.push(`SAGE PMC fallback failed: ${String(err).slice(0, 200)}`);
    return null;
  }
}

// Both remote paths, in order. fetch_url is an EXTRA step in front of our own
// search fallback, never a replacement for it: whatever fetch_url does —
// refuse, error, or time out — the search fallback still gets its turn, because
// a robots-disallowed page is usually still indexed and searchable.
// Returns { text, source } or null.
async function fetchRemoteBody(url, maxChars, apiKey, warnings, deadline) {
  if (!apiKey) return null;
  const remoteUrls = namuRemoteDocumentUrls(url);
  const readableUrl = remoteUrls[0];
  const agentUrl = remoteUrls.at(-1);
  let mappedRawRoute = false;
  try {
    mappedRawRoute = /^\/raw\//i.test(new URL(url).pathname) && /^\/w\//i.test(new URL(readableUrl).pathname);
  } catch { /* URL was validated before this path. */ }
  if (mappedRawRoute) {
    warnings.push(`나무위키 raw 직접 fetch 실패 후 동일 문서의 정규 /w/ URL로 원격 확인: ${readableUrl}`);
  }

  const runLimited = (fn) => deadline?.limiter ? deadline.limiter.run(fn) : fn();

  // A two-URL fetch of the blocked Korean revision plus the working English
  // frontend exceeded our 20 s budget in production. Fetch only the exact
  // English revision; the query identity check makes this safe.
  const agentLimit = deadline?.agent_limit_ms
    ?? (remoteUrls.length > 1 ? AGENT_HISTORICAL_FETCH_TIMEOUT_MS : AGENT_FETCH_TIMEOUT_MS);
  const agentResult = await runLimited(async () => {
    const stageStart = Date.now();
    const agentTimeout = deadline ? Math.min(agentLimit, deadline.remaining() - 8_000) : agentLimit;
    if (deadline && agentTimeout < (deadline.agent_min_ms ?? 6_000)) {
      warnings.push("시간 예산 부족으로 Perplexity fetch_url 생략");
      recordDeadlineStage(deadline, "agent-fetch-url", stageStart, false, "skipped: budget");
      return null;
    }
    try {
      const agent = await fetchViaAgentUrlTool(agentUrl, maxChars, apiKey, agentTimeout);
      if (agent.text) {
        if (agent.url && new URL(agent.url).hostname === "en.namu.wiki") {
          warnings.push(`나무위키 한국어 과거판이 차단되어 같은 rev의 영어 프런트엔드로 확인: ${agent.url}`);
        }
        recordDeadlineStage(deadline, "agent-fetch-url", stageStart, true);
        return { text: agent.text, source: "agent-fetch-url" };
      }
      if (agent.reason) warnings.push(`Perplexity fetch_url 실패: ${agent.reason}`);
      recordDeadlineStage(deadline, "agent-fetch-url", stageStart, false, agent.reason || "no content");
    } catch (err) {
      warnings.push(`Perplexity fetch_url 오류: ${String(err).slice(0, 160)}`);
      recordDeadlineStage(deadline, "agent-fetch-url", stageStart, false, err?.name === "AbortError" ? "timeout" : String(err).slice(0, 80));
    }
    return null;
  });
  if (agentResult) return agentResult;

  // Always reached, whatever happened above.
  const searchResult = await runLimited(async () => {
    const searchStart = Date.now();
    if (deadline && Math.min(SEARCH_FALLBACK_TIMEOUT_MS, deadline.remaining() - 4_000) < 4_000) {
      warnings.push("시간 예산 부족으로 Perplexity 검색 폴백 생략");
      recordDeadlineStage(deadline, "perplexity-search", searchStart, false, "skipped: budget");
      return null;
    }
    try {
      const searched = await fetchViaPerplexity(readableUrl, maxChars, apiKey, deadline);
      recordDeadlineStage(deadline, "perplexity-search", searchStart, !!searched, searched ? undefined : "no matching result");
      return searched ? { text: searched, source: "perplexity" } : null;
    } catch (err) {
      warnings.push(`Perplexity 검색 폴백 실패: ${String(err).slice(0, 160)}`);
      recordDeadlineStage(deadline, "perplexity-search", searchStart, false, String(err).slice(0, 80));
      return null;
    }
  });
  if (searchResult) return searchResult;
  return null;
}

// ── Wayback Machine snapshot fallback ───────────────────────────────
// namu.wiki's WAF refuses Cloudflare Workers egress and Perplexity's fetch_url
// alike. Try the live read-only namu.moe mirror before falling back to the
// Internet Archive's older server-rendered captures.
const NAMU_MIRROR_TIMEOUT_MS = 10_000;

function normalizedNamuTitle(value) {
  return String(value || "").normalize("NFC").replace(/_/g, " ").trim();
}

function namuTitleFromUrl(url, maxDecodePasses = 1) {
  try {
    const pathname = new URL(url).pathname;
    let title = pathname.replace(/^\/w\//i, "");
    // namu.moe redirect Locations may percent-encode an already encoded title.
    // Decode the requested title once, and only allow a second pass for the
    // observed mirror redirect form.
    for (let pass = 0; pass < maxDecodePasses; pass++) {
      let decoded;
      try {
        decoded = decodeURIComponent(title);
      } catch {
        break;
      }
      if (decoded === title) break;
      title = decoded;
    }
    return title;
  } catch {
    return "";
  }
}

async function tryNamuMirror(url, opts, warnings, attemptTotal, deadline) {
  const stageStart = Date.now();
  const mirrorUrl = namuMirrorUrl(url);
  if (!mirrorUrl) return null;
  if (deadline && deadline.remaining() < 4_000) {
    warnings.push("시간 예산 부족으로 나무위키 실시간 미러 조회 생략");
    recordDeadlineStage(deadline, "namu-mirror", stageStart, false, "skipped: budget");
    return null;
  }
  if (!isSafeFetchUrl(mirrorUrl)) {
    warnings.push("나무위키 실시간 미러 URL이 안전하지 않아 사용하지 않음");
    recordDeadlineStage(deadline, "namu-mirror", stageStart, false, "unsafe mirror URL");
    return null;
  }

  let page;
  const controller = new AbortController();
  const timeout = deadline ? Math.min(NAMU_MIRROR_TIMEOUT_MS, deadline.remaining()) : NAMU_MIRROR_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    page = await fetchOnce(mirrorUrl, USER_AGENTS[1], controller.signal, new Map(), "auto");
  } catch (err) {
    const note = err?.name === "AbortError" ? "timeout" : String(err).slice(0, 120);
    warnings.push(`나무위키 실시간 미러 fetch 실패: ${note}`);
    recordDeadlineStage(deadline, "namu-mirror", stageStart, false, note);
    return null;
  } finally {
    clearTimeout(timer);
  }

  if (!(page.status >= 200 && page.status < 300) || !page.body) {
    warnings.push(page.status === 404
      ? "나무위키 실시간 미러: 문서를 찾을 수 없음 (HTTP 404)"
      : `나무위키 실시간 미러 응답 이상: HTTP ${page.status}`);
    recordDeadlineStage(deadline, "namu-mirror", stageStart, false, `HTTP ${page.status}`);
    return null;
  }
  if (looksBlocked(page.status, page.body, page.finalUrl || mirrorUrl)) {
    warnings.push("나무위키 실시간 미러가 차단 페이지라 사용하지 않음");
    recordDeadlineStage(deadline, "namu-mirror", stageStart, false, "blocked mirror");
    return null;
  }

  const readableUrl = namuReadableDocumentUrl(url);
  const extracted = extractNamuMirrorData(page.body, readableUrl, opts.cleaning_mode, opts);
  if (!extracted || extracted.missing) {
    warnings.push("나무위키 실시간 미러: 문서를 찾을 수 없음");
    recordDeadlineStage(deadline, "namu-mirror", stageStart, false, "missing document");
    return null;
  }
  const bodyOnly = extracted.text
    .replace(/^# .*?(?:\n\n|$)/, "")
    .replace(/^최근 수정 시각: .*?(?:\n\n|$)/, "")
    .trim();
  if (bodyOnly.length < 200) {
    warnings.push("나무위키 실시간 미러: 본문이 비어 있어 사용하지 않음");
    recordDeadlineStage(deadline, "namu-mirror", stageStart, false, "empty body");
    return null;
  }

  const requestedTitle = namuTitleFromUrl(readableUrl);
  const finalUrl = page.finalUrl || mirrorUrl;
  let redirectedFrom = "";
  let targetTitle = "";
  try {
    const final = new URL(finalUrl);
    if (final.hostname !== "namu.moe" && final.hostname !== "www.namu.moe") {
      warnings.push("나무위키 실시간 미러: 다른 호스트로 이동해 사용하지 않음");
      recordDeadlineStage(deadline, "namu-mirror", stageStart, false, "redirected off mirror");
      return null;
    }
    redirectedFrom = final.searchParams.get("from") || "";
    targetTitle = namuTitleFromUrl(finalUrl, 2);
  } catch { /* final URL came from the validated fetch path */ }
  const isRedirect = !!redirectedFrom;
  const expectedTitle = isRedirect ? targetTitle : requestedTitle;
  if (!expectedTitle || normalizedNamuTitle(extracted.title) !== normalizedNamuTitle(expectedTitle)) {
    warnings.push(`나무위키 실시간 미러: 요청 문서와 제목이 달라 사용하지 않음 (${requestedTitle} / ${extracted.title})`);
    recordDeadlineStage(deadline, "namu-mirror", stageStart, false, "title mismatch");
    return null;
  }
  if (isRedirect) warnings.push(`나무위키 넘겨주기: ${requestedTitle} → ${targetTitle}`);

  const lastModified = extracted.lastModified || "알 수 없음";
  const header = `[나무위키가 직접 접근을 차단 → 실시간 미러 namu.moe 본문 사용 (무료, 문서 최근 수정 시각 ${lastModified}). 미러가 렌더링하지 못한 틀 일부는 생략됨]`;
  warnings.push(`나무위키 직접 fetch가 차단되어 제3자 미러(namu.moe)로 대체: ${mirrorUrl}. 원문과 다를 수 있으니 중요한 내용은 namu.wiki 원문 링크로 확인하세요.`);
  recordDeadlineStage(deadline, "namu-mirror", stageStart, true);
  const meta = {
    ...extractMetadata(page.body),
    title: extracted.title,
    site: "나무위키 (미러: namu.moe)",
    siteName: "나무위키 (미러: namu.moe)",
    modified: extracted.lastModified,
  };
  return {
    ok: true,
    // Not capped at FETCH_MAX_CHARS_LIMIT: like a direct fetch, the whole
    // current article is available through `page`, and long NamuWiki articles
    // routinely exceed one page.
    text: `${header}\n\n${extracted.text}`,
    html: page.body,
    status: page.status,
    attempt: attemptTotal + 1,
    warnings,
    partial: false,
    source: "namu-mirror",
    meta,
    finalUrl,
    contentType: page.contentType,
    contentLength: page.contentLength,
    structured: {
      type: "namu_wiki_article",
      title: extracted.title,
      mirror_url: finalUrl,
      last_modified: extracted.lastModified,
    },
  };
}

// The Internet Archive keeps recent captures of server-rendered pages and
// web.archive.org itself stays reachable from a Worker. A capture is stale by
// definition, so it only stands in where current retrieval returned nothing.
// The `id_` timestamp flag returns original markup without the Wayback toolbar.
const WAYBACK_AVAILABILITY_TIMEOUT_MS = 8_000;
const WAYBACK_SNAPSHOT_TIMEOUT_MS = 12_000;

// The original URL embedded after /web/<timestamp>/ in a snapshot URL, or "".
function waybackOriginalUrl(snapshotUrl) {
  const match = String(snapshotUrl || "").match(/^https?:\/\/web\.archive\.org\/web\/[^/]+\/(.+)$/i);
  return match ? match[1] : "";
}

async function tryWaybackSnapshot(url, opts, warnings, attemptTotal, deadline) {
  const stageStart = Date.now();
  if (deadline && deadline.remaining() < 4_000) {
    warnings.push("시간 예산 부족으로 Wayback 조회 생략");
    recordDeadlineStage(deadline, "wayback", stageStart, false, "skipped: budget");
    return null;
  }
  // /raw/ documents are archived under their readable /w/ identity, if at all.
  const lookupUrl = namuReadableDocumentUrl(url);
  let closest;
  const availabilityController = new AbortController();
  const availabilityTimeout = deadline
    ? Math.min(WAYBACK_AVAILABILITY_TIMEOUT_MS, deadline.remaining())
    : WAYBACK_AVAILABILITY_TIMEOUT_MS;
  const availabilityTimer = setTimeout(() => availabilityController.abort(), availabilityTimeout);
  try {
    const res = await fetch(`https://archive.org/wayback/available?url=${encodeURIComponent(lookupUrl)}`, {
      headers: { "User-Agent": USER_AGENTS[1], Accept: "application/json" },
      signal: availabilityController.signal,
    });
    if (!res.ok) {
      warnings.push(`Wayback 조회 실패: HTTP ${res.status}`);
      recordDeadlineStage(deadline, "wayback", stageStart, false, `HTTP ${res.status}`);
      return null;
    }
    closest = (await res.json())?.archived_snapshots?.closest;
  } catch (err) {
    const note = err?.name === "AbortError" ? "timeout" : String(err).slice(0, 120);
    warnings.push(`Wayback 조회 실패: ${note}`);
    recordDeadlineStage(deadline, "wayback", stageStart, false, note);
    return null;
  } finally {
    clearTimeout(availabilityTimer);
  }
  if (!closest?.available || String(closest.status) !== "200" || !closest.url) {
    warnings.push("Wayback: 이 URL의 캡처 없음");
    recordDeadlineStage(deadline, "wayback", stageStart, false, "no capture");
    return null;
  }
  // The archive answers near-miss URLs too; only the requested document will
  // do, for the same reason as the search fallback below.
  if (!sameDocument(lookupUrl, waybackOriginalUrl(closest.url))) {
    warnings.push("Wayback: 가장 가까운 캡처가 다른 문서라 사용하지 않음");
    recordDeadlineStage(deadline, "wayback", stageStart, false, "different document");
    return null;
  }

  const snapshotUrl = String(closest.url)
    .replace(/^http:\/\//i, "https://")
    .replace(/(\/web\/\d{4,14})\//, "$1id_/");
  if (!isSafeFetchUrl(snapshotUrl)) {
    warnings.push("Wayback: 가장 가까운 캡처가 다른 문서라 사용하지 않음");
    recordDeadlineStage(deadline, "wayback", stageStart, false, "unsafe snapshot URL");
    return null;
  }

  let page;
  const snapshotController = new AbortController();
  const snapshotTimeout = deadline
    ? Math.min(WAYBACK_SNAPSHOT_TIMEOUT_MS, deadline.remaining())
    : WAYBACK_SNAPSHOT_TIMEOUT_MS;
  const snapshotTimer = setTimeout(() => snapshotController.abort(), snapshotTimeout);
  try {
    page = await fetchOnce(snapshotUrl, USER_AGENTS[1], snapshotController.signal, new Map(), "auto");
  } catch (err) {
    const note = err?.name === "AbortError" ? "timeout" : String(err).slice(0, 120);
    warnings.push(`Wayback 스냅샷 fetch 실패: ${note}`);
    recordDeadlineStage(deadline, "wayback", stageStart, false, note);
    return null;
  } finally {
    clearTimeout(snapshotTimer);
  }
  if (!(page.status >= 200 && page.status < 300) || !page.body) {
    warnings.push(`Wayback 스냅샷 응답 이상: HTTP ${page.status}`);
    recordDeadlineStage(deadline, "wayback", stageStart, false, `HTTP ${page.status}`);
    return null;
  }
  // The archive faithfully replays whatever it crawled — including an archived
  // challenge page. That capture proves nothing except that the WAF was on.
  if (looksBlocked(200, page.body, lookupUrl)) {
    warnings.push("Wayback: 캡처가 차단 페이지라 사용하지 않음");
    recordDeadlineStage(deadline, "wayback", stageStart, false, "blocked capture");
    return null;
  }

  // Extract with the ORIGINAL url so the site preset (namu, news, …) applies
  // and relative links resolve against the origin, not web.archive.org.
  const sitePage = extractSitePage(lookupUrl, page.body, opts.site_preset, opts.cleaning_mode, opts);
  const text = sitePage?.text
    || htmlToText(page.body, opts.cleaning_mode, { include_links: opts.include_links, base_url: lookupUrl });
  if (!sitePage && !hasMeaningfulHtmlContent(page.body, text)) {
    warnings.push("Wayback: 캡처에 본문 없음");
    recordDeadlineStage(deadline, "wayback", stageStart, false, "no content");
    return null;
  }

  const timestamp = String(closest.timestamp || "");
  const capturedAt = timestamp.length >= 8
    ? `${timestamp.slice(0, 4)}-${timestamp.slice(4, 6)}-${timestamp.slice(6, 8)}`
    : "unknown";
  warnings.push(`직접 fetch가 차단되어 Wayback Machine 스냅샷(${capturedAt} 캡처)으로 대체: ${snapshotUrl} — 캡처 이후의 편집은 반영되지 않습니다.`);
  recordDeadlineStage(deadline, "wayback", stageStart, true);

  const meta = sitePage?.meta || extractMetadata(page.body);
  for (const field of ["title", "author", "published"]) {
    if (!meta[field] && sitePage?.structured?.[field]) meta[field] = sitePage.structured[field];
  }
  return {
    ok: true,
    text,
    html: page.body,
    status: page.status,
    attempt: attemptTotal + 1,
    warnings,
    partial: true,
    source: "wayback",
    capturedAt,
    meta,
    finalUrl: page.finalUrl || snapshotUrl,
    contentType: page.contentType,
    contentLength: page.contentLength,
    structured: { ...(sitePage?.structured || {}), archived_snapshot: snapshotUrl, archived_at: capturedAt },
  };
}

// Every direct attempt is spent. Walk the remaining ladder — document handling,
// the paid Perplexity site: fallback, page metadata — and return whatever still
// carries information, rather than nothing at all. Caller applies finish().
async function resolveExhaustedFetch({ url, apiKey, opts, warnings, attemptTotal, last, flags, deadline }) {
  if (flags.document) {
    const remote = await fetchRemoteBody(url, FETCH_MAX_CHARS_LIMIT, apiKey, warnings, deadline);
    if (remote) {
      return {
        ok: true,
        text: `[Document URL detected: direct binary parsing is not available in this Worker. Perplexity fallback was used.]\n\n${remote.text}`.slice(0, FETCH_MAX_CHARS_LIMIT),
        attempt: attemptTotal + 1,
        warnings,
        partial: true,
        source: `document-${remote.source}`,
        meta: {},
        ...lastResponseFields(last),
      };
    }
    return {
      ok: false,
      text: `[Document URL detected (${last.contentType || "unknown content type"}). Direct binary parsing is not available in this Worker, and Perplexity fallback did not return usable text.]`,
      attempt: attemptTotal,
      warnings,
      partial: true,
      source: "document",
      meta: {},
      ...lastResponseFields(last),
    };
  }

  // Compute meta once; both remaining paths and the tool handler reuse it.
  const interstitial = isCloudflareInterstitial(last.status, last.body);
  const meta = last.body && !interstitial ? extractMetadata(last.body) : {};
  const metaText = last.body && !interstitial
    ? [meta.title && `# ${meta.title}`, meta.description, meta.jsonLd, meta.noscript]
        .filter(Boolean).join("\n\n").trim()
    : "";
  const cause = degradationCause(flags);

  // The archive stores full server-rendered bodies for free, but they are
  // stale. namu.wiki refuses Perplexity's fetcher as firmly as it refuses us,
  // so for NamuWiki the archive is tried before any paid call; everywhere else
  // paid retrieval keeps priority because it returns the CURRENT page. Steam
  // age-gated pages are skipped: their captures are the gate itself.
  const tryWayback = async () => {
    if (flags.steamAgeGate) return null;
    const archived = await tryWaybackSnapshot(url, opts, warnings, attemptTotal, deadline);
    if (!archived) return null;
    return {
      ...archived,
      text: `${DEGRADATION_TEXT.wayback[cause].replace("{date}", archived.capturedAt)}\n\n${archived.text}`.slice(0, FETCH_MAX_CHARS_LIMIT),
    };
  };
  const waybackFirst = isNamuWikiUrl(url);
  if (waybackFirst) {
    const mirrored = await tryNamuMirror(url, opts, warnings, attemptTotal, deadline);
    if (mirrored) return mirrored;
    const archived = await tryWayback();
    if (archived) return archived;
  }

  // Reddit refuses Workers and Perplexity's fetcher alike and keeps the
  // Internet Archive out, so for a post the Arctic Shift archive comes before
  // any paid call. Listings and other pages have no archive entry and skip it.
  if (opts.site_preset === "reddit" && redditPostIdFromUrl(url)) {
    const stageStart = Date.now();
    const archived = await tryRedditArchive(url, opts, warnings, attemptTotal, deadline);
    recordDeadlineStage(deadline, "reddit-archive", stageStart, !!archived);
    if (archived) return archived;
  }

  // Paid, but works on Cloudflare-protected SPAs that pre-render for no UA.
  const remote = await fetchRemoteBody(url, FETCH_MAX_CHARS_LIMIT, apiKey, warnings, deadline);
  if (remote) {
    return {
      ok: true,
      text: `${DEGRADATION_TEXT[remote.source === "agent-fetch-url" ? "agentFetch" : "perplexity"][cause]}\n\n${remote.text}`.slice(0, FETCH_MAX_CHARS_LIMIT),
      attempt: attemptTotal + 1,
      warnings,
      partial: true,
      source: remote.source,
      meta,
      ...lastResponseFields(last),
    };
  }

  if (!waybackFirst) {
    const archived = await tryWayback();
    if (archived) return archived;
  }

  if (metaText) {
    return {
      ok: true,
      text: `${DEGRADATION_TEXT.metadata[cause]}\n\n${cleanText(metaText, opts.cleaning_mode)}`,
      attempt: attemptTotal,
      warnings,
      partial: true,
      source: "metadata",
      meta,
      ...lastResponseFields(last),
    };
  }

  return {
    ok: false,
    text: failureText(flags, last.status),
    attempt: attemptTotal,
    warnings,
    partial: true,
    source: "none",
    meta,
    ...lastResponseFields(last),
  };
}

async function fetchPageWithFallbacks(url, apiKey, opts = {}) {
  if (!isSafeFetchUrl(url)) {
    throw new Error("Only public HTTP(S) URLs without embedded credentials can be fetched.");
  }
  const normalizedOpts = {
    cleaning_mode: normalizeCleaningMode(opts.cleaning_mode),
    site_preset: resolveSitePreset(url, opts.site_preset || "auto"),
    include_links: opts.include_links !== false,
    include_comments: opts.include_comments !== false,
    include_images: !!opts.include_images,
    max_images: opts.max_images,
    use_cache: opts.use_cache !== false,
    cache_ttl_seconds: opts.cache_ttl_seconds ?? CACHE_TTL_SECONDS_DEFAULT,
    debug: !!opts.debug,
  };
  const cached = await readFetchCache(url, normalizedOpts);
  if (cached) return cached;

  const deadline = createDeadline(opts.deadline_ms ?? FETCH_DEADLINE_MS);
  deadline.limiter = opts.remote_limiter;
  deadline.agent_limit_ms = opts.agent_timeout_ms;
  deadline.agent_min_ms = opts.agent_min_timeout_ms;
  const overallController = new AbortController();
  const overallTimer = setTimeout(
    () => overallController.abort(),
    Math.min(FETCH_TOTAL_BUDGET_MS, deadline.remaining())
  );
  const directStartedAt = Date.now();

  let lastStatus = 0;
  let lastBody = "";
  let lastFinalUrl = url;
  let lastContentType = "";
  let lastContentLength = "";
  let blockedSeen = false;
  let steamAgeGateSeen = false;
  let documentSeen = false;
  let dcinsideRefused = false;
  let timedOutSeen = false;
  let directStageRecorded = false;
  const warnings = [];
  const cookieJar = new Map();
  const debugInfo = {
    requestedUrl: url,
    finalUrl: url,
    cleaningMode: normalizedOpts.cleaning_mode,
    sitePreset: normalizedOpts.site_preset,
    cache: "miss",
    // The caller may hand in its own arrays so that a watchdog which gives
    // up on this fetch can still report how far it got.
    attempts: Array.isArray(opts.attempt_log) ? opts.attempt_log : [],
    clientRedirects: [],
    stages: Array.isArray(opts.stage_log) ? opts.stage_log : [],
  };
  deadline.stages = debugInfo.stages;
  const recordDirectStage = (ok) => {
    if (directStageRecorded) return;
    directStageRecorded = true;
    debugInfo.stages.push({ stage: "direct", ms: Date.now() - directStartedAt, ok });
  };
  applySitePresetCookies(cookieJar, normalizedOpts.site_preset);
  const userAgents = userAgentsForSitePreset(normalizedOpts.site_preset);
  const firstAttemptTarget = fetchUrlForAttempt(url, normalizedOpts.site_preset, 0);
  if (firstAttemptTarget.kind === "namu-readable") {
    warnings.push(`나무위키 /raw/ 경로 대신 동일 문서의 읽기 URL을 직접 확인: ${firstAttemptTarget.url}`);
  }

  const finish = async (result) => {
    recordDirectStage(true);
    const enriched = {
      ...result,
      attempt_total: result.attempt_total || userAgents.length,
      debugInfo: {
        ...debugInfo,
        finalUrl: result.finalUrl || debugInfo.finalUrl || lastFinalUrl,
        rawChars: result.html ? result.html.length : lastBody.length,
        cleanedChars: (result.text || "").length,
        contentType: result.contentType || lastContentType || "",
        contentLength: result.contentLength || lastContentLength || "",
      },
    };
    // Only the direct path loads a DCinside comment thread. Caching a degraded
    // fallback would hide the comments for the whole TTL after one bad attempt.
    if (result.partial && normalizedOpts.site_preset === "dcinside" && normalizedOpts.include_comments && dcinsideIdNo(url).no) {
      enriched.noCache = true;
    }
    await writeFetchCache(url, normalizedOpts, enriched);
    return enriched;
  };

  try {
    if (normalizedOpts.site_preset === "sourceforge") {
      const page = await trySourceForgeAlluraRest(url, normalizedOpts, overallController.signal, warnings, debugInfo);
      if (page) {
        recordDirectStage(true);
        return finish(page);
      }
    }

    // Hacker News and Stack Exchange refuse Worker egress outright, so their
    // official APIs go first, like SourceForge's REST endpoint above.
    const apiPage = await trySiteApiFirst(url, normalizedOpts, overallController.signal, warnings, debugInfo);
    if (apiPage) {
      recordDirectStage(true);
      return finish(apiPage);
    }

    for (let i = 0; i < userAgents.length; i++) {
      if (overallController.signal.aborted) break;

      const attemptController = new AbortController();
      const attemptTimeout = opts.attempt_timeout_ms ?? FETCH_PER_ATTEMPT_MS;
      const attemptTimer = setTimeout(() => attemptController.abort(), attemptTimeout);
      const composite = new AbortController();
      const onAbort = () => composite.abort();
      overallController.signal.addEventListener("abort", onAbort);
      attemptController.signal.addEventListener("abort", onAbort);

      const attemptTarget = fetchUrlForAttempt(url, normalizedOpts.site_preset, i);
      let status = 0, body = "", finalUrl = attemptTarget.url, contentType = "", contentLength = "";
      try {
        ({ status, body, finalUrl, contentType, contentLength } = await fetchOnce(attemptTarget.url, userAgents[i], composite.signal, cookieJar, normalizedOpts.site_preset));
        let redirectCount = 0;
        while (status >= 200 && status < 300 && body && redirectCount < CLIENT_REDIRECT_LIMIT) {
          const clientRedirect = extractClientRedirect(finalUrl, body);
          if (!clientRedirect) break;
          if (!shouldFollowClientRedirect(finalUrl, clientRedirect.url, normalizedOpts.site_preset)) {
            blockedSeen = true;
            warnings.push(`UA #${i + 1}: ignored ${clientRedirect.kind} to ${clientRedirect.url}`);
            debugInfo.clientRedirects.push({ from: finalUrl, to: clientRedirect.url, kind: `ignored-${clientRedirect.kind}` });
            break;
          }
          warnings.push(`UA #${i + 1}: followed ${clientRedirect.kind} to ${clientRedirect.url}`);
          debugInfo.clientRedirects.push({ from: finalUrl, to: clientRedirect.url, kind: clientRedirect.kind });
          ({ status, body, finalUrl, contentType, contentLength } = await fetchOnce(clientRedirect.url, userAgents[i], composite.signal, cookieJar, normalizedOpts.site_preset));
          redirectCount++;
        }
      } catch (err) {
        const attemptTimedOut = err?.name === "AbortError"
          && attemptController.signal.aborted
          && !overallController.signal.aborted;
        if (attemptTimedOut) timedOutSeen = true;
        warnings.push(`UA #${i + 1} 실패: ${err && err.name === "AbortError" ? "timeout" : String(err).slice(0, 120)}`);
      } finally {
        clearTimeout(attemptTimer);
        overallController.signal.removeEventListener("abort", onAbort);
        attemptController.signal.removeEventListener("abort", onAbort);
      }

      lastStatus = status;
      lastBody = body;
      lastFinalUrl = finalUrl || url;
      lastContentType = contentType;
      lastContentLength = contentLength;
      debugInfo.finalUrl = lastFinalUrl;
      debugInfo.attempts.push({
        ua: i + 1,
        url: attemptTarget.url,
        urlKind: attemptTarget.kind,
        status,
        finalUrl: lastFinalUrl,
        contentType,
        contentLength,
        bodyChars: body.length,
      });
      if (timedOutSeen) break;

      if (status >= 200 && status < 300 && isDocumentResponse(lastFinalUrl, contentType)) {
        documentSeen = true;
        warnings.push(`UA #${i + 1}: document response detected (${contentType || "by URL extension"})`);
        break;
      }

      if (looksSteamAgeGate(lastFinalUrl, body)) {
        steamAgeGateSeen = true;
        const steamController = new AbortController();
        const steamTimer = setTimeout(() => steamController.abort(), FETCH_PER_ATTEMPT_MS);
        const steamComposite = new AbortController();
        const onSteamAbort = () => steamComposite.abort();
        overallController.signal.addEventListener("abort", onSteamAbort);
        steamController.signal.addEventListener("abort", onSteamAbort);
        try {
          const submitted = await submitSteamAgeCheck(url, lastFinalUrl, body, userAgents[i], steamComposite.signal, cookieJar);
          if (submitted) {
            warnings.push(`UA #${i + 1}: Steam 성인 연령 확인 자동 제출 (${submitted.label})`);
            status = submitted.status;
            body = submitted.body;
            finalUrl = submitted.finalUrl || lastFinalUrl;
            lastStatus = status;
            lastBody = body;
            lastFinalUrl = finalUrl;
          }
        } catch (err) {
          warnings.push(`UA #${i + 1}: Steam 성인 연령 확인 실패: ${err && err.name === "AbortError" ? "timeout" : String(err).slice(0, 120)}`);
        } finally {
          clearTimeout(steamTimer);
          overallController.signal.removeEventListener("abort", onSteamAbort);
          steamController.signal.removeEventListener("abort", onSteamAbort);
        }
      }

      if (looksSteamAgeGate(lastFinalUrl, body)) {
        steamAgeGateSeen = true;
        continue;
      }

      if (overallController.signal.aborted) {
        timedOutSeen = true;
        break;
      }

      if (normalizedOpts.site_preset === "sage" && body) {
        const sageArticle = extractSageArticleData(lastFinalUrl, body, normalizedOpts.cleaning_mode, normalizedOpts);
        if (sageArticle) {
          if (status >= 400) warnings.push(`UA #${i + 1}: extracted SAGE article body despite HTTP ${status}`);
          recordDirectStage(true);
          return finish({
            ok: true,
            text: sageArticle.text,
            html: body,
            status,
            attempt: i + 1,
            warnings,
            source: "sage",
            meta: sageArticle.meta,
            finalUrl: lastFinalUrl,
            contentType,
            contentLength,
            structured: sageArticle.structured,
          });
        }
      }

      // A refusal by Cloudflare is an answer about automated access, not about
      // this User-Agent. Asking again under other names only adds load.
      if (normalizedOpts.site_preset === "dcinside" && isCloudflareInterstitial(status, body)) {
        blockedSeen = true;
        dcinsideRefused = true;
        break;
      }

      if (looksBlocked(status, body, lastFinalUrl)) {
        blockedSeen = true;
        const challengeController = new AbortController();
        const challengeTimer = setTimeout(() => challengeController.abort(), FETCH_PER_ATTEMPT_MS);
        const challengeComposite = new AbortController();
        const onChallengeAbort = () => challengeComposite.abort();
        overallController.signal.addEventListener("abort", onChallengeAbort);
        challengeController.signal.addEventListener("abort", onChallengeAbort);
        try {
          const submitted = await submitSimpleChallenge(lastFinalUrl, body, userAgents[i], challengeComposite.signal, cookieJar);
          if (submitted) {
            warnings.push(`UA #${i + 1}: 단순 확인 버튼 자동 제출 (${submitted.label})`);
            status = submitted.status;
            body = submitted.body;
            finalUrl = submitted.finalUrl || lastFinalUrl;
            lastStatus = status;
            lastBody = body;
            lastFinalUrl = finalUrl;
          }
        } catch (err) {
          warnings.push(`UA #${i + 1}: 단순 확인 버튼 제출 실패: ${err && err.name === "AbortError" ? "timeout" : String(err).slice(0, 120)}`);
        } finally {
          clearTimeout(challengeTimer);
          overallController.signal.removeEventListener("abort", onChallengeAbort);
          challengeController.signal.removeEventListener("abort", onChallengeAbort);
        }
      }

      if (overallController.signal.aborted) {
        timedOutSeen = true;
        break;
      }

      if (looksBlocked(status, body, lastFinalUrl)) {
        blockedSeen = true;
        continue;
      }

      if (looksSteamAgeGate(lastFinalUrl, body)) {
        steamAgeGateSeen = true;
        continue;
      }

      if (status >= 200 && status < 300 && body) {
        const dcconRegistry = normalizedOpts.site_preset === "dcinside" ? createDcconRegistry() : null;
        if (dcconRegistry) {
          const dcScope = findElementByClass(body, "write_div") || findElementByClass(body, "thum-txtin");
          if (dcScope) for (const ref of extractDcconRefs(dcScope, lastFinalUrl)) dcconRegistry.add(ref, { source: "body" });
        }
        const attemptOpts = dcconRegistry ? { ...normalizedOpts, dccon_registry: dcconRegistry } : normalizedOpts;
        const sitePage = extractSitePage(
          lastFinalUrl,
          body,
          normalizedOpts.site_preset,
          normalizedOpts.cleaning_mode,
          attemptOpts
        );
        // DCinside comments are XHR-loaded. Fetch them for any DCinside post,
        // independent of whether article-body extraction succeeded (image-only
        // posts often yield no article body but still have a comment thread).
        let dcComments = null;
        let dcCommentsFailed = false;
        if (normalizedOpts.site_preset === "dcinside" && normalizedOpts.include_comments) {
          try {
            // A desktop final URL names the gallery the post really lives in; a
            // mobile one names no gallery type, so the requested URL knows more.
            const finalIdNo = /^https:\/\/gall\.dcinside\.com\//i.test(lastFinalUrl) ? dcinsideIdNo(lastFinalUrl) : { id: "", no: "" };
            const commentUrl = finalIdNo.id && finalIdNo.no ? lastFinalUrl : url;
            dcComments = await fetchDcinsideComments(commentUrl, body, cookieJar, overallController.signal, attemptOpts);
            if (dcComments?.error) {
              dcCommentsFailed = true;
              warnings.push(`디시 댓글 로드 실패: ${dcComments.error}`);
            }
          } catch (err) {
            dcCommentsFailed = true;
            warnings.push(`디시 댓글 로드 실패: ${String(err).slice(0, 160)}`);
          }
        }
        const hasDcComments = (dcComments?.items?.length || 0) > 0;
        let text = sitePage?.text
          || htmlToText(body, normalizedOpts.cleaning_mode, { include_links: normalizedOpts.include_links, base_url: lastFinalUrl });
        if (hasDcComments) {
          const commentBlock = formatDcinsideComments(dcComments);
          if (commentBlock) text = `${text}\n\n${commentBlock}`;
        }
        if (sitePage || hasDcComments || hasMeaningfulHtmlContent(body, text)) {
          // Extract meta once here so the tool handler can reuse it.
          const meta = sitePage?.meta || extractMetadata(body);
          // Extractors that report no meta of their own (namu, dcinside) still
          // carry these fields in structured output; fill the gaps.
          for (const field of ["title", "author", "published"]) {
            if (!meta[field] && sitePage?.structured?.[field]) meta[field] = sitePage.structured[field];
          }
          let structured = sitePage?.structured
            || extractSiteStructuredData(lastFinalUrl, body, text, meta, normalizedOpts.site_preset);
          if (hasDcComments) {
            structured = { ...(structured || {}), comment_count: dcComments.total, comments: dcComments.items };
          }
          const dccons = dcconRegistry?.list() || [];
          if (dccons.length) structured = { ...(structured || {}), dccons };
          recordDirectStage(true);
          return finish({
            ok: true,
            noCache: dcCommentsFailed,
            text,
            html: body,
            status,
            attempt: i + 1,
            warnings,
            source: sitePage?.source || "direct",
            meta,
            finalUrl: lastFinalUrl,
            contentType,
            contentLength,
            structured,
            dccons,
            imageUrls: normalizedOpts.include_images ? selectContentImageUrls(body, lastFinalUrl, normalizedOpts) : undefined,
          });
        }
        // SPA shell — try next UA.
        continue;
      }
    }

    if (overallController.signal.aborted) timedOutSeen = true;
    recordDirectStage(false);

    if (normalizedOpts.site_preset === "sage") {
      const article = await trySagePmcMirror(url, normalizedOpts, overallController.signal, warnings, userAgents.length);
      if (article) return finish(article);
    }

    // Every UA is spent, or every response was a shell. Hand off to the
    // fallback ladder; it decides between document handling, the paid
    // Perplexity fallback, page metadata, and outright failure.
    return finish(await resolveExhaustedFetch({
      url,
      apiKey,
      opts: normalizedOpts,
      warnings,
      attemptTotal: userAgents.length,
      last: {
        status: lastStatus,
        body: lastBody,
        finalUrl: lastFinalUrl,
        contentType: lastContentType,
        contentLength: lastContentLength,
      },
      flags: {
        blocked: blockedSeen,
        steamAgeGate: steamAgeGateSeen,
        document: documentSeen,
        timedOut: timedOutSeen,
        dcinsideRefused,
      },
      deadline,
    }));
  } finally {
    clearTimeout(overallTimer);
  }
}

// Perplexity-mediated fetch: site:domain + slug keywords with high max_tokens_per_page.
// Used as the final fallback when direct fetch fails on Cloudflare-protected SPAs.
// Tries narrowest query first (slug only), then progressively broader.
// The Perplexity fallback searches for the page instead of fetching it, so the
// result is only usable if it is the SAME document. Without this check a URL
// whose slug carries no meaning — namu.wiki/thread/FunnySulkySpuriousGate —
// returns whatever ranks first on that domain, presented as the requested page.
function sameDocument(requestedUrl, candidateUrl) {
  if (!candidateUrl) return false;
  try {
    const a = new URL(requestedUrl);
    const b = new URL(candidateUrl);
    // Accept language variants of the same site (en.namu.wiki vs namu.wiki).
    const registrable = (host) => host.replace(/^www\./, "").split(".").slice(-2).join(".");
    if (registrable(a.hostname) !== registrable(b.hostname)) return false;

    const path = (u) => decodeURIComponent(u.pathname).replace(/\/+$/, "").toLowerCase();
    if (path(a) !== path(b)) return false;

    // When the identity lives in the query string, it has to survive too.
    for (const [key, value] of a.searchParams) {
      if (b.searchParams.get(key) !== value) return false;
    }
    return true;
  } catch {
    return false;
  }
}

// Opaque identifiers (thread tokens, hashes, UUIDs) carry no searchable meaning,
// so a keyword search built from them can only return an unrelated page. Skip
// the paid call rather than pay for a result that will be rejected anyway.
function isOpaqueSlug(slug) {
  const token = String(slug || "").trim();
  if (token.includes(" ") || token.length < 12) return false;
  return (
    /^(?:[A-Z][a-z]{2,}){3,}$/.test(token) ||        // FunnySulkySpuriousGate
    /^[0-9a-f]{16,}$/i.test(token) ||                 // hex digest
    /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(token) ||       // uuid
    (/^[A-Za-z0-9_-]{16,}$/.test(token) && /[a-z]/.test(token) && /[A-Z0-9]/.test(token))
  );
}

// ── Agent API fetch_url fallback ────────────────────────────────────
// Perplexity's Agent API can fetch a URL from its own infrastructure and hand
// back the extracted body. Unlike the search fallback below it retrieves THE
// requested page rather than searching for something like it, and it returns
// the full text instead of a snippet.
//
// Measured 2026-08-02 (legacy preset "fast" -> openai/gpt-5.4-mini):
//   blocked/robots-refused page  $0.0030   (no content)
//   SourceForge wiki, 2 KB body  $0.0025
//   Wikipedia article, 33 KB     $0.0073
// versus $0.005 for one Search API request. Cost is dominated by input tokens,
// so it scales with page size, not with a per-call premium.
const AGENT_ENDPOINT = "v1/agent";
// "fast" is no longer a documented preset. pro-search is the current official
// preset that includes fetch_url and a tool-use system prompt.
const AGENT_PRESET = "pro-search";
// Measured 11-15 s per call, but a Worker colo saw one run past 30 s. This is
// an extra step in front of our own fallback, not a replacement for it, so it
// gets a bounded slice of the budget and hands over on expiry rather than
// spending the time that the search fallback still needs.
const AGENT_FETCH_TIMEOUT_MS = 20_000;
// Exact historical pages can be much larger than current-page shells. Live
// Worker measurements exceeded 20 s even when fetching only en.namu.wiki, so
// give this narrow, revision-validated path enough time to finish.
const AGENT_HISTORICAL_FETCH_TIMEOUT_MS = 45_000;
const SEARCH_FALLBACK_TIMEOUT_MS = 20_000;
// The tool reports failure as a sentence inside the snippet, not as an error.
const AGENT_NO_CONTENT_RE = /^\s*\[fetch_url:\s*no content could be retrieved/i;

async function fetchViaAgentUrlTool(url, maxChars, apiKey, timeoutMs = AGENT_FETCH_TIMEOUT_MS) {
  const response = await makeApiRequest(AGENT_ENDPOINT, {
    preset: AGENT_PRESET,
    max_steps: 1,
    max_output_tokens: 32,
    instructions: "You must call fetch_url exactly once with every URL supplied by the user. Do not search or answer from memory.",
    // The body text is read straight off the tool result, so nothing is gained
    // by having the model repeat it back.
    input: `Fetch this exact URL with fetch_url: ${url}. Reply with OK.`,
    tools: [{ type: "fetch_url", max_urls: 1 }],
  }, apiKey, timeoutMs);
  const data = await response.json();

  const output = Array.isArray(data?.output) ? data.output : [];
  const entries = output
    .filter((item) => item?.type === "fetch_url_results")
    .flatMap((item) => Array.isArray(item.contents) ? item.contents : []);
  const entry = entries.find((candidate) => {
    const snippet = candidate?.snippet ? String(candidate.snippet) : "";
    return snippet && !AGENT_NO_CONTENT_RE.test(snippet) && candidate.url && sameDocument(url, candidate.url);
  });
  if (!entry) {
    // robots disallow, upstream block, or an empty page — say why if we can.
    const failureText = entries.map((candidate) => String(candidate?.snippet || "")).find((snippet) => AGENT_NO_CONTENT_RE.test(snippet)) || "";
    const outputTypes = [...new Set(output.map((item) => item?.type).filter(Boolean))].join(",");
    const emptyFetchResult = output.some((item) => item?.type === "fetch_url_results");
    const reason = failureText.match(/—\s*([a-z_]+)\./i)?.[1]
      || data?.error?.code
      || (entries.some((candidate) => candidate?.url)
        ? "redirected"
        : `${emptyFetchResult ? "no_fetch_content" : "tool_not_called"}${outputTypes ? ` (${outputTypes})` : ""}`);
    return { text: null, reason };
  }
  const snippet = String(entry.snippet);

  const parts = [
    entry.title ? `# ${cleanText(entry.title)}` : "",
    `URL (Perplexity fetch_url): ${entry.url || url}`,
    "",
    cleanText(snippet),
  ].filter(Boolean);
  return { text: parts.join("\n").slice(0, maxChars), reason: "", url: entry.url };
}

async function fetchViaPerplexity(url, maxChars, apiKey, deadline) {
  let host, segments;
  try {
    const u = new URL(url);
    host = u.hostname.replace(/^www\./, "");
    segments = u.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  } catch {
    return null;
  }

  const slugify = (s) =>
    s
      .replace(/\.(html?|aspx?|php|jsp)$/i, "")
      .replace(/[_\-+]/g, " ")
      .replace(/\b\d{4}-\d{2}-\d{2}\b/g, "")  // strip ISO dates
      .replace(/\b\d+\b/g, "")                // strip bare numbers
      .replace(/\s+/g, " ")
      .trim();

  // Build query candidates from narrowest (just deepest meaningful segment) to broadest.
  const candidates = [];
  for (let i = segments.length - 1; i >= 0; i--) {
    const slug = slugify(segments[i]);
    if (slug.length < 3) continue;
    // The deepest meaningful segment is what identifies the document. If that
    // is an opaque id, no broader segment can stand in for it — "thread" would
    // just search the route name — so the page is simply not searchable.
    if (candidates.length === 0 && isOpaqueSlug(slug)) return null;
    candidates.push(slug);
    if (candidates.length >= 2) break;  // try at most 2 narrowing levels
  }
  // Fallback to all path segments concatenated.
  if (candidates.length === 0) {
    candidates.push(segments.map(slugify).join(" ").slice(0, 120));
  }

  for (const keywords of candidates) {
    const query = keywords.slice(0, 200).trim();
    if (!query || isOpaqueSlug(query)) continue;
    const timeout = deadline
      ? Math.min(SEARCH_FALLBACK_TIMEOUT_MS, deadline.remaining() - 4_000)
      : SEARCH_FALLBACK_TIMEOUT_MS;
    if (timeout < 4_000) break;
    try {
      // Use official search_domain_filter (allowlist for the host) instead of `site:` query operator.
      // Ask for several results: the requested document is not always ranked first.
      const response = await makeApiRequest("search", {
        query,
        max_results: 5,
        max_tokens_per_page: 2048,
        search_domain_filter: [host],
      }, apiKey, timeout);
      const data = await response.json();
      const results = Array.isArray(data?.results) ? data.results : [];
      // Only the requested document will do. A near-miss on the same domain is
      // still the wrong page, and returning it would be worse than returning
      // nothing, because the caller has no way to tell.
      const r = results.find((item) => sameDocument(url, item?.url) && (item.snippet || item.title));
      if (r) {
        const parts = [
          r.title ? `# ${cleanText(r.title)}` : "",
          `URL (Perplexity-mediated): ${r.url || url}`,
          `Query used: ${query} (domain_filter: ${host})`,
          r.date ? `Date: ${r.date}` : "",
          "",
          r.snippet ? cleanText(r.snippet) : "",
        ].filter(Boolean);
        return parts.join("\n").slice(0, maxChars);
      }
    } catch (err) {
      if (err?.status === 429) break;
      // Try the next candidate for non-rate-limit failures.
    }
  }
  return null;
}

function paginateText(text, pageSize, requestedPage) {
  const totalChars = text.length;
  const totalPages = Math.max(1, Math.ceil(totalChars / pageSize));
  const page = Math.max(1, requestedPage || 1);
  const outOfRange = page > totalPages;
  const start = outOfRange ? totalChars : (page - 1) * pageSize;
  const end = outOfRange ? totalChars : Math.min(start + pageSize, totalChars);
  return {
    page,
    totalPages,
    totalChars,
    start,
    end,
    text: outOfRange ? "" : text.slice(start, end),
    hasNext: page < totalPages,
    outOfRange,
  };
}

// ── Perplexity /search ──────────────────────────────────────────────

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let sleep = defaultSleep;

function __setSleepForTests(fn) {
  sleep = typeof fn === "function" ? fn : defaultSleep;
}

async function makeApiRequest(endpoint, body, apiKey, timeoutMs = PERPLEXITY_TIMEOUT_MS) {
  const end = Date.now() + timeoutMs;
  let retries = 0;
  let last429Error = null;

  while (true) {
    const remaining = end - Date.now();
    if (remaining <= 0) {
      if (last429Error) throw last429Error;
      throw new Error(`Perplexity API timeout (${timeoutMs} ms).`);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remaining);
    let res;
    let responseText;
    try {
      res = await fetch(`https://api.perplexity.ai/${endpoint}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
          "User-Agent": `perplexity-mcp/${VERSION}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      responseText = await res.text();
    } catch (err) {
      if (err && err.name === "AbortError") {
        throw new Error(`Perplexity API timeout (${timeoutMs} ms).`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }

    if (res.ok) {
      return new Response(responseText, {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      });
    }

    const error = Object.assign(
      new Error(`Perplexity API error: ${res.status} ${res.statusText}\n${responseText}`),
      { status: res.status }
    );
    if (res.status !== 429 || retries >= 1) throw error;
    last429Error = error;

    const retryAfterHeader = res.headers.get("retry-after");
    const retryAfter = Number(retryAfterHeader);
    const backoff = retryAfterHeader !== null && Number.isFinite(retryAfter) && retryAfter >= 0
      ? retryAfter * 1_000
      : 1_000 * 2 ** retries + Math.floor(Math.random() * 400);
    retries++;
    await sleep(Math.min(4_000, backoff, Math.max(0, end - Date.now())));
    if (end - Date.now() < 2_000) throw last429Error;
  }
}

function applySearchProfile(opts) {
  const { opts: autoOpts, notes: autoNotes } = applyAutoSearchSourcePreset(opts);
  const profile = autoOpts.source_profile || "general";
  const preset = SEARCH_PROFILE_DEFAULTS[profile];
  if (!preset) return { opts: autoOpts, notes: autoNotes };

  const out = { ...autoOpts };
  const notes = [...autoNotes, preset.note];
  if (!out.search_domain_filter?.length && preset.search_domain_filter) out.search_domain_filter = preset.search_domain_filter;
  if (!out.search_language_filter?.length && preset.search_language_filter) out.search_language_filter = preset.search_language_filter;
  if (!out.country && preset.country) out.country = preset.country;
  if (autoOpts.search_domain_filter?.length) notes.push("profile did not override existing search_domain_filter");
  return { opts: out, notes };
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function newsAliasMatches(query, alias) {
  const rawAlias = String(alias || "").trim();
  if (!rawAlias) return false;
  const q = String(query || "");
  if (!q) return false;

  const asciiAlias = /^[a-z0-9][a-z0-9 .&'_-]*$/i.test(rawAlias);
  if (asciiAlias) {
    const escaped = escapeRegExp(rawAlias).replace(/\s+/g, "\\s+");
    return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, "i").test(q);
  }
  return q.toLowerCase().includes(rawAlias.toLowerCase());
}

function detectAutoNewsSourcePreset(query) {
  let best = null;
  let bestAliasLength = 0;
  for (const source of NEWS_SOURCES) {
    const alias = source.aliases.find((candidate) => newsAliasMatches(query, candidate));
    if (!alias || alias.length <= bestAliasLength) continue;
    best = source;
    bestAliasLength = alias.length;
  }
  if (best) {
    return {
      name: `news:${best.site}`,
      domains: best.domains,
      languages: best.languages,
      country: best.country,
      note: `auto source preset: ${best.site} news domain`,
    };
  }
  return null;
}

function detectAutoSearchSourcePreset(query) {
  const q = String(query || "");
  return AUTO_SEARCH_SOURCE_PRESETS.find((preset) => preset.terms.some((re) => re.test(q)))
    || detectAutoNewsSourcePreset(q)
    || null;
}

function applyAutoSearchSourcePreset(opts) {
  if (opts.auto_source_profile === false) return { opts, notes: ["auto source preset disabled"] };
  const preset = detectAutoSearchSourcePreset(opts.query);
  if (!preset) return { opts, notes: [] };

  const out = { ...opts, auto_source_preset: preset.name };
  const notes = [preset.note];
  const hasExplicitProfile = !!(opts.source_profile && opts.source_profile !== "general");

  if (hasExplicitProfile) {
    notes.push("auto source preset did not override user-supplied source_profile");
    return { opts: out, notes };
  }

  if (!out.search_domain_filter?.length && preset.domains?.length) {
    out.search_domain_filter = preset.domains;
  } else if (preset.domains?.length) {
    notes.push("auto source preset did not override user-supplied search_domain_filter");
  }

  if (!out.search_language_filter?.length && preset.languages?.length) {
    out.search_language_filter = preset.languages;
  } else if (preset.languages?.length) {
    notes.push("auto source preset did not override user-supplied search_language_filter");
  }

  if (!out.country && preset.country) {
    out.country = preset.country;
  } else if (preset.country) {
    notes.push("auto source preset did not override user-supplied country");
  }

  return { opts: out, notes };
}

function searchAppliedFilters(opts) {
  const appliedFilters = [];
  if (opts.auto_source_preset) appliedFilters.push(`auto_source=${opts.auto_source_preset}`);
  if (opts.source_profile && opts.source_profile !== "general") appliedFilters.push(`profile=${opts.source_profile}`);
  if (opts.search_recency_filter) appliedFilters.push(`recency=${opts.search_recency_filter}`);
  if (opts.search_after_date_filter) appliedFilters.push(`after=${opts.search_after_date_filter}`);
  if (opts.search_before_date_filter) appliedFilters.push(`before=${opts.search_before_date_filter}`);
  if (opts.last_updated_after_filter) appliedFilters.push(`updated_after=${opts.last_updated_after_filter}`);
  if (opts.last_updated_before_filter) appliedFilters.push(`updated_before=${opts.last_updated_before_filter}`);
  if (opts.search_language_filter?.length) appliedFilters.push(`lang=[${opts.search_language_filter.join(",")}]`);
  if (opts.search_domain_filter?.length) appliedFilters.push(`domains=[${opts.search_domain_filter.join(",")}]`);
  if (opts.country) appliedFilters.push(`country=${opts.country}`);
  return appliedFilters;
}

function searchResultKey(result) {
  try {
    const u = new URL(result.url);
    const path = u.pathname.replace(/\/$/, "");
    return `${u.hostname.replace(/^www\./, "")}${path}`.toLowerCase();
  } catch {
    return String(result.url || result.title || "").toLowerCase();
  }
}

function dedupeSearchResults(results) {
  const seen = new Set();
  const deduped = [];
  for (const result of results || []) {
    const key = searchResultKey(result);
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(result);
  }
  return { results: deduped, dropped: (results || []).length - deduped.length };
}

function scoreSearchResult(result, query) {
  const terms = String(query || "").toLowerCase().split(/\s+/).filter((term) => term.length >= 3).slice(0, 12);
  const haystack = `${result.title || ""} ${result.snippet || ""} ${result.url || ""}`.toLowerCase();
  let score = 0;
  for (const term of terms) if (haystack.includes(term)) score += 2;
  if (result.date) score += 1;
  if (result.last_updated) score += 1;
  if ((result.snippet || "").length > 120) score += 1;
  return score;
}

function suggestSearchAlternatives(opts) {
  const suggestions = [];
  const query = opts.query || "";
  if (!opts.search_domain_filter?.length) suggestions.push("Add search_domain_filter for the exact source family you want.");
  if (!opts.search_language_filter?.length && /[가-힣]/.test(query)) suggestions.push("Add search_language_filter: [\"ko\"] for Korean-only material.");
  if (!opts.search_recency_filter && !opts.search_after_date_filter && /\b(latest|recent|today|202[5-9]|최신|최근)\b/i.test(query)) {
    suggestions.push("Add search_recency_filter or explicit date filters for time-sensitive queries.");
  }
  if (opts.search_domain_filter?.some((domain) => !domain.startsWith("-"))) {
    suggestions.push("The index may hold nothing from the filtered domains. Retry with auto_source_profile=false and no search_domain_filter or source_profile to search other sites.");
  }
  if (query.length < 12) suggestions.push("Use more specific nouns, product names, model numbers, years, or exact communities.");
  return suggestions.slice(0, 4);
}

async function runSearch(opts, apiKey) {
  const { opts: profiledOpts, notes } = applySearchProfile(opts);
  const body = {
    query: profiledOpts.query,
    max_results: profiledOpts.max_results,
    max_tokens_per_page: profiledOpts.max_tokens_per_page,
    ...(profiledOpts.country && { country: profiledOpts.country }),
    ...(profiledOpts.search_recency_filter && { search_recency_filter: profiledOpts.search_recency_filter }),
    ...(profiledOpts.search_after_date_filter && { search_after_date_filter: profiledOpts.search_after_date_filter }),
    ...(profiledOpts.search_before_date_filter && { search_before_date_filter: profiledOpts.search_before_date_filter }),
    ...(profiledOpts.last_updated_after_filter && { last_updated_after_filter: profiledOpts.last_updated_after_filter }),
    ...(profiledOpts.last_updated_before_filter && { last_updated_before_filter: profiledOpts.last_updated_before_filter }),
    ...(profiledOpts.search_language_filter && profiledOpts.search_language_filter.length > 0 && { search_language_filter: profiledOpts.search_language_filter }),
    ...(profiledOpts.search_domain_filter && profiledOpts.search_domain_filter.length > 0 && { search_domain_filter: profiledOpts.search_domain_filter }),
  };
  const response = await makeApiRequest("search", body, apiKey);
  const data = await response.json();
  let results = Array.isArray(data.results) ? data.results : [];
  const rawCount = results.length;
  let dropped = 0;
  if (profiledOpts.dedupe !== false) {
    const deduped = dedupeSearchResults(results);
    results = deduped.results;
    dropped = deduped.dropped;
  }
  if (profiledOpts.rerank) {
    results = results
      .map((result, index) => ({ result, index, score: scoreSearchResult(result, profiledOpts.query) }))
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .map(({ result }) => result);
  }
  return {
    query: profiledOpts.query,
    opts: profiledOpts,
    results,
    rawCount,
    dropped,
    profileNotes: notes,
    suggestions: results.length ? [] : suggestSearchAlternatives(profiledOpts),
  };
}

function formatSearchResults(search, { debug = false } = {}) {
  if (!search.results.length) {
    const suggestions = search.suggestions.length ? `\nTry next:\n- ${search.suggestions.join("\n- ")}` : "";
    return `No search results found for query: "${search.query}".${suggestions}`;
  }

  const appliedFilters = searchAppliedFilters(search.opts);
  let out = `Found ${search.results.length} results (query: "${search.query}"`;
  if (appliedFilters.length) out += `, filters: ${appliedFilters.join(" ")}`;
  out += "):\n";
  if (search.profileNotes.length) out += `Profile: ${search.profileNotes.join("; ")}\n`;
  if (search.dropped) out += `Deduplication: dropped ${search.dropped} duplicate result(s).\n`;
  out += "\n";

  search.results.forEach((r, i) => {
    const title = cleanText(r.title || "(untitled)", "strict");
    const snippet = r.snippet ? cleanText(r.snippet, "balanced") : "";
    out += `[${i + 1}] **${title}**\n   URL: ${r.url}\n`;
    if (snippet) out += `   Snippet: ${snippet}\n`;
    if (r.date) out += `   Date: ${r.date}\n`;
    if (r.last_updated) out += `   Last updated: ${r.last_updated}\n`;
    out += `   Date signal: ${assessDateSignals({ result: r })}\n`;
    if (debug) out += `   Debug key: ${searchResultKey(r)}\n`;
    out += "\n";
  });
  out += "Next step: call perplexity_fetch on the most relevant [N] URL. When citing, keep both the [N] marker and the URL.";
  return out;
}

async function performSearch(opts, apiKey) {
  const search = await runSearch(opts, apiKey);
  return formatSearchResults(search, { debug: opts.debug });
}

function structuredSearchResult(result, index) {
  return compactObject({
    index,
    title: cleanText(result.title || "(untitled)", "strict"),
    url: result.url || "",
    snippet: result.snippet ? cleanText(result.snippet, "balanced") : undefined,
    date: result.date || undefined,
    last_updated: result.last_updated || undefined,
    date_signal: assessDateSignals({ result }),
  });
}

function buildSearchStructured(search, text) {
  return {
    text,
    query: search.query,
    result_count: search.results.length,
    raw_count: search.rawCount,
    dropped_duplicates: search.dropped,
    profile_notes: search.profileNotes,
    suggestions: search.suggestions,
    results: search.results.map((result, i) => structuredSearchResult(result, i + 1)),
  };
}

function formatDebugBlock(debugInfo) {
  if (!debugInfo) return "";
  return [
    "Debug:",
    `  cache: ${debugInfo.cache || "n/a"}`,
    `  final_url: ${debugInfo.finalUrl || "n/a"}`,
    `  cleaning_mode: ${debugInfo.cleaningMode || "balanced"}`,
    `  site_preset: ${debugInfo.sitePreset || "auto"}`,
    `  content_type: ${debugInfo.contentType || "n/a"}`,
    `  raw_chars: ${debugInfo.rawChars ?? "n/a"}`,
    `  cleaned_chars: ${debugInfo.cleanedChars ?? "n/a"}`,
    debugInfo.clientRedirects?.length ? `  client_redirects: ${debugInfo.clientRedirects.map((r) => `${r.kind}:${r.to}`).join(" | ")}` : null,
    debugInfo.attempts?.length ? `  attempts: ${debugInfo.attempts.map((a) => `#${a.ua}${a.urlKind ? ` ${a.urlKind}` : ""} ${a.status} ${a.contentType || "unknown"} ${a.bodyChars} chars`).join(" | ")}` : null,
    debugInfo.stages?.length ? `  stages: ${debugInfo.stages.map((s) => `${s.stage} ${s.ms}ms ${s.ok ? "ok" : `fail${s.note ? `(${s.note})` : ""}`}`).join(" | ")}` : null,
  ].filter(Boolean).join("\n");
}

function formatMetadataOnly(url, result, { debug = false } = {}) {
  const meta = metadataSummary(result.meta || {});
  const structured = result.structured ? `\nStructured data:\n${JSON.stringify(result.structured, null, 2)}` : "";
  const debugBlock = debug ? `\n\n${formatDebugBlock(result.debugInfo)}` : "";
  return [
    `URL: ${url}`,
    `HTTP: ${result.status || "n/a"}  source: ${result.source || "unknown"}`,
    `Date signal: ${assessDateSignals({ meta: result.meta || {} })}`,
    "",
    "Metadata:",
    JSON.stringify(meta, null, 2),
    structured,
    debugBlock,
  ].filter((part) => part !== "").join("\n");
}

function formatFetchResult(url, result, opts = {}) {
  if (opts.metadata_only) return formatMetadataOnly(url, result, opts);

  const cap = Math.min(opts.max_chars ?? FETCH_MAX_CHARS_DEFAULT, FETCH_MAX_CHARS_LIMIT);
  const requestedPage = opts.page ?? 1;
  const body = result.text || "";
  const pageInfo = paginateText(body, cap, requestedPage);
  const links = opts.include_links === false ? [] : extractLinksFromMarkdown(body, result.finalUrl || url);
  const range = pageInfo.totalChars === 0
    ? "0/0"
    : `${pageInfo.start + 1}-${pageInfo.end}/${pageInfo.totalChars}`;

  const meta = result.meta || {};
  const notes = (result.warnings || []).slice(-5).join(" | ");
  const printableStructured = result.structured && isDcinsideUrl(result.finalUrl || url)
    ? Object.fromEntries(Object.entries(result.structured).filter(([key]) => key !== "comments" && key !== "dccons"))
    : result.structured;
  const structured = printableStructured ? `Structured data:\n${JSON.stringify(printableStructured, null, 2)}\n` : "";
  const linksBlock = links.length
    ? [
        `Links found (${links.length}; first ${Math.min(12, links.length)} shown):`,
        ...links.slice(0, 12).map((link, index) => `${index + 1}. ${markdownLink(link.text, link.url)}`),
        links.length > 12 ? `... ${links.length - 12} more links in structuredContent.result.links` : "",
        "",
      ].filter((line) => line !== "").join("\n")
    : "";
  const debugBlock = opts.debug ? `\n${formatDebugBlock(result.debugInfo)}\n` : "";
  const attemptTotal = result.attempt_total || userAgentsForSitePreset(resolveSitePreset(url, opts.site_preset || "auto")).length;
  const header = [
    `URL: ${url}`,
    result.finalUrl && result.finalUrl !== url ? `Final URL: ${result.finalUrl}` : null,
    `HTTP: ${result.status || "n/a"}  attempt #${result.attempt}/${attemptTotal}  source: ${result.source || "unknown"}`,
    `Page: ${pageInfo.page}/${pageInfo.totalPages}  chars: ${range}  page_size: ${cap}`,
    meta.title ? `Title: ${meta.title}` : null,
    `Date signal: ${assessDateSignals({ meta })}`,
    notes ? `Notes: ${notes}` : null,
    result.partial ? "Note: partial extract" : null,
    pageInfo.outOfRange ? `Note: requested page=${pageInfo.page} is beyond the last page (${pageInfo.totalPages}).` : null,
    pageInfo.hasNext ? `Next: call this tool again with the same url/max_chars and page=${pageInfo.page + 1}.` : null,
    opts.include_links === false ? "Links: disabled by include_links=false." : links.length ? `Links: ${links.length} extracted; inline Markdown links are preserved.` : "Links: none detected.",
    "Citation rule: if you use this content, cite the URL above.",
  ].filter(Boolean).join("\n");

  return `${header}\n\n${structured}${linksBlock}${pageInfo.text || "(empty body)"}${debugBlock}`;
}

// Every stage sizes its own timeout from the fetch deadline, but nothing made
// the total binding: one await that ignores its abort signal kept a tool call
// open past the client's timeout in production (180 s, no answer at all). The
// watchdog answers on time whatever is still pending, and says how far the
// fetch had got.
const TOOL_WATCHDOG_MARGIN_MS = 2_000;

function watchdogResult(url, startedAt, attempts, stages) {
  const elapsed = Date.now() - startedAt;
  const lastStage = stages.at(-1)?.stage || (attempts.length ? "direct" : "start");
  return {
    ok: false,
    text: `[경고: ${Math.round(elapsed / 1000)}초 안에 응답이 끝나지 않아 중단했습니다(마지막 완료 단계: ${lastStage}). 잠시 뒤 같은 URL을 다시 요청하면 다른 경로로 성공할 수 있습니다.]`,
    status: attempts.at(-1)?.status || 0,
    attempt: attempts.length,
    attempt_total: attempts.length,
    warnings: [`도구 시간 예산 초과로 중단(${elapsed} ms, 마지막 완료 단계: ${lastStage})`],
    partial: true,
    source: "timeout",
    meta: {},
    finalUrl: url,
    debugInfo: { requestedUrl: url, finalUrl: url, cache: "miss", attempts, clientRedirects: [], stages: [...stages, { stage: "watchdog", ms: elapsed, ok: false }] },
  };
}

async function fetchAndFormat(url, apiKey, opts = {}) {
  const toolStart = opts.tool_started_at ?? Date.now();
  const attemptLog = [];
  const stageLog = [];
  const watchdogMs = Math.max(1_000, TOOL_DEADLINE_MS + TOOL_WATCHDOG_MARGIN_MS - (Date.now() - toolStart));
  let watchdogTimer;
  const watchdog = new Promise((resolve) => {
    watchdogTimer = setTimeout(() => resolve(watchdogResult(url, toolStart, attemptLog, stageLog)), watchdogMs);
  });
  let result;
  try {
    result = await Promise.race([
      fetchPageWithFallbacks(url, apiKey, { ...opts, attempt_log: attemptLog, stage_log: stageLog }),
      watchdog,
    ]);
  } finally {
    clearTimeout(watchdogTimer);
  }
  let text = formatFetchResult(url, result, opts);
  let imageContent = [];
  const imageBudget = Math.min(IMAGE_FETCH_BUDGET_MS, TOOL_DEADLINE_MS - (Date.now() - toolStart));
  const pageInfo = paginateText(result.text || "", Math.min(opts.max_chars ?? FETCH_MAX_CHARS_DEFAULT, FETCH_MAX_CHARS_LIMIT), opts.page ?? 1);
  const pageDcconIds = dcconIdsInText(pageInfo.text);
  const dcconById = new Map((result.dccons || []).map((item) => [item.id, item]));
  const selectedIds = [];
  if ((opts.page ?? 1) === 1) for (const item of result.dccons || []) if (item.source === "body") selectedIds.push(item.id);
  for (const id of pageDcconIds) if (!selectedIds.includes(id)) selectedIds.push(id);
  // Only the dccons this page shows are candidates; the rest of the post belongs to other pages.
  const pageDccons = selectedIds.map((id) => dcconById.get(id)).filter(Boolean);
  const dcconItems = opts.include_dccons
    ? pageDccons.filter((item) => item.url).slice(0, opts.max_dccons ?? DCCON_DEFAULT_MAX)
    : [];
  const items = [
    ...(opts.include_images ? (result.imageUrls || []).map((imageUrl) => ({ url: imageUrl, kind: "content" })) : []),
    ...dcconItems.map((item) => ({ url: item.url, kind: "dccon", dccon_id: item.id, title: item.title })),
  ];
  const attachedDcconIds = new Set();
  if (items.length && imageBudget < 2_000) {
    text += "\n\n[이미지 첨부 생략: 시간 예산 부족]";
  } else if (items.length) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), imageBudget);
    try {
      const loaded = await loadImages(items, {
        baseUrl: result.finalUrl || url, signal: controller.signal, animation: opts.animation,
        maxSheets: ANIMATION_MAX_SHEETS_PER_FETCH,
      });
      const successful = loaded.entries.filter((entry) => entry.block);
      for (const entry of successful) if (entry.item.dccon_id) attachedDcconIds.add(entry.item.dccon_id);
      imageContent = successful.flatMap((entry, index) => [{ type: "text", text: `Image ${index + 1}/${successful.length}: ${entry.caption}` }, entry.block]);
      if (successful.length) {
        result.images = successful.map((entry) => entry.info);
        const sources = successful.map((entry, index) => `- Image ${index + 1}: ${entry.caption.split("\n")[0]}: ${entry.item.url}`).join("\n");
        text += `\n\n[첨부 이미지 ${successful.length}개, 멀티모달 모델이 직접 확인 가능${loaded.notes.length ? `; 참고: ${loaded.notes.slice(0, 2).join(" | ")}` : ""}]\n${sources}`;
      } else if (loaded.notes.length) {
        text += `\n\n[이미지 첨부 실패: ${loaded.notes.slice(0, 3).join(" | ")}]`;
      }
    } finally {
      clearTimeout(timer);
    }
  }
  // The list points image-capable callers at perplexity_fetch_image; text-only callers already
  // see each dccon's title in the markers.
  const unattachedDccons = pageDccons.filter((item) => !attachedDcconIds.has(item.id));
  if (opts.include_dccons && unattachedDccons.length) {
    const visible = unattachedDccons.slice(0, 30);
    text += `\n\n[첨부하지 않은 디시콘 ${unattachedDccons.length}개, perplexity_fetch_image에 URL을 넘기면 받을 수 있음]\n${visible.map((item) => `- ${item.id}${item.title ? ` 「${item.title}」` : ""}: ${item.url || item.mp4_url || "(MP4만 있음)"}`).join("\n")}`;
    if (unattachedDccons.length > visible.length) text += `\n… 외 ${unattachedDccons.length - visible.length}개`;
  }
  return { result, text, imageContent };
}

function buildFetchStructured(url, result, text, opts = {}) {
  const body = result.text || "";
  const cap = Math.min(opts.max_chars ?? FETCH_MAX_CHARS_DEFAULT, FETCH_MAX_CHARS_LIMIT);
  const pageInfo = opts.metadata_only ? null : paginateText(body, cap, opts.page ?? 1);
  const links = opts.include_links === false ? [] : extractLinksFromMarkdown(body, result.finalUrl || url);
  const page = pageInfo ? {
    page: pageInfo.page,
    total_pages: pageInfo.totalPages,
    has_next: pageInfo.hasNext,
    start: pageInfo.start,
    end: pageInfo.end,
    total_chars: pageInfo.totalChars,
    page_size: cap,
  } : undefined;

  const structuredResult = {
      url,
      source: result.source || "unknown",
      text: opts.metadata_only ? "" : (pageInfo?.text || ""),
      metadata: metadataSummary(result.meta || {}),
      warnings: result.warnings || [],
  };
  if (result.finalUrl) structuredResult.final_url = result.finalUrl;
  if (result.status) structuredResult.status = result.status;
  if (result.meta?.title) structuredResult.title = result.meta.title;
  if (result.structured) structuredResult.structured_data = result.structured;
  if (links.length) structuredResult.links = links;
  if (Array.isArray(result.images) && result.images.length) structuredResult.images = result.images;
  if (page) structuredResult.page = page;
  if (typeof pageInfo?.hasNext === "boolean") structuredResult.has_next = pageInfo.hasNext;
  if (opts.debug && result.debugInfo) structuredResult.debug = result.debugInfo;

  return {
    text,
    result: structuredResult,
  };
}

// ── MCP server ──────────────────────────────────────────────────────

const SERVER_INSTRUCTIONS = [
  "This MCP provides search and fetch tools optimized for sources that ordinary web search often misses: forums, communities, game stores, comments, niche pages, and lightly gated public pages.",
  "Recommended workflow: use perplexity_search for ranked previews, then perplexity_fetch for one URL; use perplexity_fetch_image for an image or dccon URL; use perplexity_fetch_many to compare several known URLs; use perplexity_search_fetch when you explicitly want search plus automatic fetching in one call.",
  "Use explicit parameters for filters instead of burying filters in the query. Use search_domain_filter for domains, search_language_filter for language, search_recency_filter or date filters for time. Do not mix allowlist and denylist domain filters.",
  "auto_source_profile is enabled by default: queries that name Reddit, DCinside, NamuWiki, Steam, YouTube, GitHub, or a registered mainstream news outlet get matching search filters unless explicit source/search filters are supplied.",
  "source_profile can quickly focus a search: community, official, academic, reviews, korean_forums, news, or steam. Explicit user filters override profile defaults.",
  "For fetch, cleaning_mode controls page cleanup. balanced is default; strict removes more UI/navigation; raw-ish preserves more text. include_links is enabled by default and preserves page links as Markdown plus structured links; set include_links=false to suppress link URLs. DCinside post images and dccons are attached automatically, with animated GIFs converted to scene sheets by default; for other sites, set include_images=true whenever the user asks about images, screenshots, charts, or visual details. site_preset=auto detects known sites by URL, including registered news, MediaWiki, SAGE Journals, and SourceForge Allura wiki domains; site_preset=none disables site-specific handling. page/max_chars paginate long bodies. metadata_only is for source triage.",
  "Always cite URLs from tool output. Search result indexes [N] are stable within that result set and should be kept when discussing evidence.",
].join(" ");

const SEARCH_DESCRIPTION = [
  "Ranked web search previews using Perplexity /search.",
  "Best for community/forum reactions, unofficial tips, reviews, Steam/community material, Korean forums, and sources not well covered by ordinary WebSearch.",
  "Returns indexed [N] results with title, URL, snippet, date signals, optional profile notes, dedupe information, and next-step guidance.",
  "By default, auto_source_profile detects named source sites and registered news outlets in the query and applies matching domain/language filters. Set auto_source_profile=false or provide explicit filters for full control. Cost is one Perplexity search call.",
].join(" ");

const FETCH_DESCRIPTION = [
  "Fetch one URL, clean the page text, and return a paginated body with citation-ready metadata.",
  "The fetch path tries direct HTTP with UA rotation, simple same-origin form submission for button-only checks, Steam Store adult age gates, client-side meta/JS redirects, metadata fallback, document detection, optional Perplexity domain fallback, a free live NamuWiki mirror tried before the archive for blocked current NamuWiki documents (namu.moe; source: namu-mirror; the document's last-modified time is stated in the body header), a free Wayback Machine snapshot fallback for bot-blocked pages (source: wayback; the capture date is stated in the body header), and short Worker Cache reuse.",
  "Use metadata_only for triage; debug for redirects/status/content-type/cache diagnostics; cleaning_mode for strict/balanced/raw-ish text cleanup; include_links=false only when link URLs would add noise; site_preset for known sites such as steam/reddit/dcinside/namu/mediawiki/sage/sourceforge/youtube/github/news.",
  "Hacker News items and Stack Exchange questions are read through their official APIs (source: hn-algolia / stackexchange-api, or stackexchange-feed when the keyless API quota is spent); blocked Reddit posts come from the Arctic Shift archive (source: reddit-archive, scores and comments as of capture); YouTube watch pages include the video description.",
  "For DCinside posts the comment thread is XHR-loaded and would otherwise be missing; it is fetched via the comment API and appended under '## 댓글' by default (set include_comments=false to skip). Content images and dccons are attached automatically for DCinside (default max 2 content images and 6 dccons); animated GIFs become numbered scene sheets by default. Use perplexity_fetch_image for a listed dccon or image URL. Successful images are returned both as MCP image blocks and as source URL metadata.",
  "If the body exceeds max_chars, call again with the same URL and page+1.",
].join(" ");

const FETCH_MANY_DESCRIPTION = [
  "Fetch up to five known URLs in one call and return separate citation-ready sections.",
  "Use this when search already found several promising sources and you need quick comparison. Each URL uses the same fetch options.",
].join(" ");

const SEARCH_FETCH_DESCRIPTION = [
  "Search, dedupe, optionally profile/rerank, then fetch the top K results in one call.",
  "Use this when you want a compact evidence pack rather than manually calling search and fetch. Search uses auto_source_profile by default; fetched pages use site_preset=auto by result URL unless site_preset is forced or set to none. Cost is one Perplexity search plus any fallback fetch costs.",
  "For careful research, inspect the search preview and fetched sections; cite the original URLs.",
].join(" ");

// ── Tool input schemas (module-scope: built once, reused per request) ──

const DATE_REGEX = /^(0?[1-9]|1[0-2])\/(0?[1-9]|[12][0-9]|3[01])\/[0-9]{4}$/;
const LANG_CODE_REGEX = /^[a-z]{2}$/;

const SEARCH_INPUT_SHAPE = {
  query: z.string().describe("Search query. Use specific nouns, product names, model numbers, years, communities, and domain terms."),
  max_results: z.number().int().min(1).max(20).optional().describe("Number of results to return (1-20, default 10)."),
  max_tokens_per_page: z.number().int().min(256).max(2048).optional().describe("Per-result preview budget (256-2048, default 256). Use 256 for discovery, 2048 for richer snippets."),
  source_profile: z.enum(SOURCE_PROFILES).optional().describe("Optional preset that applies sensible language/domain filters unless you provide explicit filters. Values: general, community, official, academic, reviews, korean_forums, news, steam."),
  auto_source_profile: z.boolean().optional().describe("Detect named source sites in the query (Reddit, DCinside, NamuWiki, Steam, YouTube, GitHub) and apply matching search filters by default. Set false to keep the search unmodified; explicit source_profile/domain/language/country values are not overridden."),
  dedupe: z.boolean().optional().describe("Remove duplicate URLs/canonical-equivalent results before rendering (default true)."),
  rerank: z.boolean().optional().describe("Lightly rerank results by query-term coverage and date signals after dedupe (default false; Perplexity order is otherwise preserved)."),
  debug: z.boolean().optional().describe("Include additional diagnostic fields such as dedupe keys and applied profile notes."),
  country: z.string().length(2).optional().describe("ISO 3166-1 alpha-2 country code, e.g. KR, US, JP."),
  search_recency_filter: z.enum(["hour", "day", "week", "month", "year"]).optional()
    .describe("Relative time filter: hour/day/week/month/year. Mutually exclusive with explicit date filters."),
  search_after_date_filter: z.string().regex(DATE_REGEX).optional()
    .describe("Published after date in MM/DD/YYYY format."),
  search_before_date_filter: z.string().regex(DATE_REGEX).optional()
    .describe("Published before date in MM/DD/YYYY format."),
  last_updated_after_filter: z.string().regex(DATE_REGEX).optional()
    .describe("Last updated after date in MM/DD/YYYY format."),
  last_updated_before_filter: z.string().regex(DATE_REGEX).optional()
    .describe("Last updated before date in MM/DD/YYYY format."),
  search_language_filter: z.array(z.string().regex(LANG_CODE_REGEX)).max(10).optional()
    .describe("Language filter as ISO 639-1 lowercase codes, e.g. [\"ko\"], [\"en\",\"ja\"]. Max 10."),
  search_domain_filter: z.array(z.string()).max(20).optional()
    .describe("Domain filter. Allowlist: [\"nature.com\"]. Denylist: [\"-reddit.com\"]. Do not mix allow and deny. Use domains/TLDs only, no protocol/path."),
};

const FETCH_URL_SCHEMA = z.string()
  .max(FETCH_URL_MAX_LENGTH)
  .url()
  .refine(isSafeFetchUrl, "Only public HTTP(S) URLs without embedded credentials are allowed.");

const FETCH_INPUT_SHAPE = {
  url: FETCH_URL_SCHEMA.describe("Absolute public HTTP(S) URL to fetch."),
  max_chars: z.number().int().min(500).max(FETCH_MAX_CHARS_LIMIT).optional()
    .describe(`Body characters per page (default ${FETCH_MAX_CHARS_DEFAULT}, max ${FETCH_MAX_CHARS_LIMIT}). Headers and diagnostics do not count against this budget.`),
  page: z.number().int().min(1).max(1000).optional()
    .describe("Body page number (default 1). If hasNext is shown, call again with page+1."),
  cleaning_mode: z.enum(CLEANING_MODES).optional()
    .describe("Content cleaning strength. strict removes most UI/navigation; balanced is the default; raw-ish preserves more page text while still stripping scripts/styles."),
  site_preset: z.enum(SITE_PRESETS).optional()
    .describe("Optional site-specific handling. auto detects known sites by URL; none disables site-specific handling; steam handles age gates; reddit sets over18; news/mediawiki/sage extract article text from registered domains."),
  metadata_only: z.boolean().optional()
    .describe("Return metadata and structured data only, without the body page. Useful for fast source triage."),
  include_links: z.boolean().optional()
    .describe("Preserve links in fetched body text as Markdown and expose extracted links in structured output (default true). Set false to suppress link URLs."),
  include_comments: z.boolean().optional()
    .describe("For DCinside posts, fetch the full comment thread (replies included) via the comment API and append it under a '## 댓글' section, with comments also in structured output. Default true. Set false to skip comments."),
  include_images: z.boolean().optional()
    .describe("Fetch content images (UI chrome excluded; dccons are controlled by include_dccons) and return image blocks plus source URLs. Automatically enabled for DCinside posts; otherwise default false. Set true when the user asks about images, screenshots, charts, or other visual content; set false to force text-only output."),
  max_images: z.number().int().min(1).max(10).optional()
    .describe(`Maximum content images to attach when include_images is true (default ${IMAGE_DEFAULT_MAX}, max 10).`),
  include_dccons: z.boolean().optional()
    .describe("Attach body and comment dccons from DCinside posts as image blocks. Defaults to include_images and is automatically true for DCinside posts. Text markers such as [디시콘 D2: ...] use the same id as the attachment list. Animated dccons follow the animation setting."),
  max_dccons: z.number().int().min(1).max(DCCON_MAX).optional()
    .describe(`Maximum dccons to attach (default ${DCCON_DEFAULT_MAX}, max ${DCCON_MAX}).`),
  animation: z.enum(["frames", "original"]).optional()
    .describe("For animated GIFs, return a numbered scene-sheet PNG (frames, default, because models generally see only the first GIF frame) or the original GIF (original)."),
  debug: z.boolean().optional()
    .describe("Include redirect/cache/attempt/content-type diagnostics."),
  use_cache: z.boolean().optional()
    .describe("Use the Worker Cache API for full cleaned fetch results (default true). Set false for fresh fetch/debugging."),
  cache_ttl_seconds: z.number().int().min(30).max(3600).optional()
    .describe(`Cache TTL in seconds when use_cache is true (default ${CACHE_TTL_SECONDS_DEFAULT}).`),
};

const FETCH_MANY_INPUT_SHAPE = {
  urls: z.array(FETCH_URL_SCHEMA).min(1).max(FETCH_MANY_LIMIT).describe(`Public HTTP(S) URLs to fetch, max ${FETCH_MANY_LIMIT}.`),
  max_chars: z.number().int().min(500).max(12000).optional().describe("Body characters per URL (default 4000)."),
  page: z.number().int().min(1).max(1000).optional().describe("Body page number to return for every URL (default 1)."),
  cleaning_mode: z.enum(CLEANING_MODES).optional().describe("Content cleaning strength: strict, balanced, raw-ish."),
  site_preset: z.enum(SITE_PRESETS).optional().describe("Site preset to force for every URL. auto detects by URL; none disables site-specific handling."),
  metadata_only: z.boolean().optional().describe("Return metadata/structured data only for every URL."),
  include_links: z.boolean().optional().describe("Preserve links as Markdown and expose extracted links in structured output for every URL (default true)."),
  debug: z.boolean().optional().describe("Include diagnostics for every URL."),
  use_cache: z.boolean().optional().describe("Use Worker Cache API (default true)."),
};

const SEARCH_FETCH_INPUT_SHAPE = {
  ...SEARCH_INPUT_SHAPE,
  fetch_top_k: z.number().int().min(1).max(SEARCH_FETCH_TOP_K_LIMIT).optional().describe(`Fetch the top K deduped search results (1-${SEARCH_FETCH_TOP_K_LIMIT}, default 3).`),
  fetch_chars: z.number().int().min(500).max(12000).optional().describe("Body characters per fetched result (default 3500)."),
  cleaning_mode: z.enum(CLEANING_MODES).optional().describe("Content cleaning strength for fetched pages."),
  site_preset: z.enum(SITE_PRESETS).optional().describe("Site preset for fetched pages. auto detects by result URL; none disables site-specific handling."),
  metadata_only: z.boolean().optional().describe("Fetch metadata/structured data only instead of body pages."),
  include_links: z.boolean().optional().describe("Preserve fetched-page links as Markdown and expose extracted links in structured output (default true)."),
  use_cache: z.boolean().optional().describe("Use Worker Cache API for fetched pages (default true)."),
};

const SEARCH_RESULT_OUTPUT = z.object({
  index: z.number().int(),
  title: z.string(),
  url: z.string(),
  snippet: z.string().optional(),
  date: z.string().optional(),
  last_updated: z.string().optional(),
  date_signal: z.string(),
});

const FETCH_PAGE_OUTPUT = z.object({
  page: z.number().int(),
  total_pages: z.number().int(),
  has_next: z.boolean(),
  start: z.number().int(),
  end: z.number().int(),
  total_chars: z.number().int(),
  page_size: z.number().int(),
});

const LINK_OUTPUT = z.object({
  text: z.string(),
  url: z.string(),
});

const IMAGE_OUTPUT = z.object({
  url: z.string(),
  mime_type: z.string(),
  bytes: z.number().int(),
  kind: z.string().optional(),
  dccon_id: z.string().optional(),
  title: z.string().optional(),
  animated: z.boolean().optional(),
  source_mime_type: z.string().optional(),
  source_bytes: z.number().int().optional(),
  frame_count: z.number().int().optional(),
  duration_ms: z.number().optional(),
  frame_times_ms: z.array(z.number()).optional(),
  truncated: z.boolean().optional(),
  covered_ms: z.number().optional(),
});

const FETCH_OUTPUT = z.object({
  url: z.string(),
  final_url: z.string().optional(),
  status: z.number().int().optional(),
  source: z.string(),
  title: z.string().optional(),
  text: z.string(),
  metadata: z.object({}).passthrough(),
  structured_data: z.object({}).passthrough().optional(),
  links: z.array(LINK_OUTPUT).optional(),
  images: z.array(IMAGE_OUTPUT).optional(),
  page: FETCH_PAGE_OUTPUT.optional(),
  has_next: z.boolean().optional(),
  warnings: z.array(z.string()),
  debug: z.object({}).passthrough().optional(),
});

const SEARCH_OUTPUT_SHAPE = {
  text: z.string(),
  query: z.string(),
  result_count: z.number().int(),
  raw_count: z.number().int(),
  dropped_duplicates: z.number().int(),
  profile_notes: z.array(z.string()),
  suggestions: z.array(z.string()),
  results: z.array(SEARCH_RESULT_OUTPUT),
};

const FETCH_OUTPUT_SHAPE = {
  text: z.string(),
  result: FETCH_OUTPUT,
};

const FETCH_IMAGE_INPUT_SHAPE = {
  urls: z.array(FETCH_URL_SCHEMA).min(1).max(FETCH_IMAGE_MAX_URLS),
  animation: z.enum(["frames", "original"]).optional(),
  max_frames: z.number().int().min(2).max(16).optional(),
  referer: FETCH_URL_SCHEMA.optional(),
};

const FETCH_IMAGE_OUTPUT_SHAPE = {
  text: z.string(),
  images: z.array(IMAGE_OUTPUT),
  failed: z.array(z.object({ url: z.string(), reason: z.string() })),
};

const FETCH_MANY_OUTPUT_SHAPE = {
  text: z.string(),
  count: z.number().int(),
  items: z.array(FETCH_OUTPUT),
};

const SEARCH_FETCH_OUTPUT_SHAPE = {
  text: z.string(),
  search: z.object(SEARCH_OUTPUT_SHAPE),
  fetched_count: z.number().int(),
  fetched: z.array(FETCH_OUTPUT),
};

const SERVER_INFO = { name: "ai.perplexity/mcp-server", version: VERSION };
const SERVER_OPTIONS = { instructions: SERVER_INSTRUCTIONS };

function validateSearchArgs(args) {
  const dateFiltersSet = !!(args.search_after_date_filter || args.search_before_date_filter || args.last_updated_after_filter || args.last_updated_before_filter);
  if (args.search_recency_filter && dateFiltersSet) {
    return "search_recency_filter is mutually exclusive with explicit published/updated date filters. Use one style.";
  }

  const { opts } = applySearchProfile(args);
  if (opts.search_domain_filter && opts.search_domain_filter.length > 0) {
    const hasAllow = opts.search_domain_filter.some((d) => !d.startsWith("-"));
    const hasDeny = opts.search_domain_filter.some((d) => d.startsWith("-"));
    if (hasAllow && hasDeny) {
      return "search_domain_filter must be all allowlist entries or all denylist entries; do not mix values with and without '-'.";
    }
  }
  return "";
}

// Four tool schemas share the same fetch and search knobs. Normalising the
// defaults in one place each keeps them from drifting apart — previously the
// same three `?? "balanced"` / `?? "auto"` / `!== false` lines were copied into
// every handler.
function normalizeFetchOpts(args, overrides = {}) {
  const sitePreset = args.site_preset ?? "auto";
  const dcPost = dcinsideIdNo(args.url);
  const autoImages = !args.metadata_only
    && resolveSitePreset(args.url, sitePreset) === "dcinside"
    && !!dcPost.id
    && !!dcPost.no;
  return {
    ...args,
    cleaning_mode: args.cleaning_mode ?? "balanced",
    site_preset: sitePreset,
    include_links: args.include_links !== false,
    include_images: args.include_images ?? autoImages,
    include_dccons: args.include_dccons ?? (args.include_images ?? autoImages),
    max_images: args.max_images ?? IMAGE_DEFAULT_MAX,
    max_dccons: args.max_dccons ?? DCCON_DEFAULT_MAX,
    animation: args.animation ?? "frames",
    ...overrides,
  };
}

function normalizeSearchOpts(args, overrides = {}) {
  return {
    ...args,
    max_results: args.max_results ?? 10,
    max_tokens_per_page: args.max_tokens_per_page ?? 256,
    source_profile: args.source_profile ?? "general",
    ...overrides,
  };
}

function toolError(message) {
  /** @type {Array<import("@modelcontextprotocol/sdk/types.js").ContentBlock>} */
  const content = [{ type: "text", text: `Error: ${message}` }];
  return { content, isError: true };
}

function createServer(apiKey) {
  const server = new McpServer(SERVER_INFO, SERVER_OPTIONS);

  server.registerTool(
    "perplexity_search",
    {
      description: SEARCH_DESCRIPTION,
      inputSchema: SEARCH_INPUT_SHAPE,
      outputSchema: SEARCH_OUTPUT_SHAPE,
    },
    async (args) => {
      const opts = normalizeSearchOpts(args);
      const validationError = validateSearchArgs(opts);
      if (validationError) return toolError(validationError);

      const search = await runSearch(opts, apiKey);
      const text = formatSearchResults(search, { debug: opts.debug });
      const structuredContent = buildSearchStructured(search, text);
      return { content: [{ type: "text", text }], structuredContent };
    }
  );

  server.registerTool(
    "perplexity_fetch",
    {
      description: FETCH_DESCRIPTION,
      inputSchema: FETCH_INPUT_SHAPE,
      outputSchema: FETCH_OUTPUT_SHAPE,
    },
    async (args) => {
      const opts = normalizeFetchOpts(args, { tool_started_at: Date.now() });
      const { result, text, imageContent } = await fetchAndFormat(args.url, apiKey, opts);
      const structuredContent = buildFetchStructured(args.url, result, text, opts);
      // Text first, then any image blocks collected for multimodal clients.
      /** @type {Array<import("@modelcontextprotocol/sdk/types.js").ContentBlock>} */
      const content = [{ type: "text", text }];
      if (Array.isArray(imageContent) && imageContent.length) content.push(...imageContent);
      return { content, structuredContent };
    }
  );

  server.registerTool(
    "perplexity_fetch_image",
    {
      description: "Fetch image URLs, including dccon URLs listed by perplexity_fetch, DCinside viewimage URLs, and ordinary GIF, PNG, JPEG, or WebP URLs, and return MCP image blocks. Animated GIFs become numbered scene-sheet PNGs by default because models generally see only the first GIF frame; set animation=original for the original GIF. DCinside Referer is automatic. MP4 and HTML responses are reported as failures.",
      inputSchema: FETCH_IMAGE_INPUT_SHAPE,
      outputSchema: FETCH_IMAGE_OUTPUT_SHAPE,
    },
    async (args) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), IMAGE_FETCH_BUDGET_MS);
      let loaded;
      try {
        loaded = await loadImages(args.urls.map((url) => ({ url, kind: "url" })), {
          baseUrl: args.referer || args.urls[0], referer: args.referer, signal: controller.signal,
          animation: args.animation ?? "frames", maxFrames: args.max_frames ?? ANIMATION_DEFAULT_FRAMES,
          pixelBudget: ANIMATION_PIXEL_BUDGET,
        });
      } finally {
        clearTimeout(timer);
      }
      const successful = loaded.entries.filter((entry) => entry.block);
      const failed = loaded.entries.filter((entry) => !entry.block).map((entry) => ({ url: entry.item.url, reason: entry.note || "이미지 로드 실패" }));
      const summary = [`이미지 ${successful.length}/${args.urls.length}개`, ...failed.map((item) => `- 실패: ${item.url} (${item.reason})`)].join("\n");
      /** @type {Array<import("@modelcontextprotocol/sdk/types.js").ContentBlock>} */
      const content = [{ type: "text", text: summary }];
      for (let i = 0; i < successful.length; i++) content.push({ type: "text", text: `Image ${i + 1}/${successful.length}: ${successful[i].caption}` }, successful[i].block);
      return { content, structuredContent: { text: summary, images: successful.map((entry) => entry.info), failed } };
    }
  );

  server.registerTool(
    "perplexity_fetch_many",
    {
      description: FETCH_MANY_DESCRIPTION,
      inputSchema: FETCH_MANY_INPUT_SHAPE,
      outputSchema: FETCH_MANY_OUTPUT_SHAPE,
    },
    async (args) => {
      const toolStart = Date.now();
      const remoteLimiter = createLimiter(2);
      const entries = await Promise.all(args.urls.map(async (url, i) => {
        try {
          const opts = normalizeFetchOpts({ ...args, url, include_images: false, include_dccons: false }, {
            max_chars: args.max_chars ?? 4000,
            tool_started_at: toolStart,
            remote_limiter: remoteLimiter,
          });
          const { result, text } = await fetchAndFormat(url, apiKey, opts);
          return {
            part: `## [${i + 1}] ${url}\n\n${text}`,
            item: buildFetchStructured(url, result, text, opts).result,
          };
        } catch (err) {
          const errorText = `Error: ${String(err).slice(0, 500)}`;
          return {
            part: `## [${i + 1}] ${url}\n\n${errorText}`,
            item: {
              url,
              source: "error",
              text: errorText,
              metadata: {},
              warnings: [errorText],
            },
          };
        }
      }));
      const parts = entries.map((entry) => entry.part);
      const items = entries.map((entry) => entry.item);
      const text = parts.join("\n\n---\n\n");
      const structuredContent = { text, count: items.length, items };
      return { content: [{ type: "text", text }], structuredContent };
    }
  );

  server.registerTool(
    "perplexity_search_fetch",
    {
      description: SEARCH_FETCH_DESCRIPTION,
      inputSchema: SEARCH_FETCH_INPUT_SHAPE,
      outputSchema: SEARCH_FETCH_OUTPUT_SHAPE,
    },
    async (args) => {
      const toolStart = Date.now();
      const opts = normalizeSearchOpts(args, {
        max_results: args.max_results ?? Math.max(8, args.fetch_top_k ?? 3),
      });
      const validationError = validateSearchArgs(opts);
      if (validationError) return toolError(validationError);

      const search = await runSearch(opts, apiKey);
      const remoteLimiter = createLimiter(2);
      const topK = Math.min(args.fetch_top_k ?? 3, SEARCH_FETCH_TOP_K_LIMIT, search.results.length);
      const chunks = [
        "# Search preview",
        formatSearchResults(search, { debug: args.debug }),
        "",
        `# Fetched top ${topK}`,
      ];
      const fetchDeadline = Math.max(
        15_000,
        TOOL_DEADLINE_MS - (Date.now() - toolStart) - 5_000
      );
      const fetchedEntries = await Promise.all(search.results.slice(0, topK).map(async (result, i) => {
        try {
          // Explicit allowlist, not a spread: search arguments such as query
          // and fetch_top_k must not leak into the fetch options.
          const fetchOpts = normalizeFetchOpts({
            url: result.url,
            // Only text reaches this tool's output, so DCinside's automatic
            // image attachment would be fetched and thrown away.
            include_images: false,
            include_dccons: false,
            max_chars: args.fetch_chars ?? 3500,
            page: 1,
            cleaning_mode: args.cleaning_mode,
            site_preset: args.site_preset,
            metadata_only: args.metadata_only,
            include_links: args.include_links,
            debug: args.debug,
            use_cache: args.use_cache,
          }, { deadline_ms: fetchDeadline, tool_started_at: toolStart, remote_limiter: remoteLimiter });
          const fetched = await fetchAndFormat(result.url, apiKey, fetchOpts);
          return {
            chunk: `\n## [${i + 1}] ${cleanText(result.title || result.url, "strict")}\nSearch URL: ${result.url}\n${fetched.text}`,
            item: buildFetchStructured(result.url, fetched.result, fetched.text, fetchOpts).result,
          };
        } catch (err) {
          const errorText = `Error: ${String(err).slice(0, 500)}`;
          return {
            chunk: `\n## [${i + 1}] ${result.url}\n${errorText}`,
            item: {
              url: result.url || "",
              source: "error",
              text: errorText,
              metadata: {},
              warnings: [errorText],
            },
          };
        }
      }));
      chunks.push(...fetchedEntries.map((entry) => entry.chunk));
      const fetchedItems = fetchedEntries.map((entry) => entry.item);
      const text = chunks.join("\n");
      const searchText = formatSearchResults(search, { debug: args.debug });
      const structuredContent = {
        text,
        search: buildSearchStructured(search, searchText),
        fetched_count: fetchedItems.length,
        fetched: fetchedItems,
      };
      return { content: [{ type: "text", text }], structuredContent };
    }
  );

  return server;
}

// ── Test surface ─────────────────────────────────────────────
// Named exports consumed by test/. src/worker.js is the deploy entry and
// esbuild tree-shakes whatever it does not reach.

export {
  // Worker composition
  createServer,
  VERSION,
  // Text + HTML cleaning
  cleanText,
  cleanMarkdownText,
  normalizeCleaningMode,
  htmlToText,
  stripHtmlTagsQuoteAware,
  htmlLinksToMarkdown,
  extractLinksFromMarkdown,
  readableUrl,
  extractMetadata,
  decodeEntities,
  paginateText,
  isSafeFetchUrl,
  readTextResponse,
  readBinaryResponse,
  fetchWithSafeRedirects,
  FETCH_RESPONSE_MAX_BYTES,
  // Site routing
  resolveSitePreset,
  isDcinsideUrl,
  isRedditUrl,
  isNamuWikiUrl,
  namuReadableDocumentUrl,
  namuMirrorUrl,
  namuRemoteDocumentUrls,
  isMediaWikiUrl,
  isSageUrl,
  isNewsUrl,
  isSourceForgeUrl,
  isDocumentUrl,
  findNewsSourceByHost,
  buildDcinsideMobileUrl,
  buildRedditJsonUrl,
  buildSageFullTextUrl,
  buildSourceForgeRestUrl,
  // Site extractors
  extractDcinsideArticleData,
  extractRedditPostData,
  isHackerNewsUrl,
  extractHackerNewsItemData,
  extractHackerNewsFrontPageData,
  stackExchangeQuestionTarget,
  extractStackExchangeQuestionData,
  trySiteApiFirst,
  stackExchangeFeedToApiShape,
  redditPostIdFromUrl,
  buildRedditArchiveListing,
  fetchRedditArchive,
  tryRedditArchive,
  extractYouTubeVideoData,
  extractBalancedJson,
  extractNamuWikiData,
  extractNamuMirrorData,
  cleanNamuWikiText,
  extractMediaWikiArticleData,
  cleanMediaWikiText,
  extractSageArticleData,
  cleanSageArticleText,
  extractPmcArticleData,
  cleanPmcArticleText,
  extractSourceForgeAlluraData,
  extractNewsArticleData,
  cleanNewsText,
  stripNewsBoilerplateHtml,
  dedupeNewsBodyAgainstTitle,
  extractSteamStoreData,
  extractSiteStructuredData,
  extractSitePage,
  SITE_EXTRACTORS,
  // DCinside comments
  extractDcinsideEsno,
  extractDcconRefs,
  createDcconRegistry,
  dcconIdsInText,
  dcinsideCommentMemoToText,
  formatDcinsideComments,
  dcinsideIdNo,
  dcinsideGallType,
  // Request shaping
  fetchHeaders,
  browserRequestHeaders,
  chromeSecChUa,
  CHROME_MAJOR,

  // Anti-bot and redirects
  extractClientRedirect,
  looksBlocked,
  looksSteamAgeGate,
  createDeadline,
  createLimiter,
  TOOL_DEADLINE_MS,
  degradationCause,
  buildSimpleChallengeSubmission,
  buildSteamAgeSubmission,
  hasMeaningfulHtmlContent,
  // Images
  selectContentImageUrls,
  sniffImageMime,
  arrayBufferToBase64,
  loadImages,
  // Search shaping
  dedupeSearchResults,
  scoreSearchResult,
  suggestSearchAlternatives,
  applySearchProfile,
  applyAutoSearchSourcePreset,
  detectAutoSearchSourcePreset,
  detectAutoNewsSourcePreset,
  searchAppliedFilters,
  formatSearchResults,
  buildSearchStructured,
  validateSearchArgs,
  // Network paths (tests drive these through a stubbed globalThis.fetch)
  fetchPageWithFallbacks,
  fetchAndFormat,
  fetchDcinsideComments,
  fetchSourceForgeAllura,
  fetchSageViaPmc,
  fetchViaPerplexity,
  fetchViaAgentUrlTool,
  fetchRemoteBody,
  tryWaybackSnapshot,
  waybackOriginalUrl,
  sameDocument,
  isOpaqueSlug,
  isCloudflareInterstitial,
  runSearch,
  performSearch,
  makeApiRequest,
  __setSleepForTests,

  // Fetch shaping
  formatFetchResult,
  formatMetadataOnly,
  buildFetchStructured,
  fetchCacheKey,
};
