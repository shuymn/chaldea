package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"github.com/shuymn/chaldea/internal/acp"
	"github.com/shuymn/chaldea/internal/auth"
	"github.com/shuymn/chaldea/internal/config"
	"github.com/shuymn/chaldea/internal/hostrunner"
	"github.com/shuymn/chaldea/internal/server"
	"github.com/shuymn/chaldea/internal/store"
	"github.com/shuymn/chaldea/web"
)

const (
	readHeaderTimeout = 10 * time.Second
	shutdownTimeout   = 10 * time.Second
)

type options struct {
	listen      string
	dataDir     string
	configDir   string
	deviceToken string
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	context.AfterFunc(ctx, stop)

	home, err := os.UserHomeDir()
	if err == nil {
		var opts options
		if opts, err = parseOptions(os.Args[1:], os.Getenv, home, os.Stderr); err == nil {
			err = run(ctx, opts, os.Stdout)
		}
	}
	if errors.Is(err, flag.ErrHelp) {
		return
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "chaldea:", err)
		os.Exit(1)
	}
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
	flags.StringVar(&opts.listen, "listen", "127.0.0.1:0", "listen address")
	flags.StringVar(&opts.dataDir, "data-dir", envOr("CHALDEA_DATA_DIR", filepath.Join(home, ".local", "share", "chaldea")), "data directory (CHALDEA_DATA_DIR)")
	flags.StringVar(&opts.configDir, "config-dir", envOr("CHALDEA_CONFIG_DIR", filepath.Join(home, ".config", "chaldea")), "configuration directory (CHALDEA_CONFIG_DIR)")
	flags.StringVar(&opts.deviceToken, "device-token", "", "bearer token for remote access ("+config.DeviceTokenVariable+")")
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

	hub := server.NewHub()
	st, err := store.Open(ctx, opts.dataDir, hub.PublishEvents)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, st.Close()) }()
	runner := hostrunner.NewLocal(opts.dataDir, server.PreferredCommands(st))
	manager, err := acp.NewManager(ctx, acp.Options{
		Store: st, Targets: cfg.Targets, MCPServers: cfg.MCPServers, ScratchDir: runner.ScratchDir(),
		PublishLive: hub.PublishLive,
	})
	if err != nil {
		return err
	}
	defer manager.Close()
	manager.Warm()
	dispatcher := server.NewDispatcher(st, manager, runner, hub)
	defer dispatcher.Close()
	defer hub.Close()

	listener, err := net.Listen("tcp", opts.listen)
	if err != nil {
		return err
	}
	defer listener.Close()
	address := listener.Addr().(*net.TCPAddr)
	host := "127.0.0.1"
	if address.IP.Equal(net.IPv6loopback) {
		host = "[::1]"
	}

	capability := auth.NewCapability()
	handler := auth.Middleware(auth.Config{
		Capability:  capability,
		Port:        uint16(address.Port),
		DeviceToken: opts.deviceToken,
	}, server.New(server.Options{
		Assets:   web.DistFS,
		Widgets:  server.FileWidgets{Root: os.DirFS(filepath.Join(opts.dataDir, "widgets"))},
		Commands: dispatcher,
		Events:   &server.Stream{Hub: hub, Store: st, Manager: manager, ScratchDir: runner.ScratchDir()},
	}))
	httpServer := &http.Server{Handler: handler, ReadHeaderTimeout: readHeaderTimeout}

	served := make(chan error, 1)
	go func() { served <- httpServer.Serve(listener) }()
	if _, err := fmt.Fprintf(stdout, "http://%s:%d%s\n", host, address.Port, capability.Path()); err != nil {
		httpServer.Close()
		return err
	}

	select {
	case err := <-served:
		return err
	case <-ctx.Done():
	}
	hub.Close()
	shutdown, cancel := context.WithTimeout(context.Background(), shutdownTimeout)
	defer cancel()
	return httpServer.Shutdown(shutdown)
}
