// Package metrics reads CPU, memory and disk usage from the operating system.
package metrics

import (
	"context"
	"fmt"
	"os"
	"runtime"
	"time"

	"github.com/shirou/gopsutil/v4/cpu"
	"github.com/shirou/gopsutil/v4/disk"
	"github.com/shirou/gopsutil/v4/mem"
)

// Usage is used and total capacity in bytes.
type Usage struct {
	UsedBytes  uint64
	TotalBytes uint64
}

// Snapshot is one reading of the machine.
type Snapshot struct {
	CPUPercent float64
	Memory     Usage
	Disk       Usage
}

// firstSampleDuration is how long the first CPU reading measures, when there is no earlier one.
const firstSampleDuration = time.Second

// Collector reads snapshots. CPU usage is the average since the previous Collect call, so with a
// 10 s ticker each snapshot covers the whole interval instead of one instant. Not safe for
// concurrent use.
type Collector struct {
	diskPath    string
	hasBaseline bool
}

// NewCollector returns a collector for the system disk.
func NewCollector() *Collector {
	return &Collector{diskPath: systemDiskPath()}
}

// Collect reads the current values.
func (c *Collector) Collect(ctx context.Context) (Snapshot, error) {
	// With 0, gopsutil compares against its previous call. The first call has none, and would
	// report the few milliseconds since startup, so it measures for a second instead.
	sampleDuration := time.Duration(0)
	if !c.hasBaseline {
		sampleDuration = firstSampleDuration
	}
	cpuPercent, err := cpu.PercentWithContext(ctx, sampleDuration, false)
	if err != nil {
		return Snapshot{}, fmt.Errorf("read cpu: %w", err)
	}
	if len(cpuPercent) != 1 {
		return Snapshot{}, fmt.Errorf("read cpu: expected 1 total, got %d values", len(cpuPercent))
	}
	c.hasBaseline = true
	memory, err := mem.VirtualMemoryWithContext(ctx)
	if err != nil {
		return Snapshot{}, fmt.Errorf("read memory: %w", err)
	}
	usage, err := disk.UsageWithContext(ctx, c.diskPath)
	if err != nil {
		return Snapshot{}, fmt.Errorf("read disk %s: %w", c.diskPath, err)
	}
	return Snapshot{
		// Rounding can push a fully busy CPU slightly past 100, which the server rejects.
		CPUPercent: min(max(cpuPercent[0], 0), 100),
		Memory:     Usage{UsedBytes: memory.Used, TotalBytes: memory.Total},
		Disk:       Usage{UsedBytes: usage.Used, TotalBytes: usage.Total},
	}, nil
}

// systemDiskPath is the drive the operating system runs from: the one that matters if it fills up.
func systemDiskPath() string {
	if runtime.GOOS == "windows" {
		if drive := os.Getenv("SystemDrive"); drive != "" {
			return drive + `\`
		}
		return `C:\`
	}
	return "/"
}
