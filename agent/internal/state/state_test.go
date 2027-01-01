package state

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"testing"
)

func TestSaveThenLoadReturnsTheSameState(t *testing.T) {
	path := filepath.Join(t.TempDir(), "nested", "agent.json")
	want := State{ServerURL: "https://beacon.example.com", DeviceID: "d1", Credential: "bcn_device_x"}

	if err := Save(path, want); err != nil {
		t.Fatalf("Save: %v", err)
	}
	got, err := Load(path)

	if err != nil || got != want {
		t.Fatalf("Load = %+v, %v; want %+v", got, err, want)
	}
}

func TestKeepsThePinnedSigningKey(t *testing.T) {
	path := filepath.Join(t.TempDir(), "agent.json")
	want := State{
		ServerURL: "u", DeviceID: "d1", Credential: "c",
		CommandSigningKey: &SigningKey{KeyID: "k1", PublicKey: "cHVibGlj"},
	}

	if err := Save(path, want); err != nil {
		t.Fatalf("Save: %v", err)
	}
	got, err := Load(path)

	if err != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("Load = %+v, %v; want %+v", got, err, want)
	}
}

func TestLoadsAStateSavedBeforeCommandsWereSigned(t *testing.T) {
	path := filepath.Join(t.TempDir(), "agent.json")
	if err := os.WriteFile(path, []byte(`{"serverUrl":"u","deviceId":"d1","credential":"c"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	got, err := Load(path)

	if err != nil || got.CommandSigningKey != nil {
		t.Fatalf("Load = %+v, %v; want a state without a signing key", got, err)
	}
}

func TestSaveMakesTheFileReadableByItsOwnerOnly(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows uses ACLs; Go's permission bits don't apply there")
	}
	path := filepath.Join(t.TempDir(), "agent.json")
	if err := Save(path, State{ServerURL: "u", Credential: "c"}); err != nil {
		t.Fatalf("Save: %v", err)
	}

	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if mode := info.Mode().Perm(); mode != 0o600 {
		t.Errorf("mode = %o, want 600", mode)
	}
}

func TestLoadReportsAMissingFileAsNotEnrolled(t *testing.T) {
	_, err := Load(filepath.Join(t.TempDir(), "missing.json"))

	if !errors.Is(err, ErrNotEnrolled) {
		t.Errorf("err = %v, want ErrNotEnrolled", err)
	}
}

func TestLoadRejectsAnIncompleteFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "agent.json")
	if err := os.WriteFile(path, []byte(`{"serverUrl":"u"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	if _, err := Load(path); err == nil {
		t.Error("Load accepted a file without a credential")
	}
}
