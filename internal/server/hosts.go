package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"regexp"
	"strings"
	"unicode"

	"github.com/shuymn/chaldea/internal/config"
	"github.com/shuymn/chaldea/internal/hostrunner"
	"github.com/shuymn/chaldea/internal/store"
)

var hostIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

func validateHost(host store.Host) error {
	if host.ID == store.LocalHost.ID {
		if host.Address != "" {
			return errors.New("the local host has no SSH destination")
		}
	} else if err := validateRemote(host); err != nil {
		return err
	}
	if strings.HasPrefix(host.ScratchDir, "~") {
		return errors.New("the scratch directory is an absolute path or relative to the home directory")
	}
	if command := hostrunner.Command(host.RepositoryCommand); len(command) > 0 {
		if err := command.Validate(); err != nil {
			return fmt.Errorf("repository command: %w", err)
		}
	}
	if command := hostrunner.Command(host.WorktreeCommand); len(command) > 0 {
		if err := command.ValidateWorktree(); err != nil {
			return err
		}
	}
	return nil
}

func (d *Dispatcher) mergeDefaults(host *store.Host, saved store.Host) error {
	changed, err := d.Manager.HostDefaults(*host)
	if err != nil {
		return err
	}
	merged, err := d.Manager.HostDefaults(saved)
	if err != nil {
		return err
	}
	maps.Copy(merged.Targets, changed.Targets)
	host.DefaultConfig, err = json.Marshal(merged)
	return err
}

func validateRemote(host store.Host) error {
	switch {
	case !hostIDPattern.MatchString(host.ID):
		return errors.New("a host id has up to 64 letters, digits, dots, hyphens or underscores and starts with a letter or digit")
	case host.ID == config.LocalHostAlias:
		return fmt.Errorf("the host id %q names this machine", host.ID)
	case host.Name == "":
		return errors.New("a host needs a name")
	case host.Address == "" || strings.HasPrefix(host.Address, "-") || strings.ContainsFunc(host.Address, func(r rune) bool {
		return unicode.IsSpace(r) || unicode.IsControl(r)
	}):
		return errors.New("a host needs an SSH destination")
	default:
		return nil
	}
}

func (d *Dispatcher) saveHost(ctx context.Context, requestID, id string, changes json.RawMessage) error {
	moved := false
	applied, err := d.Store.Apply(ctx, requestID, func(tx *store.Tx) error {
		previous, err := tx.Host(id)
		if errors.Is(err, store.ErrHostNotFound) {
			previous = store.Host{DefaultConfig: store.LocalHost.DefaultConfig}
		} else if err != nil {
			return err
		}
		host := previous
		host.DefaultConfig = json.RawMessage(`{}`)
		if err := json.Unmarshal(changes, &host); err != nil {
			return fmt.Errorf("%w: %w", ErrInvalidCommand, err)
		}
		host.Name = strings.TrimSpace(host.Name)
		if id == store.LocalHost.ID {
			host.Name = store.LocalHost.Name
		}
		if err := errors.Join(validateHost(host), d.mergeDefaults(&host, previous)); err != nil {
			return fmt.Errorf("%w: %w", ErrInvalidCommand, err)
		}
		if host, err = tx.SaveHost(host); err != nil {
			return err
		}
		moved = previous.Address != host.Address || previous.ScratchDir != host.ScratchDir
		return tx.Append(store.NewEvent{Kind: store.HostUpdated, Payload: host})
	})
	if err != nil || !applied || !moved {
		return err
	}
	if err := d.Manager.ForgetHost(id); err != nil {
		return err
	}
	if id == store.LocalHost.ID {
		d.Manager.Warm()
	}
	return nil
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
