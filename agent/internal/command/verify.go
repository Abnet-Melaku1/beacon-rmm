// Package command decides whether a command from the server may run on this machine. An RMM agent
// runs whatever it is told with the machine's privileges, so everything here fails closed: a
// command that can't be proven to come from the server, for this device, now and for the first
// time, is refused.
//
// The server side is apps/api/src/commands/command-signer.ts; keep the signed format in step.
package command

import (
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

// SignatureContext is signed in front of every payload: COMMAND_SIGNATURE_CONTEXT on the server.
const SignatureContext = "beacon-command-v1\n"

const (
	// MaxLifetime caps expiresAt - issuedAt (the server uses 10 min). It also bounds how long Seen
	// must remember a command: past its expiry, the expiry check refuses it anyway.
	MaxLifetime = 15 * time.Minute
	// ClockSkew is how far in the future issuedAt may be before the command is refused: the
	// server's clock and this machine's never agree exactly.
	ClockSkew  = time.Minute
	timeoutMin = 1
	timeoutMax = 3600
)

// Shells the agent knows how to start (COMMAND_SHELLS on the server).
var shells = map[string]bool{"powershell": true, "cmd": true, "bash": true, "sh": true}

// Why a command was refused. Each wraps a detail; test with errors.Is.
var (
	ErrUnknownKey   = errors.New("signed with a key this agent does not trust")
	ErrBadSignature = errors.New("signature does not verify")
	ErrMalformed    = errors.New("malformed command")
	ErrWrongDevice  = errors.New("command is for another device")
	ErrExpired      = errors.New("command has expired")
	ErrNotYetValid  = errors.New("command is issued in the future")
)

// Signed is a command as it arrives: the exact signed JSON, its signature and the key's id.
type Signed struct {
	Payload   string `json:"payload"`
	Signature string `json:"signature"`
	KeyID     string `json:"keyId"`
}

// Command is a verified command, ready to run.
type Command struct {
	ID        string
	TenantID  string
	DeviceID  string
	Shell     string
	Script    string
	Timeout   time.Duration
	IssuedAt  time.Time
	ExpiresAt time.Time
	Nonce     string
}

// payload mirrors CommandPayload on the server.
type payload struct {
	Version        int       `json:"version"`
	CommandID      string    `json:"commandId"`
	TenantID       string    `json:"tenantId"`
	DeviceID       string    `json:"deviceId"`
	Shell          string    `json:"shell"`
	Script         string    `json:"script"`
	TimeoutSeconds int       `json:"timeoutSeconds"`
	IssuedAt       time.Time `json:"issuedAt"`
	ExpiresAt      time.Time `json:"expiresAt"`
	Nonce          string    `json:"nonce"`
}

// Verifier checks commands against the key pinned at enrollment.
type Verifier struct {
	keyID    string
	key      ed25519.PublicKey
	deviceID string
}

// NewVerifier trusts one key, for one device.
func NewVerifier(keyID string, key ed25519.PublicKey, deviceID string) *Verifier {
	return &Verifier{keyID: keyID, key: key, deviceID: deviceID}
}

// Verify returns the command if it may run at now. It does not detect replays: see Seen.
func (v *Verifier) Verify(signed Signed, now time.Time) (Command, error) {
	// Only the pinned key: a key sent over the channel could be the attacker's own.
	if signed.KeyID != v.keyID {
		return Command{}, fmt.Errorf("%w: key %q", ErrUnknownKey, signed.KeyID)
	}
	signature, err := base64.StdEncoding.DecodeString(signed.Signature)
	if err != nil || len(signature) != ed25519.SignatureSize {
		return Command{}, fmt.Errorf("%w: not a 64-byte base64 signature", ErrBadSignature)
	}
	if !ed25519.Verify(v.key, []byte(SignatureContext+signed.Payload), signature) {
		return Command{}, ErrBadSignature
	}

	// Parsed only once verified: nothing an attacker wrote is ever interpreted.
	var p payload
	decoder := json.NewDecoder(bytes.NewReader([]byte(signed.Payload)))
	// A field this agent doesn't know might change what the command means (say, a user to run
	// as). Ignoring it would run something other than what was signed, so refuse instead.
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&p); err != nil {
		return Command{}, fmt.Errorf("%w: %v", ErrMalformed, err)
	}
	if decoder.More() {
		return Command{}, fmt.Errorf("%w: data after the payload", ErrMalformed)
	}
	if err := p.check(); err != nil {
		return Command{}, fmt.Errorf("%w: %v", ErrMalformed, err)
	}

	// The key signs for every device of every tenant: without this, a command for one machine
	// could be delivered to, and run on, another.
	if p.DeviceID != v.deviceID {
		return Command{}, fmt.Errorf("%w: %s", ErrWrongDevice, p.DeviceID)
	}
	if p.IssuedAt.After(now.Add(ClockSkew)) {
		return Command{}, fmt.Errorf("%w: issued %s", ErrNotYetValid, p.IssuedAt.Format(time.RFC3339))
	}
	if !now.Before(p.ExpiresAt) {
		return Command{}, fmt.Errorf("%w: at %s", ErrExpired, p.ExpiresAt.Format(time.RFC3339))
	}
	return Command{
		ID:        p.CommandID,
		TenantID:  p.TenantID,
		DeviceID:  p.DeviceID,
		Shell:     p.Shell,
		Script:    p.Script,
		Timeout:   time.Duration(p.TimeoutSeconds) * time.Second,
		IssuedAt:  p.IssuedAt,
		ExpiresAt: p.ExpiresAt,
		Nonce:     p.Nonce,
	}, nil
}

// check validates what the signature can't: that the server sent something this agent can run.
func (p payload) check() error {
	switch {
	case p.Version != 1:
		return fmt.Errorf("version %d is not supported", p.Version)
	case p.CommandID == "" || p.TenantID == "" || p.DeviceID == "" || p.Nonce == "":
		return errors.New("commandId, tenantId, deviceId and nonce are required")
	case !shells[p.Shell]:
		return fmt.Errorf("shell %q is not supported", p.Shell)
	case p.Script == "":
		return errors.New("script is empty")
	case p.TimeoutSeconds < timeoutMin || p.TimeoutSeconds > timeoutMax:
		return fmt.Errorf("timeoutSeconds %d is out of range", p.TimeoutSeconds)
	case !p.ExpiresAt.After(p.IssuedAt) || p.ExpiresAt.Sub(p.IssuedAt) > MaxLifetime:
		return errors.New("expiresAt must be after issuedAt, by at most 15 min")
	}
	return nil
}
