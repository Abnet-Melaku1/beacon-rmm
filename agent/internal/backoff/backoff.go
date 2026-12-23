// Package backoff computes how long to wait before retrying.
package backoff

import (
	"math/rand/v2"
	"time"
)

// maxDoublings stops the doubling long before 2^n overflows time.Duration.
const maxDoublings = 30

// Backoff is exponential backoff with full jitter: the n-th wait is a random duration between 0
// and min(max, base × 2^n). Spreading the waits matters more than the exact values: without
// jitter, thousands of agents that lost the server together would also retry together, at
// exactly the same moments, and knock it over again as it comes back.
//
// Not safe for concurrent use.
type Backoff struct {
	base, max time.Duration
	random    func() float64 // returns [0, 1); replaceable in tests
	attempt   int
}

// New returns a Backoff whose first ceiling is base and whose ceiling never exceeds max.
func New(base, max time.Duration) *Backoff {
	return NewWithRandom(base, max, rand.Float64)
}

// NewWithRandom is New with a chosen random source returning values in [0, 1), for tests.
func NewWithRandom(base, max time.Duration, random func() float64) *Backoff {
	return &Backoff{base: base, max: max, random: random}
}

// Next returns the wait before the next attempt and raises the ceiling for the one after.
func (b *Backoff) Next() time.Duration {
	ceiling := b.max
	if b.attempt < maxDoublings {
		ceiling = min(b.max, b.base<<b.attempt)
	}
	b.attempt++
	return time.Duration(b.random() * float64(ceiling))
}

// Reset starts again from base, after a success.
func (b *Backoff) Reset() {
	b.attempt = 0
}
