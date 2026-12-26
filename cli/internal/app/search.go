package app

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/115dkk/pplx-custom-mcp/cli/internal/netx"
	"github.com/115dkk/pplx-custom-mcp/cli/internal/reader"
)

type filters struct {
	Query     string   `json:"query"`
	Max       int      `json:"max_results"`
	Tokens    int      `json:"max_tokens_per_page"`
	Domains   []string `json:"search_domain_filter,omitempty"`
	Languages []string `json:"search_language_filter,omitempty"`
	Recency   string   `json:"search_recency_filter,omitempty"`
	Country   string   `json:"country,omitempty"`
	After     string   `json:"search_after_date_filter,omitempty"`
	Before    string   `json:"search_before_date_filter,omitempty"`
}

func (f *filters) bind(fs *flag.FlagSet) {
	f.Tokens = 256
	fs.IntVar(&f.Max, "max", 10, "결과 수 (1~20)")
	fs.StringVar(&f.Country, "country", "", "국가 코드 (예: KR)")
	fs.StringVar(&f.After, "after", "", "발행일 하한 (MM/DD/YYYY)")
	fs.StringVar(&f.Before, "before", "", "발행일 상한 (MM/DD/YYYY)")
	fs.StringVar(&f.Recency, "recency", "", "hour, day, week, month, year 중 하나")
	list := func(dst *[]string, prefix string) func(string) error {
		return func(v string) error {
			for s := range strings.SplitSeq(v, ",") {
				*dst = append(*dst, prefix+strings.TrimSpace(s))
			}
			return nil
		}
	}
	fs.Func("domain", "포함할 도메인 (쉼표로 구분)", list(&f.Domains, ""))
	fs.Func("exclude-domain", "제외할 도메인 (쉼표로 구분)", list(&f.Domains, "-"))
	fs.Func("lang", "언어 코드 (예: ko,en)", list(&f.Languages, ""))
}

func (f filters) validate() string {
	if f.Query == "" || f.Max < 1 || f.Max > 20 {
		return "검색어를 입력하고 --max는 1부터 20 사이로 지정하세요."
	}
	if f.Recency != "" && (!slices.Contains([]string{"hour", "day", "week", "month", "year"}, f.Recency) || f.Before != "" || f.After != "") {
		return "--recency는 날짜 필터와 함께 쓸 수 없습니다. hour, day, week, month, year 중 하나만 지정하세요."
	}
	for _, s := range []string{f.After, f.Before} {
		if _, e := time.Parse("1/2/2006", s); s != "" && e != nil {
			return "날짜를 MM/DD/YYYY 형식으로 입력하세요."
		}
	}
	if len(f.Domains) > 20 || len(f.Languages) > 10 {
		return "도메인은 20개, 언어는 10개까지 지정하세요."
	}
	for _, d := range f.Domains {
		if strings.HasPrefix(d, "-") != strings.HasPrefix(f.Domains[0], "-") || !regexp.MustCompile(`^-?[a-zA-Z0-9.][a-zA-Z0-9.\-]*$`).MatchString(d) {
			return "--domain과 --exclude-domain 중 하나만 쓰고 도메인 이름만 입력하세요."
		}
	}
	for _, l := range f.Languages {
		if !regexp.MustCompile(`^[a-z]{2}$`).MatchString(l) {
			return "언어 코드는 ko처럼 소문자 두 글자로 입력하세요."
		}
	}
	if f.Country != "" && !regexp.MustCompile(`^[a-zA-Z]{2}$`).MatchString(f.Country) {
		return "국가 코드는 KR처럼 두 글자로 입력하세요."
	}
	return ""
}

type hit struct {
	Title   string `json:"title"`
	URL     string `json:"url"`
	Snippet string `json:"snippet,omitempty"`
	Date    string `json:"date,omitempty"`
	Updated string `json:"last_updated,omitempty"`
}

func (c *config) search(f filters) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), c.timeout)
	defer cancel()
	var data struct {
		Results []hit `json:"results"`
	}
	if e := netx.New(c.version, c.rt).API(ctx, "search", c.key, f, &data); e != nil {
		return "", e
	}
	seen := map[string]bool{}
	var b strings.Builder
	hits := []hit{}
	for _, item := range data.Results {
		u, e := url.Parse(item.URL)
		if e != nil {
			continue
		}
		key := strings.TrimPrefix(strings.ToLower(u.Host), "www.") + strings.TrimSuffix(u.Path, "/") + "?" + u.Query().Encode()
		if seen[key] {
			continue
		}
		seen[key] = true
		hits = append(hits, item)
		fmt.Fprintf(&b, "[%d] %s %s\n%s\n%s\n\n", len(hits), item.Title, item.Date, reader.Readable(item.URL), item.Snippet)
		if len(hits) == f.Max {
			break
		}
	}
	if c.json {
		data.Results = hits
		v, e := json.MarshalIndent(data, "", "  ")
		return string(v), e
	}
	if len(hits) == 0 {
		return "검색 결과가 없습니다. 검색어를 줄이거나 필터를 빼고 다시 시도하세요.", nil
	}
	return strings.TrimSpace(b.String()), nil
}
