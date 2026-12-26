package reader

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/115dkk/pplx-custom-mcp/cli/internal/netx"
	"golang.org/x/text/unicode/norm"
)

var empty = errors.New("본문을 찾지 못했습니다")
var postID = regexp.MustCompile(`(?i)/comments/([a-z0-9]+)(?:/|$|\.json)`)
var revision = regexp.MustCompile(`^/web/(\d{14})(?:id_)?/(https?://.+)$`)

type fetch struct {
	ctx  context.Context
	c    *netx.Client
	u    *url.URL
	o    Options
	kind string
}

func (f fetch) doc(source string) *document {
	d := newDoc(f.u, f.o)
	d.Source = source
	return d
}

func (f fetch) json(target string, d *document, out any) error {
	r, e := f.c.Get(f.ctx, target)
	if e != nil {
		return e
	}
	if json.Unmarshal(r.Data, out) != nil {
		return empty
	}
	d.FinalURL = r.URL.String()
	return nil
}

func (f fetch) direct() (*document, error) {
	if f.kind == "steam" {
		f.c.SteamCookies(f.u)
	}
	r, e := f.c.Get(f.ctx, f.u.String())
	if e != nil {
		return nil, e
	}
	if f.kind == "steam" {
		if form := ageForm(parse(r.Text())); form != nil {
			r, e = steam(f.ctx, f.c, r, form, f.u.String())
			if e != nil {
				return nil, e
			}
			if ageForm(parse(r.Text())) != nil {
				return nil, empty
			}
		}
	}
	host := strings.ToLower(r.URL.Hostname())
	path := strings.TrimRight(strings.ToLower(r.URL.Path), "/")
	if f.kind == "dcinside" && (host == "msign.dcinside.com" || domain(host, "pandalive.co.kr") || strings.HasSuffix(path, "/login")) {
		return nil, netx.ErrBlocked
	}
	if f.kind == "news" && strings.Trim(f.u.Path, "/") != "" && (path == "" || path == "/home" || path == "/news/home" || path == "/pdf" || path == "/article/keyword.asp" && r.URL.Query().Get("kwd") == "") {
		return nil, empty
	}
	d := newDoc(r.URL, f.o)
	d.FinalURL = r.URL.String()
	ct := strings.ToLower(r.Header.Get("Content-Type"))
	s := r.Text()
	if strings.HasPrefix(ct, "image/") || strings.HasPrefix(ct, "application/pdf") || strings.Contains(s, "\x00") {
		return nil, empty
	}
	if f.kind == "reddit" && strings.HasPrefix(strings.TrimSpace(s), "[") {
		d.listing(r.Data)
		d.Source = "reddit-json"
		return d, nil
	}
	if !strings.Contains(s, "<") || strings.HasPrefix(ct, "application/json") || strings.HasPrefix(ct, "text/plain") && !strings.HasPrefix(strings.TrimSpace(s), "<") {
		if strings.HasPrefix(ct, "application/json") {
			d.Body = s
		} else {
			d.Body = d.markdown(s)
		}
		return d, nil
	}
	root := parse(s)
	if f.kind == "youtube" && strings.Contains(s, `"playabilityStatus":{"status":"LOGIN_REQUIRED"`) && !strings.Contains(s, `"shortDescription":`) {
		return nil, netx.ErrBlocked
	}
	d.extract(root)
	if d.kind == "dcinside" && d.Body != "" && !f.o.NoComments {
		d.dcComments(f.ctx, f.c, root, s)
	}
	return d, nil
}

