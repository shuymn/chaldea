package auth

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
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
}

func Middleware(cfg Config, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if cfg.AccessVerifier == nil && len(r.Header.Values(accessHeader)) > 0 {
			unauthorized(w)
			return
		}
		if len(r.Header.Values("Authorization")) > 0 {
			if !cfg.bearerAllowed(r) {
				unauthorized(w)
				return
			}
			next.ServeHTTP(w, r)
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
		next.ServeHTTP(w, stripped)
	})
}

func (c Config) bearerAllowed(r *http.Request) bool {
	scheme, token, _ := strings.Cut(r.Header.Get("Authorization"), " ")
	if c.DeviceToken == "" || !strings.EqualFold(scheme, "Bearer") || !constantTimeEqual(token, c.DeviceToken) {
		return false
	}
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
