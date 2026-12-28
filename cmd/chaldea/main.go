package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"github.com/shuymn/chaldea/internal/acp"
	"github.com/shuymn/chaldea/internal/attachments"
	"github.com/shuymn/chaldea/internal/auth"
	"github.com/shuymn/chaldea/internal/config"
	"github.com/shuymn/chaldea/internal/hostrunner"
	"github.com/shuymn/chaldea/internal/mcp"
	"github.com/shuymn/chaldea/internal/server"
	"github.com/shuymn/chaldea/internal/store"
	"github.com/shuymn/chaldea/internal/tunnel"
	"github.com/shuymn/chaldea/web"
)

const (
	dataDirVariable = "CHALDEA_DATA_DIR"

	readHeaderTimeout = 10 * time.Second
	shutdownTimeout   = 10 * time.Second
)

type options struct {
	listen      string
	dataDir     string
	configDir   string
	deviceToken string
	version     bool
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	context.AfterFunc(ctx, stop)

	home, err := os.UserHomeDir()
	if err == nil {
		err = execute(ctx, os.Args[1:], home, os.Stdout, os.Stderr)
	}
	if errors.Is(err, flag.ErrHelp) {
		return
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "chaldea:", err)
		os.Exit(1)
	}
}

func execute(ctx context.Context, args []string, home string, stdout, stderr io.Writer) error {
	opts, err := parseOptions(args, os.Getenv, home, stderr)
	if err != nil {
		return err
	}
	if opts.version {
		_, err := fmt.Fprintln(stdout, config.Version)
		return err
	}
	return run(ctx, opts, stdout)
}

func parseOptions(args []string, getenv func(string) string, home string, stderr io.Writer) (options, error) {
	envOr := func(name, fallback string) string {
		if value := getenv(name); value != "" {
			return value
		}
		return fallback
	}

	var opts options
	flags := flag.NewFlagSet("chaldea", flag.ContinueOnError)
	flags.SetOutput(stderr)
	flags.StringVar(&opts.listen, "listen", "", "listen address (default listen in server.json, or "+config.DefaultListen+")")
	flags.StringVar(&opts.dataDir, "data-dir", envOr(dataDirVariable, filepath.Join(home, ".local", "share", "chaldea")), "data directory ("+dataDirVariable+")")
	flags.StringVar(&opts.configDir, "config-dir", envOr("CHALDEA_CONFIG_DIR", filepath.Join(home, ".config", "chaldea")), "configuration directory (CHALDEA_CONFIG_DIR)")
	flags.StringVar(&opts.deviceToken, "device-token", "", "bearer token for remote access ("+config.DeviceTokenVariable+")")
	flags.BoolVar(&opts.version, "version", false, "print the version and exit")
	if err := flags.Parse(args); err != nil {
		return options{}, err
	}
	if flags.NArg() > 0 {
		return options{}, fmt.Errorf("unexpected argument: %s", flags.Arg(0))
	}
	if opts.deviceToken == "" {
		opts.deviceToken = getenv(config.DeviceTokenVariable)
	}

	for _, dir := range []*string{&opts.dataDir, &opts.configDir} {
		if *dir == "" {
			return options{}, errors.New("data and configuration directories must not be empty")
		}
		absolute, err := filepath.Abs(*dir)
		if err != nil {
			return options{}, err
		}
		*dir = absolute
	}
	return opts, nil
}