func (f fetch) archive() (*document, error) {
	switch f.kind {
	case "reddit":
		m := postID.FindStringSubmatch(f.u.Path)
		if m == nil {
			return nil, empty
		}
		const base = "https://arctic-shift.photon-reddit.com/api/"
		d := f.doc("reddit-archive")
		var posts struct{ Data []redditItem }
		if e := f.json(base+"posts/ids?ids="+m[1], d, &posts); e != nil {
			return nil, e
		}
		if len(posts.Data) == 0 || posts.Data[0].ID != m[1] {
			return nil, empty
		}
		post := posts.Data[0]
		var replies struct{ Data []redditChild }
		if !f.o.NoComments {
			if e := f.json(base+"comments/tree?link_id="+m[1]+"&limit=200", f.doc(""), &replies); e != nil {
				d.Warnings = append(d.Warnings, "아카이브에서 댓글을 가져오지 못했습니다.")
			}
		}
		if stamp := first(unix(post.Meta.Retrieved), unix(post.Meta.First), unix(post.Retrieved)); stamp != "" {
			d.Captured = stamp
		} else {
			d.Warnings = append(d.Warnings, "아카이브에 수집 날짜가 없어 조회 시각을 표시합니다.")
		}
		d.reddit(post, replies.Data)
		return d, nil
	case "namu":
		if f.u.Query().Has("rev") || !strings.HasPrefix(f.u.Path, "/w/") || strings.TrimPrefix(f.u.Hostname(), "www.") != "namu.wiki" {
			return nil, empty
		}
		r, e := f.c.Get(f.ctx, "https://www.namu.moe"+f.u.EscapedPath())
		if e != nil {
			return nil, e
		}
		if strings.TrimPrefix(r.URL.Hostname(), "www.") != "namu.moe" {
			return nil, empty
		}
		d := f.doc("namu-mirror")
		d.kind = "mirror"
		d.FinalURL = r.URL.String()
		d.extract(parse(r.Text()))
		normalize := func(s string) string { return strings.TrimSpace(strings.ReplaceAll(norm.NFC.String(s), "_", " ")) }
		title := normalize(strings.TrimPrefix(f.u.Path, "/w/"))
		if from := r.URL.Query().Get("from"); from != "" {
			if normalize(from) != title {
				return nil, empty
			}
			target := strings.TrimPrefix(r.URL.Path, "/w/")
			if decoded, e := url.PathUnescape(target); e == nil {
				target = decoded
			}
			title = normalize(target)
		}
		if title == "" || normalize(d.Title) != title {
			return nil, empty
		}
		d.Warnings = append(d.Warnings, "미러를 조회한 시각입니다. 원문과 내용이 다를 수 있습니다.")
		return d, nil
	}
	return nil, empty
}

func same(a *url.URL, raw string) bool {
	b, e := netx.Parse(raw)
	return e == nil && strings.EqualFold(a.Host, b.Host) && strings.TrimSuffix(a.Path, "/") == strings.TrimSuffix(b.Path, "/") && a.Query().Encode() == b.Query().Encode()
}

func (f fetch) wayback() (*document, error) {
	d := f.doc("wayback")
	var v struct {
		Snapshots struct {
			Closest struct {
				Available bool
				Status    json.Number
				URL       string
			}
		} `json:"archived_snapshots"`
	}
	if e := f.json("https://archive.org/wayback/available?url="+url.QueryEscape(f.u.String()), d, &v); e != nil {
		return nil, e
	}
	c := v.Snapshots.Closest
	if !c.Available || c.Status != "200" {
		return nil, empty
	}
	match := func(raw string) string {
		u, e := netx.Parse(raw)
		if e != nil || u.Host != "web.archive.org" {
			return ""
		}
		m := revision.FindStringSubmatch(strings.TrimPrefix(raw, u.Scheme+"://"+u.Host))
		if m == nil || !same(f.u, m[2]) {
			return ""
		}
		return m[1]
	}
	stamp := match(c.URL)
	if stamp == "" {
		return nil, empty
	}
	r, e := f.c.Get(f.ctx, "https://web.archive.org/web/"+stamp+"id_/"+f.u.String())
	if e != nil {
		return nil, e
	}
	t, e := time.Parse("20060102150405", match(r.URL.String()))
	if e != nil {
		return nil, empty
	}
	d.FinalURL = r.URL.String()
	d.Captured = t.UTC().Format(time.RFC3339)
	if f.kind == "reddit" && strings.HasPrefix(strings.TrimSpace(r.Text()), "[") {
		d.listing(r.Data)
	} else {
		d.extract(parse(r.Text()))
	}
	return d, nil
}

