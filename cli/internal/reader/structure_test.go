package reader

import (
	"fmt"
	"net/http"
	"strings"
	"testing"
)

func TestStructureSurvives(t *testing.T) {
	c := stub(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		fmt.Fprint(w, `<title>t</title><main><h2>소제목</h2><p>본문 문장입니다.</p><ul><li>하나</li><li>둘</li></ul><table><tr><th>이름</th><th>값</th></tr><tr><td>가</td><td>1</td></tr></table></main>`)
	})
	page, e := Fetch(t.Context(), c, "https://example.com/a", "", Options{})
	if e != nil {
		t.Fatal(e)
	}
	for _, want := range []string{"## 소제목\n", "- 하나\n- 둘", "이름 | 값", "가 | 1"} {
		if !strings.Contains(page.Body, want) {
			t.Errorf("missing %q in %q", want, page.Body)
		}
	}
}

func TestShortCommentIsNotFurniture(t *testing.T) {
	d := &document{Options: Options{Mode: "balanced"}}
	for _, s := range []string{"더보기", "로그인", "공유하기"} {
		if got := d.fragment("<p>" + s + "</p>"); got != s {
			t.Errorf("comment %q became %q", s, got)
		}
	}
	if d.Mode != "balanced" {
		t.Error("mode leaked")
	}
}

func TestDeletedPageIsNotReportedAsBlocked(t *testing.T) {
	c := stub(t, func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(404) })
	_, e := Fetch(t.Context(), c, "https://gall.dcinside.com/board/view/?id=a&no=1", "", Options{})
	if e == nil || !strings.Contains(e.Error(), "삭제") || strings.Contains(e.Error(), "거부") {
		t.Fatal(e)
	}
}
