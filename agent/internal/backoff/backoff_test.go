package backoff

import (
	"testing"
	"time"
)

// nearlyOne makes every wait (almost) equal to its ceiling, so the ceilings can be checked exactly.
const nearlyOne = 0.999999

func withRandom(b *Backoff, value float64) *Backoff {
	return NewWithRandom(b.base, b.max, func() float64 { return value })
}

func TestCeilingDoublesUpToTheMaximum(t *testing.T) {
	b := withRandom(New(time.Second, 10*time.Second), nearlyOne)
	want := []time.Duration{1, 2, 4, 8, 10, 10}

	for i, ceiling := range want {
		got := b.Next().Round(time.Second)
		if got != ceiling*time.Second {
			t.Errorf("wait %d = %v, want %v", i+1, got, ceiling*time.Second)
		}
	}
}

func TestWaitIsARandomFractionOfTheCeiling(t *testing.T) {
	b := withRandom(New(time.Second, time.Minute), 0.25)
	b.Next() // ceiling 1 s

	if got := b.Next(); got != 500*time.Millisecond {
		t.Errorf("wait = %v, want 0.25 × 2 s = 500ms", got)
	}
}

func TestResetStartsAgainFromBase(t *testing.T) {
	b := withRandom(New(time.Second, time.Minute), nearlyOne)
	b.Next()
	b.Next()

	b.Reset()

	if got := b.Next().Round(time.Second); got != time.Second {
		t.Errorf("wait after Reset = %v, want 1s", got)
	}
}

func TestManyFailuresNeverOverflow(t *testing.T) {
	b := withRandom(New(time.Second, time.Minute), nearlyOne)

	for range 200 {
		if got := b.Next(); got <= 0 || got > time.Minute {
			t.Fatalf("wait = %v, want between 0 and 1m", got)
		}
	}
}

func TestRealRandomnessSpreadsTheWaits(t *testing.T) {
	seen := map[time.Duration]bool{}
	for range 20 {
		seen[New(time.Second, time.Minute).Next()] = true
	}

	if len(seen) < 10 {
		t.Errorf("20 agents got only %d different first waits: they would retry together", len(seen))
	}
}
