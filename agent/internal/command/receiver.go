package command

import (
	"context"
	"log/slog"
	"time"
)

// Receiver takes commands from the channel and passes on only those that may run.
type Receiver struct {
	// verifier is nil when the device has no pinned key (enrolled before commands were signed):
	// then every command is refused.
	verifier *Verifier
	seen     *Seen
	run      func(context.Context, Command)
	now      func() time.Time
	log      *slog.Logger
}

// NewReceiver passes each command that verifies and is new to run.
func NewReceiver(verifier *Verifier, seen *Seen, run func(context.Context, Command), log *slog.Logger) *Receiver {
	return &Receiver{verifier: verifier, seen: seen, run: run, now: time.Now, log: log}
}

// Handle checks one command. Refusals are only logged for now; reporting results to the server,
// refusals included, comes with running commands.
func (r *Receiver) Handle(ctx context.Context, signed Signed) {
	if r.verifier == nil {
		r.log.Warn("command refused: no command signing key is pinned; enroll this device again")
		return
	}
	now := r.now()
	cmd, err := r.verifier.Verify(signed, now)
	if err != nil {
		// Nothing from the payload is logged: it may be unverified.
		r.log.Warn("command refused", "err", err)
		return
	}
	if err := r.seen.Record(cmd, now); err != nil {
		// A redelivery after a reconnect lands here too, and that is normal.
		r.log.Info("command not run again", "commandId", cmd.ID, "err", err)
		return
	}
	r.log.Info("command accepted", "commandId", cmd.ID, "shell", cmd.Shell,
		"expiresAt", cmd.ExpiresAt.Format(time.RFC3339))
	r.run(ctx, cmd)
}
