package main

import (
	"cmp"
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
	"strconv"
	"syscall"
	"time"

	"github.com/shuymn/chaldea/internal/acp"
	"github.com/shuymn/chaldea/internal/auth"
	"github.com/shuymn/chaldea/internal/cli"
	"github.com/shuymn/chaldea/internal/config"
	"github.com/shuymn/chaldea/internal/hostrunner"
	"github.com/shuymn/chaldea/internal/mcp"
	"github.com/shuymn/chaldea/internal/server"
	"github.com/shuymn/chaldea/internal/store"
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
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	context.AfterFunc(ctx, stop)

	home, err := os.UserHomeDir()
	if err == nil {
		err = execute(ctx, os.Args[1:], home)
	}
	if errors.Is(err, flag.ErrHelp) {
		return
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "chaldea:", err)
		os.Exit(1)
	}
}

func execute(ctx context.Context, args []string, home string) error {
	if cli.IsCommand(args) {
		return cli.Run(ctx, args, cli.Environment{
			Getenv: os.Getenv, DataDir: cmp.Or(os.Getenv(dataDirVariable), defaultDataDir(home)),
			Stdout: os.Stdout, Stderr: os.Stderr,
		})
	}
	opts, err := parseOptions(args, os.Getenv, home, os.Stderr)
	if err != nil {
		return err
	}
	return run(ctx, opts, os.Stdout)
}

func defaultDataDir(home string) string { return filepath.Join(home, ".local", "share", "chaldea") }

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
	flags.StringVar(&opts.dataDir, "data-dir", envOr(dataDirVariable, defaultDataDir(home)), "data directory ("+dataDirVariable+")")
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

	lock, err := cli.Lock(opts.dataDir)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, lock.Close()) }()
	socketPath := filepath.Join(opts.dataDir, cli.SocketName)
	socket, err := cli.Listen(socketPath)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, socket.Close()) }()

	hub := server.NewHub()
	st, err := store.Open(ctx, opts.dataDir, hub.PublishEvents)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, st.Close()) }()
	runner := hostrunner.New(hostrunner.Options{
		DataDir: opts.dataDir, Socket: socketPath, Commands: server.PreferredCommands(st), Hosts: st.Host,
	})
	gateway, err := mcp.Listen()
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, gateway.Close()) }()
	manager, err := acp.NewManager(ctx, acp.Options{
		Store: st, Targets: cfg.Targets, MCPServers: cfg.MCPServers, Runner: runner, Tools: gateway,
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

	dispatcher := server.NewDispatcher(server.DispatcherOptions{
		Store: st, Manager: manager, Runner: runner, Hub: hub, Terminals: terminals,
		Pairing: pairing(address, opts.deviceToken),
	})
	defer dispatcher.Close()

	capability := auth.NewCapability()
	api := server.New(server.Options{
		Assets:   web.DistFS,
		Widgets:  server.FileWidgets{Root: os.DirFS(filepath.Join(opts.dataDir, "widgets"))},
		Commands: dispatcher,
		Queries:  dispatcher,
		Files:    dispatcher,
		Events:   &server.Stream{Hub: hub, Store: st, Manager: manager, Terminals: terminals, ScratchDir: runner.ScratchDir, DefaultScratchDir: runner.DefaultScratchDir()},
		PTY:      server.TerminalStream{Terminals: terminals},
	})
	httpServer := &http.Server{ReadHeaderTimeout: readHeaderTimeout, Handler: auth.Middleware(auth.Config{
		Capability:  capability,
		Port:        uint16(address.Port),
		DeviceToken: opts.deviceToken,
	}, api)}
	socketServer := &http.Server{ReadHeaderTimeout: readHeaderTimeout, Handler: api}
	defer httpServer.Close()
	defer socketServer.Close()

	served := make(chan error, 3)
	go func() {
		served <- gateway.Serve(mcp.Backend{Store: st, Manager: manager, RegisterArtifact: dispatcher.RegisterArtifact})
	}()
	go func() { served <- httpServer.Serve(listener) }()
	go func() { served <- socketServer.Serve(socket) }()
	if _, err := fmt.Fprintf(stdout, "http://%s:%d%s\n", host, address.Port, capability.Path()); err != nil {
		return err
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
	return errors.Join(httpServer.Shutdown(shutdown), socketServer.Shutdown(shutdown))
}

func pairing(address *net.TCPAddr, deviceToken string) server.Pairing {
	name, err := os.Hostname()
	if err != nil {
		name = address.IP.String()
	}
	reachable := address.IP.String()
	if address.IP.IsUnspecified() {
		reachable = name
	}
	return server.Pairing{
		ListenURL:             "http://" + net.JoinHostPort(reachable, strconv.Itoa(address.Port)),
		DeviceTokenConfigured: deviceToken != "",
		HostName:              name,
	}
}
