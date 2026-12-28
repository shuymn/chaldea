package auth

import (
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	certificatesPath = "/cdn-cgi/access/certs"

	fetchTimeout    = 5 * time.Second
	maxKeySetBytes  = 1 << 20
	keySetLifetime  = time.Hour
	refreshCooldown = 10 * time.Second
	clockSkew       = 30 * time.Second
	minRSABits      = 2048
)

var errAssertion = errors.New("the access assertion is invalid")

type JWKS struct {
	issuer   string
	audience string
	client   *http.Client
	now      func() time.Time

	mu      sync.RWMutex
	keys    map[string]crypto.PublicKey
	fetched time.Time

	refreshing sync.Mutex
	attempted  time.Time
}

func NewJWKS(issuer, audience string) *JWKS {
	return &JWKS{
		issuer:   issuer,
		audience: audience,
		now:      time.Now,
		client: &http.Client{
			Timeout:       fetchTimeout,
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
	}
}

func (j *JWKS) Verify(ctx context.Context, assertion string) error {
	parts := strings.Split(assertion, ".")
	if len(parts) != 3 {
		return errAssertion
	}
	var header struct {
		Algorithm string          `json:"alg"`
		KeyID     string          `json:"kid"`
		Critical  json.RawMessage `json:"crit"`
	}
	if err := decodeSegment(parts[0], &header); err != nil {
		return err
	}
	if _, supported := algorithms[header.Algorithm]; !supported || header.KeyID == "" || header.Critical != nil {
		return errAssertion
	}
	signature, err := base64.RawURLEncoding.Strict().DecodeString(parts[2])
	if err != nil {
		return errAssertion
	}
	key, err := j.key(ctx, header.KeyID)
	if err != nil {
		return err
	}
	if !algorithms[header.Algorithm](key, []byte(parts[0]+"."+parts[1]), signature) {
		return errAssertion
	}
	return j.verifyClaims(parts[1])
}

func (j *JWKS) verifyClaims(segment string) error {
	var claims struct {
		Issuer    string   `json:"iss"`
		Audience  audience `json:"aud"`
		Expires   *float64 `json:"exp"`
		NotBefore *float64 `json:"nbf"`
	}
	if err := decodeSegment(segment, &claims); err != nil {
		return err
	}
	now := float64(j.now().UnixMilli()) / 1000
	switch {
	case claims.Issuer != j.issuer,
		!slices.Contains(claims.Audience, j.audience),
		claims.Expires == nil || now >= *claims.Expires+clockSkew.Seconds(),
		claims.NotBefore != nil && *claims.NotBefore > now+clockSkew.Seconds():
		return errAssertion
	}
	return nil
}

type audience []string

func (a *audience) UnmarshalJSON(raw []byte) error {
	var single string
	if json.Unmarshal(raw, &single) == nil {
		*a = audience{single}
		return nil
	}
	return json.Unmarshal(raw, (*[]string)(a))
}

func decodeSegment(segment string, into any) error {
	content, err := base64.RawURLEncoding.Strict().DecodeString(segment)
	if err != nil || json.Unmarshal(content, into) != nil {
		return errAssertion
	}
	return nil
}

var algorithms = map[string]func(key crypto.PublicKey, signed, signature []byte) bool{
	"RS256": func(key crypto.PublicKey, signed, signature []byte) bool {
		public, ok := key.(*rsa.PublicKey)
		digest := sha256.Sum256(signed)
		return ok && rsa.VerifyPKCS1v15(public, crypto.SHA256, digest[:], signature) == nil
	},
	"ES256": func(key crypto.PublicKey, signed, signature []byte) bool {
		digest := sha256.Sum256(signed)
		return verifyECDSA(key, elliptic.P256(), digest[:], signature)
	},
	"ES384": func(key crypto.PublicKey, signed, signature []byte) bool {
		digest := sha512.Sum384(signed)
		return verifyECDSA(key, elliptic.P384(), digest[:], signature)
	},
}

func verifyECDSA(key crypto.PublicKey, curve elliptic.Curve, digest, signature []byte) bool {
	public, ok := key.(*ecdsa.PublicKey)
	size := curve.Params().BitSize / 8
	if !ok || public.Curve != curve || len(signature) != 2*size {
		return false
	}
	r, s := new(big.Int).SetBytes(signature[:size]), new(big.Int).SetBytes(signature[size:])
	return ecdsa.Verify(public, digest, r, s)
}

func (j *JWKS) key(ctx context.Context, id string) (crypto.PublicKey, error) {
	if key, ok := j.cached(id); ok {
		return key, nil
	}
	j.refreshing.Lock()
	defer j.refreshing.Unlock()
	if key, ok := j.cached(id); ok {
		return key, nil
	}
	now := j.now()
	if now.Sub(j.attempted) < refreshCooldown {
		return nil, errAssertion
	}
	j.attempted = now
	keys, err := j.fetch(context.WithoutCancel(ctx))
	if err != nil {
		return nil, fmt.Errorf("fetch the access keys: %w", err)
	}
	j.mu.Lock()
	j.keys, j.fetched = keys, j.now()
	j.mu.Unlock()
	if key, ok := keys[id]; ok {
		return key, nil
	}
	return nil, errAssertion
}

func (j *JWKS) cached(id string) (crypto.PublicKey, bool) {
	j.mu.RLock()
	defer j.mu.RUnlock()
	key, ok := j.keys[id]
	return key, ok && j.now().Sub(j.fetched) < keySetLifetime
}

type jsonWebKey struct {
	ID    string `json:"kid"`
	Type  string `json:"kty"`
	Use   string `json:"use"`
	Curve string `json:"crv"`
	N     string `json:"n"`
	E     string `json:"e"`
	X     string `json:"x"`
	Y     string `json:"y"`
}

func (j *JWKS) fetch(ctx context.Context) (map[string]crypto.PublicKey, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, j.issuer+certificatesPath, nil)
	if err != nil {
		return nil, err
	}
	response, err := j.client.Do(request)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("status %d", response.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, maxKeySetBytes+1))
	if err != nil {
		return nil, err
	}
	if len(body) > maxKeySetBytes {
		return nil, errors.New("the key set is too large")
	}
	var set struct {
		Keys []jsonWebKey `json:"keys"`
	}
	if err := json.Unmarshal(body, &set); err != nil {
		return nil, err
	}
	keys := map[string]crypto.PublicKey{}
	for _, encoded := range set.Keys {
		if key := encoded.publicKey(); key != nil && encoded.ID != "" {
			keys[encoded.ID] = key
		}
	}
	if len(keys) == 0 {
		return nil, errors.New("the key set has no usable keys")
	}
	return keys, nil
}

