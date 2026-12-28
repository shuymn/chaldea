package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"filippo.io/age"
	"filippo.io/age/armor"
	"github.com/coder/websocket"

	"github.com/shuymn/chaldea/internal/pty"
)

const (
	clientSecret   = "synthetic secret+/="
	accessAudience = "0123456789abcdef"
	accessHeader   = "Cf-Access-Jwt-Assertion"
)

type object = map[string]any

func writeConfig(t *testing.T, dir, name string, content any) {
	t.Helper()
	encoded, ok := content.([]byte)
	if !ok {
		var err error
		if encoded, err = json.Marshal(content); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(dir, name), encoded, 0o600); err != nil {
		t.Fatal(err)
	}
}

func encryptedSecret(t *testing.T) (key, sealed []byte) {
	t.Helper()
	identity, err := age.GenerateX25519Identity()
	if err != nil {
		t.Fatal(err)
	}
	var content bytes.Buffer
	armored := armor.NewWriter(&content)
	writer, err := age.Encrypt(armored, identity.Recipient())
	if err != nil {
		t.Fatal(err)
	}
	_, writeErr := io.WriteString(writer, clientSecret+"\n")
	if err := errors.Join(writeErr, writer.Close(), armored.Close()); err != nil {
		t.Fatal(err)
	}
	return []byte(identity.String()), content.Bytes()
}

func (d *daemon) origin() string {
	address, err := url.Parse(d.address)
	if err != nil {
		d.t.Fatal(err)
	}
	return "http://" + address.Host
}

type remote struct {
	t         *testing.T
	origin    string
	token     string
	assertion string
}

func (r remote) headers() http.Header {
	headers := http.Header{}
	if r.token != "" {
		headers.Set("Authorization", "Bearer "+r.token)
	}
	if r.assertion != "" {
		headers.Set(accessHeader, r.assertion)
	}
	return headers
}

func (r remote) post(path string, body any) (int, string) {
	r.t.Helper()
	encoded, err := json.Marshal(body)
	if err != nil {
		r.t.Fatal(err)
	}
	request, err := http.NewRequest(http.MethodPost, r.origin+path, bytes.NewReader(encoded))
	if err != nil {
		r.t.Fatal(err)
	}
	request.Header = r.headers()
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		r.t.Fatal(err)
	}
	defer response.Body.Close()
	content, err := io.ReadAll(response.Body)
	if err != nil {
		r.t.Fatal(err)
	}
	return response.StatusCode, string(content)
}

func (r remote) pair() string {
	r.t.Helper()
	status, body := r.post("/api/pair", nil)
	var answer struct{ DeviceToken string }
	if err := json.Unmarshal([]byte(body), &answer); err != nil || status != http.StatusOK || answer.DeviceToken == "" {
		r.t.Fatalf("pair = %d %s", status, body)
	}
	return answer.DeviceToken
}

type offer struct {
	PairingURL string    `json:"pairingUrl"`
	Paired     bool      `json:"paired"`
	ExpiresAt  time.Time `json:"expiresAt"`
}

func (d *daemon) issue() (offer, url.Values) {
	d.t.Helper()
	var answer struct{ Data offer }
	d.post("api/queries", object{"type": "pairing.issue"}, &answer)
	base, fragment, _ := strings.Cut(answer.Data.PairingURL, "#")
	if base != "https://chaldea.example.com/" {
		d.t.Errorf("pairing URL = %q", base)
	}
	values, err := url.ParseQuery(fragment)
	if err != nil {
		d.t.Fatal(err)
	}
	return answer.Data, values
}

func connect(t *testing.T, address string, headers http.Header) *websocket.Conn {
	t.Helper()
	socket, response, err := websocket.Dial(t.Context(), address, &websocket.DialOptions{HTTPHeader: headers})
	if err != nil {
		t.Fatalf("%v, %+v", err, response)
	}
	t.Cleanup(func() { socket.CloseNow() })
	socket.SetReadLimit(-1)
	return socket
}

