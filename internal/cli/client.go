package cli

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"syscall"

	"github.com/shuymn/chaldea/internal/server"
)

type client struct {
	http http.Client
}

func newClient(socket string) *client {
	return &client{http: http.Client{Transport: &http.Transport{
		DisableKeepAlives: true,
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			conn, err := Dial(ctx, socket)
			if errors.Is(err, syscall.ENOENT) || errors.Is(err, syscall.ECONNREFUSED) {
				return nil, fmt.Errorf("no daemon is listening on %s", socket)
			}
			return conn, err
		},
	}}}
}

func (c *client) post(ctx context.Context, path, kind string, payload, result any) error {
	encoded, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	body, err := json.Marshal(server.Command{RequestID: rand.Text(), Type: kind, Payload: encoded})
	if err != nil {
		return err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://chaldea"+path, bytes.NewReader(body))
	if err != nil {
		return err
	}
	response, err := c.http.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode >= http.StatusBadRequest {
		var failure struct {
			Error string `json:"error"`
		}
		if json.NewDecoder(response.Body).Decode(&failure) != nil || failure.Error == "" {
			failure.Error = response.Status
		}
		return errors.New(failure.Error)
	}
	if result == nil {
		return nil
	}
	return json.NewDecoder(response.Body).Decode(&struct {
		Data any `json:"data"`
	}{Data: result})
}

func (c *client) command(ctx context.Context, kind string, payload any) error {
	return c.post(ctx, "/api/commands", kind, payload, nil)
}

func (c *client) query(ctx context.Context, kind string, payload, result any) error {
	return c.post(ctx, "/api/queries", kind, payload, result)
}
