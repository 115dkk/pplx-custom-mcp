package netx

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"

	"golang.org/x/net/html"
	"golang.org/x/net/html/charset"
	"golang.org/x/net/publicsuffix"
	"golang.org/x/text/encoding/korean"
)

var ErrBlocked = errors.New("사이트가 자동 요청을 거부했습니다. 브라우저에서 글을 열어 본문을 복사하세요")
var ErrSize = errors.New("응답이 크기 한도를 넘었습니다. 더 작은 파일을 선택하세요")

// StatusError is an answer from the site itself, as opposed to a failed connection.
type StatusError int

func (e StatusError) Error() string {
	if e == http.StatusNotFound || e == http.StatusGone {
		return fmt.Sprintf("페이지가 없거나 삭제됐습니다 (HTTP %d)", int(e))
	}
	return fmt.Sprintf("사이트에서 페이지를 가져오지 못했습니다. 주소를 확인한 뒤 다시 시도하세요 (HTTP %d)", int(e))
}

type Client struct {
	http *http.Client
	ua   string
}

func New(version string, rt http.RoundTripper) *Client {
	if rt == nil {
		rt = Transport()
	}
	jar, _ := cookiejar.New(&cookiejar.Options{PublicSuffixList: publicsuffix.List})
	return &Client{&http.Client{Transport: rt, Jar: jar, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}, "webread/" + version + " (+https://github.com/115dkk/pplx-custom-mcp)"}
}

func (c *Client) SteamCookies(u *url.URL) {
	if u.Hostname() != "store.steampowered.com" {
		return
	}
	for k, v := range map[string]string{"birthtime": "568022401", "lastagecheckage": "1-January-1988", "wants_mature_content": "1", "mature_content": "1"} {
		c.http.Jar.SetCookies(u, []*http.Cookie{{Name: k, Value: v, Path: "/"}})
	}
}

type Response struct {
	URL    *url.URL
	Header http.Header
	Data   []byte
}

func (r *Response) Text() string {
	ct := strings.ToLower(r.Header.Get("Content-Type"))
	enc, name, certain := charset.DetermineEncoding(r.Data, ct)
	if strings.Contains(ct, "949") || strings.Contains(ct, "ks_c_5601") || name == "windows-1252" && !certain && !utf8.Valid(r.Data) {
		enc = korean.EUCKR
	} else if name == "utf-8" || !certain && utf8.Valid(r.Data) {
		return strings.TrimPrefix(string(r.Data), "\ufeff")
	}
	b, e := enc.NewDecoder().Bytes(r.Data)
	if e != nil {
		return string(r.Data)
	}
	return string(b)
}

var gateText = regexp.MustCompile(`(?i)^(?:please (?:wait for verification|enable javascript and cookies)|checking your browser|are you a robot|please (?:complete|solve) (?:the )?(?:re)?captcha|captcha (?:challenge|required|verification)|verify you are human|enter the characters you see|you.ve been blocked by network security)`)
var gateTitle = regexp.MustCompile(`(?i)^(?:just a moment(?:\.{3}|…)?|attention required!?\s*\|\s*cloudflare|(?:re)?captcha(?: challenge| required| verification)?|verify (?:that )?you are human|security verification|access denied|robot check)\s*$`)

var cloudflareTitle = regexp.MustCompile(`(?i)^(?:just a moment(?:\.{3}|…)?|attention required!?\s*\|\s*cloudflare)\s*$`)

// A real page may embed a captcha in its comment form or carry Cloudflare's
// passive scripts, so those marks only count when there is no page around them.
const gatePageRunes = 1500

// Challenge reports whether s is a bot check rather than the requested page.
func Challenge(s string) bool {
	s = strings.TrimSpace(s)
	if gateTitle.MatchString(strings.TrimSpace(strings.SplitN(s, "\n", 2)[0])) {
		return true
	}
	z := html.NewTokenizer(strings.NewReader(s))
	marked, visible := false, 0
	var current string
	for {
		switch z.Next() {
		case html.ErrorToken:
			return marked && visible < gatePageRunes
		case html.StartTagToken, html.SelfClosingTagToken:
			tok := z.Token()
			current = tok.Data
			for _, a := range tok.Attr {
				switch a.Key {
				case "data-sitekey":
					marked = true
				case "class", "id", "src", "action":
					v := strings.ToLower(a.Val)
					if strings.Contains(v, "/cdn-cgi/challenge-platform/") || strings.Contains(v, "cf-chl-") || strings.Contains(v, "cf-turnstile") || strings.Contains(v, "challenge-form") || strings.Contains(v, "captcha") && tok.Data != "script" {
						marked = true
					}
				}
			}
		case html.TextToken:
			if current == "script" || current == "style" {
				continue
			}
			t := strings.TrimSpace(string(z.Text()))
			if current == "title" && cloudflareTitle.MatchString(t) {
				return true
			}
			visible += utf8.RuneCountInString(t)
			if gateTitle.MatchString(t) || gateText.MatchString(t) || (current == "title" || current == "h1") && strings.Contains(strings.ToLower(t), "captcha verification") {
				marked = true
			}
		case html.EndTagToken:
			current = ""
		}
	}
}

