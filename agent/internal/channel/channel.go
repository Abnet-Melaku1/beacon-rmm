// Package channel keeps the agent's command channel to the server open: a WebSocket the agent
// dials out, so the server never needs a way into the customer's network. It connects, stays
// connected and reconnects, and hands each command that arrives to a handler, which decides
// whether it may run (see package command).
//
// The server side is apps/api/src/agent-channel; keep the path and close codes in step with
// agent-channel.protocol.ts.
package channel

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/coder/websocket"

	"github.com/Abnet-Melaku1/beacon-rmm/agent/internal/backoff"
	"github.com/Abnet-Melaku1/beacon-rmm/agent/internal/command"
)

// Path is where the server accepts the channel.
const Path = "/v1/agent/channel"

// Close codes the server uses, from agent-channel.protocol.ts.
const (
	closeUnauthenticated websocket.StatusCode = 4401
	closeReplaced        websocket.StatusCode = 4409
)

// readLimit matches the server's maxPayload: a bigger message is a broken or hostile server.
const readLimit = 64 * 1024

// Config sets the channel's timing.
type Config struct {
	// RetryBase and RetryMax bound the backoff between reconnects.
	RetryBase, RetryMax time.Duration
	// RefusedRetry is the wait after the server refused the credential. Retrying sooner won't
	// help, but never retrying would need a restart once an operator fixes the device.
	RefusedRetry time.Duration
	// StableAfter is how long a connection must last before the backoff starts over. Without it,
	// a server that accepts and then drops every connection would be redialled at full speed.
	StableAfter time.Duration
	// PingInterval and PingTimeout find a server that is gone without closing (a half-open TCP
	// connection after a NAT or proxy forgot it): reads alone would wait forever.
	PingInterval, PingTimeout time.Duration
	// DialTimeout bounds connecting, including the WebSocket handshake.
	DialTimeout time.Duration
}

// DefaultConfig matches the server's 30 s pings and the heartbeat loop's 60 s retry cap.
func DefaultConfig() Config {
	return Config{
		RetryBase:    time.Second,
		RetryMax:     time.Minute,
		RefusedRetry: 5 * time.Minute,
		StableAfter:  time.Minute,
		PingInterval: 30 * time.Second,
		PingTimeout:  10 * time.Second,
		DialTimeout:  10 * time.Second,
	}
}

// Client holds one device's channel.
type Client struct {
	url     string
	header  http.Header
	config  Config
	log     *slog.Logger
	backoff *backoff.Backoff
	// handle gets each command message, still unverified.
	handle func(context.Context, command.Signed)
	// wait pauses for d or until ctx is cancelled, returning ctx's error then. Replaced in tests.
	wait func(ctx context.Context, d time.Duration) error
	// onReady runs each time the server has registered the connection. Set in tests.
	onReady func()
}

// New returns a client for the server at serverURL, e.g. "https://beacon.example.com", that passes
// each command to handle.
func New(
	serverURL, credential, version string,
	config Config,
	handle func(context.Context, command.Signed),
	log *slog.Logger,
) (*Client, error) {
	channelURL, err := channelURL(serverURL)
	if err != nil {
		return nil, err
	}
	header := http.Header{}
	// In a header, not the URL: URLs end up in proxy and server logs.
	header.Set("Authorization", "Bearer "+credential)
	header.Set("User-Agent", "beacon-agent/"+version)
	return &Client{
		url:     channelURL,
		header:  header,
		config:  config,
		log:     log,
		backoff: backoff.New(config.RetryBase, config.RetryMax),
		handle:  handle,
		wait:    sleep,
		onReady: func() {},
	}, nil
}

// channelURL turns the server address into the channel's: https becomes wss, http becomes ws.
func channelURL(serverURL string) (string, error) {
	parsed, err := url.Parse(serverURL)
	if err != nil {
		return "", fmt.Errorf("server address: %w", err)
	}
	switch parsed.Scheme {
	case "https":
		parsed.Scheme = "wss"
	case "http":
		parsed.Scheme = "ws"
	default:
		return "", fmt.Errorf("server address %q: scheme must be http or https", serverURL)
	}
	parsed.Path = strings.TrimRight(parsed.Path, "/") + Path
	return parsed.String(), nil
}

