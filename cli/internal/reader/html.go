package reader

import (
	"regexp"
	"slices"
	"strconv"
	"strings"

	"golang.org/x/net/html"
)

type node = html.Node

func parse(s string) *node {
	n, e := html.Parse(strings.NewReader(s))
	if e != nil {
		return &node{Type: html.DocumentNode}
	}
	return n
}

func attr(n *node, key string) string {
	if n != nil {
		for _, a := range n.Attr {
			if a.Key == key {
				return a.Val
			}
		}
	}
	return ""
}

func has(n *node, key string) bool {
	return slices.ContainsFunc(n.Attr, func(a html.Attribute) bool { return a.Key == key })
}

func class(n *node, c string) bool { return slices.Contains(strings.Fields(attr(n, "class")), c) }
func find(root *node, selectors ...string) *node {
	if root == nil {
		return nil
	}
	for _, sel := range selectors {
		for n := range root.Descendants() {
			if n.Type != html.ElementNode {
				continue
			}
			if sel == n.Data || sel[0] == '#' && attr(n, "id") == sel[1:] || sel[0] == '.' && class(n, sel[1:]) {
				return n
			}
		}
	}
	return nil
}

func text(n *node) string {
	if n == nil {
		return ""
	}
	var b strings.Builder
	for c := range n.Descendants() {
		if c.Type == html.TextNode && (c.Parent == n || c.Parent.Data != "script" && c.Parent.Data != "style") {
			b.WriteString(c.Data)
		}
	}
	return b.String()
}

func get(n *node, s ...string) string { return field(text(find(n, s...))) }
func attrs(n *node) string            { return attr(n, "id") + " " + attr(n, "class") + " " + attr(n, "role") }

var noise = regexp.MustCompile(`(?i)(?:^|[\s_-])(?:ads?|adverts?|advertisement|adslot|adunit|doubleclick|sponsored|banner|gnb|lnb|nav|navigation|navbar|breadcrumb|toolbar|sidebar|share|sns|social|recommend(?:ed)?|related|newsletter|subscribe|popular|ranking|cookie|popup|modal|promotion|outbrain|taboola|comment_dory|zzbang_div|art_util|reporter_area|skip-link|pagination|mw-editsection|mw-navigation|mw-jump-link|toc|catlinks|printfooter|navbox|noprint|thumbcaption|wiki-notice|wiki-category|last-modified|vector-page-tools|header-menu|site-footer|site-header)(?:$|[\s_-])`)
var sageNoise = regexp.MustCompile(`(?i)(?:^|[\s_-])(?:access|alert|article-tools|author-information|download|issue-item|metrics|permissions|rights|table-of-contents)(?:$|[\s_-])`)
var commentsRE = regexp.MustCompile(`(?i)(?:^|[\s_-])(?:comments?|replies|reply)(?:$|[\s_-])`)
var ui = regexp.MustCompile(`(?i)^(?:accept all|log in|subscribe|sign in|read more|show more|공유하기|로그인|더보기|로딩 중\.+|loading\.+|skip to (?:main )?content|jump to content|we use cookies\b.*|이 저작물은 CC BY.*|저작권자.*무단.*|최근 변경|최근 토론|특수 기능)$`)
var imageNoise = regexp.MustCompile(`(?i)(?:^|[/._-])(?:avatar|logo|icon|sprite|smiley|spacer|blank|pixel|tracking|profile|loading|badge|emoji|ads?)(?:[/._-]|$)`)
var blocks = regexp.MustCompile(`^(?:article|section|div|p|h[1-6]|ul|ol|li|table|tr|blockquote|main|hr|br|figure|figcaption|dl|dt|dd|details|summary|pre|address|header)$`)

func (d *document) skip(n *node) bool {
	switch n.Data {
	case "head", "script", "style", "template", "nav", "aside", "footer", "noscript", "iframe", "svg", "canvas", "button", "select", "input", "textarea":
		return true
	case "header":
		return n.Parent == nil || n.Parent.Data != "article" && n.Parent.Data != "main"
	case "form", "label":
		return d.Mode != "raw-ish"
	case "dialog", "menu":
		return d.Mode == "strict"
	}
	a := attrs(n)
	if has(n, "hidden") || attr(n, "aria-hidden") == "true" || strings.Contains(strings.ToLower(strings.ReplaceAll(attr(n, "style"), " ", "")), "display:none") || noise.MatchString(a) {
		return true
	}
	if d.kind == "mirror" && (class(n, "category") || class(n, "license")) {
		return true
	}
	if d.kind == "sage" && sageNoise.MatchString(a) {
		return true
	}
	return (d.NoComments || d.kind == "news" || d.kind == "dcinside") && commentsRE.MatchString(a)
}

