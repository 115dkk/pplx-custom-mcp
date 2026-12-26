package reader

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"

	"golang.org/x/net/html"
)

var articleBody = regexp.MustCompile(`(?i)(article[-_\s]?(body|content|text|view|main)|story[-_\s]?(body|content|text)|news[-_\s]?(body|content|view|text|article)|view[-_\s]?(body|content|article|text)|post[-_\s]?(body|content)|entry[-_\s]?content|article_txt|view_cont|view_con|cont_view|read_body|news_end|newsct_article|dic_area|article_area|art_body|articlecopy|article__content|caas-body)`)
var sageBody = regexp.MustCompile(`(?i)(hlFld[-_\s]?(Abstract|Fulltext)|article[-_\s]?(body|content|full-?text)|NLM_article-body|abstractSection|abstractInFull|core-container|publicationContent)`)

func (d *document) extract(root *node) {
	d.metadata(root)
	body := find(root, "body")
	var focus *node
	switch d.kind {
	case "dcinside":
		focus = find(root, ".write_div", ".thum-txtin")
		if focus == nil {
			if strings.Contains(d.base.Path, "/view") || mobile.MatchString(d.base.Path) {
				return
			}
			// A list page: its first ".subject" or ".nick" belongs to some row.
			d.Author, d.Published = "", ""
			break
		}
		d.Title = first(field(get(root, ".title_headtext")+" "+get(root, ".title_subject")), get(root, ".tit", ".subject"), d.Title)
		d.Author = first(attr(find(root, ".gall_writer"), "data-nick"), get(root, ".nickname", ".nick"), d.Author)
		d.Published = first(attr(find(root, ".gall_date"), "title"), get(root, ".gall_date"), d.Published)
		d.Details["stats"] = field(get(root, ".gall_count") + " " + get(root, ".gall_reply_num") + " " + get(root, ".gall_comment"))
	case "namu", "mirror":
		d.Title = first(get(root, ".wikiTitle", "h1"), strings.TrimSuffix(d.Title, " - 나무위키"))
		focus = find(root, "article", ".wiki-content", "main")
		if d.kind == "mirror" {
			if focus == nil || find(root, ".not-found") != nil {
				return
			}
			d.Modified = strings.TrimSpace(strings.TrimPrefix(get(root, ".last-modified"), "최근 수정 시각 :"))
		}
	case "mediawiki":
		focus = find(root, "#mw-content-text", ".mw-parser-output")
		d.Title = first(get(root, "#firstHeading"), strings.Split(d.Title, " - ")[0])
		if d.Site == "" && domain(d.base.Hostname(), "wikipedia.org") {
			d.Site = "Wikipedia"
		}
	case "youtube":
		if d.youtube(root) {
			return
		}
	case "github":
		if strings.Contains(d.base.Path, "/issues/") || strings.Contains(d.base.Path, "/pull/") {
			var sections []string
			for n := range root.Descendants() {
				if class(n, "comment-body") {
					sections = append(sections, d.render(n))
					if d.NoComments {
						break
					}
				}
			}
			if len(sections) > 0 {
				d.Body = strings.Join(sections, "\n\n")
				return
			}
		}
		focus = find(root, "#readme", ".markdown-body", ".blob-wrapper", "main")
		if code := find(root, ".js-file-line-container"); code != nil {
			var lines []string
			for n := range code.Descendants() {
				if class(n, "blob-code") {
					lines = append(lines, text(n))
				}
			}
			if len(lines) > 0 {
				d.Body = strings.Join(lines, "\n")
				return
			}
		}
	case "steam":
		d.Title = first(get(root, ".apphub_AppName"), d.Title)
		for k, sel := range map[string]string{"release_date": ".date", "price": ".discount_final_price", "discount": ".discount_pct", "notice": ".mature_content_notice"} {
			if v := get(root, sel); v != "" {
				d.Details[k] = v
			}
		}
		if d.Details["price"] == "" {
			d.Details["price"] = get(root, ".game_purchase_price")
		}
		var tags []string
		for n := range root.Descendants() {
			if class(n, "app_tag") {
				tags = append(tags, field(text(n)))
				d.link(text(n), attr(n, "href"))
			}
			if class(n, "user_reviews_summary_row") {
				k, _, _ := strings.Cut(text(n), ":")
				d.Details[field(k)] = get(n, ".game_review_summary")
			}
		}
		d.Details["tags"] = strings.Join(tags, ", ")
		focus = find(root, ".game_description_column", ".game_area_description", "#game_area_description")
	case "sage":
		var chosen []*node
		for n := range root.Descendants() {
			if n.Type != html.ElementNode || !sageBody.MatchString(attrs(n)) {
				continue
			}
			nested := false
			for p := n.Parent; p != nil; p = p.Parent {
				if sageBody.MatchString(attrs(p)) {
					nested = true
					break
				}
			}
			if !nested {
				chosen = append(chosen, n)
			}
		}
		if len(chosen) > 0 {
			for _, n := range chosen {
				d.Body += d.render(n) + "\n"
			}
			if strings.TrimSpace(d.Body) != "" {
				return
			}
		}
	case "news":
		for n := range root.Descendants() {
			if n.Type == html.ElementNode && articleBody.MatchString(attrs(n)+" "+attr(n, "itemprop")) && (focus == nil || len(text(n)) > len(text(focus))) {
				focus = n
			}
		}
		if focus == nil {
			focus = find(root, "article", "main")
		}
		d.Body = d.render(focus)
		d.news(root)
		if d.Body != "" {
			return
		}
	case "hn":
		if story := find(root, ".fatitem"); story != nil {
			d.Title = first(get(find(story, ".titleline"), "a"), get(story, ".titleline"))
			d.Author = get(story, ".hnuser")
			d.Body = d.render(find(story, ".titleline")) + "\n" + d.render(find(story, ".toptext"))
			if !d.NoComments {
				for n := range root.Descendants() {
					if class(n, "comtr") {
						depth, _ := strconv.Atoi(attr(find(n, ".ind"), "indent"))
						d.Comments = append(d.Comments, Comment{Author: get(n, ".hnuser"), Depth: max(0, depth), Text: d.render(find(n, ".commtext"))})
					}
				}
			}
			return
		}
		if find(root, ".athing") != nil {
			var rows []string
			for n := range root.Descendants() {
				if class(n, "athing") {
					line := d.render(find(n, ".titleline"))
					if id := attr(n, "id"); id != "" && !d.NoLinks {
						line += " — https://news.ycombinator.com/item?id=" + id
					}
					rows = append(rows, line)
				}
			}
			d.Body = strings.Join(rows, "\n")
			return
		}
	case "stack":
		if q := find(root, "#question"); q != nil {
			d.Title = first(get(root, ".question-hyperlink"), d.Title)
			d.Body = d.render(find(q, ".s-prose", ".post-text"))
			if !d.NoComments {
				for n := range root.Descendants() {
					if class(n, "answer") {
						d.Comments = append(d.Comments, Comment{Author: get(n, ".user-details"), Text: d.render(find(n, ".s-prose", ".post-text"))})
					}
				}
			}
			return
		}
	case "reddit":
		if post := find(root, "shreddit-post"); post != nil {
			focus = post
			d.Title = first(attr(post, "post-title"), d.Title)
			d.Author = attr(post, "author")
			if !d.NoComments {
				for n := range root.Descendants() {
					if n.Data == "shreddit-comment" {
						depth, _ := strconv.Atoi(attr(n, "depth"))
						d.Comments = append(d.Comments, Comment{Author: attr(n, "author"), Depth: max(0, depth), Text: d.render(find(n, ".md"))})
					}
				}
			}
		}
	}
	if focus == nil {
		focus = find(body, "main", "#content")
		if focus == nil && body != nil {
			var articles []string
			for n := range body.Descendants() {
				if n.Type != html.ElementNode || n.Data != "article" || d.skip(n) {
					continue
				}
				keep := true
				for a := n.Parent; a != nil && a != body; a = a.Parent {
					if a.Data == "article" || d.skip(a) {
						keep = false
						break
					}
				}
				if keep {
					if article := d.render(n); article != "" {
						articles = append(articles, article)
					}
				}
			}
			if len(articles) > 0 {
				d.Body = strings.Join(articles, "\n\n")
				return
			}
			focus = find(body, ".entry-content")
		}
	}
	if focus == nil {
		focus = body
	}
	d.Body = d.render(focus)
	if d.Body == "" && d.kind == "generic" && focus != body {
		d.Body = d.render(body)
	}
}

