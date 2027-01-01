package command

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// ErrReplayed means the command was accepted before, or may have been: it must not run again.
var ErrReplayed = errors.New("command was already accepted")

// Seen remembers each accepted command until it expires, so no command runs twice: not when an
// attacker replays a captured one, and not when the server delivers one again, which it does by
// design (delivery is at least once, and it re-sends unfinished commands on every reconnect).
//
// It is saved to a file, because a restart must not forget: the server re-sends on reconnect.
type Seen struct {
	path string
	mu   sync.Mutex
	// ids maps a command id to when it expires, the moment it may be forgotten.
	ids map[string]time.Time
	// notBefore, when set, refuses any command issued earlier: the file was unreadable, so
	// commands issued before it was lost may have run already.
	notBefore time.Time
}

// LoadSeen reads the file at path. A missing file is a first run. An unreadable one is not an
// error, so heartbeats keep working, but Seen then refuses every command issued before now.
func LoadSeen(path string, now time.Time) (*Seen, error) {
	s := &Seen{path: path, ids: map[string]time.Time{}}
	raw, err := os.ReadFile(path)
	switch {
	case errors.Is(err, os.ErrNotExist):
		return s, nil
	case err != nil:
		s.notBefore = now
		return s, fmt.Errorf("read accepted commands: %w", err)
	}
	if err := json.Unmarshal(raw, &s.ids); err != nil {
		s.ids = map[string]time.Time{}
		s.notBefore = now
		return s, fmt.Errorf("parse accepted commands %s: %w", path, err)
	}
	return s, nil
}

// Record accepts cmd, or returns ErrReplayed. It saves before returning, so a command that runs
// is remembered even if the agent crashes while running it: at most once, never twice.
func (s *Seen) Record(cmd Command, now time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for id, expiresAt := range s.ids {
		// Safe to forget: Verify refuses it as expired from now on.
		if !now.Before(expiresAt) {
			delete(s.ids, id)
		}
	}
	if _, ok := s.ids[cmd.ID]; ok {
		return fmt.Errorf("%w: %s", ErrReplayed, cmd.ID)
	}
	if cmd.IssuedAt.Before(s.notBefore) {
		return fmt.Errorf("%w: %s was issued before the record of accepted commands was lost",
			ErrReplayed, cmd.ID)
	}
	s.ids[cmd.ID] = cmd.ExpiresAt
	if err := s.save(); err != nil {
		// Not remembered, so not run: the server re-sends it, and it is accepted then.
		delete(s.ids, cmd.ID)
		return err
	}
	return nil
}

// save writes a temporary file and renames it, so a crash can't leave half a file behind.
func (s *Seen) save() error {
	raw, err := json.Marshal(s.ids)
	if err != nil {
		return fmt.Errorf("encode accepted commands: %w", err)
	}
	if err := os.MkdirAll(filepath.Dir(s.path), 0o700); err != nil {
		return fmt.Errorf("create folder for accepted commands: %w", err)
	}
	temp := s.path + ".tmp"
	if err := os.WriteFile(temp, raw, 0o600); err != nil {
		return fmt.Errorf("write accepted commands: %w", err)
	}
	if err := os.Rename(temp, s.path); err != nil {
		return fmt.Errorf("replace accepted commands: %w", err)
	}
	return nil
}
