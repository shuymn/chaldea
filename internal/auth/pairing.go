package auth

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
	"sync"
	"time"
)

const (
	pairingTokenBytes = 32
	bootstrapLifetime = 10 * time.Minute
)

var (
	ErrRevoked = errors.New("the device is no longer paired")

	errBootstrapToken = errors.New("the bootstrap token is invalid")
)

type DeviceStore interface {
	PairedDevice(ctx context.Context) (tokenHash []byte, err error)
	PairDevice(ctx context.Context, tokenHash []byte) error
	UnpairDevice(ctx context.Context, requestID string) (applied bool, err error)
}

type digest = [sha256.Size]byte

type bootstrap struct {
	hash      digest
	expiresAt time.Time
}

type Pairing struct {
	store DeviceStore
	now   func() time.Time

	mu        sync.Mutex
	pending   *bootstrap
	paired    *digest
	admission uint64
	admitted  map[uint64]context.CancelCauseFunc
}

func NewPairing(ctx context.Context, store DeviceStore) (*Pairing, error) {
	p := &Pairing{store: store, now: time.Now, admitted: map[uint64]context.CancelCauseFunc{}}
	saved, err := store.PairedDevice(ctx)
	if err != nil || saved == nil {
		return p, err
	}
	if len(saved) != sha256.Size {
		return nil, fmt.Errorf("the paired device has a %d-byte token digest", len(saved))
	}
	hash := digest(saved)
	p.paired = &hash
	return p, nil
}

func (p *Pairing) Paired() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.paired != nil
}

func (p *Pairing) Issue() (token string, expiresAt time.Time) {
	token = newPairingToken()
	p.mu.Lock()
	defer p.mu.Unlock()
	p.pending = &bootstrap{hash: sha256.Sum256([]byte(token)), expiresAt: p.now().Add(bootstrapLifetime)}
	return token, p.pending.expiresAt
}

func (p *Pairing) Revoke(ctx context.Context, requestID string) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	applied, err := p.store.UnpairDevice(ctx, requestID)
	if err != nil || !applied {
		return err
	}
	p.pending, p.paired = nil, nil
	p.disconnect()
	return nil
}

func (p *Pairing) redeem(ctx context.Context, bootstrapToken string) (deviceToken string, err error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	pending := p.pending
	if pending == nil || !p.now().Before(pending.expiresAt) || !hashesTo(bootstrapToken, pending.hash) {
		return "", errBootstrapToken
	}
	p.pending = nil
	deviceToken = newPairingToken()
	hash := sha256.Sum256([]byte(deviceToken))
	if err := p.store.PairDevice(ctx, hash[:]); err != nil {
		return "", err
	}
	p.paired = &hash
	p.disconnect()
	return deviceToken, nil
}

func (p *Pairing) accepts(token string) bool {
	if p == nil {
		return false
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.paired != nil && hashesTo(token, *p.paired)
}

func (p *Pairing) admit(ctx context.Context, token string) (admitted context.Context, release func(), ok bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.paired == nil || !hashesTo(token, *p.paired) {
		return nil, nil, false
	}
	admitted, cancel := context.WithCancelCause(ctx)
	p.admission++
	id := p.admission
	p.admitted[id] = cancel
	return admitted, func() {
		cancel(nil)
		p.mu.Lock()
		defer p.mu.Unlock()
		delete(p.admitted, id)
	}, true
}

func (p *Pairing) disconnect() {
	for id, cancel := range p.admitted {
		cancel(ErrRevoked)
		delete(p.admitted, id)
	}
}

func hashesTo(token string, hash digest) bool {
	candidate := sha256.Sum256([]byte(token))
	return subtle.ConstantTimeCompare(candidate[:], hash[:]) == 1
}

func newPairingToken() string {
	var raw [pairingTokenBytes]byte
	rand.Read(raw[:])
	return hex.EncodeToString(raw[:])
}
