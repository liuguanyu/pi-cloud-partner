package httpapi

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http"
	"path/filepath"
	"strings"

	"github.com/leon82/pcp/cloud/internal/hub"
	"github.com/leon82/pcp/cloud/internal/model"
	"github.com/leon82/pcp/cloud/internal/protocol"
	"github.com/leon82/pcp/cloud/internal/store"
)

// A stable ID lets repeated handoffs reuse the same entry, including after re-pairing.
func handoffTaskID(deviceID model.ID, sessionID string) model.ID {
	sum := sha256.Sum256([]byte("pcp:handoff:" + deviceID.String() + ":" + sessionID))
	var id model.ID
	copy(id[:], sum[:len(id)])
	return id
}

func (s *Server) handleTaskHandoff(w http.ResponseWriter, r *http.Request) {
	device, err := s.requireDevice(r)
	if err != nil {
		s.fail(w, err)
		return
	}
	var body struct {
		SessionID string `json:"sessionId"`
		Workspace string `json:"workspace"`
		Title     string `json:"title"`
	}
	if err := decode(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, "bad_request", "无法读取会话信息")
		return
	}
	compact := strings.ReplaceAll(body.SessionID, "-", "")
	if _, err := hex.DecodeString(compact); err != nil || len(compact) != 32 || len(body.SessionID) != 36 ||
		body.SessionID[8] != '-' || body.SessionID[13] != '-' || body.SessionID[18] != '-' || body.SessionID[23] != '-' {
		writeErr(w, http.StatusBadRequest, "bad_request", "会话 ID 格式无效")
		return
	}
	bridge, online := s.cfg.Hub.Bridge(device.ID)
	if !online {
		s.fail(w, hub.ErrBridgeOffline)
		return
	}
	if !filepath.IsAbs(body.Workspace) || len([]rune(body.Workspace)) > 512 || !containsPath(bridge.Workspaces(), body.Workspace) {
		writeErr(w, http.StatusBadRequest, "workspace_not_allowed", "会话目录不在工作目录白名单内")
		return
	}
	pair, err := s.cfg.Store.ActivePairByDevice(r.Context(), device.ID)
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusConflict, "no_active_pair", "请先配对手机")
		return
	}
	if err != nil {
		s.fail(w, err)
		return
	}

	id := handoffTaskID(device.ID, body.SessionID)
	task, err := s.cfg.Store.TaskByID(r.Context(), id)
	if errors.Is(err, store.ErrNotFound) {
		now := s.cfg.Now()
		title := strings.TrimSpace(body.Title)
		if title == "" {
			title = weakTitle(body.Workspace, now)
		}
		if runes := []rune(title); len(runes) > 80 {
			title = string(runes[:80])
		}
		task = model.Task{ID: id, PairID: pair.ID, Workspace: body.Workspace,
			WorkspaceMode: "shared", Title: title, Status: "settled", SessionID: body.SessionID,
			StartedAt: &now, SettledAt: &now}
		if err := s.cfg.Store.UpsertTask(r.Context(), task); err != nil {
			s.fail(w, err)
			return
		}
		frame, _ := protocol.New(protocol.TypeTaskSettled, now).WithPayload(map[string]any{
			"taskId": protocol.RefTask(task.ID), "title": title, "workspace": task.Workspace, "isolation": "shared", "handoff": true,
		})
		frame.TaskID = protocol.RefTask(task.ID)
		s.cfg.Hub.Publish(pair.ID, frame, protocol.Marshal)
	} else if err != nil {
		s.fail(w, err)
		return
	}
	ref := protocol.RefTask(task.ID)
	writeJSON(w, http.StatusOK, map[string]string{"taskId": ref})
}
