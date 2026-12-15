package httpapi_test

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"strings"
	"testing"
	"time"

	"github.com/leon82/pcp/cloud/internal/model"
	"github.com/leon82/pcp/cloud/internal/protocol"
)

func TestConnectionAndPushSubscription(t *testing.T) {
	srv, _, _, _, tok, pair := newBlobEnv(t)
	e := &env{srv: srv, t: t}
	auth := "Bearer " + tok
	path := "/api/connection?pairId=" + pair
	var data map[string]any
	if e.do("GET", path, "", nil, &data).StatusCode != 401 {
		t.Fatal("missing authentication")
	}
	check := func(want bool) {
		t.Helper()
		if e.do("GET", path, auth, nil, &data).StatusCode != 200 || data["subscribed"] != want || data["publicKey"] == nil || data["device"] != "dev-blob" {
			t.Fatalf("connection state: %v", data)
		}
	}
	check(false)
	key, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	sub := map[string]any{"endpoint": "https://example.org/invalid", "keys": map[string]string{"auth": base64.RawURLEncoding.EncodeToString(make([]byte, 16)), "p256dh": base64.RawURLEncoding.EncodeToString(key.PublicKey().Bytes())}}
	save := func(body any, want int) {
		t.Helper()
		var out map[string]any
		if got := e.do("POST", "/api/push?pairId="+pair, auth, body, &out).StatusCode; got != want {
			t.Fatalf("status=%d, want %d", got, want)
		}
	}
	save(map[string]any{"subscription": sub}, 400)
	sub["endpoint"] = "https://web.push.apple.com/mock"
	save(map[string]any{"subscription": sub}, 200)
	check(true)
	save(map[string]bool{"disable": true}, 200)
	check(false)
}

func TestMessageWithUploadedFile(t *testing.T) {
	srv, st, h, _, tok, pairRef := newBlobEnv(t)
	e := &env{srv: srv, t: t}
	ctx := context.Background()
	pairID, _ := protocol.ParseRef(pairRef, "p")
	pair, err := st.PairByID(ctx, pairID)
	if err != nil {
		t.Fatal(err)
	}
	bridge := h.RegisterBridge(pair.DeviceID, "dev-blob", []string{"/work"})
	defer h.UnregisterBridge(bridge)
	task := model.Task{ID: model.NewID(), PairID: pairID, Workspace: "/work", Status: "settled", SessionID: "test"}
	if err = st.UpsertTask(ctx, task); err != nil {
		t.Fatal(err)
	}
	blob := uploadBlob(t, srv, tok, pairRef, "demo.txt", "text/plain", []byte("file"))
	id := strings.Repeat("e", 32)
	input := map[string]any{"messageId": id, "text": "check", "mode": "follow_up", "blobs": []any{map[string]any{"blobId": blob["blobId"], "name": "demo.txt"}}}
	path := "/api/task/t_" + task.ID.String() + "/input?pairId=" + pairRef
	var out map[string]any
	if r := e.do("POST", path, "Bearer "+tok, input, &out); r.StatusCode != 202 || out["messageId"] != id {
		t.Fatalf("input rejected: %v", out)
	}
	select {
	case msg := <-bridge.Out():
		var payload map[string]any
		if msg.Decode(&payload) != nil || payload["messageId"] != id || payload["blobs"].([]any)[0].(map[string]any)["blobId"] != blob["blobId"] {
			t.Fatal(payload)
		}
	case <-time.After(time.Second):
		t.Fatal("input missing")
	}
}
