package reader

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/115dkk/pplx-custom-mcp/cli/internal/netx"
)

type router func(*http.Request) (*http.Response, error)

func (r router) RoundTrip(req *http.Request) (*http.Response, error) { return r(req) }
func stub(t *testing.T, fn http.HandlerFunc) *netx.Client {
	s := httptest.NewServer(fn)
	t.Cleanup(s.Close)
	target, _ := url.Parse(s.URL)
	return netx.New("test", router(func(r *http.Request) (*http.Response, error) {
		local := r.Clone(r.Context())
		local.Host = r.URL.Host
		local.URL.Scheme = target.Scheme
		local.URL.Host = target.Host
		res, e := s.Client().Transport.RoundTrip(local)
		if res != nil {
			res.Request = r
		}
		return res, e
	}))
}

func fixture(name string) string {
	b, e := os.ReadFile(filepath.Join("../../../test/fixtures", name))
	if e != nil {
		panic(e)
	}
	return string(b)
}

// Structure marks are this program's addition, so they are not part of the
// comparison; every word between them still is.
var markers = regexp.MustCompile(`(?m)^(?:#{1,6}|-|\|) | \|(?: |$)|\[이미지 \d+\]|` + "```" + `|\[https?://[^\]]+\]\(<https?://[^>]+>\)`)

func compactText(s string) string {
	return strings.Join(strings.Fields(markers.ReplaceAllString(s, "")), "")
}

func TestGoldens(t *testing.T) {
	paths, e := filepath.Glob("../../testdata/goldens/*.json")
	if e != nil || len(paths) < 17 {
		t.Fatal("regenerate goldens", e)
	}
	for _, p := range paths {
		name := strings.TrimSuffix(filepath.Base(p), ".json")
		t.Run(name, func(t *testing.T) {
			var want struct {
				URL, Title, Author string
				Body, Links        []string
				Comments           []struct {
					Author, Text string
					Depth        *int
				}
				DCCons []Image
			}
			b, e := os.ReadFile(p)
			if e != nil {
				t.Fatal(e)
			}
			if e = json.Unmarshal(b, &want); e != nil {
				t.Fatal(e)
			}
			c := stub(t, func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "text/html; charset=utf-8")
				var file string
				switch {
				case r.URL.Path == "/board/comment/":
					if r.FormValue("e_s_n_o") != "3eabbdc6c0dcbc9a0d" || r.FormValue("comment_page") != "1" || r.FormValue("_GALLTYPE_") != "G" || r.Header.Get("X-Requested-With") != "XMLHttpRequest" {
						t.Error("comment form")
					}
					file = "dcinside-comments.json"
				case r.Host == "hn.algolia.com":
					file = name + ".json"
				case r.Host == "api.stackexchange.com":
					if name == "stackexchange-feed" {
						w.WriteHeader(403)
						return
					}
					file = "stackexchange-question.json"
					if strings.HasSuffix(r.URL.Path, "/answers") {
						file = "stackexchange-answers.json"
					}
				case strings.HasPrefix(r.URL.Path, "/feeds/"):
					file = "stackexchange-feed.xml"
				case strings.HasPrefix(r.URL.Path, "/rest/"):
					file = "sourceforge-wiki.json"
				case r.Host == "www.namu.moe":
					file = "namu-mirror-article.html"
				case strings.HasSuffix(r.URL.Path, ".json") && name == "reddit-post":
					file = "reddit-post.json"
				case r.Host == "arctic-shift.photon-reddit.com":
					file = "reddit-archive-post.json"
					if strings.Contains(r.URL.Path, "comments") {
						file = "reddit-archive-comments.json"
					}
				case strings.HasPrefix(name, "reddit-"):
					file = "reddit-blocked.html"
				case strings.HasPrefix(name, "hn-") || strings.HasPrefix(name, "stackexchange-") || name == "namu-mirror-article" || name == "sourceforge-wiki":
					w.WriteHeader(403)
					return
				case r.Host == "archive.org":
					w.WriteHeader(404)
					return
				default:
					file = name + ".html"
				}
				fmt.Fprint(w, fixture(file))
			})
			got, e := Fetch(t.Context(), c, want.URL, "", Options{})
			if e != nil {
				t.Fatal(e)
			}
			if got.Title != want.Title || got.Author != want.Author {
				t.Errorf("got title %q author %q, expected %q %q", got.Title, got.Author, want.Title, want.Author)
			}
			rest := compactText(got.Body)
			for _, line := range want.Body {
				_, after, ok := strings.Cut(rest, compactText(line))
				if !ok {
					t.Errorf("missing sentence %q (next: %.160s)", line, rest)
					break
				}
				rest = after
			}
			for _, ad := range []string{"광고 영역입니다", "지워진놈", "tracker", "지하철 요금 인상 논의", "목차에만 있는", "절대 남으면 안", "Visualization of anycast", "엣지 노드 배치도", "Jump to content", "action=edit", "We use cookies"} {
				if strings.Contains(got.Body, ad) {
					t.Errorf("noise: %s", ad)
				}
			}
			if len(got.Comments) != len(want.Comments) {
				t.Fatalf("got %d comments, expected %d", len(got.Comments), len(want.Comments))
			}
			for i, v := range want.Comments {
				g := got.Comments[i]
				if v.Author != g.Author || v.Depth != nil && *v.Depth != g.Depth {
					t.Errorf("comment %d: %s depth %d", i, g.Author, g.Depth)
				}
				a, b := compactText(g.Text), compactText(v.Text)
				if a != b {
					j := 0
					for j < min(len(a), len(b)) && a[j] == b[j] {
						j++
					}
					t.Errorf("comment %d mismatch at %d: got %.120s want %.120s", i, j, a[j:], b[j:])
				}
			}
			for _, link := range want.Links {
				if !slices.Contains(got.Links, link) {
					t.Errorf("missing link %s", link)
				}
			}
			var dc []Image
			for _, im := range got.Images {
				if strings.HasPrefix(im.ID, "D") {
					dc = append(dc, im)
				}
			}
			if !slices.Equal(dc, want.DCCons) {
				t.Errorf("dccons %v, want %v", dc, want.DCCons)
			}
		})
	}
}
