// Package agent runs the heartbeat loop.
package agent

import (
	"context"
	"log/slog"
	"time"

	"github.com/Abnet-Melaku1/beacon-rmm/agent/internal/api"
	"github.com/Abnet-Melaku1/beacon-rmm/agent/internal/backoff"
	"github.com/Abnet-Melaku1/beacon-rmm/agent/internal/metrics"
)

// Config sets the loop's timing.
type Config struct {
	// Interval between heartbeats while the server answers.
	Interval time.Duration
	// RetryBase and RetryMax bound the backoff while the server can't be reached.
	RetryBase, RetryMax time.Duration
	// MaxRetryAfter caps how long a Retry-After header can pause the agent.
	MaxRetryAfter time.Duration
}

// DefaultConfig matches the server: a device is offline after 30 s, so three missed beats. The
// retry cap of 60 s keeps a recovering server from being flooded while bringing devices back
// within about a minute.
func DefaultConfig() Config {
	return Config{
		Interval:      10 * time.Second,
		RetryBase:     time.Second,
		RetryMax:      time.Minute,
		MaxRetryAfter: 5 * time.Minute,
	}
}

// sendTimeout bounds one collect-and-send, so a slow server can't delay the next beat for long.
const sendTimeout = 8 * time.Second

// Collector reads the machine. Defined here, where it is used, so tests can pass a fake.
type Collector interface {
	Collect(ctx context.Context) (metrics.Snapshot, error)
}

// Sender delivers one heartbeat.
type Sender interface {
	SendHeartbeat(ctx context.Context, heartbeat api.Heartbeat) error
}

// Runner sends heartbeats.
type Runner struct {
	config    Config
	collector Collector
	sender    Sender
	log       *slog.Logger
	backoff   *backoff.Backoff
	// failures counts retryable failures in a row, so the recovery can be logged.
	failures int
	// wait pauses for d or until ctx is cancelled, returning ctx's error then. Replaced in tests.
	wait func(ctx context.Context, d time.Duration) error
}

// New returns a Runner.
func New(config Config, collector Collector, sender Sender, log *slog.Logger) *Runner {
	return &Runner{
		config:    config,
		collector: collector,
		sender:    sender,
		log:       log,
		backoff:   backoff.New(config.RetryBase, config.RetryMax),
		wait:      sleep,
	}
}

// Run sends a heartbeat now and then every interval, until ctx is cancelled. When the server
// can't be reached it retries sooner, with backoff, and each retry carries a fresh reading: an old
// one would be out of date. A beat in progress when ctx is cancelled is finished, not cut off.
func (r *Runner) Run(ctx context.Context) {
	for {
		started := time.Now()
		err := r.beat(ctx)
		if r.wait(ctx, r.delayAfter(err, time.Since(started))) != nil {
			r.log.Info("stopping")
			return
		}
	}
}

func (r *Runner) delayAfter(err error, elapsed time.Duration) time.Duration {
	if !api.IsRetryable(err) {
		if err != nil {
			// Retrying sooner won't fix a refused credential or an invalid request.
			r.log.Error("heartbeat refused", "err", err)
		}
		if err == nil && r.failures > 0 {
			// Otherwise the log would show only warnings, and then silence.
			r.log.Info("heartbeats delivered again", "failedAttempts", r.failures)
		}
		r.failures = 0
		r.backoff.Reset()
		// Keep the regular rhythm: the time spent sending counts towards the interval.
		return max(0, r.config.Interval-elapsed)
	}
	r.failures++
	delay := r.backoff.Next()
	if requested := min(api.RetryAfter(err), r.config.MaxRetryAfter); requested > delay {
		delay = requested
	}
	r.log.Warn("heartbeat failed; retrying", "err", err, "attempt", r.failures, "retryIn", delay.String())
	return delay
}

// beat returns only the sending error: a failed reading is logged and skipped, since retrying the
// server sooner wouldn't help.
func (r *Runner) beat(ctx context.Context) error {
	// Detached from ctx so a shutdown signal lets the current beat finish, but still time-limited.
	beatCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), sendTimeout)
	defer cancel()

	snapshot, err := r.collector.Collect(beatCtx)
	if err != nil {
		r.log.Error("collect metrics", "err", err)
		return nil
	}
	if err := r.sender.SendHeartbeat(beatCtx, toHeartbeat(snapshot)); err != nil {
		return err
	}
	r.log.Debug("heartbeat sent", "cpuPercent", snapshot.CPUPercent)
	return nil
}

func sleep(ctx context.Context, d time.Duration) error {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
	case <-timer.C:
	}
	// When both are ready, select picks one at random: report a cancellation either way.
	return ctx.Err()
}

func toHeartbeat(s metrics.Snapshot) api.Heartbeat {
	return api.Heartbeat{
		CPUPercent: s.CPUPercent,
		Memory:     api.Usage{UsedBytes: s.Memory.UsedBytes, TotalBytes: s.Memory.TotalBytes},
		Disk:       api.Usage{UsedBytes: s.Disk.UsedBytes, TotalBytes: s.Disk.TotalBytes},
	}
}