func srcset(s string) string {
	var best string
	var score float64
	for _, v := range strings.Split(s, ",") {
		a := strings.Fields(v)
		if len(a) == 0 {
			continue
		}
		w := 1.
		if len(a) > 1 {
			w, _ = strconv.ParseFloat(strings.TrimRight(a[1], "wx"), 64)
		}
		if w >= score {
			score = w
			best = a[0]
		}
	}
	return best
}

func (d *document) media(n *node) string {
	a := func(k string) string { return attr(n, k) }
	title := first(a("title"), a("alt"), a("conalt"))
	video := n.Data == "video"
	dc := class(n, "written_dccon") || strings.Contains(a("src")+a("data-gif")+a("data-original")+a("data-src"), "dccon.php")
	candidates := []string{a("data-gif"), a("data-original"), a("data-src"), a("data-lazy-src"), a("data-url"), srcset(a("data-srcset")), srcset(a("srcset")), a("src"), a("poster")}
	if video {
		candidates = append(candidates, attr(find(n, "source"), "src"))
	}
	for _, raw := range candidates {
		if raw == "" || strings.HasPrefix(raw, "data:") || strings.Contains(raw, "nstatic.dcinside.com") || !dc && imageNoise.MatchString(raw) {
			continue
		}
		if video && strings.HasSuffix(strings.ToLower(strings.Split(raw, "?")[0]), ".mp4") {
			continue
		}
		if d.resolve(raw) != nil {
			return d.image(raw, title, dc, video || a("data-gif") != "")
		}
	}
	return ""
}

var namuNoise = regexp.MustCompile(`^(?:최근 변경 최근 토론 특수 기능|토론 역사|편집|토론|분류|닫기|IP 우회 수단.*|\(VPN이나 iCloud.*|잘못된 IDC 대역 차단.*|나무위키는 백과사전이 아니며.*|이 저작물은.*|\d+\s+\.\s+.*\d+\s+\.\s+.*)$`)
var newsNoise = regexp.MustCompile(`(?i)^(?:share|save|print|email|copy link|copied|listen|follow|sign up|login|menu|search|comments?|more|close|advertisement|advertising|sponsored|promotion|promoted|ads?|related articles?|recommended|most read|popular|latest news|top stories|기사를 읽어드립니다|카카오톡|페이스북|트위터|URL 복사|주소 복사|링크 복사|공유|기사공유|보내기|닫기|인쇄|프린트|글자 ?크기|전체메뉴|회원가입|댓글|댓글쓰기|광고|광고문의|관련기사|추천기사|인기기사|많이 본 뉴스|최신뉴스|주요뉴스|포토뉴스|영상뉴스|오늘의 뉴스|이 시각 추천뉴스|본문 바로가기|(?:입력|수정|업데이트)\s+\d{4}[-.]\d{1,2}[-.]\d{1,2}.*|[\p{L}\s,·.]{1,55}기자|.{0,160}(?:무단 ?전재|재배포 금지|all rights reserved).{0,60})$`)
var tableAttrs = regexp.MustCompile(`(?i)<(?:table\w+|colbgcolor|bgcolor|rowbgcolor|nopad|-\d+)(?:=[^>]*)?>|\{\{\{(?:#[\w,#]+|[+-]\d+)\s+`)
var wikiLink = regexp.MustCompile(`\[\[(?:[^\]\n|]+\|)?([^\]\n]+)\]\]`)
var directive = regexp.MustCompile(`\{\{\{#!wiki[^\n]*\n`)

// Headings and list items keep their Markdown marks so that the saved text
// still shows how the page was organised. Items that wrap other blocks do not:
// the mark would end up alone on its line.
var marks = map[string]string{"h1": "# ", "h2": "## ", "h3": "### ", "h4": "#### ", "h5": "##### ", "h6": "###### ", "li": "- "}

