package reader

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"net/url"
	"regexp"

	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/115dkk/pplx-custom-mcp/cli/internal/netx"
)

//go:embed domains.json
var domains []byte
var registry map[string][]string

func init() {
	if e := json.Unmarshal(domains, &registry); e != nil {
		panic(e)
	}
}

func domain(h, d string) bool { return h == d || strings.HasSuffix(h, "."+d) }

var presets = map[string]string{
	"steampowered.com":     "steam",
	"reddit.com":           "reddit",
	"dcinside.com":         "dcinside",
	"namu.wiki":            "namu",
	"namu.moe":             "mirror",
	"journals.sagepub.com": "sage",
	"pmc.ncbi.nlm.nih.gov": "sage",
	"sourceforge.net":      "sourceforge",
	"youtube.com":          "youtube",
	"youtu.be":             "youtube",
	"github.com":           "github",
	"news.ycombinator.com": "hn",
	"stackoverflow.com":    "stack",
	"stackexchange.com":    "stack",
	"superuser.com":        "stack",
	"serverfault.com":      "stack",
	"askubuntu.com":        "stack",
	"mathoverflow.net":     "stack",
	"stackapps.com":        "stack",
}

func site(u *url.URL) string {
	h := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	for d, k := range presets {
		if domain(h, d) {
			return k
		}
	}
	for kind, ds := range registry {
		for _, d := range ds {
			if domain(h, d) {
				return kind
			}
		}
	}
	return "generic"
}

type Options struct {
	NoLinks, NoComments bool
	Mode                string
}

type Comment struct {
	Author string `json:"author"`
	Depth  int    `json:"depth"`
	Text   string `json:"text"`
	Date   string `json:"date,omitempty"`
	Info   string `json:"info,omitempty"`
}

type Image struct {
	ID    string `json:"id"`
	URL   string `json:"url"`
	Title string `json:"title,omitempty"`
	File  string `json:"file,omitempty"`
	Sheet string `json:"sheet,omitempty"`
}

type Page struct {
	URL         string            `json:"url"`
	FinalURL    string            `json:"final_url"`
	Title       string            `json:"title"`
	Source      string            `json:"source"`
	Captured    string            `json:"captured_at"`
	Author      string            `json:"author,omitempty"`
	Published   string            `json:"published,omitempty"`
	Modified    string            `json:"modified,omitempty"`
	Site        string            `json:"site,omitempty"`
	Description string            `json:"description,omitempty"`
	Canonical   string            `json:"canonical,omitempty"`
	Details     map[string]string `json:"details,omitempty"`
	Warnings    []string          `json:"warnings"`
	Chars       int               `json:"chars"`
	Body        string            `json:"body,omitempty"`
	Comments    []Comment         `json:"comments,omitempty"`
	Links       []string          `json:"links,omitempty"`
	Images      []Image           `json:"images,omitempty"`
	Path        string            `json:"path,omitempty"`
	ImageCount  int               `json:"image_count"`
}

type document struct {
	Page
	Options
	base           *url.URL
	kind           string
	ids            map[string]int
	seenLinks      map[string]bool
	images, dccons int
}

func newDoc(u *url.URL, o Options) *document {
	return &document{
		Page: Page{
			URL: u.String(), FinalURL: u.String(), Source: "direct",
			Captured: time.Now().UTC().Format(time.RFC3339),
			Warnings: []string{}, Details: map[string]string{},
		},
		base: u, kind: site(u), Options: o,
		ids: map[string]int{}, seenLinks: map[string]bool{},
	}
}

