package main

import (
	"bytes"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"filippo.io/age"
	"filippo.io/age/armor"
)

func sealedToken(t *testing.T, recipient age.Recipient, token string) string {
	t.Helper()
	var sealed bytes.Buffer
	armored := armor.NewWriter(&sealed)
	writer, err := age.Encrypt(armored, recipient)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := writer.Write([]byte(token)); err != nil {
		t.Fatal(err)
	}
	if err := errors.Join(writer.Close(), armored.Close()); err != nil {
		t.Fatal(err)
	}
	return sealed.String()
}

func TestTheDaemonOwnsTheTunnel(t *testing.T) {
	key, err := age.GenerateX25519Identity()
	if err != nil {
		t.Fatal(err)
	}
	other, err := age.GenerateX25519Identity()
	if err != nil {
		t.Fatal(err)
	}
	for _, tt := range []struct {
		name string
		key  *age.X25519Identity
		runs bool
	}{{"decrypted", key, true}, {"undecryptable", other, false}} {
		t.Run(tt.name, func(t *testing.T) {
			dataDir, configDir, journal := t.TempDir(), t.TempDir(), t.TempDir()
			t.Setenv("CHALDEA_TEST_JOURNAL", journal)
			binary := filepath.Join(dataDir, "tools", "cloudflared", "2026.12.2", runtime.GOOS+"-"+runtime.GOARCH, "cloudflared")
			if err := os.MkdirAll(filepath.Dir(binary), 0o700); err != nil {
				t.Fatal(err)
			}
			script := `#!/bin/sh
trap 'touch "$CHALDEA_TEST_JOURNAL/stopped"; exit 0' TERM
printf %s "$TUNNEL_TOKEN" >"$CHALDEA_TEST_JOURNAL/partial"
mv "$CHALDEA_TEST_JOURNAL/partial" "$CHALDEA_TEST_JOURNAL/token"
while :; do sleep 0.01; done
`
			if err := os.WriteFile(binary, []byte(script), 0o700); err != nil {
				t.Fatal(err)
			}
			keyFile := filepath.Join(configDir, "key.txt")
			if err := os.WriteFile(keyFile, []byte(tt.key.String()), 0o600); err != nil {
				t.Fatal(err)
			}
			writeConfig(t, configDir, "server.json", object{
				"publicUrl": "https://chaldea.example.com",
				"tunnel":    object{"tokenAge": sealedToken(t, key.Recipient(), "synthetic-tunnel-token"), "ageKeyFile": "key.txt"},
			})
			d := startConfiguredDaemon(t, dataDir, configDir, "127.0.0.1:0")
			token := filepath.Join(journal, "token")
			for deadline := time.Now().Add(waitTimeout); tt.runs; time.Sleep(time.Millisecond) {
				if content, err := os.ReadFile(token); err == nil {
					if string(content) != "synthetic-tunnel-token" {
						t.Errorf("token = %q", content)
					}
					break
				}
				if time.Now().After(deadline) {
					t.Fatal("the tunnel did not start")
				}
			}
			d.sessions()
			d.stop()
			if _, err := os.Stat(filepath.Join(journal, "stopped")); (err == nil) != tt.runs {
				t.Errorf("stopped = %v", err)
			}
			if _, err := os.Stat(token); !tt.runs && !errors.Is(err, fs.ErrNotExist) {
				t.Errorf("the tunnel started without a token: %v", err)
			}
		})
	}
}

func TestAnInvalidTunnelStopsTheDaemonFromStarting(t *testing.T) {
	configDir := t.TempDir()
	writeConfig(t, configDir, "server.json", object{"publicUrl": "https://chaldea.example.com", "tunnel": object{}})
	err := run(t.Context(), options{listen: "127.0.0.1:0", dataDir: t.TempDir(), configDir: configDir}, &strings.Builder{})
	if err == nil || !strings.Contains(err.Error(), "tunnel") {
		t.Errorf("err = %v", err)
	}
}