func closes(t *testing.T, socket *websocket.Conn) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), waitTimeout)
	defer cancel()
	for {
		if _, _, err := socket.Read(ctx); err != nil {
			if ctx.Err() != nil {
				t.Error("the socket stayed open")
			}
			return
		}
	}
}

func staysOpen(t *testing.T, socket *websocket.Conn) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), waitTimeout)
	defer cancel()
	go func() {
		for {
			if _, _, err := socket.Read(ctx); err != nil {
				return
			}
		}
	}()
	if err := socket.Ping(ctx); err != nil {
		t.Errorf("a local socket was closed: %v", err)
	}
}

func TestADeviceIsPairedOneToOne(t *testing.T) {
	dataDir, configDir := t.TempDir(), t.TempDir()
	writeConfig(t, configDir, "server.json", object{"publicUrl": "https://chaldea.example.com/"})
	d := startConfiguredDaemon(t, dataDir, configDir, "127.0.0.1:0")
	d.command("session.create", object{"sessionId": "main-1", "target": "example"})
	d.command("terminal.create", object{"sessionId": "main-1"})
	var terminals struct {
		Data struct{ Terminals []pty.Info }
	}
	d.post("api/queries", object{"type": "terminal.list", "payload": object{}}, &terminals)
	stream := "/ws/pty?terminal=" + url.QueryEscape(terminals.Data.Terminals[0].ID)
	local := http.Header{"Origin": {d.origin()}}
	localEvents := connect(t, d.address+"ws", local)
	localTerminal := connect(t, strings.TrimSuffix(d.address, "/")+stream, local)

	if status, _ := (remote{t: t, origin: d.origin(), token: "guess"}).post("/api/pair", nil); status != http.StatusUnauthorized {
		t.Errorf("pairing without an offer = %d", status)
	}
	first, fragment := d.issue()
	if len(fragment) != 1 || first.Paired || time.Until(first.ExpiresAt) > 10*time.Minute {
		t.Errorf("offer = %+v", first)
	}
	phone := remote{t: t, origin: d.origin(), token: fragment.Get("token")}
	phone.token = phone.pair()
	if status, _ := (remote{t: t, origin: d.origin(), token: fragment.Get("token")}).post("/api/pair", nil); status != http.StatusUnauthorized {
		t.Errorf("a reused bootstrap token = %d", status)
	}
	if status, body := phone.post("/api/queries", object{"type": "pairing.info"}); status != 200 || !strings.Contains(body, `"paired":true`) {
		t.Errorf("info = %d %s", status, body)
	}
	if status, body := phone.post("/api/queries", object{"type": "pairing.issue"}); status != http.StatusForbidden || strings.Contains(body, "token=") {
		t.Errorf("a paired device issued an offer: %d %s", status, body)
	}

	events, terminal := connect(t, d.origin()+"/ws", phone.headers()), connect(t, d.origin()+stream, phone.headers())
	_, fragment = d.issue()
	replacement := remote{t: t, origin: d.origin(), token: fragment.Get("token")}
	replacement.token = replacement.pair()
	closes(t, events)
	closes(t, terminal)
	if status, _ := phone.post("/api/queries", object{"type": "pairing.info"}); status != http.StatusUnauthorized {
		t.Errorf("the replaced device = %d", status)
	}

	events, terminal = connect(t, d.origin()+"/ws", replacement.headers()), connect(t, d.origin()+stream, replacement.headers())
	if status, body := replacement.post("/api/commands", object{"requestId": "revoke-1", "type": "pairing.revoke", "payload": object{}}); status != http.StatusAccepted {
		t.Errorf("revoke = %d %s", status, body)
	}
	closes(t, events)
	closes(t, terminal)
	if status, _ := replacement.post("/api/queries", object{"type": "pairing.info"}); status != http.StatusUnauthorized {
		t.Errorf("the revoked device = %d", status)
	}
	staysOpen(t, localEvents)
	staysOpen(t, localTerminal)
	d.stop()

	content, err := os.ReadFile(filepath.Join(dataDir, "chaldea.db"))
	if err != nil {
		t.Fatal(err)
	}
	for _, token := range []string{phone.token, replacement.token} {
		if bytes.Contains(content, []byte(token)) {
			t.Error("the database contains a device token")
		}
	}
}

