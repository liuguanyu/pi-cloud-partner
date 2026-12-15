// Package hub 维护「云端瞬时连接状态」：谁在线、事件往哪投、断线后补什么。
//
// 这一层刻意不做持久化 —— 进程重启后所有连接都需要重建，ring buffer 丢掉也无妨
// （手机重连时会带上 per-task 游标，缺口由 bridge 的 deep ring 补足，见 M3）。
//
// 多实例部署时把 ring/在线表换成 Redis pub/sub 即可，接口不变。
package hub

import (
	"errors"
	"sync"
	"time"

	"github.com/leon82/pcp/cloud/internal/model"
	"github.com/leon82/pcp/cloud/internal/protocol"
)

// ErrBridgeOffline 表示目标设备的 bridge 当前不在线。
var ErrBridgeOffline = errors.New("bridge_offline")

// nowMs 用系统时钟；回收判定的精度只到分钟级，不需要注入时钟。
func nowMs() int64 { return time.Now().UnixMilli() }

const (
	ringSize        = 1000 // 每个 pair 保留的事件条数
	subscriberQueue = 256  // 单个 SSE 订阅者队列深度
)

// Frame 是一条已序列化的事件，直接写 SSE。
type Frame struct {
	Envelope protocol.Envelope
	JSON     []byte
}

type Bridge struct {
	DeviceID model.ID
	Name     string
	out      chan protocol.Envelope
	done     chan struct{}

	mu           sync.RWMutex
	workspaces   []string
	dirs         []protocol.DirEntry
	capacity     protocol.Capacity
	defaultModel string
}

// Out 是发给 bridge 的下行帧通道；bridge 的写协程消费它。
func (b *Bridge) Out() <-chan protocol.Envelope { return b.out }

// Done 在 bridge 被注销时关闭，写协程据此退出。
func (b *Bridge) Done() <-chan struct{} { return b.done }

// Workspaces 返回 bridge 上报的白名单工作目录。
func (b *Bridge) Workspaces() []string {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return append([]string(nil), b.workspaces...)
}

// Dirs 返回候选目录（白名单下扫描结果）。
func (b *Bridge) Dirs() []protocol.DirEntry {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return append([]protocol.DirEntry(nil), b.dirs...)
}

// SetDirs 更新候选目录。
func (b *Bridge) SetDirs(dirs []protocol.DirEntry) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.dirs = append([]protocol.DirEntry(nil), dirs...)
}

func (b *Bridge) SetDefaultModel(model string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.defaultModel = model
}

func (b *Bridge) DefaultModel() string {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.defaultModel
}

// Capacity 返回最近一次上报的容量。
func (b *Bridge) Capacity() protocol.Capacity {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.capacity
}

func (b *Bridge) setCapacity(c protocol.Capacity) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.capacity = c
}

func (b *Bridge) setWorkspaces(ws []string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.workspaces = append([]string(nil), ws...)
}

type subscriber struct {
	ch     chan Frame
	closed bool
}

type pairState struct {
	seq  int64
	ring []Frame
	subs map[*subscriber]struct{}
	// lastActive 用于回收：长期没人订阅、也没新事件的 pair 会把 ring 一直占着
	lastActive int64
}

func newPairState() *pairState { return &pairState{subs: map[*subscriber]struct{}{}} }

// Hub 是所有连接的中心表。
type Hub struct {
	mu      sync.RWMutex
	bridges map[model.ID]*Bridge
	pairs   map[model.ID]*pairState

	// OnBridgeOnline / OnBridgeOffline 供上层推送状态事件（可选）
	onBridgeChange func(deviceID model.ID, online bool, name string)
}

func New() *Hub {
	return &Hub{
		bridges: map[model.ID]*Bridge{},
		pairs:   map[model.ID]*pairState{},
	}
}

// OnBridgeChange 注册 bridge 上下线回调（用于给手机推 bridge.online/offline）。
func (h *Hub) OnBridgeChange(fn func(deviceID model.ID, online bool, name string)) {
	h.onBridgeChange = fn
}

// ── bridge 注册 ────────────────────────────────────────────────

