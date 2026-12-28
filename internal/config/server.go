package config

import (
	"bytes"
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

const (
	DefaultListen = "127.0.0.1:0"

	serverFile   = "server.json"
	accessDomain = ".cloudflareaccess.com"
)

var teamPattern = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$`)

type Server struct {
	Listen    string  `json:"listen"`
	PublicURL string  `json:"publicUrl"`
	Access    *Access `json:"access"`
	Tunnel    *Tunnel `json:"tunnel"`
}

type Access struct {
	TeamDomain          string `json:"teamDomain"`
	Audience            string `json:"audience"`
	ClientID            string `json:"clientId"`
	ClientSecretAgeFile string `json:"clientSecretAgeFile"`
	ClientSecretAge     string `json:"clientSecretAge"`
	AgeKeyFile          string `json:"ageKeyFile"`
}

func (a *Access) clientSecret() ageSecret {
	return ageSecret{
		label: "client secret", field: "clientSecretAge",
		file: &a.ClientSecretAgeFile, inline: &a.ClientSecretAge, keyFile: &a.AgeKeyFile,
	}
}

func (a Access) ClientSecret() (string, error) { return a.clientSecret().decrypt() }

type Tunnel struct {
	TokenAgeFile string `json:"tokenAgeFile"`
	TokenAge     string `json:"tokenAge"`
	AgeKeyFile   string `json:"ageKeyFile"`
}

func (t *Tunnel) token() ageSecret {
	return ageSecret{
		label: "tunnel token", field: "tokenAge",
		file: &t.TokenAgeFile, inline: &t.TokenAge, keyFile: &t.AgeKeyFile,
	}
}

func (t Tunnel) Token() (string, error) { return t.token().decrypt() }

func (a Access) Issuer() string {
	if teamPattern.MatchString(a.TeamDomain) {
		return "https://" + a.TeamDomain + accessDomain
	}
	return a.TeamDomain
}

func (s Server) ListenAddress(flag string) string {
	return cmp.Or(flag, s.Listen, DefaultListen)
}

func loadServer(configDir string) (Server, error) {
	content, err := os.ReadFile(filepath.Join(configDir, serverFile))
	if errors.Is(err, fs.ErrNotExist) {
		return Server{}, nil
	}
	if err != nil {
		return Server{}, err
	}
	var server Server
	decoder := json.NewDecoder(bytes.NewReader(content))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&server); err != nil {
		return Server{}, fmt.Errorf("parse %s: %w", serverFile, err)
	}
	if _, err := decoder.Token(); !errors.Is(err, io.EOF) {
		return Server{}, fmt.Errorf("parse %s: unexpected content after the settings", serverFile)
	}
	if server.PublicURL, err = normalizedPublicURL(server.PublicURL); err != nil {
		return Server{}, fmt.Errorf("%s: publicUrl: %w", serverFile, err)
	}
	if server.Access != nil {
		if err := server.Access.resolve(configDir); err != nil {
			return Server{}, fmt.Errorf("%s: access: %w", serverFile, err)
		}
	}
	if server.Tunnel != nil {
		if err := server.Tunnel.resolve(configDir, server.PublicURL); err != nil {
			return Server{}, fmt.Errorf("%s: tunnel: %w", serverFile, err)
		}
	}
	return server, nil
}

func normalizedPublicURL(raw string) (string, error) {
	if raw == "" {
		return "", nil
	}
	parsed, err := url.Parse(raw)
	switch {
	case err != nil:
		return "", errors.New("the URL is malformed")
	case parsed.Scheme != "http" && parsed.Scheme != "https", parsed.Hostname() == "":
		return "", errors.New("an http:// or https:// URL is required")
	case parsed.Scheme == "http" && !loopbackHost(parsed.Hostname()):
		return "", errors.New("https:// is required except for a loopback address")
	case parsed.User != nil, strings.ContainsAny(raw, "?#"):
		return "", errors.New("user information, a query, and a fragment are not allowed")
	}
	return strings.TrimRight(raw, "/"), nil
}

func loopbackHost(host string) bool {
	switch strings.ToLower(host) {
	case "127.0.0.1", "::1", "localhost":
		return true
	default:
		return false
	}
}

func (a *Access) resolve(configDir string) error {
	a.TeamDomain = strings.TrimRight(a.TeamDomain, "/")
	if a.TeamDomain == "" || a.Audience == "" {
		return errors.New("teamDomain and audience are required")
	}
	issuer, err := url.Parse(a.Issuer())
	if err != nil || issuer.Scheme != "https" || issuer.Host == "" || issuer.String() != "https://"+issuer.Host {
		return errors.New("teamDomain must be a team name or an https:// issuer URL")
	}
	secret := a.clientSecret()
	switch {
	case a.ClientID != "" && !secret.configured():
		return errors.New("clientId requires clientSecretAgeFile or clientSecretAge")
	case a.ClientID == "" && secret.configured():
		return errors.New("the client secret requires clientId")
	}
	return secret.resolve(configDir)
}

func (t *Tunnel) resolve(configDir, publicURL string) error {
	token := t.token()
	public, err := url.Parse(publicURL)
	switch {
	case err != nil || public.Scheme != "https":
		return errors.New("an https:// publicUrl is required")
	case !token.configured():
		return errors.New("tokenAgeFile or tokenAge is required")
	}
	return token.resolve(configDir)
}

func resolvePath(configDir, path string) (string, error) {
	if rest, ok := strings.CutPrefix(path, "~/"); ok {
		home, err := os.UserHomeDir()
		return filepath.Join(home, rest), err
	}
	if filepath.IsAbs(path) {
		return path, nil
	}
	return filepath.Join(configDir, path), nil
}
