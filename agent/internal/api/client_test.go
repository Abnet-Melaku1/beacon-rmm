package api

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
)

type recordedRequest struct {
	method, path, authorization, contentType string
	body                                     map[string]any
}

// startServer answers every request with status and body, and records the last request.
func startServer(t *testing.T, status int, body string) (*Client, *recordedRequest) {
	t.Helper()
	recorded := &recordedRequest{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &recorded.body)
		recorded.method, recorded.path = r.Method, r.URL.Path
		recorded.authorization, recorded.contentType = r.Header.Get("Authorization"), r.Header.Get("Content-Type")
		w.WriteHeader(status)
		_, _ = io.WriteString(w, body)
	}))
	t.Cleanup(server.Close)
	return NewClient(server.URL+"/", "test"), recorded
}

func TestSendHeartbeatPostsTheReadingWithTheCredential(t *testing.T) {
	client, recorded := startServer(t, http.StatusAccepted, "")

	err := client.SendHeartbeat(t.Context(), "bcn_device_x", Heartbeat{
		CPUPercent: 12.5,
		Memory:     Usage{UsedBytes: 4, TotalBytes: 8},
		Disk:       Usage{UsedBytes: 50, TotalBytes: 100},
	})

	if err != nil {
		t.Fatalf("SendHeartbeat: %v", err)
	}
	if recorded.method != http.MethodPost || recorded.path != "/v1/heartbeats" {
		t.Errorf("request = %s %s, want POST /v1/heartbeats", recorded.method, recorded.path)
	}
	if recorded.authorization != "Bearer bcn_device_x" || recorded.contentType != "application/json" {
		t.Errorf("headers = %q, %q", recorded.authorization, recorded.contentType)
	}
	memory, _ := recorded.body["memory"].(map[string]any)
	if recorded.body["cpuPercent"] != 12.5 || memory["usedBytes"] != 4.0 || memory["totalBytes"] != 8.0 {
		t.Errorf("body = %v", recorded.body)
	}
}

func TestEnrollReturnsTheDeviceCredential(t *testing.T) {
	client, recorded := startServer(t, http.StatusCreated, `{"deviceId":"d1","credential":"bcn_device_x"}`)

	enrollment, err := client.Enroll(t.Context(), "bcn_enroll_x", Device{Hostname: "web-01", OS: "linux"})

	if err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	if enrollment != (Enrollment{DeviceID: "d1", Credential: "bcn_device_x"}) {
		t.Errorf("enrollment = %+v", enrollment)
	}
	if recorded.path != "/v1/enrollments" || recorded.body["hostname"] != "web-01" {
		t.Errorf("request = %s %v", recorded.path, recorded.body)
	}
}

func TestReportsRefusedCredentialsAsErrUnauthorized(t *testing.T) {
	client, _ := startServer(t, http.StatusUnauthorized, `{"title":"Unauthorized"}`)

	err := client.SendHeartbeat(t.Context(), "bcn_device_x", Heartbeat{})

	if !errors.Is(err, ErrUnauthorized) {
		t.Errorf("err = %v, want ErrUnauthorized", err)
	}
}

func TestReportsOtherFailuresWithStatusAndDetail(t *testing.T) {
	client, _ := startServer(t, http.StatusServiceUnavailable,
		`{"title":"Service Unavailable","detail":"Heartbeats cannot be accepted right now"}`)

	err := client.SendHeartbeat(t.Context(), "bcn_device_x", Heartbeat{})

	var statusErr *StatusError
	if !errors.As(err, &statusErr) || statusErr.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("err = %v, want a 503 StatusError", err)
	}
	if statusErr.Detail != "Service Unavailable Heartbeats cannot be accepted right now" {
		t.Errorf("detail = %q", statusErr.Detail)
	}
}

func TestEnrollRejectsAnIncompleteAnswer(t *testing.T) {
	client, _ := startServer(t, http.StatusCreated, `{"deviceId":"d1"}`)

	if _, err := client.Enroll(t.Context(), "bcn_enroll_x", Device{}); err == nil {
		t.Error("Enroll succeeded without a credential")
	}
}
