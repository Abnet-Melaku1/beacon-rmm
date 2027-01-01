// Command agent reports this machine's CPU, memory and disk usage to a Beacon server.
//
//	agent enroll -server https://beacon.example.com -token bcn_enroll_...
//	agent run
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/Abnet-Melaku1/beacon-rmm/agent/internal/agent"
	"github.com/Abnet-Melaku1/beacon-rmm/agent/internal/api"
	"github.com/Abnet-Melaku1/beacon-rmm/agent/internal/channel"
	"github.com/Abnet-Melaku1/beacon-rmm/agent/internal/command"
	"github.com/Abnet-Melaku1/beacon-rmm/agent/internal/metrics"
	"github.com/Abnet-Melaku1/beacon-rmm/agent/internal/state"
)

// version is set at build time: go build -ldflags "-X main.version=1.2.3"
var version = "dev"

const usage = `usage:
  agent enroll -server URL [-token TOKEN] [-state FILE]
  agent run [-state FILE]`

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stderr, nil))
	// SIGTERM is what service managers send; SIGINT is Ctrl+C.
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if err := run(ctx, os.Args[1:], log); err != nil {
		log.Error("agent stopped", "err", err)
		stop()
		os.Exit(1)
	}
}

func run(ctx context.Context, args []string, log *slog.Logger) error {
	if len(args) == 0 {
		return errors.New(usage)
	}
	defaultState, err := state.DefaultPath()
	if err != nil {
		return err
	}
	flags := flag.NewFlagSet(args[0], flag.ContinueOnError)
	statePath := flags.String("state", defaultState, "file holding the server address and credential")

	switch args[0] {
	case "enroll":
		server := flags.String("server", "", "server address, e.g. https://beacon.example.com")
		// Also read from the environment: command-line arguments are visible to other users.
		token := flags.String("token", os.Getenv("BEACON_ENROLLMENT_TOKEN"), "single-use enrollment token")
		if err := flags.Parse(args[1:]); err != nil {
			return err
		}
		return enroll(ctx, *statePath, *server, *token, log)
	case "run":
		if err := flags.Parse(args[1:]); err != nil {
			return err
		}
		return runAgent(ctx, *statePath, log)
	default:
		return fmt.Errorf("unknown command %q\n%s", args[0], usage)
	}
}

func enroll(ctx context.Context, statePath, server, token string, log *slog.Logger) error {
	if server == "" || token == "" {
		return errors.New("enroll needs -server and a token (-token or BEACON_ENROLLMENT_TOKEN)")
	}
	device, err := describeDevice()
	if err != nil {
		return err
	}
	enrollment, err := api.NewClient(server, version).Enroll(ctx, token, device)
	if err != nil {
		return err
	}
	saved := state.State{
		ServerURL:  server,
		DeviceID:   enrollment.DeviceID,
		Credential: enrollment.Credential,
		CommandSigningKey: &state.SigningKey{
			KeyID:     enrollment.CommandSigningKey.KeyID,
			PublicKey: enrollment.CommandSigningKey.PublicKey,
		},
	}
	if err := state.Save(statePath, saved); err != nil {
		return err
	}
	log.Info("enrolled", "deviceId", enrollment.DeviceID, "state", statePath)
	return nil
}

func runAgent(ctx context.Context, statePath string, log *slog.Logger) error {
	saved, err := state.Load(statePath)
	if err != nil {
		return err
	}
	collector := metrics.NewCollector()
	log = log.With("deviceId", saved.DeviceID)
	log.Info("starting", "server", saved.ServerURL, "version", version)
	sender := credentialSender{client: api.NewClient(saved.ServerURL, version), credential: saved.Credential}
	receiver, err := newReceiver(statePath, saved, log)
	if err != nil {
		return err
	}
	commands, err := channel.New(saved.ServerURL, saved.Credential, version, channel.DefaultConfig(),
		receiver.Handle, log)
	if err != nil {
		return err
	}

	// Independent: heartbeats keep flowing while the channel reconnects, and the other way round.
	// Both stop when ctx is cancelled; wait for both, so the process exits only once they have.
	var running sync.WaitGroup
	running.Go(func() { agent.New(agent.DefaultConfig(), collector, sender, log).Run(ctx) })
	running.Go(func() { commands.Run(ctx) })
	running.Wait()
	return nil
}

// newReceiver checks commands against the key pinned at enrollment, and remembers the accepted
// ones in a file beside the state file.
func newReceiver(statePath string, saved state.State, log *slog.Logger) (*command.Receiver, error) {
	seenPath := strings.TrimSuffix(statePath, ".json") + ".accepted-commands.json"
	seen, err := command.LoadSeen(seenPath, time.Now())
	if err != nil {
		// Seen still works, refusing anything issued before now: heartbeats shouldn't stop for this.
		log.Error("lost the record of accepted commands; refusing commands issued before now", "err", err)
	}
	var verifier *command.Verifier
	if saved.CommandSigningKey == nil {
		log.Warn("no command signing key in the state file: commands will be refused until this device enrolls again")
	} else {
		pinned := api.SigningKey{KeyID: saved.CommandSigningKey.KeyID, PublicKey: saved.CommandSigningKey.PublicKey}
		key, err := pinned.Decode()
		if err != nil {
			return nil, fmt.Errorf("state %s: command signing key: %w", statePath, err)
		}
		verifier = command.NewVerifier(pinned.KeyID, key, saved.DeviceID)
	}
	// Running commands is the next step; until then an accepted command is only logged.
	run := func(context.Context, command.Command) {}
	return command.NewReceiver(verifier, seen, run, log), nil
}

// credentialSender binds the device credential to the client.
type credentialSender struct {
	client     *api.Client
	credential string
}

func (s credentialSender) SendHeartbeat(ctx context.Context, heartbeat api.Heartbeat) error {
	return s.client.SendHeartbeat(ctx, s.credential, heartbeat)
}

func describeDevice() (api.Device, error) {
	hostname, err := os.Hostname()
	if err != nil {
		return api.Device{}, fmt.Errorf("read hostname: %w", err)
	}
	switch runtime.GOOS {
	case "windows", "linux", "darwin":
		return api.Device{Hostname: hostname, OS: runtime.GOOS}, nil
	default:
		return api.Device{}, fmt.Errorf("operating system %s is not supported", runtime.GOOS)
	}
}