func first(values ...string) string {
	for _, v := range values {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func field(s string) string { return strings.Join(strings.Fields(s), " ") }
func (d *document) finish() *Page {
	var b strings.Builder
	b.WriteString(strings.TrimSpace(d.Body))
	if len(d.Comments) > 0 {
		heading := "댓글"
		prefix := "C"
		if d.kind == "stack" {
			heading = "답변"
			prefix = "A"
		}
		fmt.Fprintf(&b, "\n\n## %s (%d)\n", heading, len(d.Comments))
		for i, c := range d.Comments {
			indent := strings.Repeat("  ", max(0, min(c.Depth, 64)))
			fmt.Fprintf(&b, "\n%s[%s%d] %s: %s\n", indent, prefix, i+1, field(c.Author+" "+c.Date+" "+c.Info), strings.ReplaceAll(c.Text, "\n", "\n"+indent))
		}
	}
	d.Body = strings.TrimSpace(b.String())
	if !d.NoComments && d.kind == "reddit" {
		if total, _ := strconv.Atoi(d.Details["comments"]); total > len(d.Comments) {
			d.Warnings = append(d.Warnings, fmt.Sprintf("댓글 %d개 중 응답에 담긴 %d개만 표시합니다.", total, len(d.Comments)))
		}
	}
	d.Chars = utf8.RuneCountInString(d.Body)
	d.ImageCount = len(d.Images)
	if d.Title == "" {
		d.Title = d.base.Hostname()
	}
	if !d.NoLinks {
		seen := d.seenLinks
		for _, l := range plainURL.FindAllString(mdLink.ReplaceAllString(d.Body, ""), -1) {
			l = strings.TrimRight(l, ".,;:!?")
			if _, e := netx.Parse(l); e == nil && !seen[l] {
				d.Links = append(d.Links, l)
				seen[l] = true
			}
		}
	}
	return &d.Page
}

var escapes = regexp.MustCompile(`(?i)(?:%[89a-f][a-f0-9])+`)
var plainURL = regexp.MustCompile(`https?://[^\s<>"\[\]]+`)

func Readable(s string) string {
	return escapes.ReplaceAllStringFunc(s, func(raw string) string {
		v, e := url.PathUnescape(raw)
		if e != nil || !utf8.ValidString(v) {
			return raw
		}
		for _, r := range v {
			if !unicode.IsPrint(r) || unicode.IsSpace(r) || unicode.Is(unicode.Cf, r) || r == '\ufe0f' {
				return raw
			}
		}
		return v
	})
}

func (d *document) resolve(raw string) *url.URL {
	if raw == "" {
		return nil
	}
	u, e := d.base.Parse(strings.TrimSpace(raw))
	if e != nil || netx.Validate(u) != nil {
		return nil
	}
	return u
}

func (d *document) link(label, href string) string {
	if d.NoLinks {
		return label
	}
	u := d.resolve(href)
	if u == nil {
		return label
	}
	target := strings.NewReplacer("<", "%3C", ">", "%3E").Replace(Readable(u.String()))
	if strings.HasSuffix(href, "#") {
		target += "#"
	}
	if !d.seenLinks[target] {
		d.seenLinks[target] = true
		d.Links = append(d.Links, target)
	}
	label = first(label, target)
	if strings.HasPrefix(label, "https://") || strings.HasPrefix(label, "http://") {
		label = Readable(label)
	}
	if strings.HasPrefix(label, "[") && strings.HasSuffix(label, "]") {
		label = label[1 : len(label)-1]
	}
	return "[" + strings.NewReplacer("[", `\[`, "]", `\]`).Replace(label) + "](<" + target + ">)"
}

var mdLink = regexp.MustCompile(`(!?)\[([^\]\n]*)\]\((?:<([^>]+)>|([^()\s]+(?:\([^()]*\)[^()\s]*)*))\)`)

func (d *document) markdown(s string) string {
	return mdLink.ReplaceAllStringFunc(s, func(m string) string {
		a := mdLink.FindStringSubmatch(m)
		raw := first(a[3], a[4])
		if a[1] != "" {
			return d.image(raw, a[2], false, false)
		}
		if d.NoLinks {
			return a[2]
		}
		d.link(a[2], raw)
		return Readable(m)
	})
}

func (d *document) image(raw, title string, dc, animated bool) string {
	u := d.resolve(raw)
	if u == nil {
		return title
	}
	u.Fragment = ""
	key := u.String()
	label := "이미지 "
	if dc {
		label = "디시콘 "
		key = "dc:" + first(u.Query().Get("no"), key)
	}
	if i, ok := d.ids[key]; ok {
		im := &d.Images[i]
		if dc && animated {
			im.URL = u.String()
		}
		im.Title = first(im.Title, title)
		return "[" + label + im.ID + "]"
	}
	var id string
	if dc {
		d.dccons++
		id = "D" + strconv.Itoa(d.dccons)
	} else {
		d.images++
		id = strconv.Itoa(d.images)
	}
	d.ids[key] = len(d.Images)
	d.Images = append(d.Images, Image{ID: id, URL: u.String(), Title: title})
	return "[" + label + id + "]"
}
