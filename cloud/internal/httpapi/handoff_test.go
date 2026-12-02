package httpapi_test

import (
	"encoding/json"
	"net/http"
	"testing"

	"github.com/leon82/pcp/cloud/internal/protocol"
)

func TestHandoffMakesSavedSessionVisible(t *testing.T) {
	e := newEnv(t)
	pair, token, conn, ctx := setupPairedBridge(t, e)
	bridge, _ := e.hub.Bridge(e.deviceID)
	if bridge == nil {
		t.Fatal("bridge unavailable")
	}
	body := map[string]string{
		"sessionId": "11111111-2222-3333-4444-555555555555",
		"workspace": "/work/a",
		"title":     "Saved session",
	}
	if resp := e.do("POST", "/api/task/handoff", "Bearer "+token, body, nil); resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("phone initiated handoff: %d", resp.StatusCode)
	}
	var first, second struct {
		TaskID string `json:"taskId"`
	}
	for _, result := range []any{&first, &second} {
		if resp := e.do("POST", "/api/task/handoff", "Device "+e.devTok, body, result); resp.StatusCode != http.StatusOK {
			t.Fatalf("handoff: %d", resp.StatusCode)
		}
	}
	if first.TaskID == "" || first.TaskID != second.TaskID {
		t.Fatal("repeated handoff must return the same task")
	}
	if status := taskStatus(t, e, pair, token, first.TaskID); status != "settled" {
		t.Fatalf("expected visible, resumable task, got %q", status)
	}
	if resp := e.do("POST", "/api/history?pairId="+pair, "Bearer "+token, map[string]string{"taskId": first.TaskID}, nil); resp.StatusCode != http.StatusAccepted {
		t.Fatalf("history: %d", resp.StatusCode)
	}
	_, raw, err := conn.Read(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var env protocol.Envelope
	if err := json.Unmarshal(raw, &env); err != nil {
		t.Fatal(err)
	}
	var payload map[string]any
	if err := env.Decode(&payload); err != nil {
		t.Fatal(err)
	}
	if env.Type != protocol.TypeHistoryGet || payload["sessionId"] != body["sessionId"] || payload["sinceMs"] != nil {
		t.Fatalf("handoff must read the original session without a task-time cutoff: %v", payload)
	}
	input := map[string]string{"text": "continue", "mode": "follow_up"}
	resp := e.do("POST", "/api/task/"+first.TaskID+"/input?pairId="+pair, "Bearer "+token, input, nil)
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("follow-up: %d", resp.StatusCode)
	}
	_, raw, err = conn.Read(ctx)
	if err != nil {
		t.Fatal(err)
	}
	env = protocol.Envelope{}
	payload = nil
	if err := json.Unmarshal(raw, &env); err != nil {
		t.Fatal(err)
	}
	if err := env.Decode(&payload); err != nil {
		t.Fatal(err)
	}
	if env.Type != protocol.TypeTaskInput || env.TaskID != first.TaskID || payload["sessionId"] != body["sessionId"] || payload["workspace"] != body["workspace"] {
		t.Fatalf("follow-up must use the original session and workspace: %v", payload)
	}
}
