package command

import (
	"context"
	"io"
	"log/slog"
	"path/filepath"
	"testing"
	"time"
)

var quietLog = slog.New(slog.NewTextHandler(io.Discard, nil))

func newTestReceiver(t *testing.T, verifier *Verifier) (*Receiver, *[]Command) {
	t.Helper()
	ran := &[]Command{}
	receiver := NewReceiver(verifier, loadSeen(t, filepath.Join(t.TempDir(), "seen.json"), issued),
		func(_ context.Context, cmd Command) { *ran = append(*ran, cmd) }, quietLog)
	receiver.now = func() time.Time { return issued.Add(time.Minute) }
	return receiver, ran
}

func TestRunsAVerifiedCommandOnce(t *testing.T) {
	key := newTestKey(t, "server-key")
	receiver, ran := newTestReceiver(t, key.verifier())
	signed := key.sign(validPayload(t, nil))

	receiver.Handle(context.Background(), signed)
	// Delivered again, as the server does after a reconnect.
	receiver.Handle(context.Background(), signed)

	if len(*ran) != 1 || (*ran)[0].Script != "uptime" {
		t.Errorf("ran %+v; want the command once", *ran)
	}
}

func TestRunsNothingThatFailsVerification(t *testing.T) {
	key := newTestKey(t, "server-key")
	receiver, ran := newTestReceiver(t, key.verifier())

	receiver.Handle(context.Background(), newTestKey(t, "server-key").sign(validPayload(t, nil)))
	receiver.Handle(context.Background(), key.sign(validPayload(t, map[string]any{
		"expiresAt": issued.Add(30 * time.Second).Format(time.RFC3339),
	})))

	if len(*ran) != 0 {
		t.Errorf("ran %+v; want nothing", *ran)
	}
}

func TestRunsNothingWithoutAPinnedKey(t *testing.T) {
	receiver, ran := newTestReceiver(t, nil)

	receiver.Handle(context.Background(), newTestKey(t, "server-key").sign(validPayload(t, nil)))

	if len(*ran) != 0 {
		t.Errorf("ran %+v; want nothing", *ran)
	}
}