func run(ctx context.Context, opts options, stdout io.Writer) (err error) {
	cfg, err := config.Load(opts.configDir)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(opts.dataDir, 0o700); err != nil {
		return err
	}

	lock, err := store.Lock(opts.dataDir)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, lock.Close()) }()

	listener, err := net.Listen("tcp", cfg.Server.ListenAddress(opts.listen))
	if err != nil {
		return err
	}
	defer listener.Close()

	hub := server.NewHub()
	st, err := store.Open(ctx, opts.dataDir, hub.PublishEvents)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, st.Close()) }()
	runner := hostrunner.New(hostrunner.Options{
		DataDir: opts.dataDir, Commands: server.PreferredCommands(st), Hosts: st.Host,
	})
	gateway, err := mcp.Listen()
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, gateway.Close()) }()
	library := attachments.New(filepath.Join(opts.dataDir, "attachments"), st)
	manager, err := acp.NewManager(ctx, acp.Options{
		Store: st, Attachments: library, Targets: cfg.Targets, MCPServers: cfg.MCPServers, Runner: runner, Tools: gateway,
		PublishLive: hub.PublishLive,
	})
	if err != nil {
		return err
	}
	defer manager.Close()
	manager.Warm()
	terminals := server.NewTerminals(st)
	defer terminals.Shutdown()
	defer hub.Close()

	address := listener.Addr().(*net.TCPAddr)
	host := "127.0.0.1"
	if address.IP.Equal(net.IPv6loopback) {
		host = "[::1]"
	}

	hostName, err := os.Hostname()
	if err != nil {
		hostName = host
	}
	device, err := auth.NewPairing(ctx, st)
	if err != nil {
		return err
	}
	var accessVerifier auth.AccessVerifier
	if access := cfg.Server.Access; access != nil {
		accessVerifier = auth.NewJWKS(access.Issuer(), access.Audience)
	}
	dispatcher := server.NewDispatcher(server.DispatcherOptions{
		Store: st, Manager: manager, Runner: runner, Terminals: terminals,
		Pairing: server.Pairing{Device: device, HostName: hostName, PublicURL: cfg.Server.PublicURL, Access: cfg.Server.Access},
	})
	defer dispatcher.Close()

	capability := auth.NewCapability()
	api := server.New(server.Options{
		Assets:      web.DistFS,
		Widgets:     server.FileWidgets{Root: os.DirFS(filepath.Join(opts.dataDir, "widgets"))},
		Commands:    dispatcher,
		Queries:     dispatcher,
		Files:       dispatcher,
		Attachments: library,
		Events:      &server.Stream{Hub: hub, Store: st, Manager: manager, Terminals: terminals, ScratchDir: runner.ScratchDir, DefaultScratchDir: runner.DefaultScratchDir()},
		PTY:         server.TerminalStream{Terminals: terminals},
	})
	httpServer := &http.Server{ReadHeaderTimeout: readHeaderTimeout, Handler: auth.Middleware(auth.Config{
		Capability:     capability,
		Port:           uint16(address.Port),
		DeviceToken:    opts.deviceToken,
		AccessVerifier: accessVerifier,
		Pairing:        device,
		HostName:       hostName,
	}, api)}
	defer httpServer.Close()

	served := make(chan error, 2)
	go func() {
		served <- gateway.Serve(mcp.Backend{Store: st, Manager: manager, RegisterArtifact: dispatcher.RegisterArtifact})
	}()
	go func() { served <- httpServer.Serve(listener) }()
	url := fmt.Sprintf("http://%s:%d%s", host, address.Port, capability.Path())
	withdraw, err := publishEndpoint(opts.dataDir, url)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, withdraw()) }()
	if _, err := fmt.Fprintln(stdout, url); err != nil {
		return err
	}
	if cfg.Server.Tunnel != nil {
		defer startTunnel(ctx, opts.dataDir, *cfg.Server.Tunnel)()
	}

	select {
	case err := <-served:
		return err
	case <-ctx.Done():
	}
	hub.Close()
	dispatcher.Close()
	terminals.Shutdown()
	shutdown, cancel := context.WithTimeout(context.Background(), shutdownTimeout)
	defer cancel()
	return httpServer.Shutdown(shutdown)
}

func startTunnel(ctx context.Context, dataDir string, settings config.Tunnel) (stop func()) {
	ctx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		token, err := settings.Token()
		if err != nil {
			slog.Error("the tunnel could not be started", "error", err)
			return
		}
		tunnel.New(tunnel.Options{DataDir: dataDir, Token: token, Command: hostrunner.Cloudflared}).Run(ctx)
	}()
	return func() {
		cancel()
		<-done
	}
}
