package auth

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type claims = map[string]any

const testAudience = "0123456789abcdef"

func segment(t *testing.T, value any) string {
	t.Helper()
	content, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return base64.RawURLEncoding.EncodeToString(content)
}

func sign(t *testing.T, alg, kid string, key crypto.Signer, body claims) string {
	t.Helper()
	signed := segment(t, map[string]string{"alg": alg, "kid": kid}) + "." + segment(t, body)
	digest, hash := sha256.Sum256([]byte(signed)), crypto.SHA256
	sum := digest[:]
	if alg == "ES384" {
		long := sha512.Sum384([]byte(signed))
		sum, hash = long[:], crypto.SHA384
	}
	var signature []byte
	switch key := key.(type) {
	case *rsa.PrivateKey:
		var err error
		if signature, err = rsa.SignPKCS1v15(nil, key, hash, sum); err != nil {
			t.Fatal(err)
		}
	case *ecdsa.PrivateKey:
		r, s, err := ecdsa.Sign(rand.Reader, key, sum)
		if err != nil {
			t.Fatal(err)
		}
		size := key.Curve.Params().BitSize / 8
		signature = make([]byte, 2*size)
		r.FillBytes(signature[:size])
		s.FillBytes(signature[size:])
	}
	return signed + "." + base64.RawURLEncoding.EncodeToString(signature)
}

func webKey(t *testing.T, kid string, key crypto.Signer) map[string]string {
	t.Helper()
	encode := base64.RawURLEncoding.EncodeToString
	switch key := key.(type) {
	case *rsa.PrivateKey:
		return map[string]string{"kid": kid, "kty": "RSA", "use": "sig", "n": encode(key.N.Bytes()), "e": "AQAB"}
	case *ecdsa.PrivateKey:
		point, err := key.PublicKey.Bytes()
		if err != nil {
			t.Fatal(err)
		}
		size := (len(point) - 1) / 2
		return map[string]string{"kid": kid, "kty": "EC", "crv": key.Curve.Params().Name, "x": encode(point[1 : 1+size]), "y": encode(point[1+size:])}
	default:
		t.Fatal("unknown key")
		return nil
	}
}

type certificates struct {
	mu      sync.Mutex
	keys    []map[string]string
	status  int
	fetches atomic.Int32
}

func (c *certificates) publish(keys ...map[string]string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.keys = keys
}

func (c *certificates) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	c.fetches.Add(1)
	c.mu.Lock()
	defer c.mu.Unlock()
	if r.URL.Path != "/cdn-cgi/access/certs" {
		http.NotFound(w, r)
		return
	}
	if c.status != 0 {
		w.WriteHeader(c.status)
	}
	json.NewEncoder(w).Encode(map[string]any{"keys": c.keys})
}

func startVerifier(t *testing.T, keys ...map[string]string) (*JWKS, *certificates) {
	t.Helper()
	source := &certificates{keys: keys}
	server := httptest.NewServer(source)
	t.Cleanup(server.Close)
	return NewJWKS(server.URL, testAudience), source
}

func rsaKey(t *testing.T) *rsa.PrivateKey {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	return key
}

