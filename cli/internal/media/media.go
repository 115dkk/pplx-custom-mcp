package media

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"image"
	"image/gif"
	"image/png"
	"math"
	"net/http"
	"os"
	"strings"
	"sync"

	"github.com/115dkk/pplx-custom-mcp/cli/internal/netx"
	"github.com/115dkk/pplx-custom-mcp/cli/internal/reader"
	"golang.org/x/image/draw"
	"golang.org/x/image/font"
	"golang.org/x/image/font/basicfont"
	"golang.org/x/image/math/fixed"
)

const itemLimit = 32 << 20
const totalLimit = 512 << 20

type Budget struct {
	mu   sync.Mutex
	used int64
}

func (b *Budget) reserve(n int) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.used+int64(n) > totalLimit {
		return false
	}
	b.used += int64(n)
	return true
}

func (b *Budget) remaining() int64 {
	b.mu.Lock()
	defer b.mu.Unlock()
	return min(itemLimit, totalLimit-b.used)
}

func write(root *os.Root, name string, data []byte) error {
	f, e := root.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0644)
	if e != nil {
		return errors.New("이미지를 저장할 수 없습니다. 빈 폴더를 지정하고 쓰기 권한을 확인하세요")
	}
	_, e = f.Write(data)
	closeErr := f.Close()
	if e != nil || closeErr != nil {
		root.Remove(name)
		return errors.New("이미지를 끝까지 저장하지 못했습니다. 저장 공간을 확인하세요")
	}
	return nil
}

func extension(data []byte) string {
	switch http.DetectContentType(data) {
	case "image/png":
		return "png"
	case "image/jpeg":
		return "jpg"
	case "image/gif":
		return "gif"
	case "image/webp":
		return "webp"
	case "image/bmp":
		return "bmp"
	case "image/x-icon":
		return "ico"
	}
	if len(data) >= 12 && (string(data[4:12]) == "ftypavif" || string(data[4:12]) == "ftypavis") {
		return "avif"
	}
	return ""
}

func (b *Budget) Save(ctx context.Context, c *netx.Client, root *os.Root, prefix string, im *reader.Image) error {
	u, e := netx.Parse(im.URL)
	if e != nil {
		return e
	}
	h := http.Header{}
	if strings.HasSuffix(u.Hostname(), ".dcinside.com") || strings.HasSuffix(u.Hostname(), ".dcinside.co.kr") {
		h.Set("Referer", "https://gall.dcinside.com/")
	}
	limit := b.remaining()
	if limit == 0 {
		return netx.ErrSize
	}
	r, e := c.Do(ctx, im.URL, nil, h, limit)
	if e != nil {
		return e
	}
	ext := extension(r.Data)
	if ext == "" {
		return errors.New("이미지 형식을 확인할 수 없습니다. 그림 파일의 직접 주소를 입력하세요")
	}
	if !b.reserve(len(r.Data)) {
		return netx.ErrSize
	}
	name := prefix + im.ID + "." + ext
	if e = write(root, name, r.Data); e != nil {
		return e
	}
	im.File = name
	if ext != "gif" {
		return nil
	}
	data, e := sheet(r.Data)
	if e != nil {
		return e
	}
	if data == nil {
		return nil
	}
	if !b.reserve(len(data)) {
		return netx.ErrSize
	}
	name = prefix + im.ID + "-sheet.png"
	if e = write(root, name, data); e != nil {
		return e
	}
	im.Sheet = name
	return nil
}

// DecodeAll allocates all frame buffers before returning, so check their sizes first.
func safeGIF(b []byte) bool {
	if len(b) < 13 {
		return false
	}
	size := func(a []byte) int { return int(binary.LittleEndian.Uint16(a)) * int(binary.LittleEndian.Uint16(a[2:])) }
	palette := func(p byte) int {
		if p&128 == 0 {
			return 0
		}
		return 6 << (p & 7)
	}
	if size(b[6:]) > 16_000_000 {
		return false
	}
	i := 13 + palette(b[10])
	pixels := 0
	for i < len(b) {
		switch b[i] {
		case 0x3b:
			return true
		case 0x21:
			i += 2
		case 0x2c:
			if i+10 > len(b) {
				return false
			}
			pixels += size(b[i+5:]) + 1024
			if pixels > 128_000_000 {
				return false
			}
			i += 11 + palette(b[i+9])
		default:
			return false
		}
		for i < len(b) {
			n := int(b[i])
			i += n + 1
			if n == 0 {
				break
			}
		}
	}
	return false
}

func samples(delays []int) []int {
	count := min(9, len(delays))
	times := make([]int, len(delays))
	end := 0
	for i, v := range delays {
		times[i] = end
		if v < 2 {
			v = 10
		}
		end += v
	}
	out := make([]int, count)
	for i := 1; i < count; i++ {
		j := out[i-1] + 1
		target := end * i / count
		for j < len(times)-count+i && times[j+1] <= target {
			j++
		}
		out[i] = j
	}
	return out
}

func sheet(data []byte) ([]byte, error) {
	if !safeGIF(data) {
		return nil, errors.New("GIF가 너무 크거나 손상되어 장면 시트는 만들지 못했습니다. 저장한 원본을 확인하세요")
	}
	g, e := gif.DecodeAll(bytes.NewReader(data))
	if e != nil {
		return nil, errors.New("GIF를 읽지 못했습니다. 저장한 원본을 확인하세요")
	}
	if len(g.Image) < 2 {
		return nil, nil
	}
	picks := samples(g.Delay)
	w, h := g.Config.Width, g.Config.Height
	cols := int(math.Ceil(math.Sqrt(float64(len(picks)))))
	rows := (len(picks) + cols - 1) / cols
	ratio := min(1., 320./float64(max(w, h)))
	cw, ch := max(1, int(float64(w)*ratio)), max(1, int(float64(h)*ratio))
	stride := max(cw, 26) + 4
	grid := image.NewRGBA(image.Rect(0, 0, cols*stride, rows*(ch+20)))
	draw.Draw(grid, grid.Bounds(), image.White, image.Point{}, draw.Src)
	canvas := image.NewRGBA(image.Rect(0, 0, w, h))
	var prev *image.RGBA
	next := 0
	for i, frame := range g.Image {
		rect := frame.Bounds()
		if g.Disposal[i] == gif.DisposalPrevious {
			prev = image.NewRGBA(rect)
			draw.Draw(prev, rect, canvas, rect.Min, draw.Src)
		}
		draw.Draw(canvas, rect, frame, rect.Min, draw.Over)
		if i == picks[next] {
			x, y := next%cols*stride+2, next/cols*(ch+20)
			label := font.Drawer{Dst: grid, Src: image.Black, Face: basicfont.Face7x13, Dot: fixed.P(x, y+13)}
			label.DrawString(fmt.Sprint(next + 1))
			draw.ApproxBiLinear.Scale(grid, image.Rect(x, y+17, x+cw, y+17+ch), canvas, canvas.Bounds(), draw.Over, nil)
			next++
			if next == len(picks) {
				break
			}
		}
		switch g.Disposal[i] {
		case gif.DisposalPrevious:
			draw.Draw(canvas, rect, prev, rect.Min, draw.Src)
		case gif.DisposalBackground:
			draw.Draw(canvas, rect, image.Transparent, image.Point{}, draw.Src)
		}
	}
	var buf bytes.Buffer
	e = png.Encode(&buf, grid)
	return buf.Bytes(), e
}
