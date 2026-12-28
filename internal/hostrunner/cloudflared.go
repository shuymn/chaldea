package hostrunner

import (
	"context"
	"os/exec"
	"syscall"
	"time"

	"github.com/shuymn/chaldea/internal/config"
)

const (
	cloudflaredGracePeriod = "3s"
	cloudflaredStopTimeout = 5 * time.Second

	// The shell becomes cloudflared; the subshell reads EOF once the daemon is gone and kills the process group.
	cloudflaredScript = `exec 3<&0 </dev/null
(read -r _ <&3; kill -KILL 0) >/dev/null 2>&1 &
exec "$0" "$@" 3<&-`
)

func Cloudflared(ctx context.Context, binary, token string) (*exec.Cmd, error) {
	cmd := exec.CommandContext(ctx, "/bin/sh", "-c", cloudflaredScript, binary,
		"tunnel", "--no-autoupdate", "--loglevel", "info", "--output", "default", "--metrics", "127.0.0.1:0", "run")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return cmd.Process.Signal(syscall.SIGTERM) }
	cmd.WaitDelay = cloudflaredStopTimeout
	// cloudflared refuses to start when an inherited GODEBUG names a setting its Go version removed.
	cmd.Env = config.ChildEnviron(append(cmd.Environ(),
		"TUNNEL_TOKEN="+token, "TUNNEL_GRACE_PERIOD="+cloudflaredGracePeriod, "GODEBUG="))
	_, err := cmd.StdinPipe()
	return cmd, err
}
