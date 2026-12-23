package agent

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Abnet-Melaku1/beacon-rmm/agent/internal/api"
	"github.com/Abnet-Melaku1/beacon-rmm/agent/internal/backoff"
	"github.com/Abnet-Melaku1/beacon-rmm/agent/internal/metrics"
)

var quietLog = slog.New(slog.NewTextHandler(io.Discard, nil))

// logBuffer is a concurrency-safe log destination for checking what was logged.
type logBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *logBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *logBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

var testConfig = Config{
	Interval:      10 * time.Second,
	RetryBase:     time.Second,
	RetryMax:      time.Minute,
	MaxRetryAfter: 5 * time.Minute,
}

type fakeCollector struct{ err error }

func (f fakeCollector) Collect(context.Context) (metrics.Snapshot, error) {
	return metrics.Snapshot{CPUPercent: 12.5, Memory: metrics.Usage{UsedBytes: 4, TotalBytes: 8}}, f.err
}

// scriptedSender answers each send with the next error from results (nil = success); after the
// script it succeeds. onSend, if set, runs inside each send.
type scriptedSender struct {
	mu      sync.Mutex
	results []error
	sent    []api.Heartbeat
	onSend  func(ctx context.Context)
}

func (s *scriptedSender) SendHeartbeat(ctx context.Context, heartbeat api.Heartbeat) error {
	if s.onSend != nil {
		s.onSend(ctx)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sent = append(s.sent, heartbeat)
	if len(s.sent) <= len(s.results) {
		return s.results[len(s.sent)-1]
	}
	return nil
}

func (s *scriptedSender) count() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.sent)
}

// runWaits runs the loop without real waiting, stops it after `beats` heartbeats and returns the
// delay requested after each one. Jitter is fixed at nearly 1, so delays equal their ceilings.
func runWaits(t *testing.T, collector Collector, sender *scriptedSender, beats int) []time.Duration {
	t.Helper()
	return runWaitsWithLog(t, collector, sender, beats, quietLog)
}

func runWaitsWithLog(t *testing.T, collector Collector, sender *scriptedSender, beats int, log *slog.Logger) []time.Duration {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	runner := New(testConfig, collector, sender, log)
	runner.backoff = backoff.NewWithRandom(testConfig.RetryBase, testConfig.RetryMax, func() float64 { return 0.999999 })
	var delays []time.Duration
	runner.wait = func(ctx context.Context, d time.Duration) error {
		delays = append(delays, d.Round(time.Second))
		if len(delays) == beats {
			cancel()
		}
		return ctx.Err()
	}

	runner.Run(ctx)
	return delays
}

var errUnavailable = &api.StatusError{StatusCode: 503}

func TestWaitsAnIntervalBetweenSuccessfulHeartbeats(t *testing.T) {
	sender := &scriptedSender{}

	delays := runWaits(t, fakeCollector{}, sender, 3)

	assertDelays(t, delays, 10, 10, 10)
	if got := sender.sent[0]; got.CPUPercent != 12.5 || got.Memory.UsedBytes != 4 {
		t.Errorf("heartbeat = %+v", got)
	}
}

func TestBacksOffWhileTheServerFailsAndRecoversAfterASuccess(t *testing.T) {
	sender := &scriptedSender{results: []error{
		errUnavailable, errors.New("connection refused"), errUnavailable, nil, errUnavailable,
	}}

	delays := runWaits(t, fakeCollector{}, sender, 5)

	// 1, 2, 4 s while failing; the normal interval after the success; and the next failure starts
	// again from 1 s instead of continuing at 8 s.
	assertDelays(t, delays, 1, 2, 4, 10, 1)
}

func TestLogsWhenHeartbeatsGetThroughAgain(t *testing.T) {
	logs := &logBuffer{}
	sender := &scriptedSender{results: []error{errUnavailable, errUnavailable, nil, nil}}

	runWaitsWithLog(t, fakeCollector{}, sender, 4, slog.New(slog.NewTextHandler(logs, nil)))

	if got := strings.Count(logs.String(), `msg="heartbeats delivered again" failedAttempts=2`); got != 1 {
		t.Errorf("recovery logged %d times, want once:\n%s", got, logs.String())
	}
}

