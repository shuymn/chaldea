package config

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"path/filepath"
	"strings"
	"testing"

	"filippo.io/age"
	"filippo.io/age/armor"
)

const testSecret = "synthetic-client-secret"

func seal(t *testing.T, recipient age.Recipient, armored bool, plain string) string {
	t.Helper()
	var sealed bytes.Buffer
	destination := io.WriteCloser(nopCloser{&sealed})
	if armored {
		destination = armor.NewWriter(&sealed)
	}
	writer, err := age.Encrypt(destination, recipient)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := io.WriteString(writer, plain); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	if err := destination.Close(); err != nil {
		t.Fatal(err)
	}
	return sealed.String()
}

type nopCloser struct{ io.Writer }

func (nopCloser) Close() error { return nil }

func identity(t *testing.T) *age.X25519Identity {
	t.Helper()
	generated, err := age.GenerateX25519Identity()
	if err != nil {
		t.Fatal(err)
	}
	return generated
}

func encoded(t *testing.T, value any) string {
	t.Helper()
	content, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return string(content)
}

func TestServerSettingsAreOptional(t *testing.T) {
	cfg, err := Load(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Server != (Server{}) {
		t.Errorf("server = %+v", cfg.Server)
	}
	if listen := cfg.Server.ListenAddress(""); listen != "127.0.0.1:0" {
		t.Errorf("listen = %q", listen)
	}
}

func TestServerSettings(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv(ageKeyFileVariable, "")
	dir := t.TempDir()
	write(t, filepath.Join(dir, "server.json"), `{
		"listen": "127.0.0.1:7420",
		"publicUrl": "https://chaldea.example.com/",
		"access": {
			"teamDomain": "example-team",
			"audience": "0123456789abcdef",
			"clientId": "service-token-id.access",
			"clientSecretAgeFile": "cf-access-secret.age"
		}
	}`)
	cfg, err := Load(dir)
	if err != nil {
		t.Fatal(err)
	}
	server := cfg.Server
	if server.PublicURL != "https://chaldea.example.com" {
		t.Errorf("public URL = %q", server.PublicURL)
	}
	if listen := server.ListenAddress(""); listen != "127.0.0.1:7420" {
		t.Errorf("listen = %q", listen)
	}
	if listen := server.ListenAddress("[::1]:0"); listen != "[::1]:0" {
		t.Errorf("overridden listen = %q", listen)
	}
	if issuer := server.Access.Issuer(); issuer != "https://example-team.cloudflareaccess.com" {
		t.Errorf("issuer = %q", issuer)
	}
	if want := filepath.Join(dir, "cf-access-secret.age"); server.Access.ClientSecretAgeFile != want {
		t.Errorf("secret file = %q, want %q", server.Access.ClientSecretAgeFile, want)
	}
	if want := filepath.Join(home, ".config/age/key.txt"); server.Access.AgeKeyFile != want {
		t.Errorf("key file = %q, want %q", server.Access.AgeKeyFile, want)
	}
}

func TestPublicURLsAreEncryptedBeyondLoopback(t *testing.T) {
	for _, address := range []string{
		"https://chaldea.example.com", "https://192.0.2.10:7420", "http://127.0.0.1:7420", "http://[::1]:7420", "http://localhost:7420",
	} {
		dir := t.TempDir()
		write(t, filepath.Join(dir, "server.json"), encoded(t, Server{PublicURL: address + "/"}))
		if cfg, err := Load(dir); err != nil || cfg.Server.PublicURL != address {
			t.Errorf("%s = %q, %v", address, cfg.Server.PublicURL, err)
		}
	}
}

func TestAccessPathsAndIssuers(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv(ageKeyFileVariable, "~/from-environment.txt")
	load := func(access map[string]string) Access {
		t.Helper()
		dir := t.TempDir()
		write(t, filepath.Join(dir, "server.json"), encoded(t, map[string]any{"access": access}))
		cfg, err := Load(dir)
		if err != nil {
			t.Fatal(err)
		}
		return *cfg.Server.Access
	}
	access := load(map[string]string{
		"teamDomain": "https://access.example.com/", "audience": "a", "clientId": "id", "clientSecretAgeFile": "~/secret.age",
	})
	if access.Issuer() != "https://access.example.com" {
		t.Errorf("issuer = %q", access.Issuer())
	}
	if access.ClientSecretAgeFile != filepath.Join(home, "secret.age") || access.AgeKeyFile != filepath.Join(home, "from-environment.txt") {
		t.Errorf("access = %+v", access)
	}
	access = load(map[string]string{"teamDomain": "example-team", "audience": "a", "ageKeyFile": "~/keys/age.txt"})
	if access.AgeKeyFile != filepath.Join(home, "keys/age.txt") {
		t.Errorf("key file = %q", access.AgeKeyFile)
	}
}

func TestServerRejectsInvalidSettings(t *testing.T) {
	access := func(fields string) string {
		return `{"access":{"teamDomain":"example-team","audience":"a"` + fields + `}}`
	}
	tunnel := func(fields string) string {
		return `{"publicUrl":"https://chaldea.example.com","tunnel":{` + fields + `}}`
	}
	armored := encoded(t, armorHeader+"\n")
	for name, content := range map[string]string{
		"malformed":             `{`,
		"trailing content":      `{}{}`,
		"unknown field":         `{"port":1}`,
		"plaintext secret":      access(`,"clientId":"id","clientSecret":"plaintext"`),
		"plaintext beside age":  access(`,"clientId":"id","clientSecret":"plaintext","clientSecretAgeFile":"x.age"`),
		"plaintext in armor":    access(`,"clientId":"id","clientSecretAge":"plaintext"`),
		"no secret":             access(`,"clientId":"id"`),
		"both secrets":          access(`,"clientId":"id","clientSecretAgeFile":"x.age","clientSecretAge":` + armored),
		"secret without client": access(`,"clientSecretAgeFile":"x.age"`),
		"no team":               `{"access":{"audience":"a"}}`,
		"no audience":           `{"access":{"teamDomain":"example-team"}}`,
		"plain http issuer":     `{"access":{"teamDomain":"http://access.example.com","audience":"a"}}`,
		"issuer with path":      `{"access":{"teamDomain":"https://access.example.com/x","audience":"a"}}`,
		"issuer without scheme": `{"access":{"teamDomain":"access.example.com","audience":"a"}}`,
		"other scheme":          `{"publicUrl":"ftp://example.com"}`,
		"plain http":            `{"publicUrl":"http://chaldea.example.com"}`,
		"plain http on a LAN":   `{"publicUrl":"http://192.0.2.10:7420"}`,
		"emulator host":         `{"publicUrl":"http://10.0.2.2:7420"}`,
		"loopback lookalike":    `{"publicUrl":"http://127.0.0.1.example.com"}`,
		"no scheme":             `{"publicUrl":"chaldea.example.com"}`,
		"no host":               `{"publicUrl":"https://"}`,
		"query":                 `{"publicUrl":"https://example.com/?a=1"}`,
		"fragment":              `{"publicUrl":"https://example.com/#a"}`,
		"empty fragment":        `{"publicUrl":"https://example.com/#"}`,
		"user information":      `{"publicUrl":"https://user@example.com"}`,
		"no token":              tunnel(``),
		"both tokens":           tunnel(`"tokenAgeFile":"x.age","tokenAge":` + armored),
		"plaintext token":       tunnel(`"token":"plaintext"`),
		"plaintext token armor": tunnel(`"tokenAge":"plaintext"`),
		"tunnel without URL":    `{"tunnel":{"tokenAgeFile":"x.age"}}`,
		"tunnel to loopback":    `{"publicUrl":"http://127.0.0.1:7420","tunnel":{"tokenAgeFile":"x.age"}}`,
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			write(t, filepath.Join(dir, "server.json"), content)
			_, err := Load(dir)
			if err == nil {
				t.Fatal("expected an error")
			}
			if strings.Contains(err.Error(), "plaintext") {
				t.Errorf("the error repeats the secret: %v", err)
			}
		})
	}
}

