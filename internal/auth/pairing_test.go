package auth

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type memoryStore struct {
	hash     []byte
	err      error
	requests map[string]bool
}

func (s *memoryStore) PairedDevice(context.Context) ([]byte, error) { return s.hash, s.err }

func (s *memoryStore) PairDevice(_ context.Context, hash []byte) error {
	if s.err == nil {
		s.hash = bytes.Clone(hash)
	}
	return s.err
}

func (s *memoryStore) UnpairDevice(_ context.Context, requestID string) (bool, error) {
	if s.err != nil || s.requests[requestID] {
		return false, s.err
	}
	s.requests = map[string]bool{requestID: true}
	s.hash = nil
	return true, nil
}

func newPairing(t *testing.T, store *memoryStore) *Pairing {
	t.Helper()
	pairing, err := NewPairing(t.Context(), store)
	if err != nil {
		t.Fatal(err)
	}
	return pairing
}

type call struct {
	method, path, token, assertion string
}

func (c call) to(handler http.Handler) *httptest.ResponseRecorder {
	r := httptest.NewRequest(c.method, c.path, nil)
	r.RemoteAddr = "192.0.2.10:50000"
	if c.token != "" {
		r.Header.Set("Authorization", "Bearer "+c.token)
	}
	if c.assertion != "" {
		r.Header.Set(accessHeader, c.assertion)
	}
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, r)
	return w
}

func pairedToken(t *testing.T, w *httptest.ResponseRecorder) string {
	t.Helper()
	var answer struct{ DeviceToken, HostName string }
	if err := json.Unmarshal(w.Body.Bytes(), &answer); err != nil || w.Code != http.StatusOK {
		t.Fatalf("pair = %d %s, %v", w.Code, w.Body, err)
	}
	if len(answer.DeviceToken) != 64 || answer.HostName != "workstation" {
		t.Errorf("answer = %+v", answer)
	}
	if w.Header().Get("Cache-Control") != "no-store" {
		t.Errorf("headers = %v", w.Header())
	}
	return answer.DeviceToken
}

func pairingHandler(cfg Config) http.Handler {
	cfg.HostName = "workstation"
	return Middleware(cfg, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if IsLocalOperator(r.Context()) {
			w.WriteHeader(299)
		}
	}))
}

func TestPairingExchangesABootstrapTokenOnce(t *testing.T) {
	store := &memoryStore{}
	pairing := newPairing(t, store)
	handler := pairingHandler(Config{Pairing: pairing, DeviceToken: deviceToken})
	pair := func(token string) *httptest.ResponseRecorder {
		return call{method: "POST", path: pairPath, token: token}.to(handler)
	}
	for _, token := range []string{"", "guess", deviceToken} {
		if w := pair(token); w.Code != http.StatusUnauthorized {
			t.Errorf("pairing without an offer using %q = %d", token, w.Code)
		}
	}
	superseded, _ := pairing.Issue()
	bootstrapToken, _ := pairing.Issue()
	if w := pair(superseded); w.Code != http.StatusUnauthorized {
		t.Errorf("superseded = %d", w.Code)
	}
	if w := (call{method: "GET", path: pairPath, token: bootstrapToken}).to(handler); w.Code != http.StatusMethodNotAllowed {
		t.Errorf("GET = %d", w.Code)
	}
	if w := (call{method: "GET", path: "/", token: bootstrapToken}).to(handler); w.Code != http.StatusUnauthorized {
		t.Errorf("a bootstrap token opened the app with %d", w.Code)
	}

	var attempts sync.WaitGroup
	var succeeded atomic.Pointer[httptest.ResponseRecorder]
	var successes atomic.Int32
	for range 32 {
		attempts.Go(func() {
			if w := pair(bootstrapToken); w.Code == http.StatusOK {
				successes.Add(1)
				succeeded.Store(w)
			}
		})
	}
	attempts.Wait()
	if successes.Load() != 1 {
		t.Fatalf("%d exchanges succeeded", successes.Load())
	}
	token := pairedToken(t, succeeded.Load())
	if want := sha256.Sum256([]byte(token)); !bytes.Equal(store.hash, want[:]) {
		t.Errorf("stored %x", store.hash)
	}
	for bearer, want := range map[string]int{token: 200, deviceToken: 200, bootstrapToken: 401, "wrong": 401} {
		if w := (call{method: "GET", path: "/", token: bearer}).to(handler); w.Code != want {
			t.Errorf("bearer %q = %d, want %d", bearer, w.Code, want)
		}
	}

	restarted := pairingHandler(Config{Pairing: newPairing(t, store)})
	if w := (call{method: "GET", path: "/", token: token}).to(restarted); w.Code != http.StatusOK {
		t.Errorf("after a restart = %d", w.Code)
	}
}