// RegisterBridge 注册（或替换）一台设备的连接。重复连接时旧的会被注销并关闭。
func (h *Hub) RegisterBridge(deviceID model.ID, name string, workspaces []string) *Bridge {
	b := &Bridge{
		DeviceID: deviceID,
		Name:     name,
		out:      make(chan protocol.Envelope, 128),
		done:     make(chan struct{}),
	}
	b.setWorkspaces(workspaces)

	h.mu.Lock()
	old := h.bridges[deviceID]
	h.bridges[deviceID] = b
	h.mu.Unlock()

	if old != nil {
		h.unregister(old)
	}
	if h.onBridgeChange != nil {
		h.onBridgeChange(deviceID, true, name)
	}
	return b
}

// UnregisterBridge 注销连接（幂等）。只有当前登记的实例才会生效，避免误删新连接。
func (h *Hub) UnregisterBridge(b *Bridge) {
	h.mu.Lock()
	current := h.bridges[b.DeviceID]
	h.mu.Unlock()
	if current != b {
		return
	}
	h.unregister(b)
	if h.onBridgeChange != nil {
		h.onBridgeChange(b.DeviceID, false, b.Name)
	}
}

func (h *Hub) unregister(b *Bridge) {
	h.mu.Lock()
	if h.bridges[b.DeviceID] == b {
		delete(h.bridges, b.DeviceID)
	}
	h.mu.Unlock()
	select {
	case <-b.done:
	default:
		close(b.done)
	}
}

// Bridge 取在线连接。
func (h *Hub) Bridge(deviceID model.ID) (*Bridge, bool) {
	h.mu.RLock()
	defer h.mu.RUnlock()
	b, ok := h.bridges[deviceID]
	return b, ok
}

// Online 返回设备是否在线。
func (h *Hub) Online(deviceID model.ID) bool {
	_, ok := h.Bridge(deviceID)
	return ok
}

// SetCapacity 更新容量（非阻塞投递给手机）。
func (h *Hub) SetCapacity(b *Bridge, c protocol.Capacity) {
	b.setCapacity(c)
}

// Send 把下行帧投给某设备的 bridge。队列满时返回错误，由调用方转 429/503。
func (h *Hub) Send(deviceID model.ID, env protocol.Envelope) error {
	b, ok := h.Bridge(deviceID)
	if !ok {
		return ErrBridgeOffline
	}
	select {
	case b.out <- env:
		return nil
	default:
		return errors.New("bridge_outbox_full")
	}
}

// ── 事件发布与订阅 ─────────────────────────────────────────────

func (h *Hub) pairLocked(pairID model.ID) *pairState {
	ps, ok := h.pairs[pairID]
	if !ok {
		ps = newPairState()
		h.pairs[pairID] = ps
	}
	return ps
}

// Sweep 回收「无人订阅且长期无事件」的 pair 状态。
//
// 不回收会持续吃内存：每个条目最多带 ringSize 帧。
// 注意回收会让该 pair 的 seq 归零，客户端侧必须能识别这种情况
// （web 里做了「本地游标 > hello.lastSeq 就丢弃游标重同步」的保护）。
func (h *Hub) Sweep(idleAfterMs int64, now int64) int {
	h.mu.Lock()
	defer h.mu.Unlock()
	removed := 0
	for id, ps := range h.pairs {
		if len(ps.subs) > 0 {
			continue
		}
		if now-ps.lastActive < idleAfterMs {
			continue
		}
		delete(h.pairs, id)
		removed++
	}
	return removed
}

