package command

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"
	"time"
)

const testDevice = "01a2d0b0-0000-7000-8000-0000000000dd"

var issued = time.Date(2027, 1, 1, 10, 0, 0, 0, time.UTC)

// testKey signs like the server does. Its id is what the verifier pins.
type testKey struct {
	id      string
	private ed25519.PrivateKey
}

func newTestKey(t *testing.T, id string) testKey {
	t.Helper()
	_, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return testKey{id: id, private: private}
}

func (k testKey) verifier() *Verifier {
	return NewVerifier(k.id, k.private.Public().(ed25519.PublicKey), testDevice)
}

func (k testKey) sign(payload string) Signed {
	signature := ed25519.Sign(k.private, []byte(SignatureContext+payload))
	return Signed{Payload: payload, Signature: base64.StdEncoding.EncodeToString(signature), KeyID: k.id}
}

// validPayload is a command the verifier accepts at issued; change returns it with fields
// replaced, or removed when the value is nil.
func validPayload(t *testing.T, change map[string]any) string {
	t.Helper()
	fields := map[string]any{
		"version":        1,
		"commandId":      "01a2d0b0-0000-7000-8000-000000000001",
		"tenantId":       "01a2d0b0-0000-7000-8000-0000000000aa",
		"deviceId":       testDevice,
		"shell":          "bash",
		"script":         "uptime",
		"timeoutSeconds": 300,
		"issuedAt":       issued.Format(time.RFC3339Nano),
		"expiresAt":      issued.Add(10 * time.Minute).Format(time.RFC3339Nano),
		"nonce":          "DrsCnVV22Q9R8mCWDxqpQA",
	}
	for name, value := range change {
		if value == nil {
			delete(fields, name)
		} else {
			fields[name] = value
		}
	}
	raw, err := json.Marshal(fields)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

// The contract test: testdata/server-signed.json was signed by the API's CommandSigner.
func TestAcceptsACommandSignedByTheServer(t *testing.T) {
	verifier, signed := serverFixture(t)

	cmd, err := verifier.Verify(signed, issued.Add(time.Minute))
	if err != nil {
		t.Fatalf("Verify: %v", err)
	}
	if cmd.ID != "01a2d0b0-0000-7000-8000-000000000001" || cmd.Shell != "powershell" ||
		cmd.Timeout != 5*time.Minute || !cmd.ExpiresAt.Equal(issued.Add(10*time.Minute)) {
		t.Errorf("command = %+v", cmd)
	}
	if !strings.HasSuffix(cmd.Script, "# ünïcode ✓") {
		t.Errorf("script = %q: non-ASCII text must survive signing", cmd.Script)
	}
}

func TestRefusesAServerCommandChangedInTransit(t *testing.T) {
	verifier, signed := serverFixture(t)
	signed.Payload = strings.Replace(signed.Payload, "-First 5", "-First 6", 1)

	if _, err := verifier.Verify(signed, issued.Add(time.Minute)); !errors.Is(err, ErrBadSignature) {
		t.Errorf("err = %v; want ErrBadSignature", err)
	}
}

func serverFixture(t *testing.T) (*Verifier, Signed) {
	t.Helper()
	raw, err := os.ReadFile("testdata/server-signed.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		SigningKey struct{ KeyID, PublicKey string }
		Message    Signed
	}
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	key, err := base64.StdEncoding.DecodeString(fixture.SigningKey.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	return NewVerifier(fixture.SigningKey.KeyID, key, testDevice), fixture.Message
}

func TestRefusesForgedCommands(t *testing.T) {
	server := newTestKey(t, "server-key")
	// The attacker knows the key id (it isn't secret) but not the private key.
	attacker := newTestKey(t, "server-key")
	payload := validPayload(t, nil)
	valid := server.sign(payload)

	cases := []struct {
		name   string
		signed Signed
		want   error
	}{
		{"signed with another key", attacker.sign(payload), ErrBadSignature},
		{"key the agent does not trust", Signed{valid.Payload, valid.Signature, "new-key"}, ErrUnknownKey},
		{"signature not base64", Signed{valid.Payload, "not base64!", valid.KeyID}, ErrBadSignature},
		{"signature too short", Signed{valid.Payload, base64.StdEncoding.EncodeToString([]byte("short")), valid.KeyID}, ErrBadSignature},
		{"no signature", Signed{valid.Payload, "", valid.KeyID}, ErrBadSignature},
		{"payload changed", Signed{strings.Replace(payload, "uptime", "rm -rf /", 1), valid.Signature, valid.KeyID}, ErrBadSignature},
		{"signed without the context", func() Signed {
			s := Signed{Payload: payload, KeyID: server.id}
			s.Signature = base64.StdEncoding.EncodeToString(ed25519.Sign(server.private, []byte(payload)))
			return s
		}(), ErrBadSignature},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if _, err := server.verifier().Verify(c.signed, issued); !errors.Is(err, c.want) {
				t.Errorf("err = %v; want %v", err, c.want)
			}
		})
	}
}

