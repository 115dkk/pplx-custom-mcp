package app

import (
	"bytes"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/gif"
	"image/png"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type route func(*http.Request) (*http.Response, error)

func (f route) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
func server(t *testing.T, handler http.HandlerFunc) http.RoundTripper {
	s := httptest.NewServer(handler)
	t.Cleanup(s.Close)
	target, _ := url.Parse(s.URL)
	return route(func(r *http.Request) (*http.Response, error) {
		q := r.Clone(r.Context())
		q.URL.Host = target.Host
		q.URL.Scheme = target.Scheme
		q.Host = r.URL.Host
		return s.Client().Transport.RoundTrip(q)
	})
}

func run(t *testing.T, rt http.RoundTripper, code int, key string, args ...string) (string, string) {
	t.Helper()
	var out, err bytes.Buffer
	actual := Run(args, "test", key, &out, &err, rt)
	if actual != code || actual != 0 && err.Len() == 0 || key != "" && strings.Contains(out.String()+err.String(), key) {
		t.Fatalf("%v: code %d, stdout %.200s stderr %.200s", args, actual, out.String(), err.String())
	}
	return out.String(), err.String()
}

const secret = "dummy-test-key"

func TestCLI(t *testing.T) {
	rt := server(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Host == "api.perplexity.ai" {
			if r.Header.Get("Authorization") != "Bearer "+secret {
				t.Error("authorization")
			}
			var f filters
			if json.NewDecoder(r.Body).Decode(&f) != nil || f.Query != "reddit" || len(f.Domains) != 0 || f.Languages[0] != "ko" || f.Max != 5 {
				t.Error(f)
			}
			b, _ := os.ReadFile("../../../test/fixtures/perplexity-search.json")
			fmt.Fprint(w, strings.ReplaceAll(string(b), "Short note", secret))
			return
		}
		fmt.Fprint(w, "<article>"+strings.Repeat("본문", 20000)+"끝"+secret+"</article>")
	})
	run(t, rt, 0, "", "version")
	run(t, rt, 2, "", "image", "https://example.com")
	run(t, rt, 2, "", "fetch", "--images", "https://example.com")
	run(t, rt, 2, "", "fetch", "--mode", "wrong", "https://example.com")
	run(t, rt, 1, "", "fetch", "http://localhost")
	_, msg := run(t, rt, 3, "", "search", "test")
	if !strings.Contains(msg, "PERPLEXITY_API_KEY") {
		t.Error(msg)
	}
	out, _ := run(t, rt, 4, secret, "fetch", "https://example.com/ok", "http://127.0.0.1")
	if !strings.Contains(out, strings.Repeat("본문", 20000)+"끝") {
		t.Fatal("truncated")
	}
	run(t, rt, 2, secret, "search", "--domain", "a.com", "--exclude-domain", "b.com", "q")
	run(t, rt, 2, secret, "search", "--recency", "week", "--after", "01/01/2024", "q")
	out, _ = run(t, rt, 0, secret, "search", "--json", "--max", "5", "--lang", "ko", "reddit")
	if !json.Valid([]byte(out)) || strings.Contains(out, "duplicate") {
		t.Error(out)
	}
}

func TestImages(t *testing.T) {
	var animation bytes.Buffer
	pal := color.Palette{color.White, color.Black}
	a := image.NewPaletted(image.Rect(0, 0, 3, 3), pal)
	b := image.NewPaletted(a.Bounds(), pal)
	b.SetColorIndex(0, 0, 1)
	if e := gif.EncodeAll(&animation, &gif.GIF{Image: []*image.Paletted{a, b}, Delay: []int{10, 10}}); e != nil {
		t.Fatal(e)
	}
	rt := server(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/board/view/":
			fmt.Fprint(w, `<title>test</title><div class="write_div">body<img src="/a.png"><video data-gif="/b.gif"></video><img class="written_dccon" src="/dccon.php?no=A"><img class="written_dccon" src="/dccon.php?no=A"></div><input name="e_s_n_o" value="abc">`)
		case "/board/comment/":
			fmt.Fprint(w, `{"total_cnt":3,"comments":[{"no":1,"name":"writer","memo":"<img class='written_dccon' src='/dccon.php?no=B'>"},{"no":0,"name":"댓글돌이","memo":"spam"},{"no":2,"memo":"<b class='comment_dory'>spam</b>"}]}`)
		case "/b.gif":
			w.Write(animation.Bytes())
		default:
			if r.Header.Get("Referer") != "https://gall.dcinside.com/" {
				t.Error("referer")
			}
			png.Encode(w, a)
		}
	})
	dir := t.TempDir()
	out, _ := run(t, rt, 0, "", "fetch", "--json", "--images", "--out", dir, "https://gall.dcinside.com/board/view/?id=x&no=1")
	var summary struct{ Path string }
	if json.Unmarshal([]byte(out), &summary) != nil || strings.Contains(out, "body") {
		t.Fatal(out)
	}
	page, e := os.ReadFile(filepath.Join(summary.Path, "page.md"))
	if e != nil {
		t.Fatal(e)
	}
	for _, s := range []string{"[이미지 1]", "[이미지 2]", "[디시콘 D1]", "[디시콘 D2]"} {
		if !bytes.Contains(page, []byte(s)) {
			t.Error(string(page))
		}
	}
	if bytes.Contains(page, []byte("spam")) {
		t.Error("ad")
	}
	for _, name := range []string{"meta.json", "images/1.png", "images/2.gif", "images/2-sheet.png", "images/D1.png", "images/D2.png"} {
		data, e := os.ReadFile(filepath.Join(summary.Path, name))
		if e != nil {
			t.Fatal(e)
		}
		if strings.Contains(name, "sheet") {
			if _, e = png.Decode(bytes.NewReader(data)); e != nil {
				t.Error(e)
			}
		}
	}
	run(t, rt, 0, "", "image", "--out", dir, "https://example.com/b.gif")
	if _, e := os.Stat(filepath.Join(dir, "1-sheet.png")); e != nil {
		t.Error(e)
	}
}

func TestImageOutputCannotEscape(t *testing.T) {
	dir := t.TempDir()
	outside := filepath.Join(t.TempDir(), "outside.png")
	if e := os.Symlink(outside, filepath.Join(dir, "1.png")); e != nil {
		t.Skip(e)
	}
	rt := server(t, func(w http.ResponseWriter, r *http.Request) { png.Encode(w, image.NewRGBA(image.Rect(0, 0, 2, 2))) })
	run(t, rt, 1, "", "image", "--out", dir, "https://example.org/../../outside.png")
	if _, e := os.Stat(outside); !os.IsNotExist(e) {
		t.Fatal("wrote outside output directory")
	}
}

func TestSearchParameters(t *testing.T) {
	rt := server(t, func(w http.ResponseWriter, r *http.Request) {
		var f filters
		if json.NewDecoder(r.Body).Decode(&f) != nil || strings.Join(f.Domains, ",") != "-reddit.com,-example.org" || f.After != "02/02/2024" || f.Before != "03/01/2025" || f.Country != "KR" {
			t.Error(f)
		}
		w.WriteHeader(http.StatusUnauthorized)
		fmt.Fprint(w, secret)
	})
	run(t, rt, 1, secret, "search", "--exclude-domain", "reddit.com,example.org", "--after", "02/02/2024", "--before", "03/01/2025", "--country", "KR", "test")
}