var playerRE = regexp.MustCompile(`(?:ytInitialPlayerResponse["']?\]?\s*[:=]\s*)`)

func (d *document) youtube(root *node) bool {
	for n := range root.Descendants() {
		if n.Data != "script" {
			continue
		}
		s := text(n)
		loc := playerRE.FindStringIndex(s)
		if loc == nil {
			continue
		}
		var p struct {
			VideoDetails struct {
				Title, Author, VideoID, ChannelID, LengthSeconds, ViewCount, ShortDescription string
				Keywords                                                                      []string
			}
			Microformat struct {
				PlayerMicroformatRenderer struct{ PublishDate, UploadDate, Category string }
			}
		}
		if json.NewDecoder(strings.NewReader(s[loc[1]:])).Decode(&p) != nil || p.VideoDetails.Title == "" {
			continue
		}
		v, m := p.VideoDetails, p.Microformat.PlayerMicroformatRenderer
		d.Title = v.Title
		d.Author = v.Author
		d.Published = first(m.PublishDate, m.UploadDate)
		d.Body = v.ShortDescription
		d.Site = "YouTube"
		d.Canonical = "https://www.youtube.com/watch?v=" + v.VideoID
		seconds, _ := strconv.Atoi(v.LengthSeconds)
		d.Details = map[string]string{"channel_id": v.ChannelID, "video_id": v.VideoID, "views": v.ViewCount, "category": m.Category, "keywords": strings.Join(v.Keywords, ", "), "duration": fmt.Sprintf("%d:%02d:%02d", seconds/3600, seconds/60%60, seconds%60)}
		if d.Body == "" {
			d.Body = d.Title
		}
		return true
	}
	return false
}