func TestClientSecretIsDecrypted(t *testing.T) {
	key := identity(t)
	for _, armored := range []bool{false, true} {
		for _, ending := range []string{"", "\n", "\r\n"} {
			dir := t.TempDir()
			keyFile := filepath.Join(dir, "key.txt")
			write(t, keyFile, "# synthetic test key\n"+key.String()+"\n")
			sealed := seal(t, key.Recipient(), armored, testSecret+ending)
			access := Access{AgeKeyFile: keyFile, ClientSecretAgeFile: filepath.Join(dir, "secret.age")}
			write(t, access.ClientSecretAgeFile, sealed)
			if secret, err := access.ClientSecret(); err != nil || secret != testSecret {
				t.Errorf("armored %t with %q = %q, %v", armored, ending, secret, err)
			}
			if armored {
				inline := Access{AgeKeyFile: keyFile, ClientSecretAge: "\n" + sealed}
				if secret, err := inline.ClientSecret(); err != nil || secret != testSecret {
					t.Errorf("inline with %q = %q, %v", ending, secret, err)
				}
			}
		}
	}
}

func TestTunnelToken(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv(ageKeyFileVariable, "~/key.txt")
	key := identity(t)
	write(t, filepath.Join(home, "key.txt"), key.String())
	write(t, filepath.Join(home, "other.txt"), identity(t).String())
	sealed := seal(t, key.Recipient(), true, "synthetic-tunnel-token\n")
	load := func(fields map[string]string) Tunnel {
		t.Helper()
		dir := t.TempDir()
		write(t, filepath.Join(dir, "token.age"), sealed)
		write(t, filepath.Join(dir, "server.json"), encoded(t, map[string]any{"publicUrl": "https://chaldea.example.com", "tunnel": fields}))
		cfg, err := Load(dir)
		if err != nil {
			t.Fatal(err)
		}
		return *cfg.Server.Tunnel
	}
	for _, fields := range []map[string]string{{"tokenAgeFile": "token.age"}, {"tokenAge": sealed}} {
		if token, err := load(fields).Token(); err != nil || token != "synthetic-tunnel-token" {
			t.Errorf("token = %q, %v", token, err)
		}
	}
	token, err := load(map[string]string{"tokenAgeFile": "token.age", "ageKeyFile": "~/other.txt"}).Token()
	if err == nil || token != "" || !strings.Contains(err.Error(), "tunnel token") {
		t.Errorf("token = %q, %v", token, err)
	}
}

