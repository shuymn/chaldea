package tunnel

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os/exec"
	"time"
)

var errNotReady = errors.New("cloudflared has no connection to Cloudflare")

type Options struct {
	DataDir string
	Token   string
	Command func(ctx context.Context, binary, token string) (*exec.Cmd, error)
}

type timing struct {
	minBackoff   time.Duration
	maxBackoff   time.Duration
	stableUptime time.Duration

	readyInterval time.Duration
	readyTimeout  time.Duration
	minMisses     int
	maxMisses     int
}

var defaultTiming = timing{
	minBackoff: time.Second, maxBackoff: time.Minute, stableUptime: 30 * time.Second,
	readyInterval: 30 * time.Second, readyTimeout: 5 * time.Second, minMisses: 6, maxMisses: 60,
}

type Tunnel struct {
	Options
	timing
	installer installer
	tolerated int
}

func New(options Options) *Tunnel {
	return &Tunnel{Options: options, timing: defaultTiming, installer: newInstaller(options.DataDir)}
}

func (t *Tunnel) Run(ctx context.Context) {
	t.tolerated = t.minMisses
	for backoff := t.minBackoff; ; backoff = min(backoff*2, t.maxBackoff) {
		stable, err := t.attempt(ctx)
		if ctx.Err() != nil {
			return
		}
		if stable {
			backoff = t.minBackoff
		}
		slog.Warn("the tunnel is down", "error", err, "retry", backoff)
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
	}
}

func (t *Tunnel) attempt(ctx context.Context) (stable bool, err error) {
	binary, err := t.installer.install(ctx)
	if err != nil {
		return false, err
	}
	ctx, stop := context.WithCancelCause(ctx)
	defer stop(nil)
	cmd, err := t.Command(ctx, binary, t.Token)
	if err != nil {
		return false, err
	}
	out := &output{token: t.Token}
	cmd.Stdout, cmd.Stderr = out, out
	started := time.Now()
	if err := cmd.Start(); err != nil {
		return false, fmt.Errorf("start cloudflared: %w", err)
	}
	slog.Info("cloudflared started", "version", version, "pid", cmd.Process.Pid)

	watched := make(chan struct{})
	go func() {
		defer close(watched)
		t.watch(ctx, out, stop)
	}()
	cmd.Wait()
	out.flush()
	err = context.Cause(ctx)
	stop(nil)
	<-watched

	_, connected := out.state()
	stable = connected && time.Since(started) >= t.stableUptime
	if err == nil {
		err = fmt.Errorf("cloudflared exited: %s", cmd.ProcessState)
	}
	return stable, err
}

func (t *Tunnel) watch(ctx context.Context, out *output, stop context.CancelCauseFunc) {
	ticker := time.NewTicker(t.readyInterval)
	defer ticker.Stop()
	for misses := 0; ; {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		switch t.probe(ctx, out) {
		case http.StatusOK:
			misses, t.tolerated = 0, t.minMisses
		case http.StatusServiceUnavailable:
			misses++
		}
		if misses >= t.tolerated {
			t.tolerated = min(t.tolerated*2, t.maxMisses)
			stop(errNotReady)
			return
		}
	}
}

func (t *Tunnel) probe(ctx context.Context, out *output) int {
	metrics, connected := out.state()
	if metrics == "" {
		if connected {
			return 0
		}
		return http.StatusServiceUnavailable
	}
	ctx, cancel := context.WithTimeout(ctx, t.readyTimeout)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+metrics+"/ready", nil)
	if err != nil {
		return 0
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		return 0
	}
	response.Body.Close()
	return response.StatusCode
}