func TestNeverWaitsLongerThanTheCap(t *testing.T) {
	sender := &scriptedSender{results: make([]error, 12)}
	for i := range sender.results {
		sender.results[i] = errUnavailable
	}

	delays := runWaits(t, fakeCollector{}, sender, 10)

	assertDelays(t, delays, 1, 2, 4, 8, 16, 32, 60, 60, 60, 60)
}

func TestHonorsRetryAfterWhenLongerThanTheBackoff(t *testing.T) {
	sender := &scriptedSender{results: []error{
		&api.StatusError{StatusCode: 429, RetryAfter: 30 * time.Second},
		&api.StatusError{StatusCode: 429, RetryAfter: 24 * time.Hour},
	}}

	delays := runWaits(t, fakeCollector{}, sender, 2)

	// The second asks for a day; the agent caps it so a bad header can't silence it that long.
	assertDelays(t, delays, 30, 300)
}

func TestKeepsTheNormalRhythmWhenRetryingCannotHelp(t *testing.T) {
	sender := &scriptedSender{results: []error{api.ErrUnauthorized, &api.StatusError{StatusCode: 422}}}

	delays := runWaits(t, fakeCollector{}, sender, 2)

	assertDelays(t, delays, 10, 10)
}

func TestSkipsTheBeatWhenReadingTheMachineFails(t *testing.T) {
	sender := &scriptedSender{}

	delays := runWaits(t, fakeCollector{err: errors.New("no sensor")}, sender, 2)

	assertDelays(t, delays, 10, 10)
	if sender.count() != 0 {
		t.Errorf("sent %d heartbeats without a reading", sender.count())
	}
}

func TestStopsDuringABackoffWait(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	sender := &scriptedSender{results: []error{errUnavailable}}
	runner := New(Config{Interval: time.Hour, RetryBase: time.Hour, RetryMax: time.Hour}, fakeCollector{}, sender, quietLog)
	done := make(chan struct{})
	go func() {
		defer close(done)
		runner.Run(ctx)
	}()

	waitUntil(t, func() bool { return sender.count() == 1 })
	cancel()

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Run did not return within 2 s of being stopped")
	}
}

func TestFinishesTheHeartbeatInProgressWhenStopped(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	sending, release := make(chan struct{}), make(chan struct{})
	var ctxErrDuringSend error
	sender := &scriptedSender{onSend: func(sendCtx context.Context) {
		close(sending)
		<-release
		ctxErrDuringSend = sendCtx.Err()
	}}
	done := make(chan struct{})
	go func() {
		defer close(done)
		New(testConfig, fakeCollector{}, sender, quietLog).Run(ctx)
	}()

	<-sending
	cancel()
	time.Sleep(20 * time.Millisecond) // give the cancellation time to reach the send, if it would
	close(release)
	<-done

	if ctxErrDuringSend != nil {
		t.Errorf("the send in progress was cancelled: %v", ctxErrDuringSend)
	}
	if sender.count() != 1 {
		t.Errorf("sent = %d, want 1", sender.count())
	}
}

func assertDelays(t *testing.T, got []time.Duration, wantSeconds ...int) {
	t.Helper()
	if len(got) != len(wantSeconds) {
		t.Fatalf("delays = %v, want %d of them", got, len(wantSeconds))
	}
	for i, seconds := range wantSeconds {
		if want := time.Duration(seconds) * time.Second; got[i] != want {
			t.Errorf("delay %d = %v, want %v (all: %v)", i+1, got[i], want, got)
		}
	}
}

func waitUntil(t *testing.T, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for !condition() {
		if time.Now().After(deadline) {
			t.Fatal("condition not met within 2 s")
		}
		time.Sleep(time.Millisecond)
	}
}
