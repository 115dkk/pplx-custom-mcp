package reader

import (
	"context"
	"errors"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/115dkk/pplx-custom-mcp/cli/internal/netx"
)

// Never allow a live smoke test to follow redirects, issue retries or contact a fallback.
func TestLiveOnce(t *testing.T) {
	if os.Getenv("WEBREAD_LIVE_ONCE") != "1" {
		t.Skip("offline")
	}
	for _, raw := range []string{"https://example.com", "https://en.wikipedia.org/wiki/Anycast", "https://news.ycombinator.com/item?id=8863"} {
		t.Run(raw, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
			defer cancel()
			rt := netx.Transport()
			sent := false
			c := netx.New("dev", router(func(r *http.Request) (*http.Response, error) {
				if sent || r.URL.String() != raw {
					return nil, errors.New("not in smoke test")
				}
				sent = true
				resp, err := rt.RoundTrip(r)
				if err != nil {
					t.Logf("transport: %T", err)
				} else {
					t.Log(resp.Status)
				}
				return resp, err
			}))
			p, e := Fetch(ctx, c, raw, "", Options{})
			if e != nil {
				t.Fatal(e)
			}
			t.Logf("%q source=%s chars=%d comments=%d links=%d first=%.125q", p.Title, p.Source, p.Chars, len(p.Comments), len(p.Links), strings.TrimSpace(p.Body))
		})
	}
}
