package pty

import (
	"bytes"
	"unicode/utf8"
)

const (
	ringBytes     = 256 << 10
	chunkBytes    = 32 << 10
	alignmentScan = 4 << 10

	terminalReset = "\x1bc"
)

type ring struct {
	content []byte
	end     int64
}

func (r *ring) write(b []byte) {
	r.end += int64(len(b))
	r.content = append(r.content, b...)
	if len(r.content) >= 2*ringBytes {
		r.content = append([]byte(nil), r.content[len(r.content)-ringBytes:]...)
	}
}

func (r *ring) retained() []byte { return r.content[max(0, len(r.content)-ringBytes):] }

func (r *ring) read(offset int64) (chunk []byte, next int64) {
	retained := r.retained()
	start := r.end - int64(len(retained))
	if offset < start {
		skipped := aligned(retained)
		chunk = append(chunk, terminalReset...)
		offset, retained = start+int64(skipped), retained[skipped:]
	} else {
		retained = retained[offset-start:]
	}
	retained = retained[:min(len(retained), chunkBytes)]
	return append(chunk, retained...), offset + int64(len(retained))
}

func aligned(content []byte) int {
	scanned := content[:min(len(content), alignmentScan)]
	if newline := bytes.IndexByte(scanned, '\n'); newline >= 0 {
		return newline + 1
	}
	for i := range scanned {
		if utf8.RuneStart(scanned[i]) {
			return i
		}
	}
	return 0
}