func (f fetch) remote(key string) (*document, error) {
	var v struct {
		Output []struct {
			Type     string
			Contents []struct{ Title, URL, Snippet string }
		}
	}
	params := map[string]any{
		"preset": "pro-search", "max_steps": 1, "max_output_tokens": 32,
		"instructions": "Call fetch_url once for the supplied URL. Do not search or summarize.",
		"input":        f.u.String(), "tools": []map[string]any{{"type": "fetch_url", "max_urls": 1}},
	}
	if e := f.c.API(f.ctx, "v1/agent", key, params, &v); e != nil {
		return nil, e
	}
	for _, out := range v.Output {
		if out.Type != "fetch_url_results" {
			continue
		}
		for _, item := range out.Contents {
			if !same(f.u, item.URL) || strings.HasPrefix(strings.TrimSpace(item.Snippet), "[fetch_url:") || netx.Challenge(item.Title) || netx.Challenge(item.Snippet) {
				continue
			}
			d := f.doc("perplexity-fetch_url")
			d.Title = item.Title
			d.FinalURL = item.URL
			d.Body = d.markdown(item.Snippet)
			d.Warnings = append(d.Warnings, "Perplexity가 반환한 원문 일부일 수 있습니다. 전체 글은 원문에서 확인하세요.")
			return d, nil
		}
	}
	return nil, empty
}

func Fetch(ctx context.Context, c *netx.Client, raw, key string, o Options) (*Page, error) {
	u, e := netx.Parse(raw)
	if e != nil {
		return nil, e
	}
	u.Fragment = ""
	kind := site(u)
	if kind == "namu" && strings.HasPrefix(u.Path, "/raw/") {
		u.Path = "/w/" + strings.TrimPrefix(u.Path, "/raw/")
		u.RawPath = ""
	}
	f := fetch{ctx, c, u, o, kind}
	steps := []func() (*document, error){f.direct, f.api, f.archive, f.wayback}
	if key != "" {
		steps = append(steps, func() (*document, error) { return f.remote(key) })
	}
	reason, gone := "본문을 찾지 못했습니다.", false
	for i, step := range steps {
		if ctx.Err() != nil {
			break
		}
		d, e := step()
		if e != nil {
			if errors.Is(e, netx.ErrUnsafe) {
				return nil, e
			}
			if i == 0 {
				var status netx.StatusError
				switch {
				case errors.As(e, &status):
					reason = fmt.Sprintf("사이트가 요청을 처리하지 않았습니다 (HTTP %d).", int(status))
					if status == 404 || status == 410 {
						gone = true
						reason = fmt.Sprintf("페이지가 없거나 삭제됐습니다 (HTTP %d). 보관된 사본도 찾지 못했습니다.", int(status))
					}
				case errors.Is(e, netx.ErrBlocked):
					reason = "사이트가 자동 요청을 거부했습니다. 글이 삭제됐다는 뜻은 아닙니다. 같은 주소로 바로 다시 요청하지 마세요."
				case errors.Is(e, netx.ErrSize):
					return nil, e
				case !errors.Is(e, empty):
					reason = "원문 사이트에 연결하지 못했습니다."
				}
			}
			continue
		}
		if d == nil || strings.TrimSpace(d.Body) == "" || netx.Challenge(d.Title) || netx.Challenge(d.Body) {
			continue
		}
		d.URL = raw
		if i > 0 {
			d.Warnings = append(d.Warnings, "원문에 직접 접근하지 못해 다른 출처에서 가져왔습니다. 출처와 날짜를 확인하세요.")
		}
		return d.finish(), nil
	}
	if ctx.Err() != nil {
		reason = "요청 시간이 지났습니다. --timeout 값을 늘려 보세요."
	}
	if gone {
		return nil, errors.New(reason + " 주소를 확인하세요. 제목만으로 내용을 추측하지 마세요.")
	}
	return nil, errors.New(reason + " 브라우저에서 글을 열어 본문을 붙여 넣거나 화면을 캡처해 주세요. 제목만으로 내용을 추측하지 마세요.")
}
