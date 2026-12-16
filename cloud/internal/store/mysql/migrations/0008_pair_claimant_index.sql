-- 一台手机配多台 PC（docs/MULTI-DEVICE.md §6.1）。
-- claimant_id 是手机自生成并持久化的客户端实例标识，同一台手机配多台
-- PC 时每次都带同一个值（credential.ts claimantId）。L1 下 pair.user_id
-- 是"设备主人"（每台 PC 各一个），不能用来给"同一台手机"分组，
-- /pair/list 按 claimant_id 查。加索引支持该查询。
ALTER TABLE pairs ADD KEY idx_claimant (claimant_id);
