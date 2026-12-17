package httpapi

import (
	"encoding/json"
	"net/http"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/leon82/pcp/cloud/internal/hub"
	"github.com/leon82/pcp/cloud/internal/model"
	"github.com/leon82/pcp/cloud/internal/protocol"
	"github.com/leon82/pcp/cloud/internal/store"
)

// modelSpecRE 限制手机端指定的模型只能是 provider/model-id 形式。
// model 会作为 pi 的 --model 参数落在 PC 上，绝不能接受任意字符串（注入面）。
var modelSpecRE = regexp.MustCompile(`^[A-Za-z0-9_.-]+/[A-Za-z0-9_.:/-]+$`)

type taskStartBody struct {
	Prompt    string            `json:"prompt"`
	Workspace string            `json:"workspace"`
	Isolation string            `json:"isolation"` // shared | worktree
	Model     string            `json:"model"`     // 可选：provider/model-id；空 = bridge 默认
	Images    []json.RawMessage `json:"images"`
	// Blobs 是手机上传附件的引用（{blobId,kind,name,mimeType}）。
	// 云端不理解内容，原样转发给 bridge —— 它要用设备凭据下载并落地。
	Blobs []json.RawMessage `json:"blobs"`
	Title string            `json:"title"` // 可选：手机端显式命名
}

var messageIDRE = regexp.MustCompile("^[a-f0-9]{32}$")

type taskInputBody struct {
	MessageID string `json:"messageId"`
	Blobs     []struct {
		BlobID string `json:"blobId"`
		Name   string `json:"name"`
	} `json:"blobs"`
	Text  string `json:"text"`
	Mode  string `json:"mode"` // steer | follow_up
	Model string `json:"model"`
}

type taskFocusBody struct {
	TaskID string `json:"taskId"`
}

type controlBody struct {
	Name string   `json:"name"`
	Args []string `json:"args"`
	Raw  string   `json:"raw"`
}

type uiRespondBody struct {
	RequestID string          `json:"requestId"`
	Value     json.RawMessage `json:"value"`
	Confirmed *bool           `json:"confirmed"`
	Cancelled *bool           `json:"cancelled"`
}

// handleTaskStart：手机启动任务。云端生成 taskId、落摘要、转发给 bridge。
func (s *Server) handleTaskStart(w http.ResponseWriter, r *http.Request) {
	pair, err := s.requirePairToken(r, r.URL.Query().Get("pairId"))
	if err != nil {
		s.fail(w, err)
		return
	}
	var body taskStartBody
	if err := decode(r, &body); err != nil {
		s.fail(w, err)
		return
	}
	if body.Prompt == "" || body.Workspace == "" {
		writeErr(w, http.StatusBadRequest, "bad_request", "prompt 与 workspace 必填")
		return
	}
	isolation := body.Isolation
	if isolation == "" {
		isolation = "shared"
	}
	if isolation != "shared" && isolation != "worktree" {
		writeErr(w, http.StatusBadRequest, "bad_request", "isolation 只能是 shared 或 worktree")
		return
	}
	if body.Model != "" && !modelSpecRE.MatchString(body.Model) {
		writeErr(w, http.StatusBadRequest, "bad_request", "model 需为 provider/model-id 格式")
		return
	}

	bridge, ok := s.cfg.Hub.Bridge(pair.DeviceID)
	if !ok {
		s.fail(w, hub.ErrBridgeOffline)
		return
	}
	// workspace 白名单：远程控制绝不能接受任意 cwd
	if allowed := bridge.Workspaces(); len(allowed) > 0 && !containsPath(allowed, body.Workspace) {
		writeErr(w, http.StatusBadRequest, "workspace_not_allowed", "目标目录不在 bridge 的 workspace 白名单内")
		return
	}

	now := s.cfg.Now()
	taskID := model.NewID()
	title := body.Title
	if title == "" {
		title = weakTitle(body.Workspace, now)
	}

	// 云端只存摘要：workspace / 状态 / 标题，不含 prompt 正文
	_ = s.cfg.Store.UpsertTask(r.Context(), model.Task{
		ID:            taskID,
		PairID:        pair.ID,
		Workspace:     body.Workspace,
		WorkspaceMode: isolation,
		Status:        "queued",
		Title:         title,
	})

	payload := map[string]any{
		"prompt":    body.Prompt,
		"workspace": body.Workspace,
		"isolation": isolation,
	}
	if body.Model != "" {
		payload["model"] = body.Model
	}
	if len(body.Images) > 0 {
		payload["images"] = body.Images
	}
	if len(body.Blobs) > 0 {
		payload["blobs"] = body.Blobs
	}
	env, err := protocol.New(protocol.TypeTaskStart, now).WithPayload(payload)
	if err != nil {
		s.fail(w, err)
		return
	}
	env.PairID = protocol.RefPair(pair.ID)
	env.TaskID = protocol.RefTask(taskID)

	if err := s.cfg.Hub.Send(pair.DeviceID, env); err != nil {
		s.fail(w, err)
		return
	}

	// 云端先确认「已接受」，bridge 稍后回 task.started/settled
	frame, _ := protocol.New(protocol.TypeTaskEnqueued, now).WithPayload(map[string]any{
		"taskId":    protocol.RefTask(taskID),
		"title":     title,
		"workspace": body.Workspace,
	})
	s.cfg.Hub.Publish(pair.ID, frame, protocol.Marshal)

	writeJSON(w, http.StatusAccepted, map[string]any{
		"taskId": protocol.RefTask(taskID),
		"title":  title,
		"status": "queued",
	})
}

