package httpapi

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"testing"
	"time"

	webpush "github.com/SherClockHolmes/webpush-go"
	"github.com/leon82/pcp/cloud/internal/model"
	"github.com/leon82/pcp/cloud/internal/protocol"
	"github.com/leon82/pcp/cloud/internal/store/memory"
)

type capturePush chan *http.Request

func (c capturePush) Do(req *http.Request) (*http.Response, error) {
	c <- req
	return &http.Response{StatusCode: 201, Body: http.NoBody}, nil
}

func TestEncryptedPush(t *testing.T) {
	st := memory.New()
	pair := model.Pair{ID: model.NewID(), DeviceID: model.NewID(), Status: model.PairActive}
	if err := st.CreatePair(context.Background(), pair); err != nil {
		t.Fatal(err)
	}
	srv := New(Config{Store: st, BlobDir: t.TempDir()})
	if srv.push == nil {
		t.Fatal("push unavailable")
	}
	captured := make(capturePush, 3)
	srv.push.client = captured
	key, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	sub := webpush.Subscription{Endpoint: "https://web.push.apple.com/mock", Keys: webpush.Keys{Auth: base64.RawURLEncoding.EncodeToString(make([]byte, 16)), P256dh: base64.RawURLEncoding.EncodeToString(key.PublicKey().Bytes())}}
	b, _ := json.Marshal(sub)
	if err = os.WriteFile(srv.push.path(pair.ID), b, 0600); err != nil {
		t.Fatal(err)
	}
	expired, _ := protocol.New(protocol.TypeUIRequest, 1).WithPayload(map[string]int64{"expiresAt": 1})
	srv.notify(pair.ID, expired)
	env := protocol.New(protocol.TypeTaskSettled, 2)
	env.TaskID = "t_12345678"
	srv.notify(pair.ID, env)
	select {
	case req := <-captured:
		body, err := io.ReadAll(req.Body)
		if err != nil {
			t.Fatal(err)
		}
		if req.Header.Get("TTL") != "300" || req.Header.Get("Content-Encoding") != "aes128gcm" || req.Header.Get("Authorization") == "" || len(body) < 100 || bytes.Contains(body, []byte(env.TaskID)) {
			t.Fatal("invalid push request")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("notification missing")
	}
}
