package reader

import (
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"
)

func TestFallbackOrder(t *testing.T) {
	var calls []string
	c := stub(t, func(w http.ResponseWriter, r *http.Request) {
		calls = append(calls, r.Host+r.URL.Path)
		if r.UserAgent() != "webread/test (+https://github.com/115dkk/pplx-custom-mcp)" {
			t.Error(r.UserAgent())
		}
		switch r.Host {
		case "archive.org":
			fmt.Fprint(w, `{"archived_snapshots":{"closest":{"available":true,"url":"http://web.archive.org/web/20241002030405/https://news.ycombinator.com/item?id=10","status":"200"}}}`)
		case "web.archive.org":
			fmt.Fprint(w, "<title>Saved</title><article>archived body</article>")
		default:
			w.WriteHeader(503)
			fmt.Fprint(w, fixture("reddit-blocked.html"))
		}
	})
	p, e := Fetch(t.Context(), c, "https://news.ycombinator.com/item?id=10", "dummy", Options{})
	if e != nil {
		t.Fatal(e)
	}
	if !slices.Equal(calls, []string{"news.ycombinator.com/item", "hn.algolia.com/api/v1/items/10", "archive.org/wayback/available", "web.archive.org/web/20241002030405id_/https://news.ycombinator.com/item"}) {
		t.Error(calls)
	}
	if p.Captured != "2024-10-02T03:04:05Z" || p.Source != "wayback" || p.Title != "Saved" || p.Body != "archived body" {
		t.Fatalf("%+v", p)
	}
}

func TestRemote(t *testing.T) {
	var calls []string
	c := stub(t, func(w http.ResponseWriter, r *http.Request) {
		calls = append(calls, r.Host)
		if r.Host == "api.perplexity.ai" {
			if r.Header.Get("Authorization") != "Bearer dummy" || r.URL.Path != "/v1/agent" {
				t.Error("API request")
			}
			fmt.Fprint(w, `{"output":[{"type":"fetch_url_results","contents":[{"title":"wrong","url":"https://example.com/?id=2","snippet":"wrong"},{"title":"saved","url":"https://example.com/?id=1","snippet":"actual content"}]}]}`)
			return
		}
		if r.Header.Get("Authorization") != "" {
			t.Error("auth outside API")
		}
		fmt.Fprint(w, fixture("spa-shell.html"))
	})
	p, e := Fetch(t.Context(), c, "https://example.com/?id=1", "dummy", Options{})
	if e != nil || p.Body != "actual content" || p.Source != "perplexity-fetch_url" || !slices.Equal(calls, []string{"example.com", "archive.org", "api.perplexity.ai"}) {
		t.Fatal(p, e, calls)
	}
}

func TestSteam(t *testing.T) {
	c := stub(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "GET" {
			if _, e := r.Cookie("birthtime"); e != nil {
				t.Error(e)
			}
			fmt.Fprint(w, fixture("steam-agecheck.html"))
			return
		}
		if r.FormValue("ageYear") != "1988" || r.FormValue("sessionid") != "abc123session" {
			t.Error("form")
		}
		fmt.Fprint(w, fixture("steam-app.html"))
	})
	p, e := Fetch(t.Context(), c, "https://store.steampowered.com/app/2200310/", "", Options{})
	if e != nil || p.Details["price"] != "$13.99" || p.Details["tags"] != "Mystery, Puzzle, Sci-fi" {
		t.Fatal(p, e)
	}
}

func TestMediaWikiAPI(t *testing.T) {
	c := stub(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/w/api.php" {
			w.WriteHeader(403)
			return
		}
		if r.URL.Query().Get("page") != "Anycast" {
			t.Error(r.URL)
		}
		fmt.Fprint(w, `{"parse":{"title":"Anycast","text":"<p>API article</p>"}}`)
	})
	p, e := Fetch(t.Context(), c, "https://en.wikipedia.org/wiki/Anycast", "", Options{})
	if e != nil || p.Source != "mediawiki-api" || p.Body != "API article" {
		t.Fatal(p, e)
	}
}

func TestOptions(t *testing.T) {
	c := stub(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" {
			t.Error("comment request")
		}
		fmt.Fprint(w, fixture("dcinside-view.html"))
	})
	p, e := Fetch(t.Context(), c, "https://gall.dcinside.com/board/view/?id=x&no=1", "", Options{NoLinks: true, NoComments: true})
	if e != nil || len(p.Links) != 0 || strings.Contains(p.Body, "https://") || !strings.Contains(p.Body, "공식 문서") {
		t.Fatal(p, e)
	}
}

func TestRejection(t *testing.T) {
	c := stub(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(503)
		fmt.Fprint(w, fixture("reddit-blocked.html"))
	})
	p, e := Fetch(t.Context(), c, "https://example.com", "", Options{})
	b, _ := json.Marshal(p)
	if e == nil || p != nil || strings.Contains(string(b)+e.Error(), "Just a moment") {
		t.Fatal(p, e)
	}
}

func TestReadable(t *testing.T) {
	for _, s := range []string{"%20", "%2F", "%AB%DE", "%E2%80%AE", "%E2%80%8B"} {
		if Readable("%ED%95%9C%EA%B8%80/"+s) != "한글/"+s {
			t.Error(s)
		}
	}
}

func TestMirrorMissingAndRevision(t *testing.T) {
	for _, rev := range []string{"", "?rev=42"} {
		var hosts []string
		c := stub(t, func(w http.ResponseWriter, r *http.Request) {
			hosts = append(hosts, r.Host)
			switch r.Host {
			case "www.namu.moe":
				fmt.Fprint(w, fixture("namu-mirror-missing.html"))
			case "archive.org":
				fmt.Fprint(w, `{"archived_snapshots":{"closest":{"available":true,"status":"200","url":"http://web.archive.org/web/20200101000000/https://namu.wiki/w/different"}}}`)
			default:
				w.WriteHeader(403)
			}
		})
		p, e := Fetch(t.Context(), c, "https://namu.wiki/w/test"+rev, "", Options{})
		if p != nil || e == nil || slices.Contains(hosts, "www.namu.moe") != (rev == "") || slices.Contains(hosts, "web.archive.org") {
			t.Error(hosts, p, e)
		}
	}
}

func TestOtherSources(t *testing.T) {
	for _, tc := range []struct{ url, markup, start, end string }{
		{"https://journals.sagepub.com/doi/full/10.1/ab", `<section class="hlFld-Abstract">abstract text</section><section class="hlFld-Fulltext"><div class="article-tools">noise</div>last paragraph</section>`, "abstract text", "last paragraph"},
		{"https://github.com/org/project", `<main><div>noise</div><article class="markdown-body"><p>project text</p><pre><code>a &lt; b</code></pre></article></main>`, "project text", "a < b"},
		{"https://www.chosun.com/news/story", `<script>Fusion.globalContent={"headlines":{"basic":"기사"},"content_elements":[{"type":"text","content":"첫 문장"},{"type":"list","items":["끝 문장"]}]};</script>`, "첫 문장", "끝 문장"},
		{"https://example.com/page", `<nav>noise</nav><article>first paragraph</article><aside><article>noise</article></aside><article>last paragraph</article>`, "first paragraph", "last paragraph"},
	} {
		t.Run(tc.url, func(t *testing.T) {
			c := stub(t, func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, tc.markup) })
			p, e := Fetch(t.Context(), c, tc.url, "", Options{})
			if e != nil || !strings.Contains(p.Body, tc.start) || !strings.Contains(p.Body, tc.end) || strings.Contains(p.Body, "noise") {
				t.Error(p, e)
			}
		})
	}
}
