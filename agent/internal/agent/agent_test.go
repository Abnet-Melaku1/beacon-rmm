package agent

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"sync"
	"testing"
	"time"

	"github.com/Abnet-Melaku1/beacon-rmm/agent/internal/api"
	"github.com/Abnet-Melaku1/beacon-rmm/agent/internal/metrics"
)

var quietLog = slog.New(slog.NewTextHandler(io.Discard, nil))

type fakeCollector struct{ err error }

func (f fakeCollector) Collect(context.Context) (metrics.Snapshot, error) {
	return metrics.Snapshot{CPUPercent: 12.5, Memory: metrics.Usage{UsedBytes: 4, TotalBytes: 8}}, f.err
}

// fakeSender records heartbeats; onSend, if set, runs inside each send.
type fakeSender struct {
	mu     sync.Mutex
	sent   []api.Heartbeat
	onSend func(ctx context.Context)
}

func (f *fakeSender) SendHeartbeat(ctx context.Context, heartbeat api.Heartbeat) error {
	if f.onSend != nil {
		f.onSend(ctx)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.sent = append(f.sent, heartbeat)
	return nil
}

func (f *fakeSender) count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.sent)
}

// runInBackground starts Run and returns a function that stops it and waits until it has returned.
func runInBackground(collector Collector, sender Sender) (stop func()) {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		Run(ctx, time.Millisecond, collector, sender, quietLog)
	}()
	return func() {
		cancel()
		<-done
	}
}

func waitFor(t *testing.T, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for !condition() {
		if time.Now().After(deadline) {
			t.Fatal("condition not met within 2 s")
		}
		time.Sleep(time.Millisecond)
	}
}

func TestRunSendsHeartbeatsUntilStopped(t *testing.T) {
	sender := &fakeSender{}
	stop := runInBackground(fakeCollector{}, sender)

	waitFor(t, func() bool { return sender.count() >= 3 })
	stop()
	sentWhenStopped := sender.count()
	time.Sleep(20 * time.Millisecond)

	if sender.count() != sentWhenStopped {
		t.Errorf("sent %d more heartbeats after Run returned", sender.count()-sentWhenStopped)
	}
	if got := sender.sent[0]; got.CPUPercent != 12.5 || got.Memory.UsedBytes != 4 {
		t.Errorf("heartbeat = %+v", got)
	}
}

func TestRunFinishesTheHeartbeatInProgressWhenStopped(t *testing.T) {
	sending := make(chan struct{})
	release := make(chan struct{})
	var ctxErrDuringSend error
	sender := &fakeSender{onSend: func(ctx context.Context) {
		close(sending)
		<-release
		ctxErrDuringSend = ctx.Err()
	}}
	stop := runInBackground(fakeCollector{}, sender)

	<-sending
	stopped := make(chan struct{})
	go func() { stop(); close(stopped) }()
	time.Sleep(20 * time.Millisecond) // give the cancellation time to reach the send, if it would
	close(release)
	<-stopped

	if ctxErrDuringSend != nil {
		t.Errorf("the send in progress was cancelled: %v", ctxErrDuringSend)
	}
	if sender.count() != 1 {
		t.Errorf("sent = %d, want 1", sender.count())
	}
}

func TestRunKeepsGoingWhenCollectingFails(t *testing.T) {
	sender := &fakeSender{}
	stop := runInBackground(fakeCollector{err: errors.New("no sensor")}, sender)
	time.Sleep(20 * time.Millisecond)
	stop()

	if sender.count() != 0 {
		t.Errorf("sent %d heartbeats without a reading", sender.count())
	}
}
