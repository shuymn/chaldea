package server

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"

	"github.com/shuymn/chaldea/internal/auth"
	"github.com/shuymn/chaldea/internal/config"
)

var ErrForbidden = errors.New("forbidden")

type Pairing struct {
	Device    *auth.Pairing
	HostName  string
	PublicURL string
	Access    *config.Access
}

type pairingInfo struct {
	Configured    bool   `json:"configured"`
	HostName      string `json:"hostName"`
	PublicURL     string `json:"publicUrl"`
	AccessEnabled bool   `json:"accessEnabled"`
	Paired        bool   `json:"paired"`
}

type pairingOffer struct {
	PairingURL    string    `json:"pairingUrl"`
	PublicURL     string    `json:"publicUrl"`
	HostName      string    `json:"hostName"`
	Paired        bool      `json:"paired"`
	AccessEnabled bool      `json:"accessEnabled"`
	ExpiresAt     time.Time `json:"expiresAt"`
}

func (p Pairing) info() pairingInfo {
	return pairingInfo{
		Configured:    p.PublicURL != "",
		HostName:      p.HostName,
		PublicURL:     p.PublicURL,
		AccessEnabled: p.Access != nil,
		Paired:        p.Device.Paired(),
	}
}

func (p Pairing) issue(ctx context.Context) (pairingOffer, error) {
	if !auth.IsLocalOperator(ctx) {
		return pairingOffer{}, fmt.Errorf("%w: a device is paired from the desktop", ErrForbidden)
	}
	if p.PublicURL == "" {
		return pairingOffer{}, fmt.Errorf("%w: publicUrl is not configured", ErrInvalidCommand)
	}
	var credentials string
	if p.Access != nil && p.Access.ClientID != "" {
		secret, err := p.Access.ClientSecret()
		if err != nil {
			return pairingOffer{}, err
		}
		credentials = "&cfId=" + fragmentValue(p.Access.ClientID) + "&cfSecret=" + fragmentValue(secret)
	}
	token, expiresAt := p.Device.Issue()
	return pairingOffer{
		PairingURL:    p.PublicURL + "/#token=" + token + credentials,
		PublicURL:     p.PublicURL,
		HostName:      p.HostName,
		Paired:        p.Device.Paired(),
		AccessEnabled: p.Access != nil,
		ExpiresAt:     expiresAt,
	}, nil
}

func fragmentValue(value string) string {
	return strings.ReplaceAll(url.QueryEscape(value), "+", "%20")
}
