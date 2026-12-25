package server

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"unicode"

	"github.com/shuymn/chaldea/internal/store"
)

var hostIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

type hostPayload struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	Address    string `json:"address"`
	ScratchDir string `json:"scratchDir"`
}

func (p hostPayload) validate() error {
	switch {
	case !hostIDPattern.MatchString(p.ID):
		return errors.New("a host id has up to 64 letters, digits, dots, hyphens or underscores and starts with a letter or digit")
	case p.Name == "":
		return errors.New("a host needs a name")
	case p.Address == "" || strings.HasPrefix(p.Address, "-") || strings.ContainsFunc(p.Address, func(r rune) bool {
		return unicode.IsSpace(r) || unicode.IsControl(r)
	}):
		return errors.New("a host needs an SSH destination")
	case strings.HasPrefix(p.ScratchDir, "~"):
		return errors.New("the scratch directory is an absolute path or relative to the home directory")
	default:
		return nil
	}
}

func (d *Dispatcher) saveHost(ctx context.Context, requestID string, p hostPayload) error {
	p.Name = strings.TrimSpace(p.Name)
	if err := p.validate(); err != nil {
		return fmt.Errorf("%w: %w", ErrInvalidCommand, err)
	}
	previous, err := d.Store.Host(ctx, p.ID)
	if err != nil && !errors.Is(err, store.ErrHostNotFound) {
		return err
	}
	applied, err := d.Store.Apply(ctx, requestID, func(tx *store.Tx) error {
		host, err := tx.SaveHost(store.Host{ID: p.ID, Name: p.Name, Address: p.Address, ScratchDir: p.ScratchDir})
		if err != nil {
			return err
		}
		return tx.Append(store.NewEvent{Kind: store.HostUpdated, Payload: host})
	})
	if err != nil || !applied || previous.Address == p.Address && previous.ScratchDir == p.ScratchDir {
		return err
	}
	return d.Manager.ForgetHost(p.ID)
}

func (d *Dispatcher) removeHost(ctx context.Context, requestID, id string) error {
	if id == store.LocalHost.ID {
		return fmt.Errorf("%w: the local host cannot be removed", ErrInvalidCommand)
	}
	applied, err := d.Store.Apply(ctx, requestID, func(tx *store.Tx) error {
		if err := tx.RemoveHost(id); err != nil {
			return err
		}
		return tx.Append(store.NewEvent{Kind: store.HostRemoved, Payload: map[string]string{"id": id}})
	})
	if err != nil || !applied {
		return err
	}
	return d.Manager.ForgetHost(id)
}