func TestAPairedDeviceSurvivesARestart(t *testing.T) {
	dataDir, configDir := t.TempDir(), t.TempDir()
	writeConfig(t, configDir, "server.json", object{"listen": "127.0.0.1:0", "publicUrl": "https://chaldea.example.com"})
	d := startConfiguredDaemon(t, dataDir, configDir, "")
	_, fragment := d.issue()
	_, unused := d.issue()
	if fragment.Get("token") == unused.Get("token") {
		t.Error("offers repeat")
	}
	phone := remote{t: t, origin: d.origin(), token: unused.Get("token")}
	phone.token = phone.pair()
	_, unused = d.issue()
	d.stop()

	d = startConfiguredDaemon(t, dataDir, configDir, "")
	phone.origin = d.origin()
	if status, body := phone.post("/api/queries", object{"type": "pairing.info"}); status != http.StatusOK {
		t.Errorf("after a restart = %d %s", status, body)
	}
	if status, _ := (remote{t: t, origin: d.origin(), token: unused.Get("token")}).post("/api/pair", nil); status != http.StatusUnauthorized {
		t.Errorf("an offer survived the restart: %d", status)
	}
}

func TestRevocationReachesRequestsInFlight(t *testing.T) {
	dataDir, configDir := t.TempDir(), t.TempDir()
	writeConfig(t, configDir, "server.json", object{"publicUrl": "https://chaldea.example.com"})
	d := startConfiguredDaemon(t, dataDir, configDir, "")
	d.command("session.create", object{"sessionId": "main-1", "target": "example"})
	const size = 256 << 20
	file, err := os.Create(filepath.Join(d.sessions()[0].Cwd, "large.bin"))
	if err != nil {
		t.Fatal(err)
	}
	if err := errors.Join(file.Truncate(size), file.Close()); err != nil {
		t.Fatal(err)
	}
	_, fragment := d.issue()
	phone := remote{t: t, origin: d.origin(), token: fragment.Get("token")}
	phone.token = phone.pair()

	download, err := http.NewRequest(http.MethodGet, d.origin()+"/files/main-1?path=large.bin&download=1", nil)
	if err != nil {
		t.Fatal(err)
	}
	download.Header = phone.headers()
	response, err := http.DefaultClient.Do(download)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if _, err := io.ReadFull(response.Body, make([]byte, 1<<10)); err != nil || response.ContentLength != size {
		t.Fatalf("download = %d with %d bytes, %v", response.StatusCode, response.ContentLength, err)
	}

	const command = `{"requestId":"late","type":"session.rename","payload":{"sessionId":"main-1","title":"Renamed late"}}`
	connection, err := net.Dial("tcp", strings.TrimPrefix(d.origin(), "http://"))
	if err != nil {
		t.Fatal(err)
	}
	defer connection.Close()
	if _, err := fmt.Fprintf(connection, "POST /api/commands HTTP/1.1\r\nHost: example\r\nAuthorization: Bearer %s\r\nExpect: 100-continue\r\nContent-Length: %d\r\n\r\n", phone.token, len(command)); err != nil {
		t.Fatal(err)
	}
	answers := bufio.NewReader(connection)
	if line, err := answers.ReadString('\n'); err != nil || !strings.Contains(line, "100 Continue") {
		t.Fatalf("the command was not admitted: %q, %v", line, err)
	}
	if _, err := answers.ReadString('\n'); err != nil {
		t.Fatal(err)
	}

	d.command("pairing.revoke", object{})
	if _, err := io.WriteString(connection, command); err != nil {
		t.Fatal(err)
	}
	late, err := http.ReadResponse(answers, nil)
	if err != nil {
		t.Fatal(err)
	}
	late.Body.Close()
	if late.StatusCode != http.StatusUnauthorized {
		t.Errorf("a command finished after the revocation = %d", late.StatusCode)
	}
	if title := d.sessions()[0].Title; title == "Renamed late" {
		t.Error("a revoked device renamed the session")
	}
	if received, err := io.Copy(io.Discard, response.Body); err == nil {
		t.Errorf("a revoked device downloaded %d more bytes", received)
	}
}