func TestChecksTheSignedFields(t *testing.T) {
	key := newTestKey(t, "server-key")
	cases := []struct {
		name   string
		change map[string]any
		now    time.Time
		want   error
	}{
		{"valid", nil, issued, nil},
		{"for another device", map[string]any{"deviceId": "01a2d0b0-0000-7000-8000-0000000000ee"}, issued, ErrWrongDevice},
		{"just before expiry", nil, issued.Add(10*time.Minute - time.Millisecond), nil},
		{"at expiry", nil, issued.Add(10 * time.Minute), ErrExpired},
		{"issued within the clock skew", nil, issued.Add(-ClockSkew), nil},
		{"issued beyond the clock skew", nil, issued.Add(-ClockSkew - time.Second), ErrNotYetValid},
		{"lives longer than MaxLifetime", map[string]any{"expiresAt": issued.Add(MaxLifetime + time.Second).Format(time.RFC3339)}, issued, ErrMalformed},
		{"expires before it is issued", map[string]any{"expiresAt": issued.Add(-time.Second).Format(time.RFC3339)}, issued, ErrMalformed},
		{"newer version", map[string]any{"version": 2}, issued, ErrMalformed},
		{"unknown field", map[string]any{"runAs": "SYSTEM"}, issued, ErrMalformed},
		{"unknown shell", map[string]any{"shell": "python"}, issued, ErrMalformed},
		{"empty script", map[string]any{"script": ""}, issued, ErrMalformed},
		{"timeout too short", map[string]any{"timeoutSeconds": 0}, issued, ErrMalformed},
		{"timeout too long", map[string]any{"timeoutSeconds": 3601}, issued, ErrMalformed},
		{"no nonce", map[string]any{"nonce": nil}, issued, ErrMalformed},
		{"no command id", map[string]any{"commandId": nil}, issued, ErrMalformed},
		{"no expiry", map[string]any{"expiresAt": nil}, issued, ErrMalformed},
		{"timeout not a number", map[string]any{"timeoutSeconds": "300"}, issued, ErrMalformed},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			_, err := key.verifier().Verify(key.sign(validPayload(t, c.change)), c.now)
			if c.want == nil && err != nil {
				t.Errorf("err = %v; want none", err)
			}
			if c.want != nil && !errors.Is(err, c.want) {
				t.Errorf("err = %v; want %v", err, c.want)
			}
		})
	}
}

func TestRefusesDataAfterThePayload(t *testing.T) {
	key := newTestKey(t, "server-key")
	signed := key.sign(validPayload(t, nil) + `{"script":"whoami"}`)

	if _, err := key.verifier().Verify(signed, issued); !errors.Is(err, ErrMalformed) {
		t.Errorf("err = %v; want ErrMalformed", err)
	}
}
