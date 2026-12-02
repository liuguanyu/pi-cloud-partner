-- 任务实际使用的模型（provider/model-id）。
-- 之前只存在于 task.started 的实时事件里：刷新页面就看不到，老任务更是永远没有。
-- 落到库上才能让「手机端显示当前模型」在重连/重放/历史回看时都成立。
ALTER TABLE tasks ADD COLUMN model VARCHAR(128) NOT NULL DEFAULT '' AFTER session_id;