func (s *Server) handleTaskInput(w http.ResponseWriter, r *http.Request) {
	pair, err := s.requirePairToken(r, r.URL.Query().Get("pairId"))
	if err != nil {
		s.fail(w, err)
		return
	}
	var body taskInputBody
	if err := decode(r, &body); err != nil {
		s.fail(w, err)
		return
	}
	mode := body.Mode
	if mode != "steer" && mode != "follow_up" {
		writeErr(w, http.StatusBadRequest, "bad_request", "mode 只能是 steer 或 follow_up")
		return
	}
	if body.Model != "" && (mode != "follow_up" || !modelSpecRE.MatchString(body.Model)) {
		writeErr(w, http.StatusBadRequest, "bad_request", "只能在续聊时选择 provider/model-id 格式的模型")
		return
	}
	taskRef := r.PathValue("taskId")
	payload := map[string]any{
		"taskId": taskRef,
		"text":   body.Text,
		"mode":   mode,
	}

	if body.MessageID != "" {
		if !messageIDRE.MatchString(body.MessageID) {
			writeErr(w, 400, "bad_request", "消息 ID 无效")
			return
		}
		payload["messageId"] = body.MessageID
	}
	if len(body.Blobs) > 6 {
		writeErr(w, 400, "bad_request", "每条最多 6 个附件")
		return
	}
	if len(body.Blobs) > 0 {
		refs := make([]map[string]string, 0, len(body.Blobs))
		var total int64
		for _, ref := range body.Blobs {
			id, err := protocol.ParseRef(ref.BlobID, "b")
			if err != nil {
				writeErr(w, 400, "bad_request", "附件 ID 无效")
				return
			}
			blob, err := s.cfg.Store.BlobByID(r.Context(), id)
			if err != nil {
				s.fail(w, err)
				return
			}
			owner, err := s.cfg.Store.PairByID(r.Context(), blob.PairID)
			if err != nil || owner.DeviceID != pair.DeviceID {
				writeErr(w, 403, "forbidden", "附件不属于当前设备")
				return
			}
			total += blob.Bytes
			if total > 32<<20 {
				writeErr(w, 413, "too_large", "每条最多 32 MB")
				return
			}
			name := ref.Name
			if name == "" {
				name = blob.Name
			}
			refs = append(refs, map[string]string{"blobId": protocol.RefBlob(id), "name": filepath.Base(name), "kind": blob.Kind, "mimeType": blob.Mime})
		}
		payload["blobs"] = refs
	}
	// follow_up 可能针对 bridge 重启前的老任务：它的 sessionId/workspace 只存在
	// 云端（bridge 的内存表重启即失）。不带上，bridge 只能回 unknown_task，
	// 表现为"点继续没反应"（实测踩过）。
	if mode == "follow_up" || body.MessageID != "" || len(body.Blobs) > 0 {
		id, err := protocol.ParseRef(taskRef, "t")
		if err != nil {
			writeErr(w, http.StatusBadRequest, "bad_request", "taskId 格式非法")
			return
		}
		task, err := s.cfg.Store.TaskByID(r.Context(), id)
		if err != nil {
			s.fail(w, err)
			return
		}
		owner, err := s.cfg.Store.PairByID(r.Context(), task.PairID)
		if err != nil || owner.DeviceID != pair.DeviceID {
			writeErr(w, http.StatusForbidden, "forbidden", "该任务不属于当前设备")
			return
		}
		if body.Model != "" && (!isTerminalStatus(task.Status) || task.SessionID == "") {
			writeErr(w, http.StatusConflict, "model_switch_unavailable", "请等当前回合结束后再选择模型续聊")
			return
		}
		payload["workspace"] = task.Workspace
		payload["sessionId"] = task.SessionID
		if task.Model != "" {
			payload["previousModel"] = task.Model
		}
		if body.Model != "" {
			payload["model"] = body.Model
		}
	}

	env, err := protocol.New(protocol.TypeTaskInput, s.cfg.Now()).WithPayload(payload)
	if err != nil {
		s.fail(w, err)
		return
	}
	env.PairID = protocol.RefPair(pair.ID)
	env.TaskID = taskRef
	if err := s.cfg.Hub.Send(pair.DeviceID, env); err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, http.StatusAccepted, map[string]string{"status": "accepted", "messageId": body.MessageID})
}