func names(v any) string {
	switch x := v.(type) {
	case string:
		return x
	case map[string]any:
		return names(x["name"])
	case []any:
		var out []string
		for _, item := range x {
			if name := names(item); name != "" {
				out = append(out, name)
			}
		}
		return strings.Join(out, ", ")
	}
	return ""
}

var fusion = regexp.MustCompile(`Fusion\.globalContent\s*=\s*`)

func (d *document) news(root *node) {
	var read func(any)
	read = func(v any) {
		switch x := v.(type) {
		case []any:
			for _, item := range x {
				read(item)
			}
		case map[string]any:
			if graph, ok := x["@graph"]; ok {
				read(graph)
			}
			body := names(x["articleBody"])
			if body == "" {
				return
			}
			d.Title = first(names(x["headline"]), d.Title)
			d.Author = first(names(x["author"]), d.Author)
			d.Published = first(names(x["datePublished"]), d.Published)
			d.Modified = first(names(x["dateModified"]), d.Modified)
			d.Site = first(names(x["publisher"]), d.Site)
			d.Description = first(names(x["description"]), d.Description)
			d.Details["section"] = names(x["articleSection"])
			if strings.Contains(body, "<p>") {
				body = d.fragment(body)
			} else {
				body = html.UnescapeString(body)
			}
			if len(field(body)) > len(field(d.Body)) {
				var refs []string
				for _, im := range d.Images {
					refs = append(refs, "[이미지 "+im.ID+"]")
				}
				d.Body = strings.TrimSpace(body + "\n" + strings.Join(refs, " "))
			}
		}
	}
	for n := range root.Descendants() {
		if n.Data != "script" {
			continue
		}
		s := text(n)
		if attr(n, "type") == "application/ld+json" {
			var v any
			if json.Unmarshal([]byte(s), &v) == nil {
				read(v)
			}
		} else if loc := fusion.FindStringIndex(s); loc != nil {
			var data struct {
				Headlines, Description, Subheadlines struct{ Basic string }
				Credits                              struct{ By any }
				Elements                             []any  `json:"content_elements"`
				Published                            string `json:"first_publish_date"`
				Modified                             string `json:"last_updated_date"`
			}
			if json.NewDecoder(strings.NewReader(s[loc[1]:])).Decode(&data) != nil {
				continue
			}
			parts := []string{data.Subheadlines.Basic}
			var add func(any)
			add = func(v any) {
				switch e := v.(type) {
				case string:
					parts = append(parts, e)
				case map[string]any:
					switch e["type"] {
					case "text", "header", "subhead", "quote":
						parts = append(parts, d.fragment(names(e["content"])))
					case "list":
						items, _ := e["items"].([]any)
						for _, a := range items {
							add(a)
						}
					}
				}
			}
			for _, e := range data.Elements {
				add(e)
			}
			read(map[string]any{"headline": data.Headlines.Basic, "articleBody": strings.Join(parts, "\n"), "author": data.Credits.By, "description": data.Description.Basic, "datePublished": data.Published, "dateModified": data.Modified})
		}
	}
	lines := strings.Split(d.Body, "\n")
	if len(lines) > 1 && field(lines[0]) == d.Title {
		d.Body = strings.Join(lines[1:], "\n")
	}
}