func (d *document) render(root *node) string {
	if root == nil {
		return ""
	}
	var b strings.Builder
	var visit func(*node)
	visit = func(n *node) {
		if n.Type == html.TextNode {
			s := n.Data
			if d.kind == "mirror" {
				s = directive.ReplaceAllString(s, "")
				s = tableAttrs.ReplaceAllString(s, "")
				s = wikiLink.ReplaceAllString(s, "$1")
				s = strings.NewReplacer("}}}", "", "'''", "", "''", "").Replace(s)
			}
			b.WriteString(s)
			return
		}
		if n.Type != html.ElementNode && n.Type != html.DocumentNode || n != root && d.skip(n) {
			return
		}
		switch n.Data {
		case "img", "video":
			if m := d.media(n); m != "" {
				b.WriteString(" " + m + " ")
			}
			return
		case "pre":
			s := text(n)
			if d.kind == "mirror" {
				if strings.HasPrefix(s, "#!") {
					if strings.Contains(s, "{{{#!if") || strings.Contains(s, "\n##") {
						return
					}
					kind, body, _ := strings.Cut(s, "\n")
					switch strings.Fields(kind)[0] {
					case "#!wiki", "#!folding", "#!html":
						b.WriteString("\n" + tableAttrs.ReplaceAllString(body, "") + "\n")
						return
					case "#!syntax":
						s = body
					default:
						return
					}
				}
			}
			b.WriteString("\n```\n" + strings.Trim(s, "\n") + "\n```\n")
			return
		case "a":
			if find(n, "img", "video") != nil {
				d.link("", attr(n, "href"))
			} else {
				if label := field(text(n)); label != "" || attr(n, "href") != "" {
					b.WriteString(d.link(label, attr(n, "href")))
				}
				return
			}
		case "td", "th":
			for p := n.PrevSibling; p != nil; p = p.PrevSibling {
				if p.Data == "td" || p.Data == "th" {
					b.WriteString(" | ")
					break
				}
			}
		}
		block := blocks.MatchString(n.Data)
		if block {
			b.WriteByte('\n')
		}
		if mark := marks[n.Data]; mark != "" && field(text(n)) != "" && find(n, "h1", "h2", "h3", "h4", "h5", "h6", "p", "div", "ul", "ol") == nil {
			b.WriteString(mark)
		}
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			visit(c)
		}
		if block {
			b.WriteByte('\n')
		}
	}
	visit(root)
	var lines []string
	code := false
	for line := range strings.SplitSeq(b.String(), "\n") {
		if line == "```" {
			code = !code
			lines = append(lines, line)
			continue
		}
		if code {
			lines = append(lines, line)
			continue
		}
		line = field(line)
		if d.kind == "namu" || d.kind == "mediawiki" {
			line = strings.TrimSpace(strings.TrimSuffix(line, "[편집]"))
		}
		if d.kind == "news" && newsNoise.MatchString(line) || d.kind == "namu" && namuNoise.MatchString(line) {
			continue
		}
		if line != "" && (d.Mode == "raw-ish" || !ui.MatchString(line)) {
			lines = append(lines, line)
		}
	}
	return strings.Join(lines, "\n")
}

// fragment renders one person's words, such as a comment. Nothing in it is page
// furniture, so a comment that only says "공유" must survive.
func (d *document) fragment(s string) string {
	mode := d.Mode
	d.Mode = "raw-ish"
	defer func() { d.Mode = mode }()
	return d.render(find(parse("<body>"+s), "body"))
}

func (d *document) metadata(root *node) {
	m := map[string]string{}
	for n := range root.Descendants() {
		if n.Type != html.ElementNode {
			continue
		}
		switch n.Data {
		case "meta":
			key := strings.ToLower(first(attr(n, "name"), attr(n, "property"), attr(n, "itemprop")))
			v := field(attr(n, "content"))
			if key == "citation_author" && m[key] != "" {
				m[key] += ", " + v
			} else {
				m[key] = first(m[key], v)
			}
		case "link":
			if attr(n, "rel") == "canonical" {
				if u := d.resolve(attr(n, "href")); u != nil {
					d.Canonical = Readable(u.String())
				}
			}
		}
	}
	d.Title = first(m["citation_title"], get(root, "title"), m["og:title"], m["twitter:title"], get(root, "h1"))
	d.Author = first(m["citation_author"], m["dc.creator"], m["author"], m["article:author"], m["byl"])
	d.Published = first(m["citation_publication_date"], m["dc.date"], m["article:published_time"], m["datepublished"], m["date"])
	d.Modified = first(m["article:modified_time"], m["datemodified"])
	d.Description = first(m["og:description"], m["description"], m["twitter:description"])
	d.Site = first(m["og:site_name"], m["citation_journal_title"], m["dc.source"])
	if doi := first(m["citation_doi"], m["dc.identifier"]); doi != "" {
		d.Details["doi"] = doi
	}
}
