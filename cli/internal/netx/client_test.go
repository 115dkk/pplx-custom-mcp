package netx

import (
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"

	"golang.org/x/text/encoding/korean"
)

type route func(*http.Request) (*http.Response, error)

func (f route) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
func TestPolicy(t *testing.T) {
	for _, raw := range []string{"ftp://example.com",
		"http://u:p@example.com",
		"http://127.1",
		"http://127.0.0.1.",
		"http://2130706433",
		"http://0x7f.1",
		"http://[::1]",
		"http://[::ffff:127.0.0.1]",
		"http://[fc00::1]",
		"http://[fe80::123]",
		"http://169.254.169.254/latest/meta-data/",
		"http://metadata.google.internal",
		"http://foo.localhost",
		"http://LOCALHOST.",
		"http://192.168.1.1",
		"http://10.0.1.2",
		"http://172.16.0.1",
		"http://100.127.0.1",
		"http://[2002:7f00::1]",
		"http://168.63.129.16"} {
		if _, e := Parse(raw); !errors.Is(e, ErrUnsafe) {
			t.Error(raw)
		}
	}
	for _, raw := range []string{"https://example.com",
		"http://8.8.8.8",
		"https://[2606:4700:4700::1111]/",
		"https://한글.kr/경로"} {
		if _, e := Parse(raw); e != nil {
			t.Error(raw, e)
		}
	}
	if _, e := dial(t.Context(), "tcp", "127.0.0.1:80"); !errors.Is(e, ErrUnsafe) {
		t.Fatal(e)
	}
}

func TestRequests(t *testing.T) {
	for _, tc := range []struct {
		name        string
		status      int
		after, body string
		count       int
		success     bool
	}{
		{"503", 503, "", "temporary", 2, true},
		{"502", 502, "", "temporary", 2, true},
		{"504", 504, "", "temporary", 2, true},
		{"429", 429, "0", "", 2, true},
		{"missing", 429, "", "", 1, false},
		{"long", 429, "11", "", 1, false},
		{"persistent", 503, "", "", 2, false},
		{"redirect", 302, "", "", 1, false},
		{"gate", 503, "", "<title>Just a moment...</title>secret", 1, false},
		{"cf", 200, "", "<title>Attention Required! | Cloudflare</title>", 1, false},
		{"header", 503, "", "", 1, false},
		{"captcha", 200, "", "<form id='captcha'></form>", 1, false},
		{"script", 200, "", "<script>let captcha = true</script><article>safe</article>", 1, true},
		{"auth", 307, "", "", 1, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var count atomic.Int32
			s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.UserAgent() != "webread/test (+https://github.com/115dkk/pplx-custom-mcp)" {
					t.Error(r.UserAgent())
				}
				for name := range r.Header {
					if strings.HasPrefix(strings.ToLower(name), "sec-") {
						t.Error(name)
					}
				}
				if count.Add(1) > 1 && tc.name != "persistent" {
					fmt.Fprint(w, "ok")
					return
				}
				if tc.name == "header" {
					w.Header().Set("Cf-Mitigated", "challenge")
				}
				if tc.name == "redirect" {
					w.Header().Set("Location",
						"http://169.254.169.254/")
				}
				if tc.name == "auth" {
					w.Header().Set("Location",
						"https://other.example.org/")
				}
				w.Header().Set("Retry-After", tc.after)
				w.WriteHeader(tc.status)
				fmt.Fprint(w, tc.body)
			}))
			defer s.Close()
			target, _ := url.Parse(s.URL)
			c := New("test", route(func(r *http.Request) (*http.Response, error) {
				local := r.Clone(r.Context())
				local.URL = target
				return s.Client().Transport.RoundTrip(local)
			}))
			h := http.Header{}
			if tc.name == "auth" {
				h.Set("Authorization", "Bearer dummy")
			}
			res, e := c.Do(t.Context(), "https://example.com/", nil, h, PageLimit)
			if tc.success != (e == nil) || int(count.Load()) != tc.count || e != nil && res != nil {
				t.Errorf("count=%d err=%v result=%v", count.Load(), e, res)
			}
		})
	}
}

func TestDisconnect(t *testing.T) {
	count := 0
	c := New("test", route(func(*http.Request) (*http.Response, error) { count++; return nil, io.ErrUnexpectedEOF }))
	if _, e := c.Get(t.Context(), "https://example.com"); e == nil || count != 2 {
		t.Fatal(count, e)
	}
}

func TestKorean(t *testing.T) {
	const s = "갤러리에서 글을 읽었습니다. 뷁"
	data, e := korean.EUCKR.NewEncoder().Bytes([]byte(s))
	if e != nil {
		t.Fatal(e)
	}
	for _, name := range []string{"EUC-KR", "cp949", "windows-949", ""} {
		r := Response{Header: http.Header{"Content-Type": {"text/html; charset=" + name}}, Data: data}
		if r.Text() != s {
			t.Error(name, r.Text())
		}
	}
}

func TestChallengeNeedsMoreThanACaptchaField(t *testing.T) {
	const field = `<title>글 제목</title><input type="hidden" id="kcaptcha_use" value="N"><script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script>`
	if Challenge(field + "<article>" + strings.Repeat("본문입니다. ", 400) + "</article>") {
		t.Error("a readable post with a captcha field was refused")
	}
	if !Challenge(field + "<p>확인 중</p>") {
		t.Error("a page that is only a check was accepted")
	}
	if !Challenge("<title>Just a moment...</title>" + strings.Repeat("filler ", 1000)) {
		t.Error("a Cloudflare title must always count")
	}
}