func (s *Server) handleTaskCancel(w http.ResponseWriter, r *http.Request) {
	pair, err := s.requirePairToken(r, r.URL.Query().Get("pairId"))
	if err != nil {
		s.fail(w, err)
		return
	}
	taskRef := r.PathValue("taskId")
	env, _ := protocol.New(protocol.TypeTaskCancel, s.cfg.Now()).WithPayload(map[string]string{"taskId": taskRef})
	env.PairID = protocol.RefPair(pair.ID)
	env.TaskID = taskRef
	if err := s.cfg.Hub.Send(pair.DeviceID, env); err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, http.StatusAccepted, map[string]string{"status": "accepted"})
}

// handleTaskFocus：切换「聚焦任务」，bridge 据此决定推全量 delta 还是只推摘要。
func (s *Server) handleTaskFocus(w http.ResponseWriter, r *http.Request) {
	pair, err := s.requirePairToken(r, r.URL.Query().Get("pairId"))
	if err != nil {
		s.fail(w, err)
		return
	}
	var body taskFocusBody
	if err := decode(r, &body); err != nil {
		s.fail(w, err)
		return
	}
	env, _ := protocol.New(protocol.TypeTaskFocus, s.cfg.Now()).WithPayload(map[string]string{"taskId": body.TaskID})
	env.PairID = protocol.RefPair(pair.ID)
	env.TaskID = body.TaskID
	if err := s.cfg.Hub.Send(pair.DeviceID, env); err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, http.StatusAccepted, map[string]string{"status": "accepted"})
}

func (s *Server) handleControl(w http.ResponseWriter, r *http.Request) {
	pair, err := s.requirePairToken(r, r.URL.Query().Get("pairId"))
	if err != nil {
		s.fail(w, err)
		return
	}
	var body controlBody
	if err := decode(r, &body); err != nil {
		s.fail(w, err)
		return
	}
	env, _ := protocol.New(protocol.TypeControlExec, s.cfg.Now()).WithPayload(map[string]any{
		"name": body.Name,
		"args": body.Args,
		"raw":  body.Raw,
	})
	env.PairID = protocol.RefPair(pair.ID)
	env.CmdID = model.NewID().String()
	if err := s.cfg.Hub.Send(pair.DeviceID, env); err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, http.StatusAccepted, map[string]string{"status": "accepted"})
}

// handleDeviceApproval：手机远程切换「自己控制的这台设备」的审批策略（yolo 等）。
// 鉴权 = 该设备的 pair token（只能改自己控制的机器，不能越权改别的）。
// 变更落库（权威）+ 实时下发 device.approval 帧；bridge 离线时只落库，
// 重连时随 welcome 重新同步（不丢）。
func (s *Server) handleDeviceApproval(w http.ResponseWriter, r *http.Request) {
	pair, err := s.requirePairToken(r, r.URL.Query().Get("pairId"))
	if err != nil {
		s.fail(w, err)
		return
	}
	var body struct {
		Mode string `json:"mode"`
	}
	if err := decode(r, &body); err != nil {
		s.fail(w, err)
		return
	}
	var mode model.ApprovalMode
	switch body.Mode {
	case "", "balanced":
		mode = model.ApprovalBalanced
	case "strict":
		mode = model.ApprovalStrict
	case "yolo":
		mode = model.ApprovalYolo
	default:
		writeErr(w, http.StatusBadRequest, "bad_request", "mode 只能是 balanced/strict/yolo")
		return
	}
	if err := s.cfg.Store.SetApprovalMode(r.Context(), pair.DeviceID, mode); err != nil {
		s.fail(w, err)
		return
	}
	s.cfg.Log.Info("审批策略变更", "device", pair.DeviceID.String(), "mode", string(mode))
	// 实时下发；bridge 离线时返回 accepted（已落库，重连随 welcome 同步）
	aenv, _ := protocol.New(protocol.TypeDeviceApproval, s.cfg.Now()).WithPayload(protocol.DeviceApproval{Mode: string(mode)})
	aenv.PairID = protocol.RefPair(pair.ID)
	_ = s.cfg.Hub.Send(pair.DeviceID, aenv) // 离线/满队列都忽略
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok", "mode": string(mode)})
}

