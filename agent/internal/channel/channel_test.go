package channel

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/Abnet-Melaku1/beacon-rmm/agent/internal/backoff"
	"github.com/Abnet-Melaku1/beacon-rmm/agent/internal/command"
)

var quietLog = slog.New(slog.NewTextHandler(io.Discard, nil))

// testConfig retries almost at once and never pings, unless a test says otherwise.
var testConfig = Config{
	RetryBase:    time.Millisecond,
	RetryMax:     10 * time.Millisecond,
	RefusedRetry: time.Hour,
	StableAfter:  time.Hour,
	PingInterval: time.Hour,
	PingTimeout:  time.Second,
	DialTimeout:  2 * time.Second,
}

// startServer runs handle for each accepted channel and returns the server's http:// address and
// release, which closes done so handlers that block on it return. It runs at the end of the test
// too.
func startServer(t *testing.T, handle func(conn *websocket.Conn, r *http.Request, done <-chan struct{})) (string, func()) {
	t.Helper()
	done := make(chan struct{})
	release := sync.OnceFunc(func() { close(done) })
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != Path {
			http.NotFound(w, r)
			return
		}
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			t.Errorf("accept: %v", err)
			return
		}
		defer conn.CloseNow()
		handle(conn, r, done)
	}))
	t.Cleanup(server.Close)
	t.Cleanup(release) // runs first: cleanups run last-in, first-out
	return server.URL, release
}

func sendReady(t *testing.T, conn *websocket.Conn) {
	t.Helper()
	if err := conn.Write(context.Background(), websocket.MessageText, []byte(`{"type":"ready"}`)); err != nil {
		t.Errorf("send ready: %v", err)
	}
}

func newClient(t *testing.T, serverURL string, config Config) *Client {
	t.Helper()
	client, err := New(serverURL, "bcn_device_secret", "1.2.3", config, func(context.Context, command.Signed) {}, quietLog)
	if err != nil {
		t.Fatal(err)
	}
	return client
}

// runClient runs the client until the test ends and waits for it to return.
func runClient(t *testing.T, client *Client) context.CancelFunc {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	stopped := make(chan struct{})
	go func() {
		client.Run(ctx)
		close(stopped)
	}()
	t.Cleanup(func() {
		cancel()
		select {
		case <-stopped:
		case <-time.After(5 * time.Second):
			t.Error("Run did not return after cancel")
		}
	})
	return cancel
}

