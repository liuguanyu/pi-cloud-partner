package memory

import (
	"context"
	"testing"

	"github.com/leon82/pcp/cloud/internal/model"
)

// TestUpsertTaskClearsExitReasonOnRestart 覆盖续聊（follow_up）场景：
// 同一个 taskId settle 后再回 running，上一轮的 exitReason / settledAt 必须失效。
// 否则手机端会出现「running + 结束原因: completed」的状态冲突。
func TestUpsertTaskClearsExitReasonOnRestart(t *testing.T) {
	ctx := context.Background()
	s := New()
	id := model.NewID()

	if err := s.UpsertTask(ctx, model.Task{
		ID: id, Status: "running", Workspace: "/work/a",
	}); err != nil {
		t.Fatalf("首次写入失败: %v", err)
	}

	settledAt := int64(1700000000000)
	if err := s.UpsertTask(ctx, model.Task{
		ID: id, Status: "settled", ExitReason: "completed", SettledAt: &settledAt,
	}); err != nil {
		t.Fatalf("settle 写入失败: %v", err)
	}
	task, err := s.TaskByID(ctx, id)
	if err != nil {
		t.Fatalf("读取失败: %v", err)
	}
	if task.ExitReason != "completed" || task.SettledAt == nil {
		t.Fatalf("settle 后应保留结束标记: reason=%q settledAt=%v", task.ExitReason, task.SettledAt)
	}

	// follow_up 重跑：bridge 发 task.started，云端只带 status=running。
	if err := s.UpsertTask(ctx, model.Task{ID: id, Status: "running"}); err != nil {
		t.Fatalf("重跑写入失败: %v", err)
	}
	task, err = s.TaskByID(ctx, id)
	if err != nil {
		t.Fatalf("读取失败: %v", err)
	}
	if task.ExitReason != "" {
		t.Errorf("重跑后 exitReason 必须清空，实际 %q", task.ExitReason)
	}
	if task.SettledAt != nil {
		t.Errorf("重跑后 settledAt 必须清空，实际 %v", *task.SettledAt)
	}
	if task.Status != "running" {
		t.Errorf("status 应为 running，实际 %q", task.Status)
	}
}

// TestUpsertTaskKeepsExitReasonOnTerminal 确保终态之间的更新不会被误清。
func TestUpsertTaskKeepsExitReasonOnTerminal(t *testing.T) {
	ctx := context.Background()
	s := New()
	id := model.NewID()

	if err := s.UpsertTask(ctx, model.Task{
		ID: id, Status: "failed", ExitReason: "error",
	}); err != nil {
		t.Fatalf("写入失败: %v", err)
	}

	// 快照校正只带 status=failed，不应抹掉 reason。
	if err := s.UpsertTask(ctx, model.Task{ID: id, Status: "failed"}); err != nil {
		t.Fatalf("更新失败: %v", err)
	}
	task, err := s.TaskByID(ctx, id)
	if err != nil {
		t.Fatalf("读取失败: %v", err)
	}
	if task.ExitReason != "error" {
		t.Errorf("终态更新不应清 exitReason，实际 %q", task.ExitReason)
	}
}
