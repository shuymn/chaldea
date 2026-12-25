package acp

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"strconv"
	"sync"
)

const (
	codeMethodNotFound = -32601
	codeInvalidParams  = -32602
)

var errConnectionClosed = errors.New("agent closed the connection")

type rpcError struct {
	Code    int             `json:"code"`
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data,omitempty"`
}

func (e *rpcError) Error() string {
	if len(e.Data) > 0 {
		return fmt.Sprintf("agent error %d: %s: %s", e.Code, e.Message, e.Data)
	}
	return fmt.Sprintf("agent error %d: %s", e.Code, e.Message)
}

type message struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method,omitempty"`
	Params  json.RawMessage `json:"params,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *rpcError       `json:"error,omitempty"`
}

type handler interface {
	notification(method string, params json.RawMessage) error
	request(c *conn, id json.RawMessage, method string, params json.RawMessage) error
}

type call struct {
	conn  *conn
	id    int64
	apply func(json.RawMessage) error
	done  chan error
}

type conn struct {
	writeMu sync.Mutex
	out     io.Writer

	mu     sync.Mutex
	nextID int64
	calls  map[int64]*call
	err    error
	closed chan struct{}
}

func newConn(out io.Writer) *conn {
	return &conn{out: out, calls: map[int64]*call{}, closed: make(chan struct{})}
}

func (c *conn) serve(in io.Reader, h handler) error {
	reader := bufio.NewReader(in)
	for {
		line, readErr := reader.ReadBytes('\n')
		if line = bytes.TrimSpace(line); len(line) > 0 {
			if err := c.dispatch(line, h); err != nil {
				c.fail(err)
				return err
			}
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				readErr = errConnectionClosed
			}
			c.fail(readErr)
			return readErr
		}
	}
}

func (c *conn) dispatch(line []byte, h handler) error {
	var m message
	if err := json.Unmarshal(line, &m); err != nil {
		slog.Warn("agent wrote a line that is not JSON-RPC", "error", err)
		return nil
	}
	switch {
	case m.Method != "" && len(m.ID) > 0:
		return h.request(c, m.ID, m.Method, m.Params)
	case m.Method != "":
		return h.notification(m.Method, m.Params)
	default:
		c.settle(m)
		return nil
	}
}

func (c *conn) settle(m message) {
	id, err := strconv.ParseInt(string(m.ID), 10, 64)
	if err != nil {
		return
	}
	pending := c.take(id)
	if pending == nil {
		return
	}
	if m.Error != nil {
		pending.done <- m.Error
		return
	}
	pending.done <- pending.apply(m.Result)
}

func (c *conn) take(id int64) *call {
	c.mu.Lock()
	defer c.mu.Unlock()
	pending := c.calls[id]
	delete(c.calls, id)
	return pending
}

func (c *conn) fail(err error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.err != nil {
		return
	}
	c.err = err
	for _, pending := range c.calls {
		pending.done <- err
	}
	clear(c.calls)
	close(c.closed)
}

func (c *conn) send(method string, params any, apply func(json.RawMessage) error) (*call, error) {
	encoded, err := json.Marshal(params)
	if err != nil {
		return nil, err
	}
	c.mu.Lock()
	if c.err != nil {
		defer c.mu.Unlock()
		return nil, c.err
	}
	c.nextID++
	pending := &call{conn: c, id: c.nextID, apply: apply, done: make(chan error, 1)}
	c.calls[pending.id] = pending
	c.mu.Unlock()

	id := json.RawMessage(strconv.FormatInt(pending.id, 10))
	if err := c.write(message{ID: id, Method: method, Params: encoded}); err != nil {
		c.take(pending.id)
		return nil, err
	}
	return pending, nil
}

func (p *call) wait(ctx context.Context) error {
	select {
	case err := <-p.done:
		return err
	case <-ctx.Done():
		p.conn.take(p.id)
		return context.Cause(ctx)
	}
}

func (c *conn) call(ctx context.Context, method string, params any, apply func(json.RawMessage) error) error {
	pending, err := c.send(method, params, apply)
	if err != nil {
		return err
	}
	return pending.wait(ctx)
}

func (c *conn) notify(method string, params any) error {
	encoded, err := json.Marshal(params)
	if err != nil {
		return err
	}
	return c.write(message{Method: method, Params: encoded})
}

func (c *conn) respond(id json.RawMessage, result any) error {
	encoded, err := json.Marshal(result)
	if err != nil {
		return err
	}
	return c.write(message{ID: id, Result: encoded})
}

func (c *conn) reject(id json.RawMessage, code int, text string) error {
	return c.write(message{ID: id, Error: &rpcError{Code: code, Message: text}})
}

func (c *conn) write(m message) error {
	m.JSONRPC = "2.0"
	line, err := json.Marshal(m)
	if err != nil {
		return err
	}
	c.writeMu.Lock()
	_, err = c.out.Write(append(line, '\n'))
	c.writeMu.Unlock()
	if err != nil {
		c.fail(err)
	}
	return err
}
