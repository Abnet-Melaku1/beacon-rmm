package command

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func testCommand(id string, issuedAt time.Time) Command {
	return Command{ID: id, IssuedAt: issuedAt, ExpiresAt: issuedAt.Add(10 * time.Minute)}
}

func loadSeen(t *testing.T, path string, now time.Time) *Seen {
	t.Helper()
	seen, err := LoadSeen(path, now)
	if err != nil {
		t.Fatalf("LoadSeen: %v", err)
	}
	return seen
}

func TestRefusesACommandSeenBefore(t *testing.T) {
	seen := loadSeen(t, filepath.Join(t.TempDir(), "seen.json"), issued)

	if err := seen.Record(testCommand("a", issued), issued); err != nil {
		t.Fatalf("first Record: %v", err)
	}
	if err := seen.Record(testCommand("a", issued), issued.Add(time.Minute)); !errors.Is(err, ErrReplayed) {
		t.Errorf("second Record: err = %v; want ErrReplayed", err)
	}
	if err := seen.Record(testCommand("b", issued), issued); err != nil {
		t.Errorf("another command: %v", err)
	}
}

// The server re-sends unfinished commands when the agent reconnects, after a restart too.
func TestRemembersAcrossRestarts(t *testing.T) {
	path := filepath.Join(t.TempDir(), "seen.json")
	if err := loadSeen(t, path, issued).Record(testCommand("a", issued), issued); err != nil {
		t.Fatal(err)
	}

	restarted := loadSeen(t, path, issued.Add(time.Minute))
	if err := restarted.Record(testCommand("a", issued), issued.Add(time.Minute)); !errors.Is(err, ErrReplayed) {
		t.Errorf("after a restart: err = %v; want ErrReplayed", err)
	}
}

func TestForgetsCommandsOnceTheyExpire(t *testing.T) {
	path := filepath.Join(t.TempDir(), "seen.json")
	seen := loadSeen(t, path, issued)
	if err := seen.Record(testCommand("old", issued), issued); err != nil {
		t.Fatal(err)
	}
	later := issued.Add(10 * time.Minute)
	if err := seen.Record(testCommand("new", later), later); err != nil {
		t.Fatal(err)
	}

	reloaded := loadSeen(t, path, later)
	if _, ok := reloaded.ids["old"]; ok || len(reloaded.ids) != 1 {
		t.Errorf("saved ids = %v; want only \"new\"", reloaded.ids)
	}
}

func TestRefusesOlderCommandsWhenTheFileIsUnreadable(t *testing.T) {
	path := filepath.Join(t.TempDir(), "seen.json")
	if err := os.WriteFile(path, []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	restartedAt := issued.Add(time.Minute)

	seen, err := LoadSeen(path, restartedAt)
	if err == nil {
		t.Fatal("LoadSeen: want an error for a corrupt file")
	}
	// Issued before the restart: may be one that ran, whose record was lost.
	if err := seen.Record(testCommand("a", issued), restartedAt); !errors.Is(err, ErrReplayed) {
		t.Errorf("older command: err = %v; want ErrReplayed", err)
	}
	if err := seen.Record(testCommand("b", restartedAt), restartedAt); err != nil {
		t.Errorf("newer command: %v", err)
	}
}

func TestDoesNotAcceptWhatItCannotSave(t *testing.T) {
	folder := filepath.Join(t.TempDir(), "state")
	seen := loadSeen(t, filepath.Join(folder, "seen.json"), issued)
	// A file where the folder should be: saving fails the same way on every OS.
	if err := os.WriteFile(folder, nil, 0o600); err != nil {
		t.Fatal(err)
	}

	for attempt := 1; attempt <= 2; attempt++ {
		// Both fail to save; the second must not be ErrReplayed: the first was never accepted.
		err := seen.Record(testCommand("a", issued), issued)
		if err == nil || errors.Is(err, ErrReplayed) {
			t.Errorf("attempt %d: err = %v; want a save error", attempt, err)
		}
	}
}
