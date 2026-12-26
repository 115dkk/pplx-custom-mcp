package app

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/115dkk/pplx-custom-mcp/cli/internal/media"
	"github.com/115dkk/pplx-custom-mcp/cli/internal/netx"
	"github.com/115dkk/pplx-custom-mcp/cli/internal/reader"
)

const usage = `사용법:
  webread fetch [옵션] URL...
  webread image --out DIR URL...
  webread search [옵션] QUERY
  webread version`

type config struct {
	reader.Options
	cmd, version, key, dir string
	timeout                time.Duration
	workers                int
	images, json           bool
	rt                     http.RoundTripper
	budget                 media.Budget
}

type result struct {
	value   any
	text    string
	err     error
	partial bool
}

func redact(s, key string) string {
	if key != "" {
		return strings.ReplaceAll(s, key, "[redacted]")
	}
	return s
}

func Run(args []string, version, key string, out, stderr io.Writer, rt http.RoundTripper) int {
	key = strings.TrimSpace(key)
	fail := func(code int, message string) int { fmt.Fprintln(stderr, redact(message, key)); return code }
	if len(args) == 0 {
		return fail(2, usage)
	}
	if args[0] == "version" && len(args) == 1 {
		fmt.Fprintln(out, redact("webread "+version, key))
		return 0
	}
	if args[0] == "--help" || args[0] == "-h" {
		fmt.Fprintln(out, usage)
		return 0
	}
	c := config{cmd: args[0], version: version, key: key, rt: rt}
	var search filters
	flags := flag.NewFlagSet(c.cmd, flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	flags.BoolVar(&c.json, "json", false, "JSON으로 출력")
	flags.DurationVar(&c.timeout, "timeout", 60*time.Second, "URL당 제한 시간 (예: 30s)")
	switch c.cmd {
	case "fetch", "image":
		flags.StringVar(&c.dir, "out", "", "저장할 폴더")
		flags.IntVar(&c.workers, "concurrency", 4, "동시에 처리할 URL 수")
		if c.cmd == "fetch" {
			flags.BoolVar(&c.images, "images", false, "본문 이미지와 디시콘 저장 (--out 필요)")
			flags.BoolVar(&c.NoLinks, "no-links", false, "링크 주소 제외")
			flags.BoolVar(&c.NoComments, "no-comments", false, "댓글 제외")
			flags.StringVar(&c.Mode, "mode", "balanced", "strict, balanced, raw-ish 중 하나")
		}
	case "search":
		search.bind(flags)
	default:
		return fail(2, usage)
	}
	if e := flags.Parse(args[1:]); e != nil {
		if errors.Is(e, flag.ErrHelp) {
			flags.SetOutput(out)
			flags.PrintDefaults()
			return 0
		}
		return fail(2, "옵션을 확인하세요. webread "+c.cmd+" --help로 사용법을 볼 수 있습니다.")
	}
	if flags.NArg() == 0 || c.timeout <= 0 {
		return fail(2, usage)
	}
	if rt == nil {
		c.rt = netx.Transport()
	}
	if c.cmd == "search" {
		search.Query = strings.TrimSpace(strings.Join(flags.Args(), " "))
		if msg := search.validate(); msg != "" {
			return fail(2, msg)
		}
		if key == "" {
			return fail(3, "검색에는 PERPLEXITY_API_KEY가 필요합니다. 환경 변수에 키를 설정하세요.")
		}
		data, e := c.search(search)
		if e != nil {
			return fail(1, e.Error())
		}
		fmt.Fprintln(out, redact(data, key))
		return 0
	}
	if (c.images || c.cmd == "image") && c.dir == "" {
		return fail(2, "이미지를 저장할 폴더를 --out DIR로 지정하세요.")
	}
	if c.workers < 1 || c.cmd == "fetch" && !slices.Contains([]string{"strict", "balanced", "raw-ish"}, c.Mode) {
		return fail(2, "--concurrency는 양의 정수로, --mode는 strict, balanced, raw-ish 중 하나로 지정하세요.")
	}
	if c.dir != "" {
		if e := os.MkdirAll(c.dir, 0755); e != nil {
			return fail(1, "저장할 폴더를 만들지 못했습니다. 경로와 쓰기 권한을 확인하세요.")
		}
	}
	jobs := make(chan int)
	results := make([]result, flags.NArg())
	var wg sync.WaitGroup
	for range min(c.workers, len(results)) {
		wg.Go(func() {
			for i := range jobs {
				results[i] = c.run(flags.Arg(i), i)
			}
		})
	}
	for i := range results {
		jobs <- i
	}
	close(jobs)
	wg.Wait()
	failed, success := 0, 0
	values := []any{}
	for i, r := range results {
		if r.err != nil {
			fail(1, fmt.Sprintf("[%d] %s", i+1, r.err))
			failed++
			if !r.partial {
				continue
			}
		}
		success++
		if c.json {
			values = append(values, r.value)
		} else {
			fmt.Fprintln(out, redact(r.text, key))
		}
	}
	if c.json {
		var v any = values
		if len(results) == 1 && len(values) == 1 {
			v = values[0]
		}
		b, _ := json.MarshalIndent(v, "", "  ")
		fmt.Fprintln(out, redact(string(b), key))
	}
	if failed == 0 {
		return 0
	}
	if success == 0 {
		return 1
	}
	return 4
}

func header(p *reader.Page) string {
	var b strings.Builder
	fmt.Fprintf(&b, "# %s\nURL: %s\nFinal URL: %s\nSource: %s\nCaptured: %s\n", p.Title, reader.Readable(p.URL), reader.Readable(p.FinalURL), p.Source, p.Captured)
	for _, kv := range [][2]string{{"Author", p.Author}, {"Published", p.Published}, {"Modified", p.Modified}, {"Site", p.Site}, {"Description", p.Description}} {
		if kv[1] != "" {
			fmt.Fprintf(&b, "%s: %s\n", kv[0], kv[1])
		}
	}
	for _, k := range slices.Sorted(maps.Keys(p.Details)) {
		if p.Details[k] != "" {
			fmt.Fprintf(&b, "%s: %s\n", k, p.Details[k])
		}
	}
	fmt.Fprintf(&b, "글자 수: %d\n", p.Chars)
	for _, w := range p.Warnings {
		fmt.Fprintf(&b, "주의: %s\n", w)
	}
	b.WriteString("\n" + p.Body + "\n")
	return b.String()
}

var unsafeName = regexp.MustCompile(`[^a-zA-Z0-9_-]+`)

func directory(parent, raw string) (*os.Root, error) {
	u, e := netx.Parse(raw)
	if e != nil {
		return nil, e
	}
	host := unsafeName.ReplaceAllString(u.Hostname(), "-")
	hash := sha256.Sum256([]byte(raw))
	base := fmt.Sprintf("%s-%x", host[:min(80, len(host))], hash[:10])
	root, e := os.OpenRoot(parent)
	if e != nil {
		return nil, e
	}
	defer root.Close()
	for n := 0; ; n++ {
		name := base
		if n > 0 {
			name += "-" + strconv.Itoa(n)
		}
		if e = root.Mkdir(name, 0755); errors.Is(e, os.ErrExist) {
			continue
		}
		if e != nil {
			return nil, e
		}
		return root.OpenRoot(name)
	}
}

var writeError = errors.New("파일을 저장하지 못했습니다. 저장 공간과 폴더의 쓰기 권한을 확인하세요.")

func (c *config) run(raw string, index int) result {
	ctx, cancel := context.WithTimeout(context.Background(), c.timeout)
	defer cancel()
	client := netx.New(c.version, c.rt)
	if _, e := netx.Parse(raw); e != nil {
		return result{err: e}
	}
	if c.cmd == "image" {
		root, e := os.OpenRoot(c.dir)
		if e != nil {
			return result{err: writeError}
		}
		defer root.Close()
		im := reader.Image{ID: strconv.Itoa(index + 1), URL: raw}
		e = c.budget.Save(ctx, client, root, "", &im)
		if e != nil && im.File == "" {
			return result{err: e}
		}
		path := filepath.Join(c.dir, im.File)
		if im.Sheet != "" {
			path += "\n" + filepath.Join(c.dir, im.Sheet)
		}
		return result{value: im, text: path, partial: e != nil, err: e}
	}
	p, e := reader.Fetch(ctx, client, raw, c.key, c.Options)
	if e != nil {
		return result{err: e}
	}
	if c.dir == "" {
		if c.json {
			return result{value: p}
		}
		return result{text: header(p)}
	}
	root, e := directory(c.dir, raw)
	if e != nil {
		return result{err: writeError}
	}
	defer root.Close()
	p.Path = root.Name()
	if e = root.Mkdir("images", 0755); e != nil {
		return result{err: writeError}
	}
	var partial error
	if c.images {
		for i := range p.Images {
			if ctx.Err() != nil {
				partial = errors.New("이미지를 받는 도중 제한 시간이 지났습니다. --timeout 값을 늘려 보세요.")
				p.Warnings = append(p.Warnings, partial.Error())
				break
			}
			im := &p.Images[i]
			if err := c.budget.Save(ctx, client, root, "images/", im); err != nil {
				msg := fmt.Sprintf("이미지 %s: %s", im.ID, err)
				p.Warnings = append(p.Warnings, msg)
				partial = errors.New(msg)
			}
		}
	}
	if e = root.WriteFile("page.md", []byte(redact(header(p), c.key)), 0644); e != nil {
		return result{err: writeError}
	}
	p.Body = ""
	meta, _ := json.MarshalIndent(p, "", "  ")
	if e = root.WriteFile("meta.json", []byte(redact(string(meta), c.key)), 0644); e != nil {
		return result{err: writeError}
	}
	summary := map[string]any{"path": p.Path, "title": p.Title, "source": p.Source, "captured_at": p.Captured, "chars": p.Chars, "image_count": p.ImageCount, "warnings": p.Warnings}
	line := fmt.Sprintf("%s | %s | %s (%s) | %d자 | 이미지 %d개", p.Path, p.Title, p.Source, p.Captured, p.Chars, p.ImageCount)
	for _, w := range p.Warnings {
		line += "\n주의: " + w
	}
	return result{value: summary, text: line, err: partial, partial: partial != nil}
}