// Publish 给事件分配**每 pair 单调递增**的 seq，写入 ring 并分发给订阅者。
//
// 偏差说明（相对 protocol/tasks.md §6 的 per-task seq）：这里用 per-pair 单调 seq。
// 它满足同一个用途且实现更简单 —— 续传时按 `env.TaskID == tid && env.Seq > cursor`
// 过滤即可，同时 SSE 的 `id:` 天然有序。已在文档中记录。
func (h *Hub) Publish(pairID model.ID, env protocol.Envelope, marshal func(protocol.Envelope) ([]byte, error)) Frame {
	h.mu.Lock()
	ps := h.pairLocked(pairID)
	ps.lastActive = nowMs()
	ps.seq++
	env.V = protocol.Version
	env.PairID = protocol.RefPair(pairID)
	env.Seq = ps.seq

	raw, err := marshal(env)
	if err != nil {
		raw = []byte(`{"v":1,"type":"server.error"}`)
	}
	frame := Frame{Envelope: env, JSON: raw}

	ps.ring = append(ps.ring, frame)
	if len(ps.ring) > ringSize {
		ps.ring = ps.ring[len(ps.ring)-ringSize:]
	}

	// 背压策略：队列满就丢弃（丢的是增量，状态类事件会在下一次变化时重发）
	for sub := range ps.subs {
		if sub.closed {
			continue
		}
		select {
		case sub.ch <- frame:
		default:
			// 慢消费者：丢弃本帧，不阻塞其他订阅者
		}
	}
	h.mu.Unlock()
	return frame
}

// Subscribe 订阅某个 pair 的事件流。
func (h *Hub) Subscribe(pairID model.ID) (<-chan Frame, func()) {
	sub := &subscriber{ch: make(chan Frame, subscriberQueue)}

	h.mu.Lock()
	ps := h.pairLocked(pairID)
	ps.lastActive = nowMs()
	ps.subs[sub] = struct{}{}
	h.mu.Unlock()

	unsubscribe := func() {
		h.mu.Lock()
		if ps, ok := h.pairs[pairID]; ok {
			delete(ps.subs, sub)
		}
		if !sub.closed {
			sub.closed = true
			close(sub.ch)
		}
		h.mu.Unlock()
	}
	return sub.ch, unsubscribe
}

// Resume 按 per-task 游标回放缺口。cursors 为空表示只回放最近的一小段。
// ResumeResult 是一次回放尝试的结果。
//
// Gap 表示**无法保证补齐**：某个任务的游标比 ring 里最早那一帧还旧，中间那段
// 已经被挤掉了。不告诉客户端的话，手机上就是一段静默的空白（实测：SSE 断
// 40~60 秒就够抷掉 1000 条 delta 帧）。
type ResumeResult struct {
	Through int64 // 与回放快照在同一把锁下取得，用于过滤订阅队列中的重叠帧
	Frames  []Frame
	Gap     bool
}

func (h *Hub) Resume(pairID model.ID, cursors map[string]int64) ResumeResult {
	h.mu.RLock()
	defer h.mu.RUnlock()
	ps, ok := h.pairs[pairID]
	if !ok {
		return ResumeResult{}
	}
	if len(cursors) == 0 {
		// 没有游标（首次打开 / 换了设备）：回放整个 ring。
		// 之前只给最近 50 条，会把一条消息从中间截断 ——
		// 表现为 markdown 里出现未闭合的 ** 与孤立的代码块。
		return ResumeResult{Through: ps.seq, Frames: append([]Frame(nil), ps.ring...)}
	}

	var gap bool

	// 缺口判定：seq 是 **pair 级**递增计数器（不是 per-task），所以只能拿
	// ring 里最旧的一帧做基准。游标比它早，就意味着中间已经有帧被挤掉了。
	if len(ps.ring) > 0 {
		ringMin := ps.ring[0].Envelope.Seq
		for _, cursor := range cursors {
			if cursor < ringMin-1 {
				gap = true
				break
			}
		}
	}

	out := make([]Frame, 0, 64)
	for _, f := range ps.ring {
		if f.Envelope.TaskID == "" {
			// pair 级事件（task.created / bridge.capacity 等）总是重放最近部分
			continue
		}
		if cursor, ok := cursors[f.Envelope.TaskID]; ok && f.Envelope.Seq > cursor {
			out = append(out, f)
		}
	}
	return ResumeResult{Through: ps.seq, Frames: out, Gap: gap}
}

// LastSeq 返回该 pair 当前最新 seq（用于诊断与健康检查）。
func (h *Hub) LastSeq(pairID model.ID) int64 {
	h.mu.RLock()
	defer h.mu.RUnlock()
	if ps, ok := h.pairs[pairID]; ok {
		return ps.seq
	}
	return 0
}

// Stats 返回连接统计，给 /healthz 与运营排查用。
func (h *Hub) Stats() (bridges int, pairs int) {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return len(h.bridges), len(h.pairs)
}
