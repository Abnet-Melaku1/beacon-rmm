// Package state stores what the agent must remember between runs: its server and credential.
package state

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

// State is saved after enrollment.
type State struct {
	ServerURL  string `json:"serverUrl"`
	DeviceID   string `json:"deviceId"`
	Credential string `json:"credential"`
	// CommandSigningKey is pinned at enrollment. Missing from states saved before commands were
	// signed: such an agent still reports, but must enroll again to accept commands.
	CommandSigningKey *SigningKey `json:"commandSigningKey,omitempty"`
}

// SigningKey is the server's Ed25519 public key: raw 32 bytes, base64, and the server's id for it.
type SigningKey struct {
	KeyID     string `json:"keyId"`
	PublicKey string `json:"publicKey"`
}

// ErrNotEnrolled means there is no state file yet.
var ErrNotEnrolled = errors.New("not enrolled yet: run `agent enroll` first")

// DefaultPath is the per-user configuration folder, e.g. %AppData%\Beacon\agent.json on Windows.
func DefaultPath() (string, error) {
	dir, err := os.UserConfigDir()
	if err != nil {
		return "", fmt.Errorf("find config folder: %w", err)
	}
	return filepath.Join(dir, "Beacon", "agent.json"), nil
}

// Load reads the state file.
func Load(path string) (State, error) {
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return State{}, ErrNotEnrolled
	}
	if err != nil {
		return State{}, fmt.Errorf("read state: %w", err)
	}
	var s State
	if err := json.Unmarshal(raw, &s); err != nil {
		return State{}, fmt.Errorf("parse state %s: %w", path, err)
	}
	if s.ServerURL == "" || s.Credential == "" {
		return State{}, fmt.Errorf("state %s is incomplete: enroll again", path)
	}
	return s, nil
}

// Save writes the state readable by the current user only. It writes a temporary file and renames
// it, so a crash mid-write can't leave a half-written credential behind.
func Save(path string, s State) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return fmt.Errorf("create state folder: %w", err)
	}
	raw, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return fmt.Errorf("encode state: %w", err)
	}
	temp := path + ".tmp"
	if err := os.WriteFile(temp, raw, 0o600); err != nil {
		return fmt.Errorf("write state: %w", err)
	}
	if err := os.Rename(temp, path); err != nil {
		return fmt.Errorf("replace state: %w", err)
	}
	return nil
}