func TestBootstrapTokensExpire(t *testing.T) {
	pairing := newPairing(t, &memoryStore{})
	clock := time.Now()
	pairing.now = func() time.Time { return clock }
	token, expiresAt := pairing.Issue()
	if !expiresAt.Equal(clock.Add(10 * time.Minute)) {
		t.Errorf("expires at %s", expiresAt)
	}
	clock = expiresAt
	if w := (call{method: "POST", path: pairPath, token: token}).to(pairingHandler(Config{Pairing: pairing})); w.Code != http.StatusUnauthorized {
		t.Errorf("expired = %d", w.Code)
	}
}

func TestPairingRequiresAccessFirst(t *testing.T) {
	pairing := newPairing(t, &memoryStore{})
	handler := pairingHandler(Config{Pairing: pairing, AccessVerifier: fakeVerifier{}})
	bootstrapToken, _ := pairing.Issue()
	for _, forged := range []string{"", "forged"} {
		if w := (call{method: "POST", path: pairPath, token: bootstrapToken, assertion: forged}).to(handler); w.Code != http.StatusUnauthorized {
			t.Errorf("assertion %q = %d", forged, w.Code)
		}
	}
	token := pairedToken(t, call{method: "POST", path: pairPath, token: bootstrapToken, assertion: assertion}.to(handler))
	for presented, want := range map[string]int{assertion: 200, "": 401, "forged": 401} {
		if w := (call{method: "GET", path: "/", token: token, assertion: presented}).to(handler); w.Code != want {
			t.Errorf("assertion %q = %d, want %d", presented, w.Code, want)
		}
	}
}

func TestUnpairingEvictsAdmittedRequests(t *testing.T) {
	store := &memoryStore{}
	pairing := newPairing(t, store)
	entered := make(chan struct{})
	ended := make(chan error, 1)
	handler := Middleware(Config{Pairing: pairing}, http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/ws" {
			close(entered)
			<-r.Context().Done()
			ended <- context.Cause(r.Context())
		}
	}))
	bootstrapToken, _ := pairing.Issue()
	token := pairedTokenOf(t, handler, bootstrapToken)
	go call{method: "GET", path: "/ws", token: token}.to(handler)
	<-entered

	store.err = errors.New("unavailable")
	if err := pairing.Revoke(t.Context(), "request-1"); err == nil || !pairing.Paired() {
		t.Errorf("a failed revocation = %v", err)
	}
	store.err = nil
	pending, _ := pairing.Issue()
	if err := pairing.Revoke(t.Context(), "request-1"); err != nil {
		t.Fatal(err)
	}
	if err := <-ended; !errors.Is(err, context.Canceled) {
		t.Errorf("the stream ended with %v", err)
	}
	for _, revoked := range []call{{"GET", "/", token, ""}, {"POST", pairPath, pending, ""}} {
		if w := revoked.to(handler); w.Code != http.StatusUnauthorized {
			t.Errorf("%s after revoking = %d", revoked.path, w.Code)
		}
	}

	bootstrapToken, _ = pairing.Issue()
	token = pairedTokenOf(t, handler, bootstrapToken)
	if err := pairing.Revoke(t.Context(), "request-1"); err != nil {
		t.Fatal(err)
	}
	if w := (call{method: "GET", path: "/", token: token}).to(handler); w.Code != http.StatusOK {
		t.Errorf("a repeated request revoked the next device with %d", w.Code)
	}
}

func pairedTokenOf(t *testing.T, handler http.Handler, bootstrapToken string) string {
	t.Helper()
	w := call{method: "POST", path: pairPath, token: bootstrapToken}.to(handler)
	var answer struct{ DeviceToken string }
	if err := json.Unmarshal(w.Body.Bytes(), &answer); err != nil || answer.DeviceToken == "" {
		t.Fatalf("pair = %d %s", w.Code, w.Body)
	}
	return answer.DeviceToken
}

func TestOnlyCapabilityCallersAreLocalOperators(t *testing.T) {
	pairing := newPairing(t, &memoryStore{})
	capability := NewCapability()
	handler := pairingHandler(Config{Pairing: pairing, Capability: capability, DeviceToken: deviceToken, Port: testPort})
	bootstrapToken, _ := pairing.Issue()
	for _, token := range []string{deviceToken, pairedTokenOf(t, handler, bootstrapToken)} {
		if w := (call{method: "GET", path: "/", token: token}).to(handler); w.Code != http.StatusOK {
			t.Errorf("a bearer caller = %d", w.Code)
		}
	}
	r := httptest.NewRequest("GET", capability.Path(), nil)
	r.RemoteAddr = "127.0.0.1:50000"
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, r)
	if w.Code != 299 {
		t.Errorf("a capability caller = %d", w.Code)
	}
}

func TestMalformedDigestsAreRejected(t *testing.T) {
	if _, err := NewPairing(t.Context(), &memoryStore{hash: []byte("short")}); err == nil {
		t.Error("a short digest was accepted")
	}
}
