package media

import (
	"bytes"
	"image"
	"image/color"
	"image/gif"
	"image/png"
	"slices"
	"testing"
)

func TestSceneSheet(t *testing.T) {
	red, blue := color.RGBA{255, 0, 0, 255}, color.RGBA{0, 0, 255, 255}
	pal := color.Palette{color.Transparent, red, blue}
	frame := func(x, w int, c byte) *image.Paletted {
		p := image.NewPaletted(image.Rect(x, 0, x+w, 1), pal)
		for i := range p.Pix {
			p.Pix[i] = c
		}
		return p
	}
	g := gif.GIF{Image: []*image.Paletted{frame(0, 2, 1), frame(1, 1, 2), frame(0, 1, 2), frame(1, 1, 0)}, Delay: []int{0, 1, 20, 30}, Disposal: []byte{gif.DisposalNone, gif.DisposalPrevious, gif.DisposalBackground, gif.DisposalNone}}
	var b bytes.Buffer
	if e := gif.EncodeAll(&b, &g); e != nil {
		t.Fatal(e)
	}
	out, e := sheet(b.Bytes())
	if e != nil {
		t.Fatal(e)
	}
	grid, e := png.Decode(bytes.NewReader(out))
	if e != nil {
		t.Fatal(e)
	}
	for i, want := range [][2]color.RGBA{{red, red}, {red, blue}, {blue, red}, {{255, 255, 255, 255}, red}} {
		x, y := i%2*30+2, i/2*21
		for j, c := range want {
			if got := color.RGBAModel.Convert(grid.At(x+j, y+17)); got != c {
				t.Errorf("scene %d pixel %d: %v want %v", i+1, j, got, c)
			}
		}
		ink := false
		for a := 0; a < 8; a++ {
			for b := 0; b < 16; b++ {
				r, _, _, _ := grid.At(x+a, y+b).RGBA()
				if r < 65535 {
					ink = true
				}
			}
		}
		if !ink {
			t.Error("missing scene number", i+1)
		}
	}
	if _, e := sheet(b.Bytes()[:len(b.Bytes())-1]); e == nil {
		t.Error("accepted incomplete GIF")
	}
}

func TestLimits(t *testing.T) {
	b := Budget{}
	for i := 0; i < 16; i++ {
		if !b.reserve(itemLimit) {
			t.Fatal(i)
		}
	}
	if b.remaining() != 0 || b.reserve(1) {
		t.Error("total byte budget")
	}
	indices := samples([]int{1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12})
	if len(indices) != 9 || !slices.IsSorted(indices) || len(slices.Compact(indices)) != 9 {
		t.Error(indices)
	}
}
