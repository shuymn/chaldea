package auth

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"
)

const (
	testPort    = 4100
	deviceToken = "generic-device-token"
	assertion   = "valid-assertion"
)

type fakeVerifier struct{}

func (fakeVerifier) Verify(_ context.Context, got string) error {
	if got != assertion {
		return errors.New("invalid assertion")
	}
	return nil
}

func TestNewCapabilityIsUnique128BitHex(t *testing.T) {
	first, second := NewCapability(), NewCapability()
	if !regexp.MustCompile(`^/_cap_[0-9a-f]{32}/$`).MatchString(first.Path()) {
		t.Errorf("path = %q", first.Path())
	}
	if first == second {
		t.Error("capabilities repeated")
	}
}

func TestMiddleware(t *testing.T) {
	capability := NewCapability()
	root := capability.Path()
	bare := strings.TrimSuffix(root, "/")
	base := Config{Capability: capability, Port: testPort, DeviceToken: deviceToken}
	withoutDevice := base
	withoutDevice.DeviceToken = ""
	withAccess := base
	withAccess.AccessVerifier = fakeVerifier{}

	const loopback = "127.0.0.1:50000"
	const remote = "192.0.2.10:50000"
	const origin = "http://127.0.0.1:4100"

	tests := []struct {
		name       string
		cfg        Config
		method     string
		path       string
		peer       string
		headers    map[string]string
		wantStatus int
		wantPath   string
	}{
		{name: "anonymous", cfg: base, path: "/", peer: loopback, wantStatus: 401},
		{name: "anonymous mutation", cfg: base, method: "POST", path: "/api/commands", peer: loopback, headers: map[string]string{"Origin": origin}, wantStatus: 401},
		{name: "anonymous upgrade", cfg: base, path: "/ws", peer: loopback, headers: map[string]string{"Origin": origin, "Upgrade": "websocket"}, wantStatus: 401},

		{name: "bearer", cfg: base, path: "/api/health", peer: remote, headers: map[string]string{"Authorization": "Bearer " + deviceToken}, wantStatus: 200, wantPath: "/api/health"},
		{name: "bearer mutation", cfg: base, method: "POST", path: "/api/commands", peer: remote, headers: map[string]string{"Authorization": "Bearer " + deviceToken}, wantStatus: 200, wantPath: "/api/commands"},
		{name: "bearer upgrade", cfg: base, path: "/ws", peer: remote, headers: map[string]string{"Authorization": "Bearer " + deviceToken, "Upgrade": "websocket"}, wantStatus: 200, wantPath: "/ws"},
		{name: "bearer mismatch", cfg: base, path: "/", peer: remote, headers: map[string]string{"Authorization": "Bearer wrong"}, wantStatus: 401},
		{name: "bearer mismatch with capability", cfg: base, path: root, peer: loopback, headers: map[string]string{"Authorization": "Bearer wrong"}, wantStatus: 401},
		{name: "other scheme", cfg: base, path: "/", peer: remote, headers: map[string]string{"Authorization": "Basic " + deviceToken}, wantStatus: 401},
		{name: "bearer without device token", cfg: withoutDevice, path: "/", peer: remote, headers: map[string]string{"Authorization": "Bearer something"}, wantStatus: 401},
		{name: "empty bearer without device token", cfg: withoutDevice, path: "/", peer: remote, headers: map[string]string{"Authorization": "Bearer "}, wantStatus: 401},

		{name: "bearer with unverifiable access", cfg: base, path: "/", peer: remote, headers: map[string]string{"Authorization": "Bearer " + deviceToken, accessHeader: assertion}, wantStatus: 401},
		{name: "bearer with empty unverifiable access", cfg: base, path: "/", peer: remote, headers: map[string]string{"Authorization": "Bearer " + deviceToken, accessHeader: ""}, wantStatus: 401},
		{name: "capability with unverifiable access", cfg: base, path: root, peer: loopback, headers: map[string]string{accessHeader: assertion}, wantStatus: 401},
		{name: "access and bearer", cfg: withAccess, path: "/", peer: remote, headers: map[string]string{"Authorization": "Bearer " + deviceToken, accessHeader: assertion}, wantStatus: 200, wantPath: "/"},
		{name: "bearer without access", cfg: withAccess, path: "/", peer: remote, headers: map[string]string{"Authorization": "Bearer " + deviceToken}, wantStatus: 401},
		{name: "bearer with invalid access", cfg: withAccess, path: "/", peer: remote, headers: map[string]string{"Authorization": "Bearer " + deviceToken, accessHeader: "forged"}, wantStatus: 401},
		{name: "access without bearer", cfg: withAccess, path: "/", peer: remote, headers: map[string]string{accessHeader: assertion}, wantStatus: 401},
		{name: "access with wrong bearer", cfg: withAccess, path: "/", peer: remote, headers: map[string]string{"Authorization": "Bearer wrong", accessHeader: assertion}, wantStatus: 401},

		{name: "capability", cfg: base, path: root + "api/health", peer: loopback, wantStatus: 200, wantPath: "/api/health"},
		{name: "capability over ipv6", cfg: base, path: root, peer: "[::1]:50000", wantStatus: 200, wantPath: "/"},
		{name: "capability without slash", cfg: base, path: bare, peer: loopback, wantStatus: 200, wantPath: "/"},
		{name: "capability keeps escaping", cfg: base, path: root + "widgets/a%2Fb", peer: loopback, wantStatus: 200, wantPath: "/widgets/a%2Fb"},
		{name: "remote capability", cfg: base, path: root, peer: remote, wantStatus: 401},
		{name: "wrong capability", cfg: base, path: NewCapability().Path(), peer: loopback, wantStatus: 401},
		{name: "longer capability", cfg: base, path: bare + "0/", peer: loopback, wantStatus: 401},
		{name: "empty capability", cfg: Config{Port: testPort}, path: "/_cap_/", peer: loopback, wantStatus: 401},
		{name: "nested capability", cfg: base, path: "/api" + root, peer: loopback, wantStatus: 401},

		{name: "mutation from loopback origin", cfg: base, method: "POST", path: root + "api/commands", peer: loopback, headers: map[string]string{"Origin": origin}, wantStatus: 200, wantPath: "/api/commands"},
		{name: "mutation from ipv6 loopback origin", cfg: base, method: "DELETE", path: root + "x", peer: loopback, headers: map[string]string{"Origin": "http://[::1]:4100"}, wantStatus: 200, wantPath: "/x"},
		{name: "mutation without origin", cfg: base, method: "POST", path: root + "api/commands", peer: loopback, wantStatus: 403},
		{name: "mutation from opaque origin", cfg: base, method: "PUT", path: root + "x", peer: loopback, headers: map[string]string{"Origin": "null"}, wantStatus: 403},
		{name: "mutation from other site", cfg: base, method: "PATCH", path: root + "x", peer: loopback, headers: map[string]string{"Origin": "https://example.com"}, wantStatus: 403},
		{name: "mutation from other port", cfg: base, method: "POST", path: root + "x", peer: loopback, headers: map[string]string{"Origin": "http://127.0.0.1:4101"}, wantStatus: 403},
		{name: "mutation from lookalike origin", cfg: base, method: "POST", path: root + "x", peer: loopback, headers: map[string]string{"Origin": origin + ".example.com"}, wantStatus: 403},
		{name: "upgrade from loopback origin", cfg: base, path: root + "ws", peer: loopback, headers: map[string]string{"Origin": origin, "Upgrade": "websocket"}, wantStatus: 200, wantPath: "/ws"},
		{name: "upgrade without origin", cfg: base, path: root + "ws", peer: loopback, headers: map[string]string{"Upgrade": "websocket"}, wantStatus: 403},
		{name: "upgrade from other site", cfg: base, path: root + "ws/pty", peer: loopback, headers: map[string]string{"Origin": "https://example.com", "Upgrade": "h2c, WebSocket"}, wantStatus: 403},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var gotPath string
			handler := Middleware(tt.cfg, http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
				gotPath = r.URL.EscapedPath()
			}))
			method := tt.method
			if method == "" {
				method = http.MethodGet
			}
			r := httptest.NewRequest(method, tt.path, nil)
			r.RemoteAddr = tt.peer
			for name, value := range tt.headers {
				r.Header.Set(name, value)
			}
			w := httptest.NewRecorder()
			handler.ServeHTTP(w, r)
			if w.Code != tt.wantStatus || gotPath != tt.wantPath {
				t.Errorf("got %d %q, want %d %q", w.Code, gotPath, tt.wantStatus, tt.wantPath)
			}
		})
	}
}