func waitFor(t *testing.T, what string, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestChannelURL(t *testing.T) {
	cases := map[string]string{
		"https://beacon.example.com":  "wss://beacon.example.com/v1/agent/channel",
		"https://beacon.example.com/": "wss://beacon.example.com/v1/agent/channel",
		"http://127.0.0.1:3000":       "ws://127.0.0.1:3000/v1/agent/channel",
		"https://example.com/beacon/": "wss://example.com/beacon/v1/agent/channel",
	}
	for server, want := range cases {
		if got, err := channelURL(server); err != nil || got != want {
			t.Errorf("channelURL(%q) = %q, %v; want %q", server, got, err, want)
		}
	}
	for _, server := range []string{"ftp://example.com", "example.com", "://"} {
		if _, err := channelURL(server); err == nil {
			t.Errorf("channelURL(%q) succeeded; want an error", server)
		}
	}
}

func TestSendsCredentialInHeaderAndClosesWithGoingAwayOnStop(t *testing.T) {
	var authorization, userAgent, rawQuery atomic.Value
	closeStatus := make(chan websocket.StatusCode, 1)
	serverURL, _ := startServer(t, func(conn *websocket.Conn, r *http.Request, _ <-chan struct{}) {
		authorization.Store(r.Header.Get("Authorization"))
		userAgent.Store(r.Header.Get("User-Agent"))
		rawQuery.Store(r.URL.RawQuery)
		sendReady(t, conn)
		_, _, err := conn.Read(context.Background())
		closeStatus <- websocket.CloseStatus(err)
	})
	client := newClient(t, serverURL, testConfig)
	ready := make(chan struct{})
	client.onReady = func() { close(ready) }
	cancel := runClient(t, client)

	<-ready
	if got := authorization.Load(); got != "Bearer bcn_device_secret" {
		t.Errorf("Authorization = %q", got)
	}
	if got := userAgent.Load(); got != "beacon-agent/1.2.3" {
		t.Errorf("User-Agent = %q", got)
	}
	if got := rawQuery.Load(); got != "" {
		t.Errorf("query = %q; the credential must not be in the URL", got)
	}

	cancel()
	select {
	case status := <-closeStatus:
		if status != websocket.StatusGoingAway {
			t.Errorf("close status = %v; want %v", status, websocket.StatusGoingAway)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("server saw no close")
	}
}

func TestReconnectsAfterTheServerCloses(t *testing.T) {
	var connections atomic.Int32
	serverURL, _ := startServer(t, func(conn *websocket.Conn, _ *http.Request, _ <-chan struct{}) {
		connections.Add(1)
		sendReady(t, conn)
		conn.Close(websocket.StatusGoingAway, "server shutting down")
	})
	runClient(t, newClient(t, serverURL, testConfig))

	waitFor(t, "three connections", func() bool { return connections.Load() >= 3 })
}

func TestPassesCommandsToTheHandler(t *testing.T) {
	serverURL, release := startServer(t, func(conn *websocket.Conn, _ *http.Request, done <-chan struct{}) {
		sendReady(t, conn)
		message := `{"type":"command","payload":"{\"version\":1}","signature":"c2ln","keyId":"key-1"}`
		if err := conn.Write(context.Background(), websocket.MessageText, []byte(message)); err != nil {
			t.Errorf("send command: %v", err)
		}
		<-done
	})
	received := make(chan command.Signed, 1)
	client := newClient(t, serverURL, testConfig)
	client.handle = func(_ context.Context, signed command.Signed) {
		// Never blocks: after release the client reconnects and may receive the command again.
		select {
		case received <- signed:
		default:
		}
	}
	runClient(t, client)

	select {
	case signed := <-received:
		want := command.Signed{Payload: `{"version":1}`, Signature: "c2ln", KeyID: "key-1"}
		if signed != want {
			t.Errorf("handler got %+v; want %+v", signed, want)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the handler never got the command")
	}
	// Before the client stops: a server that never reads would make its close wait 5 s.
	release()
}

func TestReconnectsWhenTheServerStopsAnsweringPings(t *testing.T) {
	var connections atomic.Int32
	serverURL, release := startServer(t, func(conn *websocket.Conn, _ *http.Request, done <-chan struct{}) {
		connections.Add(1)
		sendReady(t, conn)
		// Never reads, so never answers a ping: like a server behind a connection that is gone.
		<-done
	})
	config := testConfig
	config.PingInterval = 20 * time.Millisecond
	config.PingTimeout = 50 * time.Millisecond
	runClient(t, newClient(t, serverURL, config))

	waitFor(t, "a second connection", func() bool { return connections.Load() >= 2 })
	// Before the client stops: a server that never answers would make its close wait 5 s.
	release()
}

func TestWaitsAfterEachCloseCode(t *testing.T) {
	cases := []struct {
		name  string
		code  websocket.StatusCode
		check func(t *testing.T, delay time.Duration)
	}{
		{"refused credential waits RefusedRetry", closeUnauthenticated, func(t *testing.T, d time.Duration) {
			if d != testConfig.RefusedRetry {
				t.Errorf("delay = %v; want %v", d, testConfig.RefusedRetry)
			}
		}},
		{"replaced backs off", closeReplaced, func(t *testing.T, d time.Duration) {
			if d > testConfig.RetryBase {
				t.Errorf("delay = %v; want at most %v", d, testConfig.RetryBase)
			}
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			serverURL, _ := startServer(t, func(conn *websocket.Conn, _ *http.Request, _ <-chan struct{}) {
				conn.Close(tc.code, "")
			})
			client := newClient(t, serverURL, testConfig)
			var mu sync.Mutex
			var delays []time.Duration
			ctx, cancel := context.WithCancel(context.Background())
			client.wait = func(ctx context.Context, d time.Duration) error {
				mu.Lock()
				delays = append(delays, d)
				mu.Unlock()
				cancel()
				return ctx.Err()
			}
			client.Run(ctx)

			if len(delays) != 1 {
				t.Fatalf("waited %d times; want 1", len(delays))
			}
			tc.check(t, delays[0])
		})
	}
}

func TestStopsWhileWaitingToReconnect(t *testing.T) {
	// Nothing listens: every dial fails, and the client waits between attempts.
	client := newClient(t, "http://127.0.0.1:1", testConfig)
	// Every wait is half an hour.
	client.backoff = backoff.NewWithRandom(time.Hour, time.Hour, func() float64 { return 0.5 })
	ctx, cancel := context.WithCancel(context.Background())
	stopped := make(chan struct{})
	go func() {
		client.Run(ctx)
		close(stopped)
	}()

	time.Sleep(50 * time.Millisecond)
	cancel()
	select {
	case <-stopped:
	case <-time.After(5 * time.Second):
		t.Fatal("Run kept waiting after cancel")
	}
}