func (k jsonWebKey) publicKey() crypto.PublicKey {
	if k.Use != "" && k.Use != "sig" {
		return nil
	}
	switch k.Type {
	case "RSA":
		return k.rsaKey()
	case "EC":
		return k.ecdsaKey()
	default:
		return nil
	}
}

func (k jsonWebKey) rsaKey() crypto.PublicKey {
	n, errN := base64.RawURLEncoding.DecodeString(k.N)
	e, errE := base64.RawURLEncoding.DecodeString(k.E)
	modulus, exponent := new(big.Int).SetBytes(n), new(big.Int).SetBytes(e)
	if errors.Join(errN, errE) != nil || modulus.BitLen() < minRSABits || exponent.BitLen() > 31 || exponent.Int64() < 3 || exponent.Bit(0) == 0 {
		return nil
	}
	return &rsa.PublicKey{N: modulus, E: int(exponent.Int64())}
}

func (k jsonWebKey) ecdsaKey() crypto.PublicKey {
	curves := map[string]elliptic.Curve{"P-256": elliptic.P256(), "P-384": elliptic.P384()}
	x, errX := base64.RawURLEncoding.DecodeString(k.X)
	y, errY := base64.RawURLEncoding.DecodeString(k.Y)
	curve, known := curves[k.Curve]
	if errors.Join(errX, errY) != nil || !known || len(x) != curve.Params().BitSize/8 || len(y) != len(x) {
		return nil
	}
	key, err := ecdsa.ParseUncompressedPublicKey(curve, slices.Concat([]byte{4}, x, y))
	if err != nil {
		return nil
	}
	return key
}
