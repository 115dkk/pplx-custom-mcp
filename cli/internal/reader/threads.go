package reader

import (
	"encoding/json"
	"encoding/xml"
	"fmt"
	"html"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

func unix(t int64) string {
	if t <= 0 {
		return ""
	}
	if t > 1e12 {
		t /= 1000
	}
	return time.Unix(t, 0).UTC().Format(time.RFC3339)
}

func (d *document) info(k string, v any) { d.Details[k] = fmt.Sprint(v) }

type hnItem struct {
	ID                                       int
	Story                                    int `json:"story_id"`
	Author, Title, URL, Text, Type, ObjectID string
	Created                                  string `json:"created_at"`
	Points                                   int
	Count                                    int `json:"num_comments"`
	Children, Hits                           []hnItem
}

func (d *document) hn(v hnItem) {
	d.Site = "Hacker News"
	if len(v.Hits) > 0 {
		d.Title = "Hacker News front page"
		var b strings.Builder
		for i, h := range v.Hits {
			fmt.Fprintf(&b, "%d. %s — %d points by %s, %d comments", i+1, d.link(html.UnescapeString(h.Title), h.URL), h.Points, h.Author, h.Count)
			if !d.NoLinks {
				fmt.Fprintf(&b, " — https://news.ycombinator.com/item?id=%s", h.ObjectID)
			}
			b.WriteByte('\n')
		}
		d.Body = b.String()
		return
	}
	if v.ID == 0 {
		return
	}
	d.Title = html.UnescapeString(v.Title)
	if d.Title == "" {
		d.Title = "Comment by " + first(v.Author, "deleted")
	}
	d.Author = v.Author
	d.Published = v.Created
	d.info("points", v.Points)
	d.Canonical = fmt.Sprintf("https://news.ycombinator.com/item?id=%d", v.ID)
	if v.URL != "" && !d.NoLinks {
		d.Body = "Link: " + Readable(v.URL) + "\n"
	}
	if v.Type == "comment" && v.Story != 0 && !d.NoLinks {
		d.Body += fmt.Sprintf("Story: https://news.ycombinator.com/item?id=%d\n", v.Story)
	}
	d.Body += d.fragment(v.Text)
	if d.Body == "" {
		d.Body = d.Title
	}
	var visit func([]hnItem, int)
	visit = func(children []hnItem, depth int) {
		for _, c := range children {
			if c.Author != "" || c.Text != "" {
				d.Comments = append(d.Comments, Comment{Author: first(c.Author, "deleted"), Date: c.Created, Text: d.fragment(c.Text), Depth: depth})
			}
			visit(c.Children, depth+1)
		}
	}
	if !d.NoComments {
		visit(v.Children, 0)
	}
}

type redditItem struct {
	Retrieved                                                    int64 `json:"retrieved_on"`
	ID, Author, Title, Selftext, Body, Subreddit, URL, Permalink string
	Score                                                        int
	Count                                                        int     `json:"num_comments"`
	Created                                                      float64 `json:"created_utc"`
	Self                                                         bool    `json:"is_self"`
	Replies                                                      json.RawMessage
	Meta                                                         struct {
		Retrieved int64 `json:"retrieved_2nd_on"`
		First     int64 `json:"retrieved_on"`
	} `json:"_meta"`
	Media   map[string]struct{ S struct{ U, Gif string } } `json:"media_metadata"`
	Gallery struct {
		Items []struct {
			ID string `json:"media_id"`
		}
	} `json:"gallery_data"`
}

type redditChild struct {
	Kind string
	Data redditItem
}

type redditList struct {
	Data struct{ Children []redditChild }
}

var imagePath = regexp.MustCompile(`(?i)\.(?:jpg|jpeg|png|webp|gif|avif)$`)

func (d *document) reddit(post redditItem, comments []redditChild) {
	if post.ID == "" {
		return
	}
	d.Site = "Reddit"
	d.Title = html.UnescapeString(post.Title)
	d.Author = "u/" + post.Author
	d.Published = unix(int64(post.Created))
	d.info("score", post.Score)
	d.info("comments", post.Count)
	d.info("subreddit", post.Subreddit)
	if u := d.resolve(post.Permalink); u != nil {
		d.Canonical = u.String()
	}
	d.Body = d.markdown(html.UnescapeString(post.Selftext))
	if !post.Self {
		if u := d.resolve(post.URL); u != nil && imagePath.MatchString(u.Path) {
			d.Body += "\n" + d.image(post.URL, "", false, false)
		} else if !d.NoLinks {
			d.Body += "\n" + post.URL
		}
	}
	for _, item := range post.Gallery.Items {
		m := post.Media[item.ID].S
		d.Body += "\n" + d.image(html.UnescapeString(first(m.Gif, m.U)), "", false, false)
	}
	if strings.TrimSpace(d.Body) == "" {
		d.Body = d.Title
	}
	if d.NoComments {
		return
	}
	var visit func([]redditChild, int)
	visit = func(items []redditChild, depth int) {
		for _, item := range items {
			if item.Kind != "t1" {
				continue
			}
			c := item.Data
			if c.Body != "" && c.Body != "[deleted]" && c.Body != "[removed]" {
				d.Comments = append(d.Comments, Comment{Author: "u/" + c.Author, Depth: depth, Date: unix(int64(c.Created)), Info: fmt.Sprintf("(%d)", c.Score), Text: d.markdown(html.UnescapeString(c.Body))})
			}
			var replies redditList
			if json.Unmarshal(c.Replies, &replies) == nil {
				visit(replies.Data.Children, depth+1)
			}
		}
	}
	visit(comments, 0)
}

func (d *document) listing(data []byte) {
	var v []redditList
	if json.Unmarshal(data, &v) != nil || len(v) == 0 || len(v[0].Data.Children) == 0 {
		return
	}
	var replies []redditChild
	if len(v) > 1 {
		replies = v[1].Data.Children
	}
	post := v[0].Data.Children[0].Data
	if m := postID.FindStringSubmatch(d.base.Path); m != nil && !strings.EqualFold(m[1], post.ID) {
		return
	}
	d.reddit(post, replies)
}

type stackItem struct {
	Title, Body, Link string
	Owner             struct {
		Name string `json:"display_name"`
	}
	Score    int
	Tags     []string
	Created  int64 `json:"creation_date"`
	Accepted bool  `json:"is_accepted"`
	Question int   `json:"question_id"`
	Answer   int   `json:"answer_id"`
	Count    int   `json:"answer_count"`
	Views    int   `json:"view_count"`
}

type stackResult struct {
	Items   []stackItem
	More    bool `json:"has_more"`
	Backoff int
}

func (d *document) stack(q stackItem, answers []stackItem, linked int) {
	d.Title = html.UnescapeString(q.Title)
	d.Author = html.UnescapeString(q.Owner.Name)
	d.Published = unix(q.Created)
	d.Canonical = q.Link
	d.info("score", q.Score)
	d.info("answers", q.Count)
	d.info("views", q.Views)
	d.info("tags", strings.Join(q.Tags, ", "))
	if u := d.resolve(q.Link); u != nil {
		d.base = u
	}
	d.Body = d.fragment(q.Body)
	if d.NoComments {
		return
	}
	for _, a := range answers {
		info := fmt.Sprintf("score %d", a.Score)
		if a.Accepted {
			info += " (accepted)"
		}
		if linked != 0 && a.Answer == linked {
			info += " (linked)"
		}
		d.Comments = append(d.Comments, Comment{Author: html.UnescapeString(a.Owner.Name), Date: unix(a.Created), Info: info, Text: d.fragment(a.Body)})
	}
}

func (d *document) feed(data []byte, id string) {
	var feed struct {
		Entries []struct {
			ID        string `xml:"id"`
			Body      string `xml:"summary"`
			Title     string `xml:"title"`
			Author    string `xml:"author>name"`
			Score     int    `xml:"rank"`
			Published string `xml:"published"`
		} `xml:"entry"`
	}
	if xml.Unmarshal(data, &feed) != nil {
		return
	}
	var q stackItem
	var a []stackItem
	for _, e := range feed.Entries {
		u, err := url.Parse(e.ID)
		if err != nil {
			continue
		}
		t, _ := time.Parse(time.RFC3339, e.Published)
		v := stackItem{Title: e.Title, Body: e.Body, Link: e.ID, Score: e.Score, Created: t.Unix()}
		v.Owner.Name = e.Author
		if u.Path == "/q/"+id {
			q = v
		} else if strings.HasPrefix(u.Path, "/a/") || strings.HasPrefix(u.Path, "/questions/"+id+"/-/") {
			v.Answer, _ = strconv.Atoi(first(u.Fragment, strings.TrimPrefix(u.Path, "/a/")))
			a = append(a, v)
		}
	}
	if q.Body == "" {
		return
	}
	slices.SortStableFunc(a, func(x, y stackItem) int { return y.Score - x.Score })
	q.Count = len(a)
	d.stack(q, a, 0)
	if len(feed.Entries) >= 30 {
		d.Warnings = append(d.Warnings, "피드에 최근 항목만 있어 오래된 답변이 빠졌을 수 있습니다.")
	}
}

type allura struct {
	Title, Text   string
	Modified      string `json:"mod_date"`
	Pages, Labels []string
	Attachments   []struct{ URL, Filename string }
}

func (d *document) allura(v allura) {
	d.Title = first(v.Title, strings.TrimSuffix(d.base.Path, "/"))
	d.Site = "SourceForge"
	d.Modified = v.Modified
	d.info("labels", strings.Join(v.Labels, ", "))
	d.Body = d.markdown(strings.TrimSpace(strings.TrimPrefix(v.Text, "[TOC]")))
	if d.Body == "" {
		for _, p := range v.Pages {
			d.Body += "- " + d.link(p, url.PathEscape(p)) + "\n"
		}
	}
	for _, att := range v.Attachments {
		if imagePath.MatchString(att.Filename) {
			d.Body += "\n" + d.image(att.URL, att.Filename, false, false)
		}
	}
}
