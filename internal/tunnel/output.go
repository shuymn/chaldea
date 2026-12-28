package tunnel

import (
	"bytes"
	"context"
	"log/slog"
	"regexp"
	"strings"
	"sync"
)

const maxLineBytes = 64 << 10

var (
	metricsLine   = regexp.MustCompile(`\bStarting metrics server on (127\.0\.0\.1:\d+)/metrics\b`)
	connectedLine = regexp.MustCompile(`\bRegistered tunnel connection\b`)
	routineLine   = regexp.MustCompile(`\b(?:INF|DBG)\b`)
)

type output struct {
	token string

	line      []byte
	oversized bool

	mu        sync.Mutex
	metrics   string
	connected bool
}

func (o *output) Write(p []byte) (int, error) {
	for rest := p; len(rest) > 0; {
		line, remaining, ended := bytes.Cut(rest, []byte("\n"))
		if o.oversized = o.oversized || len(o.line)+len(line) > maxLineBytes; !o.oversized {
			o.line = append(o.line, line...)
		}
		if ended {
			o.flush()
		}
		rest = remaining
	}
	return len(p), nil
}

func (o *output) flush() {
	line := strings.TrimSpace(strings.ToValidUTF8(string(o.line), ""))
	oversized := o.oversized
	o.line, o.oversized = o.line[:0], false
	switch {
	case oversized:
		slog.Debug("an oversized cloudflared line was dropped")
	case line != "":
		o.record(strings.ReplaceAll(line, o.token, "[redacted]"))
	}
}

func (o *output) record(line string) {
	level := slog.LevelWarn
	switch {
	case connectedLine.MatchString(line):
		level = slog.LevelInfo
		o.mu.Lock()
		o.connected = true
		o.mu.Unlock()
	case routineLine.MatchString(line):
		level = slog.LevelDebug
		if match := metricsLine.FindStringSubmatch(line); match != nil {
			o.mu.Lock()
			o.metrics = match[1]
			o.mu.Unlock()
		}
	}
	slog.Log(context.Background(), level, "cloudflared", "line", line)
}

func (o *output) state() (metrics string, connected bool) {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.metrics, o.connected
}
