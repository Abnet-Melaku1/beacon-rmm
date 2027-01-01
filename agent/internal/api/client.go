// Package api talks to the Beacon server. The agent always dials out; the server never connects in.
package api

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"
)

const (
	requestTimeout = 10 * time.Second
	// The server's answers are small. Never read an unbounded body from the network.
	maxResponseBytes = 64 << 10
)

// ErrUnauthorized means the server refused the token or credential. Retrying won't help.
var ErrUnauthorized = errors.New("server refused the credentials")

// StatusError is any other non-success answer.
type StatusError struct {
	StatusCode int
	Detail     string
	// RetryAfter is the server's Retry-After header in seconds, or 0 if it didn't send one.
	RetryAfter time.Duration
}

func (e *StatusError) Error() string {
	return fmt.Sprintf("server answered %d: %s", e.StatusCode, e.Detail)
}

// Usage is used and total capacity in bytes.
type Usage struct {
	UsedBytes  uint64 `json:"usedBytes"`
	TotalBytes uint64 `json:"totalBytes"`
}

// Heartbeat is the body of POST /v1/heartbeats.
type Heartbeat struct {
	CPUPercent float64 `json:"cpuPercent"`
	Memory     Usage   `json:"memory"`
	Disk       Usage   `json:"disk"`
}

// Device describes the machine at enrollment.
type Device struct {
	Hostname string `json:"hostname"`
	OS       string `json:"os"`
}

// Enrollment is the server's answer to a successful enrollment.
type Enrollment struct {
	DeviceID   string `json:"deviceId"`
	Credential string `json:"credential"`
	// CommandSigningKey is the key the server signs commands with. The agent pins it here, at
	// enrollment, and trusts no key that arrives later over the command channel.
	CommandSigningKey SigningKey `json:"commandSigningKey"`
}

// SigningKey is an Ed25519 public key and the id the server names it by.
type SigningKey struct {
	KeyID string `json:"keyId"`
	// PublicKey is the raw 32-byte key, base64.
	PublicKey string `json:"publicKey"`
}

// Decode returns the key, or an error if it isn't a valid Ed25519 public key.
func (k SigningKey) Decode() (ed25519.PublicKey, error) {
	raw, err := base64.StdEncoding.DecodeString(k.PublicKey)
	if err != nil || len(raw) != ed25519.PublicKeySize || k.KeyID == "" {
		return nil, errors.New("not a valid Ed25519 signing key")
	}
	return ed25519.PublicKey(raw), nil
}

// Client sends requests to one server.
type Client struct {
	baseURL   string
	userAgent string
	http      *http.Client
}

// NewClient returns a client for the server at baseURL, e.g. "https://beacon.example.com".
func NewClient(baseURL, version string) *Client {
	return &Client{
		baseURL:   strings.TrimRight(baseURL, "/"),
		userAgent: "beacon-agent/" + version,
		http:      &http.Client{Timeout: requestTimeout},
	}
}

// Enroll trades a single-use enrollment token for this device's credential.
func (c *Client) Enroll(ctx context.Context, token string, device Device) (Enrollment, error) {
	var enrollment Enrollment
	if err := c.post(ctx, "/v1/enrollments", token, device, &enrollment); err != nil {
		return Enrollment{}, fmt.Errorf("enroll: %w", err)
	}
	if enrollment.DeviceID == "" || enrollment.Credential == "" {
		return Enrollment{}, errors.New("enroll: server answer is missing the device id or credential")
	}
	// Checked now: a bad key discovered later would mean re-enrolling to receive any command.
	if _, err := enrollment.CommandSigningKey.Decode(); err != nil {
		return Enrollment{}, fmt.Errorf("enroll: command signing key: %w", err)
	}
	return enrollment, nil
}

// SendHeartbeat reports one reading.
func (c *Client) SendHeartbeat(ctx context.Context, credential string, heartbeat Heartbeat) error {
	if err := c.post(ctx, "/v1/heartbeats", credential, heartbeat, nil); err != nil {
		return fmt.Errorf("send heartbeat: %w", err)
	}
	return nil
}

func (c *Client) post(ctx context.Context, path, bearer string, body, result any) error {
	payload, err := json.Marshal(body)
	if err != nil {
		return fmt.Errorf("encode request: %w", err)
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+path, bytes.NewReader(payload))
	if err != nil {
		return fmt.Errorf("build request: %w", err)
	}
	request.Header.Set("Authorization", "Bearer "+bearer)
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("User-Agent", c.userAgent)

	response, err := c.http.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	answer, err := io.ReadAll(io.LimitReader(response.Body, maxResponseBytes))
	if err != nil {
		return fmt.Errorf("read response: %w", err)
	}

	switch {
	case response.StatusCode == http.StatusUnauthorized:
		return ErrUnauthorized
	case response.StatusCode < 200 || response.StatusCode > 299:
		return &StatusError{
			StatusCode: response.StatusCode,
			Detail:     problemDetail(answer),
			RetryAfter: parseRetryAfter(response.Header.Get("Retry-After")),
		}
	case result == nil:
		return nil
	}
	if err := json.Unmarshal(answer, result); err != nil {
		return fmt.Errorf("decode response: %w", err)
	}
	return nil
}

// problemDetail extracts the human-readable part of an RFC 9457 error, if there is one.
func problemDetail(body []byte) string {
	var problem struct {
		Title  string `json:"title"`
		Detail string `json:"detail"`
	}
	if json.Unmarshal(body, &problem) != nil || (problem.Title == "" && problem.Detail == "") {
		return "no details"
	}
	return strings.TrimSpace(problem.Title + " " + problem.Detail)
}

// IsRetryable reports whether trying again later may succeed: network failures, timeouts, server
// errors and rate limits. Refused credentials and invalid requests fail the same way every time.
func IsRetryable(err error) bool {
	if err == nil || errors.Is(err, ErrUnauthorized) {
		return false
	}
	var statusErr *StatusError
	if !errors.As(err, &statusErr) {
		return true // no answer at all: connection refused, DNS, timeout
	}
	code := statusErr.StatusCode
	return code >= 500 || code == http.StatusTooManyRequests || code == http.StatusRequestTimeout
}

// RetryAfter returns how long the server asked us to wait, or 0.
func RetryAfter(err error) time.Duration {
	var statusErr *StatusError
	if errors.As(err, &statusErr) {
		return statusErr.RetryAfter
	}
	return 0
}

// parseRetryAfter accepts the seconds form only. The HTTP-date form is valid too, but would depend
// on the agent's clock being right.
func parseRetryAfter(header string) time.Duration {
	seconds, err := strconv.Atoi(strings.TrimSpace(header))
	if err != nil || seconds <= 0 {
		return 0
	}
	return time.Duration(seconds) * time.Second
}
