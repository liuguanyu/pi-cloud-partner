-- 工具审批策略（yolo 远程配置）。权威在云端：手机远程切换、
-- bridge 重连随 welcome 同步。默认 balanced（与 bridge config 默认一致）。
-- yolo = 整台 PC 全部放行（用户对该机器的信任授权）。
ALTER TABLE devices ADD COLUMN approval_mode VARCHAR(16) NOT NULL DEFAULT 'balanced' AFTER owner_user_id;
