package metrics

import (
	"context"
	"testing"
	"time"
)

// Reads the real machine, so it checks only what must hold everywhere.
func TestCollectReturnsPlausibleValues(t *testing.T) {
	collector := NewCollector()

	snapshot, err := collector.Collect(context.Background())
	if err != nil {
		t.Fatalf("Collect: %v", err)
	}

	if snapshot.CPUPercent < 0 || snapshot.CPUPercent > 100 {
		t.Errorf("CPUPercent = %v, want 0..100", snapshot.CPUPercent)
	}
	for name, usage := range map[string]Usage{"memory": snapshot.Memory, "disk": snapshot.Disk} {
		if usage.TotalBytes == 0 || usage.UsedBytes > usage.TotalBytes {
			t.Errorf("%s = %+v, want 0 < total and used <= total", name, usage)
		}
	}
}

func TestFirstCollectMeasuresCPUOverASecond(t *testing.T) {
	collector := NewCollector()

	started := time.Now()
	if _, err := collector.Collect(t.Context()); err != nil {
		t.Fatal(err)
	}
	firstTook := time.Since(started)
	started = time.Now()
	if _, err := collector.Collect(t.Context()); err != nil {
		t.Fatal(err)
	}
	secondTook := time.Since(started)

	if firstTook < firstSampleDuration {
		t.Errorf("first Collect took %v, want at least %v", firstTook, firstSampleDuration)
	}
	if secondTook >= firstSampleDuration {
		t.Errorf("second Collect took %v: it should compare with the first, not measure again", secondTook)
	}
}