// handleUIRespond：把手机的审批结果回填成 pi 的 extension_ui_response。
func (s *Server) handleUIRespond(w http.ResponseWriter, r *http.Request) {
	pair, err := s.requirePairToken(r, r.URL.Query().Get("pairId"))
	if err != nil {
		s.fail(w, err)
		return
	}
	var body uiRespondBody
	if err := decode(r, &body); err != nil {
		s.fail(w, err)
		return
	}
	env, _ := protocol.New(protocol.TypeUIResponse, s.cfg.Now()).WithPayload(protocol.UIResponse{
		RequestID: body.RequestID,
		Value:     body.Value,
		Confirmed: body.Confirmed,
		Cancelled: body.Cancelled,
	})
	env.PairID = protocol.RefPair(pair.ID)
	if err := s.cfg.Hub.Send(pair.DeviceID, env); err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, http.StatusAccepted, map[string]string{"status": "accepted"})
}

// handleTaskList：返回云端摘要（bridge 离线也能看到最近任务）。
func (s *Server) handleTaskList(w http.ResponseWriter, r *http.Request) {
	pair, err := s.requirePairToken(r, r.URL.Query().Get("pairId"))
	if err != nil {
		s.fail(w, err)
		return
	}
	// 可见性锚定 device 而非 pair：pair 是易失凭据代（webview 清存储、
	// 重扫码都会换代），若按当前 pair 过滤，用户重新扫码后旧任务全部"消失"。
	// device（手机↔Mac 关系）才是 L1 信任锚，任务应跟着它跨代可见。
	tasks, err := s.cfg.Store.TasksByDevice(r.Context(), pair.DeviceID, 50)
	if err != nil && err != store.ErrNotFound {
		s.fail(w, err)
		return
	}
	// bridge 离线时，库里的非终态状态不可信：没人会再更新它。
	// 这里只改**返回视图**，不动数据库 —— 让状态自愈，而不是把不确定写成确定。
	bridgeOnline := s.cfg.Hub.Online(pair.DeviceID)

	out := make([]map[string]any, 0, len(tasks))
	for _, t := range tasks {
		status := t.Status
		if !bridgeOnline && !isTerminalStatus(status) {
			status = "stale"
		}
		view := map[string]any{
			"taskId":    protocol.RefTask(t.ID),
			"status":    status,
			"title":     t.Title,
			"workspace": t.Workspace,
			"isolation": t.WorkspaceMode,
		}
		if t.StartedAt != nil {
			view["startedAt"] = *t.StartedAt
		}
		if t.SettledAt != nil {
			view["settledAt"] = *t.SettledAt
		}
		if t.ExitReason != "" {
			view["exitReason"] = t.ExitReason
		}
		if t.SessionID != "" && t.ID == handoffTaskID(pair.DeviceID, t.SessionID) {
			view["handoff"] = true
		}
		if t.Model != "" {
			view["model"] = t.Model
		}
		out = append(out, view)
	}
	writeJSON(w, http.StatusOK, map[string]any{"tasks": out})
}

// handleWorkspaces 返回 bridge 上报的 workspace 白名单，供手机端做选择器。
// 手机不知道本机目录结构，没有这个接口就只能让用户手打绝对路径。
func (s *Server) handleWorkspaces(w http.ResponseWriter, r *http.Request) {
	pair, err := s.requirePairToken(r, r.URL.Query().Get("pairId"))
	if err != nil {
		s.fail(w, err)
		return
	}
	bridge, online := s.cfg.Hub.Bridge(pair.DeviceID)
	if !online {
		writeJSON(w, http.StatusOK, map[string]any{"online": false, "workspaces": []string{}})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"online":       true,
		"workspaces":   bridge.Workspaces(),
		"dirs":         bridge.Dirs(),
		"capacity":     bridge.Capacity(),
		"defaultModel": bridge.DefaultModel(),
	})
}

