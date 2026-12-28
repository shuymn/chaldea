package auth

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
)

const (
	capabilityPrefix = "/_cap_"
	capabilityBytes  = 16
	accessHeader     = "Cf-Access-Jwt-Assertion"
	pairPath         = "/api/pair"
)

type Capability struct {
	token string
}

func NewCapability() Capability {
	var raw [capabilityBytes]byte
	rand.Read(raw[:])
	return Capability{token: hex.EncodeToString(raw[:])}
}

func (c Capability) Path() string {
	return capabilityPrefix + c.token + "/"
}

func (c Capability) matches(candidate string) bool {
	return c.token != "" && constantTimeEqual(candidate, c.token)
}

type AccessVerifier interface {
	Verify(ctx context.Context, assertion string) error
}

type Config struct {
	Capability     Capability
	Port           uint16
	DeviceToken    string
	AccessVerifier AccessVerifier
	Pairing        *Pairing
	HostName       string
}

type localOperator struct{}

func IsLocalOperator(ctx context.Context) bool {
	return ctx.Value(localOperator{}) != nil
}

func Middleware(cfg Config, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if cfg.AccessVerifier == nil && len(r.Header.Values(accessHeader)) > 0 {
			unauthorized(w)
			return
		}
		if len(r.Header.Values("Authorization")) > 0 {
			cfg.serveBearer(w, r, next)
			return
		}

		stripped, ok := cfg.stripCapability(r)
		if !ok {
			unauthorized(w)
			return
		}
		if requiresOrigin(r) && !cfg.loopbackOrigin(r) {
			http.Error(w, http.StatusText(http.StatusForbidden), http.StatusForbidden)
			return
		}
		next.ServeHTTP(w, stripped.WithContext(context.WithValue(r.Context(), localOperator{}, true)))
	})
}

func (c Config) serveBearer(w http.ResponseWriter, r *http.Request, next http.Handler) {
	scheme, token, _ := strings.Cut(r.Header.Get("Authorization"), " ")
	if !strings.EqualFold(scheme, "Bearer") || token == "" {
		unauthorized(w)
		return
	}
	if r.URL.Path == pairPath && c.Pairing != nil {
		c.servePair(w, r, token)
		return
	}
	static := c.DeviceToken != "" && constantTimeEqual(token, c.DeviceToken)
	if !static && !c.Pairing.accepts(token) || !c.accessAllowed(r) {
		unauthorized(w)
		return
	}
	if !static {
		ctx, release, ok := c.Pairing.admit(r.Context(), token)
		if !ok {
			unauthorized(w)
			return
		}
		defer release()
		r = r.WithContext(ctx)
	}
	next.ServeHTTP(w, r)
}

func (c Config) servePair(w http.ResponseWriter, r *http.Request, bootstrapToken string) {
	if !c.accessAllowed(r) {
		unauthorized(w)
		return
	}
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		http.Error(w, http.StatusText(http.StatusMethodNotAllowed), http.StatusMethodNotAllowed)
		return
	}
	deviceToken, err := c.Pairing.redeem(context.WithoutCancel(r.Context()), bootstrapToken)
	if errors.Is(err, errBootstrapToken) {
		unauthorized(w)
		return
	}
	if err != nil {
		slog.Error("device could not be paired", "error", err)
		http.Error(w, http.StatusText(http.StatusInternalServerError), http.StatusInternalServerError)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]string{"deviceToken": deviceToken, "hostName": c.HostName})
}

func (c Config) accessAllowed(r *http.Request) bool {
	if c.AccessVerifier == nil {
		return true
	}
	assertion := r.Header.Get(accessHeader)
	return assertion != "" && c.AccessVerifier.Verify(r.Context(), assertion) == nil
}

func (c Config) stripCapability(r *http.Request) (*http.Request, bool) {
	if !loopbackPeer(r.RemoteAddr) {
		return nil, false
	}
	path, ok := strings.CutPrefix(r.URL.Path, capabilityPrefix)
	if !ok {
		return nil, false
	}
	token, _, _ := strings.Cut(path, "/")
	if !c.Capability.matches(token) {
		return nil, false
	}

	prefix := capabilityPrefix + token
	rawPath := r.URL.RawPath
	if rawPath != "" {
		if rawPath, ok = strings.CutPrefix(rawPath, prefix); !ok {
			return nil, false
		}
	}
	stripped := new(http.Request)
	*stripped = *r
	stripped.URL = new(url.URL)
	*stripped.URL = *r.URL
	stripped.URL.Path = strings.TrimPrefix(r.URL.Path, prefix)
	stripped.URL.RawPath = rawPath
	if stripped.URL.Path == "" {
		stripped.URL.Path = "/"
	}
	return stripped, true
}

func (c Config) loopbackOrigin(r *http.Request) bool {
	origins := r.Header.Values("Origin")
	if len(origins) != 1 {
		return false
	}
	port := strconv.Itoa(int(c.Port))
	return origins[0] == "http://127.0.0.1:"+port || origins[0] == "http://[::1]:"+port
}

func requiresOrigin(r *http.Request) bool {
	switch r.Method {
	case http.MethodGet, http.MethodHead, http.MethodOptions:
	default:
		return true
	}
	return strings.Contains(strings.ToLower(strings.Join(r.Header.Values("Upgrade"), ",")), "websocket")
}

func loopbackPeer(remoteAddr string) bool {
	peer, err := netip.ParseAddrPort(remoteAddr)
	return err == nil && peer.Addr().Unmap().IsLoopback()
}

func constantTimeEqual(a, b string) bool {
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

func unauthorized(w http.ResponseWriter) {
	w.Header().Set("WWW-Authenticate", "Bearer")
	http.Error(w, http.StatusText(http.StatusUnauthorized), http.StatusUnauthorized)
}