func retryAfter(s string) (time.Duration, bool) {
	if n, e := strconv.Atoi(s); e == nil {
		return time.Duration(n) * time.Second, n >= 0 && n <= 10
	}
	if t, e := http.ParseTime(s); e == nil {
		d := max(0, time.Until(t))
		return d, d <= 10*time.Second
	}
	return 0, false
}

func transient(e error) bool {
	return errors.Is(e, io.EOF) || errors.Is(e, io.ErrUnexpectedEOF) || errors.Is(e, syscall.ECONNRESET) || errors.Is(e, syscall.EPIPE)
}

func requestError(ctx context.Context, err error) error {
	if errors.Is(err, ErrUnsafe) {
		return ErrUnsafe
	}
	if ctx.Err() != nil {
		return errors.New("요청 시간이 지났습니다. --timeout 값을 늘려 보세요")
	}
	var dns *net.DNSError
	if errors.As(err, &dns) {
		return errors.New("도메인의 IP 주소를 찾지 못했습니다. 주소와 DNS 설정을 확인하세요")
	}
	return errors.New("사이트에 연결하지 못했습니다. 인터넷 연결과 주소를 확인한 뒤 다시 시도하세요")
}

const PageLimit = 128 << 20

func (c *Client) Get(ctx context.Context, raw string) (*Response, error) {
	return c.Do(ctx, raw, nil, nil, PageLimit)
}

func (c *Client) Do(ctx context.Context, raw string, body []byte, h http.Header, limit int64) (*Response, error) {
	u, e := Parse(raw)
	if e != nil {
		return nil, e
	}
	method := "GET"
	if body != nil {
		method = "POST"
	}
	retried := false
	for redirects := 0; redirects <= 10; {
		req, err := http.NewRequestWithContext(ctx, method, u.String(), bytes.NewReader(body))
		if err != nil {
			return nil, ErrUnsafe
		}
		if h != nil {
			req.Header = h.Clone()
		}
		req.Header.Set("User-Agent", c.ua)
		req = req.WithContext(context.WithValue(req.Context(), uaKey{}, c.ua))
		res, err := c.http.Do(req)
		var data []byte
		if err == nil {
			if _, ok := res.Header["Cf-Mitigated"]; ok {
				res.Body.Close()
				return nil, ErrBlocked
			}
			data, err = io.ReadAll(io.LimitReader(res.Body, limit+1))
			res.Body.Close()
			if int64(len(data)) > limit {
				return nil, ErrSize
			}
			if !strings.HasPrefix(http.DetectContentType(data), "image/") && Challenge(string(data)) {
				return nil, ErrBlocked
			}
		}
		if err != nil {
			if !retried && transient(err) {
				retried = true
				continue
			}
			return nil, requestError(ctx, err)
		}
		status := res.StatusCode
		switch status {
		case 301, 302, 303, 307, 308:
			next, err := res.Location()
			if err != nil || Validate(next) != nil {
				return nil, ErrUnsafe
			}
			if h.Get("Authorization") != "" {
				return nil, ErrUnsafe
			}
			if u.Scheme != next.Scheme || !strings.EqualFold(u.Host, next.Host) {
				if body != nil && (status == 307 || status == 308) {
					return nil, ErrUnsafe
				}
				h = nil
			}
			if status != 307 && status != 308 {
				method = "GET"
				body = nil
				h = nil
			}
			u = next
			redirects++
			continue
		case 429, 502, 503, 504:
			d, ok := retryAfter(res.Header.Get("Retry-After"))
			if !retried && (status != 429 || ok) {
				retried = true
				if status == 429 {
					select {
					case <-ctx.Done():
						return nil, requestError(ctx, ctx.Err())
					case <-time.After(d):
					}
				}
				continue
			}
		}
		if status == 429 {
			return nil, errors.New("사이트가 요청 수를 제한했습니다. 잠시 후 다시 시도하세요 (HTTP 429)")
		}
		if status < 200 || status >= 300 {
			return nil, StatusError(status)
		}
		return &Response{u, res.Header, data}, nil
	}
	return nil, errors.New("다른 주소로 너무 많이 이동했습니다. 최종 주소를 입력하세요")
}

func (c *Client) API(ctx context.Context, path, key string, in, out any) error {
	data, e := json.Marshal(in)
	if e != nil {
		return e
	}
	r, e := c.Do(ctx, "https://api.perplexity.ai/"+path, data, http.Header{"Content-Type": {"application/json"}, "Authorization": {"Bearer " + key}}, PageLimit)
	if e != nil {
		return e
	}
	if json.Unmarshal(r.Data, out) != nil {
		return errors.New("Perplexity 응답을 읽지 못했습니다. 잠시 후 다시 시도하세요")
	}
	return nil
}
