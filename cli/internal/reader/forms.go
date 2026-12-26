package reader

import (
	"context"
	"encoding/json"
	"fmt"
	"html"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"

	"github.com/115dkk/pplx-custom-mcp/cli/internal/netx"
)

func ageForm(root *node) *node {
	for n := range root.Descendants() {
		if n.Data != "form" {
			continue
		}
		if strings.Contains(strings.ToLower(attrs(n)+attr(n, "action")+attr(n, "name")), "agecheck") {
			return n
		}
		for f := range n.Descendants() {
			if attr(f, "name") == "ageYear" {
				return n
			}
		}
	}
	return nil
}

func steam(ctx context.Context, c *netx.Client, r *netx.Response, form *node, original string) (*netx.Response, error) {
	u, e := r.URL.Parse(attr(form, "action"))
	if e != nil || u.Host != "store.steampowered.com" || u.Scheme != "https" || r.URL.Host != u.Host {
		return nil, netx.ErrUnsafe
	}
	params := url.Values{}
	for n := range form.Descendants() {
		k := attr(n, "name")
		if k == "" {
			continue
		}
		switch n.Data {
		case "input":
			switch attr(n, "type") {
			case "file", "password", "button", "image", "reset":
				continue
			case "radio", "checkbox":
				if !has(n, "checked") {
					continue
				}
			}
			params.Add(k, attr(n, "value"))
		case "select":
			for v := range n.Descendants() {
				if v.Data == "option" && (!params.Has(k) || has(v, "selected")) {
					params.Set(k, first(attr(v, "value"), text(v)))
				}
			}
		}
	}
	params.Set("ageDay", "1")
	params.Set("ageMonth", "January")
	params.Set("ageYear", "1988")
	h := http.Header{"Content-Type": {"application/x-www-form-urlencoded"}, "Referer": {r.URL.String()}, "Origin": {"https://store.steampowered.com"}}
	payload := []byte(params.Encode())
	if strings.EqualFold(attr(form, "method"), "GET") {
		u.RawQuery = params.Encode()
		payload = nil
	}
	result, e := c.Do(ctx, u.String(), payload, h, netx.PageLimit)
	if e != nil {
		return nil, e
	}
	if strings.Contains(result.Header.Get("Content-Type"), "json") || strings.HasPrefix(strings.TrimSpace(result.Text()), "{") || ageForm(parse(result.Text())) != nil {
		return c.Get(ctx, original)
	}
	return result, nil
}

var gallType = regexp.MustCompile(`_GALLTYPE_["']?\s*[:=]\s*["']?([A-Z]{1,3})\b`)
var esno = regexp.MustCompile(`e_s_n_o["']?\s*[:=]\s*["']([0-9a-fA-F]{16,})`)
var mobile = regexp.MustCompile(`/board/([^/]+)/(\d+)`)

func (d *document) dcComments(ctx context.Context, c *netx.Client, root *node, raw string) {
	u := d.base
	id, no := u.Query().Get("id"), u.Query().Get("no")
	if m := mobile.FindStringSubmatch(u.Path); m != nil {
		id, no = m[1], m[2]
	}
	if id == "" || no == "" {
		return
	}
	gt := "G"
	if m := gallType.FindStringSubmatch(raw); m != nil {
		gt = m[1]
	} else {
		for k, v := range map[string]string{"/mgallery/": "M", "/mini/": "MI", "/person/": "P"} {
			if strings.Contains(u.Path, k) {
				gt = v
			}
		}
	}
	var token string
	for n := range root.Descendants() {
		if n.Data == "input" && attr(n, "name") == "e_s_n_o" {
			token = attr(n, "value")
			break
		}
	}
	if token == "" {
		if m := esno.FindStringSubmatch(raw); m != nil {
			token = m[1]
		}
	}
	fail := func() {
		d.Warnings = append(d.Warnings, "댓글을 모두 가져오지 못했습니다. 원문에서 댓글을 확인하세요.")
	}
	if token == "" {
		fail()
		return
	}
	const origin = "https://gall.dcinside.com"
	seg := map[string]string{"M": "mgallery/", "MI": "mini/", "P": "person/"}[gt]
	ref := origin + "/" + seg + "board/view/?id=" + url.QueryEscape(id) + "&no=" + url.QueryEscape(no)
	h := http.Header{"Content-Type": {"application/x-www-form-urlencoded; charset=UTF-8"}, "X-Requested-With": {"XMLHttpRequest"}, "Origin": {origin}, "Referer": {ref}, "Accept": {"application/json"}}
	seen := map[string]bool{}
	for page := 1; ; page++ {
		p := url.Values{"id": {id}, "no": {no}, "cmt_id": {id}, "cmt_no": {no}, "sort": {""}, "_GALLTYPE_": {gt}, "e_s_n_o": {token}, "comment_page": {strconv.Itoa(page)}}
		r, e := c.Do(ctx, origin+"/board/comment/", []byte(p.Encode()), h, netx.PageLimit)
		if e != nil {
			fail()
			return
		}
		var data struct {
			Total    json.Number `json:"total_cnt"`
			Comments []map[string]any
		}
		dec := json.NewDecoder(strings.NewReader(r.Text()))
		dec.UseNumber()
		if dec.Decode(&data) != nil {
			fail()
			return
		}
		total, _ := strconv.Atoi(data.Total.String())
		d.info("comment_total", total)
		if len(data.Comments) == 0 {
			if page == 1 && (total != 0 || data.Total == "") {
				fail()
			}
			return
		}
		added := false
		for _, v := range data.Comments {
			str := func(k string) string {
				if v[k] == nil {
					return ""
				}
				return fmt.Sprint(v[k])
			}
			name, memo, num := html.UnescapeString(str("name")), str("memo"), str("no")
			if str("del_yn") == "Y" || str("is_delete") == "1" || strings.Contains(strings.ToLower(memo), "comment_dory") || name == "댓글돌이" && (num == "" || num == "0") {
				continue
			}
			key := first(num, name+memo)
			if seen[key] {
				continue
			}
			seen[key] = true
			added = true
			body := d.fragment(memo)
			if body == "" && (str("voice") != "" || str("vr_type") != "") {
				body = "[보이스 리플]"
			}
			if body == "" {
				continue
			}
			depth, _ := strconv.Atoi(str("depth"))
			d.Comments = append(d.Comments, Comment{Author: name, Depth: max(0, depth), Text: body, Date: str("reg_date"), Info: first(str("user_id"), str("ip"))})
		}
		if total > 0 && page*100 >= total || total == 0 && len(data.Comments) < 100 {
			return
		}
		if !added {
			fail()
			return
		}
	}
}