func accessIssuer(t *testing.T) (issuer string, assertion func(claims object) string) {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	encode := base64.RawURLEncoding.EncodeToString
	team := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		json.NewEncoder(w).Encode(object{"keys": []object{{"kid": "key", "kty": "RSA", "n": encode(key.N.Bytes()), "e": "AQAB"}}})
	}))
	t.Cleanup(team.Close)
	previous := http.DefaultTransport
	trusting := http.DefaultTransport.(*http.Transport).Clone()
	trusting.TLSClientConfig = &tls.Config{RootCAs: team.Client().Transport.(*http.Transport).TLSClientConfig.RootCAs}
	http.DefaultTransport = trusting
	t.Cleanup(func() { http.DefaultTransport = previous })
	return team.URL, func(claims object) string {
		body := object{"iss": team.URL, "aud": []string{accessAudience}, "exp": time.Now().Add(time.Hour).Unix()}
		for name, value := range claims {
			body[name] = value
		}
		header, headerErr := json.Marshal(object{"alg": "RS256", "kid": "key"})
		content, contentErr := json.Marshal(body)
		signed := encode(header) + "." + encode(content)
		digest := sha256.Sum256([]byte(signed))
		signature, err := rsa.SignPKCS1v15(nil, key, crypto.SHA256, digest[:])
		if err := errors.Join(headerErr, contentErr, err); err != nil {
			t.Fatal(err)
		}
		return signed + "." + encode(signature)
	}
}

func TestPairingThroughCloudflareAccess(t *testing.T) {
	issuer, assertion := accessIssuer(t)
	configDir := t.TempDir()
	key, sealed := encryptedSecret(t)
	writeConfig(t, configDir, "server.json", object{"publicUrl": "https://chaldea.example.com", "access": object{
		"teamDomain": issuer, "audience": accessAudience, "clientId": "service-token-id.access",
		"clientSecretAgeFile": "cf-access-secret.age", "ageKeyFile": filepath.Join(configDir, "key.txt"),
	}})
	d := startConfiguredDaemon(t, t.TempDir(), configDir, "")

	failure, err := http.NewRequest(http.MethodPost, d.address+"api/queries", strings.NewReader(`{"type":"pairing.issue"}`))
	if err != nil {
		t.Fatal(err)
	}
	failure.Header.Set("Origin", d.origin())
	response, err := http.DefaultClient.Do(failure)
	if err != nil {
		t.Fatal(err)
	}
	explanation, err := io.ReadAll(response.Body)
	response.Body.Close()
	if err != nil || response.StatusCode < 400 || !strings.Contains(string(explanation), "age key file") {
		t.Errorf("issuing without a key = %d %s, %v", response.StatusCode, explanation, err)
	}
	writeConfig(t, configDir, "key.txt", key)
	writeConfig(t, configDir, "cf-access-secret.age", sealed)

	_, fragment := d.issue()
	if fragment.Get("cfId") != "service-token-id.access" || fragment.Get("cfSecret") != clientSecret {
		t.Errorf("fragment = %v", fragment)
	}
	phone := remote{t: t, origin: d.origin(), token: fragment.Get("token")}
	for _, rejected := range []string{"", "forged", assertion(object{"aud": "other"}), assertion(object{"exp": 1})} {
		phone.assertion = rejected
		if status, _ := phone.post("/api/pair", nil); status != http.StatusUnauthorized {
			t.Errorf("pairing with %q = %d", rejected, status)
		}
	}
	phone.assertion = assertion(nil)
	phone.token = phone.pair()
	if status, body := phone.post("/api/queries", object{"type": "pairing.info"}); status != http.StatusOK || !strings.Contains(body, `"accessEnabled":true`) {
		t.Errorf("info = %d %s", status, body)
	}
	phone.assertion = ""
	if status, _ := phone.post("/api/queries", object{"type": "pairing.info"}); status != http.StatusUnauthorized {
		t.Errorf("a bearer without an assertion = %d", status)
	}
	if len(d.sessions()) != 0 {
		t.Error("the capability URL is not usable")
	}
}
