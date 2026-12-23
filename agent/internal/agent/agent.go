// Package agent runs the heartbeat loop.
package agent

import (
	"context"
	"log/slog"
	"time"

	"github.com/Abnet-Melaku1/beacon-rmm/agent/internal/api"
	"github.com/Abnet-Melaku1/beacon-rmm/agent/internal/metrics"
)

// HeartbeatInterval matches what the server expects: offline after 30 s, so three missed beats.
const HeartbeatInterval = 10 * time.Second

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

// Run sends a heartbeat immediately and then every interval, until ctx is cancelled. A beat that
// is in progress when ctx is cancelled is finished, not cut off. It returns only when stopped:
// failures are logged and the next tick tries again.
func Run(ctx context.Context, interval time.Duration, collector Collector, sender Sender, log *slog.Logger) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	for {
		beat(ctx, collector, sender, log)
		select {
		case <-ctx.Done():
			log.Info("stopping")
			return
		case <-ticker.C:
			// When both are ready, select picks one at random, so check again before beating.
			if ctx.Err() != nil {
				log.Info("stopping")
				return
			}
		}
	}
}

func beat(ctx context.Context, collector Collector, sender Sender, log *slog.Logger) {
	// Detached from ctx so a shutdown signal lets the current beat finish, but still time-limited.
	beatCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), sendTimeout)
	defer cancel()

	snapshot, err := collector.Collect(beatCtx)
	if err != nil {
		log.Error("collect metrics", "err", err)
		return
	}
	if err := sender.SendHeartbeat(beatCtx, toHeartbeat(snapshot)); err != nil {
		log.Error("heartbeat failed", "err", err)
		return
	}
	log.Debug("heartbeat sent", "cpuPercent", snapshot.CPUPercent)
}

func toHeartbeat(s metrics.Snapshot) api.Heartbeat {
	return api.Heartbeat{
		CPUPercent: s.CPUPercent,
		Memory:     api.Usage{UsedBytes: s.Memory.UsedBytes, TotalBytes: s.Memory.TotalBytes},
		Disk:       api.Usage{UsedBytes: s.Disk.UsedBytes, TotalBytes: s.Disk.TotalBytes},
	}
}