func ecKey(t *testing.T, curve elliptic.Curve) *ecdsa.PrivateKey {
	t.Helper()
	key, err := ecdsa.GenerateKey(curve, rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return key
}

func validClaims(j *JWKS) claims {
	return claims{"iss": j.issuer, "aud": []string{"other", testAudience}, "exp": time.Now().Add(time.Hour).Unix(), "nbf": time.Now().Unix()}
}

func with(base claims, key string, value any) claims {
	changed := claims{}
	for name, existing := range base {
		changed[name] = existing
	}
	if value == nil {
		delete(changed, key)
	} else {
		changed[key] = value
	}
	return changed
}

func TestJWKSVerifiesAssertions(t *testing.T) {
	rs, p256, p384, stranger := rsaKey(t), ecKey(t, elliptic.P256()), ecKey(t, elliptic.P384()), rsaKey(t)
	j, _ := startVerifier(t, webKey(t, "rs", rs), webKey(t, "p256", p256), webKey(t, "p384", p384),
		map[string]string{"kid": "broken", "kty": "EC", "crv": "P-256", "x": "AA", "y": "AA"},
		map[string]string{"kid": "secret", "kty": "oct", "k": "AAAA"})
	valid := validClaims(j)
	now := time.Now()
	good := sign(t, "RS256", "rs", rs, valid)
	parts := strings.Split(good, ".")

	for name, assertion := range map[string]string{
		"RS256":               good,
		"ES256":               sign(t, "ES256", "p256", p256, valid),
		"ES384":               sign(t, "ES384", "p384", p384, valid),
		"string audience":     sign(t, "RS256", "rs", rs, with(valid, "aud", testAudience)),
		"without nbf":         sign(t, "RS256", "rs", rs, with(valid, "nbf", nil)),
		"exp within the skew": sign(t, "RS256", "rs", rs, with(valid, "exp", now.Add(-10*time.Second).Unix())),
		"nbf within the skew": sign(t, "RS256", "rs", rs, with(valid, "nbf", now.Add(20*time.Second).Unix())),
	} {
		if err := j.Verify(t.Context(), assertion); err != nil {
			t.Errorf("%s was rejected: %v", name, err)
		}
	}

	for name, assertion := range map[string]string{
		"empty":                  "",
		"two segments":           parts[0] + "." + parts[1],
		"four segments":          good + ".x",
		"not base64":             "!." + parts[1] + "." + parts[2],
		"expired":                sign(t, "RS256", "rs", rs, with(valid, "exp", now.Add(-time.Minute).Unix())),
		"without exp":            sign(t, "RS256", "rs", rs, with(valid, "exp", nil)),
		"future nbf":             sign(t, "RS256", "rs", rs, with(valid, "nbf", now.Add(time.Minute).Unix())),
		"wrong issuer":           sign(t, "RS256", "rs", rs, with(valid, "iss", "https://other.example.com")),
		"issuer with a slash":    sign(t, "RS256", "rs", rs, with(valid, "iss", j.issuer+"/")),
		"wrong audience":         sign(t, "RS256", "rs", rs, with(valid, "aud", "other")),
		"wrong audiences":        sign(t, "RS256", "rs", rs, with(valid, "aud", []string{"other"})),
		"without audience":       sign(t, "RS256", "rs", rs, with(valid, "aud", nil)),
		"numeric audience":       sign(t, "RS256", "rs", rs, with(valid, "aud", 1)),
		"wrong key":              sign(t, "RS256", "rs", stranger, valid),
		"unknown algorithm":      sign(t, "RS512", "rs", rs, valid),
		"symmetric":              sign(t, "HS256", "rs", rs, valid),
		"RSA key as ES256":       sign(t, "ES256", "rs", p256, valid),
		"EC key as RS256":        sign(t, "RS256", "p256", rs, valid),
		"P-256 key as ES384":     sign(t, "ES384", "p256", p256, valid),
		"P-384 key as ES256":     sign(t, "ES256", "p384", p384, valid),
		"without kid":            sign(t, "RS256", "", rs, valid),
		"none":                   segment(t, map[string]string{"alg": "none", "kid": "rs"}) + "." + parts[1] + ".",
		"none with a signature":  segment(t, map[string]string{"alg": "none", "kid": "rs"}) + "." + parts[1] + "." + parts[2],
		"tampered claims":        parts[0] + "." + segment(t, with(valid, "sub", "other")) + "." + parts[2],
		"unsupported extensions": segment(t, map[string]any{"alg": "RS256", "kid": "rs", "crit": []string{"x"}}) + "." + parts[1] + "." + parts[2],
	} {
		if err := j.Verify(t.Context(), assertion); err == nil {
			t.Errorf("%s was accepted", name)
		}
	}
}

func TestJWKSRefreshesForRotatedKeys(t *testing.T) {
	first, second := rsaKey(t), ecKey(t, elliptic.P256())
	j, source := startVerifier(t, webKey(t, "first", first))
	clock := time.Now()
	j.now = func() time.Time { return clock }
	valid := validClaims(j)
	verify := func(want bool, assertion string) {
		t.Helper()
		if err := j.Verify(t.Context(), assertion); (err == nil) != want {
			t.Errorf("err = %v, want success %t", err, want)
		}
	}
	fetches := func(want int32) {
		t.Helper()
		if got := source.fetches.Load(); got != want {
			t.Errorf("fetches = %d, want %d", got, want)
		}
	}
	old := sign(t, "RS256", "first", first, valid)
	for range 3 {
		verify(true, old)
	}
	fetches(1)

	source.publish(webKey(t, "second", second))
	rotated := sign(t, "ES256", "second", second, valid)
	verify(false, rotated)
	fetches(1)
	clock = clock.Add(refreshCooldown)
	verify(true, rotated)
	verify(false, old)
	fetches(2)

	for range 20 {
		verify(false, sign(t, "ES256", rand.Text(), second, valid))
	}
	fetches(2)
	clock = clock.Add(refreshCooldown)
	var forged sync.WaitGroup
	for range 20 {
		assertion := sign(t, "ES256", rand.Text(), second, valid)
		forged.Go(func() { verify(false, assertion) })
	}
	forged.Wait()
	fetches(3)

	clock = clock.Add(keySetLifetime)
	verify(true, sign(t, "ES256", "second", second, with(valid, "exp", clock.Add(time.Hour).Unix())))
	fetches(4)
}

func TestJWKSFailsClosedWithoutKeys(t *testing.T) {
	key := rsaKey(t)
	j, source := startVerifier(t, webKey(t, "key", key))
	source.status = http.StatusInternalServerError
	assertion := sign(t, "RS256", "key", key, validClaims(j))
	if err := j.Verify(t.Context(), assertion); err == nil {
		t.Error("an unavailable key set was accepted")
	}
	for name, body := range map[string]string{
		"malformed": "{", "empty": `{"keys":[]}`, "oversized": `{"keys":[` + strings.Repeat(" ", maxKeySetBytes) + `]}`,
	} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.Write([]byte(body)) }))
		if _, err := NewJWKS(server.URL, testAudience).fetch(t.Context()); err == nil {
			t.Errorf("a %s key set was accepted", name)
		}
		server.Close()
	}
	redirecting := httptest.NewServer(http.RedirectHandler(strings.TrimSuffix(j.issuer, "/")+certificatesPath, http.StatusFound))
	defer redirecting.Close()
	source.status = 0
	if _, err := NewJWKS(redirecting.URL, testAudience).fetch(t.Context()); err == nil {
		t.Error("a redirect was followed")
	}
}
