package reader

import (
	"encoding/json"
	"fmt"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

var stackPath = regexp.MustCompile(`^/(q|questions|a)/(\d+)(?:/|$)`)
var numeric = regexp.MustCompile(`^\d+$`)
var doiPath = regexp.MustCompile(`/doi/(?:abs/|full/|pdf/|epdf/)?(10\.[^/]+/.+)`)

func (f fetch) api() (*document, error) {
	u := f.u
	d := f.doc("")
	switch f.kind {
	case "hn":
		target := "https://hn.algolia.com/api/v1/"
		id := u.Query().Get("id")
		if u.Path == "/item" && numeric.MatchString(id) {
			target += "items/" + id
		} else if (u.Path == "/" || u.Path == "/news" || u.Path == "") && first(u.Query().Get("p"), "1") == "1" {
			target += "search?tags=front_page&hitsPerPage=30"
		} else {
			return nil, empty
		}
		var v hnItem
		if e := f.json(target, d, &v); e != nil {
			return nil, e
		}
		d.Source = "hn-algolia"
		d.hn(v)
	case "stack":
		return f.stackAPI()
	case "reddit":
		if !postID.MatchString(u.Path) || strings.HasSuffix(u.Path, ".json") {
			return nil, empty
		}
		r, e := f.c.Get(f.ctx, "https://www.reddit.com"+strings.TrimRight(u.EscapedPath(), "/")+".json?raw_json=1")
		if e != nil {
			return nil, e
		}
		d.FinalURL = r.URL.String()
		d.Source = "reddit-json"
		d.listing(r.Data)
	case "sourceforge":
		if !strings.HasPrefix(u.Path, "/p/") {
			return nil, empty
		}
		var v allura
		if e := f.json("https://sourceforge.net/rest"+u.EscapedPath(), d, &v); e != nil {
			return nil, e
		}
		d.Source = "sourceforge-allura"
		d.allura(v)
	case "mediawiki":
		title := strings.TrimPrefix(u.Path, "/wiki/")
		if title == u.Path {
			title = u.Query().Get("title")
		}
		if title == "" {
			return nil, empty
		}
		args := url.Values{"action": {"parse"}, "page": {title}, "prop": {"text"}, "format": {"json"}, "formatversion": {"2"}, "redirects": {"1"}}
		if old := u.Query().Get("oldid"); old != "" {
			args.Del("page")
			args.Set("oldid", old)
		}
		var v struct {
			Parse struct {
				Title string
				Text  json.RawMessage
			}
		}
		if e := f.json("https://"+u.Host+"/w/api.php?"+args.Encode(), d, &v); e != nil {
			return nil, e
		}
		var body string
		if json.Unmarshal(v.Parse.Text, &body) != nil {
			var obj map[string]string
			_ = json.Unmarshal(v.Parse.Text, &obj)
			body = obj["*"]
		}
		d.Source = "mediawiki-api"
		d.Title = v.Parse.Title
		d.Body = d.fragment(body)
	case "sage":
		m := doiPath.FindStringSubmatch(u.Path)
		if m == nil {
			return nil, empty
		}
		var v struct{ Records []struct{ PMCID string } }
		if e := f.json("https://www.ncbi.nlm.nih.gov/pmc/utils/idconv/v1.0/?ids="+url.QueryEscape(m[1])+"&format=json&tool=webread", d, &v); e != nil {
			return nil, e
		}
		if len(v.Records) == 0 || v.Records[0].PMCID == "" {
			return nil, empty
		}
		r, e := f.c.Get(f.ctx, "https://pmc.ncbi.nlm.nih.gov/articles/"+url.PathEscape(v.Records[0].PMCID)+"/")
		if e != nil {
			return nil, e
		}
		d.Source = "sage-pmc"
		d.FinalURL = r.URL.String()
		d.base = r.URL
		d.extract(parse(r.Text()))
	default:
		return nil, empty
	}
	return d, nil
}

func (f fetch) stackAPI() (*document, error) {
	m := stackPath.FindStringSubmatch(f.u.Path)
	if m == nil {
		return nil, empty
	}
	id := m[2]
	site := strings.TrimPrefix(f.u.Hostname(), "www.")
	d := f.doc("stackexchange-api")
	var selected stackItem
	get := func(path, more string) (stackResult, error) {
		var v stackResult
		e := f.json("https://api.stackexchange.com/2.3/"+path+"?site="+url.QueryEscape(site)+"&filter=withbody"+more, d, &v)
		if v.Items == nil && e == nil {
			e = empty
		}
		return v, e
	}
	if m[1] == "a" {
		v, e := get("answers/"+id, "")
		if e != nil || len(v.Items) == 0 {
			return nil, empty
		}
		selected = v.Items[0]
		id = strconv.Itoa(selected.Question)
	}
	feed := func() (*document, error) {
		r, e := f.c.Get(f.ctx, "https://"+site+"/feeds/question/"+id)
		if e != nil {
			return nil, e
		}
		fallback := f.doc("stackexchange-feed")
		fallback.FinalURL = r.URL.String()
		fallback.feed(r.Data, id)
		return fallback, nil
	}
	q, e := get("questions/"+id, "")
	if e != nil || len(q.Items) == 0 {
		return feed()
	}
	target := d.FinalURL
	var answers []stackItem
	if !f.o.NoComments {
		for page := 1; ; page++ {
			v, e := get("questions/"+id+"/answers", fmt.Sprintf("&sort=votes&order=desc&pagesize=100&page=%d", page))
			if e != nil {
				if len(answers) == 0 {
					if fallback, e := feed(); e == nil && fallback.Body != "" {
						return fallback, nil
					}
				}
				d.Warnings = append(d.Warnings, "답변을 모두 가져오지 못했습니다. 원문에서 확인하세요.")
				break
			}
			answers = append(answers, v.Items...)
			if !v.More || len(v.Items) == 0 {
				break
			}
			if v.Backoff > 0 {
				select {
				case <-time.After(time.Duration(v.Backoff) * time.Second):
				case <-f.ctx.Done():
					return nil, f.ctx.Err()
				}
			}
		}
		if selected.Answer != 0 {
			answers = slices.DeleteFunc(answers, func(v stackItem) bool { return v.Answer == selected.Answer })
			answers = append([]stackItem{selected}, answers...)
		}
	}
	d.FinalURL = target
	d.stack(q.Items[0], answers, selected.Answer)
	return d, nil
}