// handleHistory 请求某任务的历史正文。
//
// 正文不在云端（SPEC D6），这里只做两件事：查出 sessionId、把请求转给 bridge。
// 应答以 `history.data` 事件走 SSE 回来 —— 复用现有事件通道，不新增请求/响应语义。
func (s *Server) handleHistory(w http.ResponseWriter, r *http.Request) {
	pair, err := s.requirePairToken(r, r.URL.Query().Get("pairId"))
	if err != nil {
		s.fail(w, err)
		return
	}
	var body struct {
		TaskID   string `json:"taskId"`
		Revision string `json:"revision"`
		// "载入更早"游标（unix ms）：手机端翻完一页后带着它回来
		BeforeMs int64 `json:"beforeMs"`
	}
	if err := decode(r, &body); err != nil {
		s.fail(w, err)
		return
	}
	taskID, err := protocol.ParseRef(body.TaskID, "t")
	if err != nil {
		writeErr(w, http.StatusBadRequest, "bad_request", "taskId 格式非法")
		return
	}
	task, err := s.cfg.Store.TaskByID(r.Context(), taskID)
	if err != nil {
		s.fail(w, err)
		return
	}
	// 归属校验锚定 device：任务最初属于某代 pair，手机可能已换到新一代，
	// 只要两代 pair 属于同一台 Mac（device），就允许回看。
	taskPair, err := s.cfg.Store.PairByID(r.Context(), task.PairID)
	if err != nil || taskPair.DeviceID != pair.DeviceID {
		writeErr(w, http.StatusForbidden, "forbidden", "该任务不属于当前设备")
		return
	}
	if task.SessionID == "" {
		writeErr(w, http.StatusNotFound, "no_session", "该任务没有记录会话 id，无法回看历史")
		return
	}

	payload := map[string]any{
		"taskId":    body.TaskID,
		"sessionId": task.SessionID,
	}
	// 任务起始时间：bridge 据此裁剪，避免把同会话里之前几轮一起返回
	if task.ID == handoffTaskID(taskPair.DeviceID, task.SessionID) {
		payload["handoff"] = true
		if len(body.Revision) <= 128 && body.Revision != "" {
			payload["revision"] = body.Revision
		}
	} else if task.StartedAt != nil {
		payload["sinceMs"] = *task.StartedAt
	}
	// "载入更早"游标：普通任务窗口 [sinceMs, beforeMs)，交接任务窗口 [0, beforeMs)。
	// 交接任务恰恰是最需要分页的（整段会话），不能排除（实测踩过）
	if body.BeforeMs > 0 {
		payload["beforeMs"] = body.BeforeMs
	}
	env, err := protocol.New(protocol.TypeHistoryGet, s.cfg.Now()).WithPayload(payload)
	if err != nil {
		s.fail(w, err)
		return
	}
	env.PairID = protocol.RefPair(pair.ID)
	env.TaskID = body.TaskID
	if err := s.cfg.Hub.Send(pair.DeviceID, env); err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, http.StatusAccepted, map[string]string{"status": "requested"})
}

// ── 小工具 ────────────────────────────────────────────────────

// containsPath 判断 want 是否在白名单内**或其子目录**。
//
// 语义必须与 bridge 侧（runner.ts#workspaceAllowed）完全一致：
// 白名单是「根目录」，允许在其下任意子目录开任务（pi 是按目录工作的）。
// 之前这里只做精确匹配，导致手机端选了子目录就被拒——而 bridge 明明允许。
func containsPath(allowed []string, want string) bool {
	cleanWant := filepath.Clean(want)
	for _, root := range allowed {
		cleanRoot := filepath.Clean(root)
		if cleanWant == cleanRoot {
			return true
		}
		if strings.HasPrefix(cleanWant, cleanRoot+string(filepath.Separator)) {
			return true
		}
	}
	return false
}

// weakTitle 生成「派生弱标题」：不含任何用户输入，可安全存云端。
func weakTitle(workspace string, nowMs int64) string {
	base := filepath.Base(filepath.Clean(workspace))
	if base == "/" || base == "." || base == "" {
		base = "workspace"
	}
	return base + " · " + time.UnixMilli(nowMs).Format("01-02 15:04")
}