func TestClientSecretFailures(t *testing.T) {
	key := identity(t)
	dir := t.TempDir()
	path := func(name string) string { return filepath.Join(dir, name) }
	write(t, path("key.txt"), key.String())
	write(t, path("other.txt"), identity(t).String())
	write(t, path("malformed.txt"), testSecret)
	write(t, path("secret.age"), seal(t, key.Recipient(), true, testSecret))
	write(t, path("empty.age"), seal(t, key.Recipient(), true, "\n"))
	write(t, path("plain.age"), testSecret)
	for name, access := range map[string]Access{
		"wrong key":      {AgeKeyFile: path("other.txt"), ClientSecretAgeFile: path("secret.age")},
		"missing key":    {AgeKeyFile: path("missing.txt"), ClientSecretAgeFile: path("secret.age")},
		"malformed key":  {AgeKeyFile: path("malformed.txt"), ClientSecretAgeFile: path("secret.age")},
		"missing secret": {AgeKeyFile: path("key.txt"), ClientSecretAgeFile: path("missing.age")},
		"empty secret":   {AgeKeyFile: path("key.txt"), ClientSecretAgeFile: path("empty.age")},
		"not encrypted":  {AgeKeyFile: path("key.txt"), ClientSecretAgeFile: path("plain.age")},
	} {
		t.Run(name, func(t *testing.T) {
			secret, err := access.ClientSecret()
			if err == nil || secret != "" {
				t.Fatalf("secret = %q, %v", secret, err)
			}
			if strings.Contains(err.Error(), testSecret) {
				t.Errorf("the error repeats the content: %v", err)
			}
		})
	}
}

func TestLoadingDoesNotDecrypt(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	dir := t.TempDir()
	write(t, filepath.Join(dir, "server.json"), encoded(t, Server{Access: &Access{
		TeamDomain: "example-team", Audience: "a", ClientID: "id", ClientSecretAgeFile: "missing.age",
	}}))
	cfg, err := Load(dir)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := cfg.Server.Access.ClientSecret(); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("err = %v", err)
	}
}