// Run keeps the channel open until ctx is cancelled, reconnecting with backoff when it drops.
func (c *Client) Run(ctx context.Context) {
	for {
		connectedFor, err := c.session(ctx)
		if ctx.Err() != nil {
			return
		}
		if c.wait(ctx, c.delayAfter(connectedFor, err)) != nil {
			return
		}
	}
}

func (c *Client) delayAfter(connectedFor time.Duration, err error) time.Duration {
	if connectedFor >= c.config.StableAfter {
		c.backoff.Reset()
	}
	switch websocket.CloseStatus(err) {
	case closeUnauthenticated:
		c.log.Error("command channel refused the device credential", "retryIn", c.config.RefusedRetry.String())
		return c.config.RefusedRetry
	case closeReplaced:
		// Once after a network blip is normal. Over and over, another machine has this credential.
		c.log.Warn("command channel taken over by a newer connection for this device; " +
			"if this repeats, another machine is using the same credential")
	}
	delay := c.backoff.Next()
	c.log.Warn("command channel lost; reconnecting", "err", err, "retryIn", delay.String())
	return delay
}

// session runs one connection and returns how long it was registered and why it ended.
func (c *Client) session(ctx context.Context) (time.Duration, error) {
	dialCtx, cancelDial := context.WithTimeout(ctx, c.config.DialTimeout)
	defer cancelDial()
	conn, response, err := websocket.Dial(dialCtx, c.url, &websocket.DialOptions{HTTPHeader: c.header})
	if response != nil && response.Body != nil {
		response.Body.Close()
	}
	if err != nil {
		return 0, fmt.Errorf("connect: %w", err)
	}
	defer conn.CloseNow()
	conn.SetReadLimit(readLimit)

	// Reads use their own context: cancelling a read's context drops the connection without a
	// close frame. On shutdown, Close sends 1001 instead and the read returns once it is answered.
	sessionCtx, endSession := context.WithCancel(context.WithoutCancel(ctx))
	defer endSession()
	go func() {
		select {
		case <-ctx.Done():
			// Waits for the server's answer, at most 5 s (the library's limit, which CloseNow can't
			// shorten once Close has started). Only a server that is already gone takes that long,
			// and the heartbeat loop may need up to 8 s to finish its last beat anyway.
			conn.Close(websocket.StatusGoingAway, "agent stopping")
		case <-sessionCtx.Done():
		}
	}()
	go c.keepAlive(sessionCtx, conn)

	var readyAt time.Time
	connectedFor := func() time.Duration {
		if readyAt.IsZero() {
			return 0
		}
		return time.Since(readyAt)
	}
	for {
		kind, data, err := conn.Read(sessionCtx)
		if err != nil {
			return connectedFor(), err
		}
		if kind != websocket.MessageText {
			continue
		}
		var message struct {
			Type string `json:"type"`
			command.Signed
		}
		if err := json.Unmarshal(data, &message); err != nil {
			c.log.Warn("command channel: ignoring a malformed message", "err", err)
			continue
		}
		switch message.Type {
		case "ready":
			readyAt = time.Now()
			c.log.Info("command channel connected")
			c.onReady()
		case "command":
			// In the read loop: the next message waits until the handler returns, so the handler
			// must not block for long (running the command belongs on its own goroutine).
			c.handle(ctx, message.Signed)
		default:
			// A newer server may send types this agent doesn't know yet.
			c.log.Debug("command channel: ignoring an unknown message", "type", message.Type)
		}
	}
}

// keepAlive pings until the session ends, and drops the connection when a ping goes unanswered.
func (c *Client) keepAlive(ctx context.Context, conn *websocket.Conn) {
	ticker := time.NewTicker(c.config.PingInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		pingCtx, cancel := context.WithTimeout(ctx, c.config.PingTimeout)
		err := conn.Ping(pingCtx)
		cancel()
		if err != nil && ctx.Err() == nil {
			c.log.Warn("command channel: server stopped answering pings", "err", err)
			// Unblocks the read in session, which then returns and reconnects.
			conn.CloseNow()
			return
		}
	}
}

func sleep(ctx context.Context, d time.Duration) error {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
	case <-timer.C:
	}
	return ctx.Err()
}
