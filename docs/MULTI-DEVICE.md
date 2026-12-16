# 一台手机控制多台 PC（multi-device）规格

状态：**草案 v1**（待评审；协议层已定稿可先行，UI 细节随实现收敛）

上游依据：`protocol/pairing.md` §4（"1 user → N active pairs，手机端需要设备列表 + 切换设备 UI"）、`SPEC.md` D8（手机侧可绑 N 台 PC）、M4 推广项（"一台手机管多台 PC"）。

---

## 1. 目标

| # | 目标 | 可验证的判据 |
|---|---|---|
| G1 | 同一台手机可配对多台 PC，互不顶替 | 对 PC-A、PC-B 各走一遍 approve 后，两台都在"已配对"状态，任务列表/详情均可操作 |
| G2 | 随时切换控制目标 | 在任务列表切到 PC-B 后，SSE、任务、steer/follow_up 全部落在 B；切回 A 无感 |
| G3 | 各 pair 独立生命周期 | A 被 PC 侧 revoke 不影响 B；A 的 bridge 离线（suspended）不波及 B |
| G4 | 换手机/清数据后可恢复 | 新设备扫码重配对（老流程）；旧设备的"撤销解绑"入口可用 |
| G5 | 单 pair 体验零退化 | 只配了一台 PC 时，界面与当前版本一致（设备切换入口收起或显示一台） |

## 2. 非目标（本期不做）

- ❌ **多设备事件聚合**（一个任务列表混流多台 PC 的任务）——只做"当前设备"模型
- ❌ 跨设备草稿/输入队列共享（`useDraft` 以 `pairId.taskId` 为键，天然已隔离，不做额外同步）
- ❌ 手机侧"批量授权管理"（approve 永远只在 PC 上发生）
- ❌ 同时聚焦两台设备的任务（`task.focus` 仍是当前设备内单选）
- ❌ 账号体系（L1 不变：`pair.user_id` 是「设备主人」，每台 PC 各一个 user；「同一台手机」靠 claimant_id 关联，见 §6.1）

## 3. 已定决策（沿用上游，不重复论证）

- D8：无 observer，1 device ≤ 1 active pair，**1 user ≤ N active pairs**。
- pairing.md §4：每台 PC 独立 approve、独立 revoke；device 已 active 时新 claim 返回 `409 device_busy` + `takeover` 显式确认（换手机场景，与本文无关但同走 `pairs` 表）。
- 云只登记、PC 只批准、手机只申请——三方权责不变。

## 4. 现状盘点（2026-12-15 代码实测）

| 层 | 现状 | 结论 |
|---|---|---|
| 数据库 | `pairs` 表：`user_id` 索引已建（`idx_user`）；唯一约束只在 device 侧；`claimant_id` 列已存在（migration 0003，无索引） | **需加 `idx_claimant` 索引**（§6.1，migration 0008） |
| 云端 API | `GET /pair/current`：refreshToken 路径**只返回本 token 绑定的那一个 pair**（pairing.go:262-264，`tok.SubjectID` 是 pairId）；**存在 `TokenUser` 分支**返回全部 pairs（pairing.go:266-269）——但 L1 手机不登录、没有 user token | **需要新增能力**（§6.1） |
| bridge | 与手机无直接关系，一个 bridge ↔ 一个 active pair | **零改动** |
| 手机存储 | `pcp.credentials.v1`：单 pair 对象 `{claimantId, pairId, refreshToken, pairToken, pairTokenExpiresAt}`（credential.ts:25-42）；**claimantId 已是手机自生成并持久化的稳定实例标识**（与云端分组键对应） | **需要 v2 结构**（§5） |
| 手机状态机 | 单一 `pairId` 贯穿：SSE `?pairId=`（app.ts:328）、`tasks(pairToken, pairId)`（app.ts:527）、draft 键 `pairId.taskId` | **需要"当前设备"抽象**（§7） |
| 手机 UI | `PairingView` 收 `pairs: PairView[]` 但只当单 pair 状态展示；任务列表无设备维 | **需要设备切换 UI**（§8） |

## 5. 数据模型（手机端）

### 5.1 凭据 v2：`pcp.credentials.v2`

```ts
interface StoredCredentialsV2 {
  claimantId: string;                 // 不变：客户端实例标识
  activePairId?: string;              // 当前控制目标（= 旧 pairId 的语义）
  devices: PairCredential[];          // 已配对的全部 PC
}

interface PairCredential {
  pairId: string;
  device: { deviceId: string; name: string };  // 冗余存储，切换 UI 用（权威在云端）
  refreshToken: string;               // 每 pair 独立（approve 各签一个）
  pairToken?: string;                 // 12h 短期，惰性刷新
  pairTokenExpiresAt?: number;
  lastSeenAt?: number;                // 本地最近一次确认在线（展示用，非权威）
}
```

- 一个 `refreshToken` 绑一个 pair（现状签发逻辑不变）；设备列表 = 全部 pair 的凭据集合。
- 存储介质不变：localStorage 主 + IndexedDB 备份双写（credential.ts 的 `restoreFromBackup` 机制原样保留，键换 v2）。

### 5.2 迁移（v1 → v2，启动时一次性）

1. 读到 `pcp.credentials.v1` 且无 v2 → `devices: [旧 pair]`，`activePairId = 旧 pairId`，写 v2、删 v1（IndexedDB 备份同步）。
2. 只配一台的老用户：v2 结构与 v1 等价，行为零变化（G5）。
3. 迁移失败（解析坏数据）→ 视同无凭据，走 `need-pair`；**不覆盖** v1 原文（先备份到 `pcp.credentials.v1.migrated-backup`，避免误清掉唯一凭据）。

## 6. 云端改动

### 6.1 新增 `GET /pair/list`（或 `/pair/current` 加 `?all=1`，二选一，倾向新端点）

- 鉴权：Bearer 任一该「手机」的 refreshToken。
- **分组键 = `pairs.claimant_id`，不是 `pair.user_id`**（MD1 实现时实测发现）：
  - L1 里 `pair.user_id` 是**设备主人**（`resolveDeviceOwner` 给每台 PC 各建一个 `device:<id>` user），同一台手机配的两台 PC **分属不同 user**，`PairsByUser` 只能查到 1 个（首版测试按 user 查只拿到 1/2，暴露了该错误假设）。
  - `claimant_id` 是手机自生成并持久化的客户端实例标识（`credential.ts`：「丢了就当作新手机」），同一台手机配多台 PC 时每次都带同一个值——这才是「同一台手机」的正确分组键。
- 解析：`tok → pair → pair.claimant_id`（**claim 时写入**）；claimant 为空（老客户端/未持久化）→ 401，**不让空值共享一个桶**（否则不同手机未带 claimant 的 pair 会串在一起）。
- 返回：`{ pairs: PairView[] }`，`PairView` 含 `pairId / status / device{name, online} / createdAt / approvedAt / revokedAt / claimIp`，按 `created_at DESC`。
- 权限边界：只返回 `claimant_id = 本 claimant` 的 pairs（新增 `Store.PairsByClaimant`，memory + mysql 双实现；mysql 加 `idx_claimant` 索引，migration 0008）。
- 不返回 refresh/pair token 本体——token 只能走现有 `POST /pair/session`（refreshToken + pairId 换 12h pairToken，每 pair 各自刷）。

> 为什么不用 `TokenUser` 分支：L1 没有登录（D17），手机只有 per-pair refreshToken；新增端点让"用任意一个 refreshToken 换取全量视图"成为唯一通路，语义清晰、审计单一。

### 6.2 状态同步点（手机端拉取时机）

| 时机 | 调什么 |
|---|---|
| App 启动 / `#ensureReady` | `GET /pair/list`（刷新设备表）+ 当前设备的 `/pair/session`（刷 pairToken） |
| SSE 断开重连 | 同上 |
| 配对新设备完成 | 同上（approve 轮询 `pairCurrent` 成功后追加进 `devices`） |
| 每 60s 前台轮询 | 只 `GET /pair/list`（轻量，拿各设备 online/suspended 状态；**不**逐 pair 刷 session，pairToken 惰性刷） |

- 设备状态权威 = 云端 `pairs.status` + Redis 在线位（`Hub.Online`，pairing.go:250 已在用）；手机本地 `lastSeenAt` 只作展示缓存。
- 某 pair 变 `revoked` → 从 `devices` 移除；若是 `activePairId` → 回 `need-pair`（有别的 active 则自动切过去，见 §7.3）。

### 6.3 不动的部分

- `POST /pair/session`、`/task/*`、SSE、`/pair/revoke`（手机端撤销入口已有，pairing.md §3.4）全部按现有 pairId 语义工作，**零协议变更**。
- takeover（`409 device_busy`）流程不变，且与本特性正交：同一台 PC 的"换手机"与"一台手机多 PC"走不同分支。

## 7. 手机端：当前设备抽象

### 7.1 核心不变量

**任意时刻只有一个 `activePairId`**；SSE 一条、任务列表一份、聚焦任务一个——全部维持单设备语义（本期不聚合，§2）。所有现有按 `pairId` 取数的代码路径（app.ts:328/527 等）改成从 `activePairId` 读，接口形状不变。

### 7.2 切换流程（`switchDevice(pairId)`）

1. 目标不在 `devices` 或 status 非 active/suspended → 拒绝并提示。
2. 断开当前 SSE（保留游标到内存，切回可 resume）。
3. `activePairId = 目标`，写 v2 凭据。
4. `POST /pair/session`（目标 refreshToken）换 pairToken。
5. 开新 SSE `?pairId=目标`，发 `resume { cursors }`（切回过旧设备时补齐断档）。
6. 任务列表、draft 键、通知 target 全部跟随（draft 键本就含 pairId，无串号风险）。
7. 切换失败（token 失效）→ 回滚 `activePairId`，该设备标 `revoked` 并移除。

### 7.3 边界

| 场景 | 行为 |
|---|---|
| 当前设备 bridge 离线（suspended） | 可切走；切回时任务列表只读 + 顶栏"离线"徽标，任务下发禁用（现状单设备逻辑复用） |
| 当前设备被 PC 侧 revoke | 自动切到最近 active 的另一台；一台都没有 → `need-pair` |
| 切换中网络抖动 | 切换是幂等的（session 可重复调），失败回滚，不留半状态 |
| 两台都 suspended | 允许切换（列表只读），任一重连自动回 active |

## 8. UI

### 8.1 设备切换器（主要入口）

任务列表页（抽屉）顶部：`▸ MacBook-Pro（在线）` 下拉/侧滑条目：

- 每台一行：设备名 + 状态点（在线绿 / 离线灰 / 已撤销不显示）+ "当前"标记
- 列表末尾：`＋ 添加设备`（进配对页）与每台 `⋯ 撤销`（二次确认，调现有 `/pair/revoke`）
- 只有 1 台设备时：显示当前设备名 + "＋ 添加设备"，不出现下拉切换（G5 零退化）

### 8.2 配对页（PairingView）

- 已有多台时标题语义变化："再配一台"（而不是"去配对"）；approve 成功后把新 pair 追加进 `devices` 并自动切到它。
- `device_busy`（该 PC 已有别的手机在控制）沿用 pairing.md §4 的提示 + takeover 确认，**不**因为本文改动。

### 8.3 顶栏（App header / 详情 header）

- 详情页顶栏目录行下方加设备名（12px，dim），切设备后即时更新；列表页已有切换器，不重复。
- 设备离线（suspended）时顶栏显示 `· 离线`（复用现有 connection 状态位）。

### 8.4 通知（现有 Web Notification 链路）

- 通知 payload 带 `pairId`；点击后若 `activePairId !== 通知的 pairId` → 先 `switchDevice` 再跳详情（否则跳过去看到的是别的设备）。

## 9. 安全边界（重申，非新增机制）

- 手机丢失 → 每台 PC 可独立 revoke（现有能力），或手机侧自毁（清 v2 全部 devices）；不存在"只丢一台"的中间态可被利用。
- 云端被拖库 → `pairs` 只多暴露"某台手机（claimant）配过几台设备"，不暴露任何凭据明文（token 只存 hash，现状不变）；claimant_id 是随机 8 字节 hex，不泄露手机身份。
- 新端点限速：`/pair/list` 与 `/api/session` 同档（现有 session 端点未挂 limiter，只限 claim/code 两类）——不额外加限速，避免与换 token 行为不一致；审计走现有 http 日志。

## 10. 里程碑

| # | 内容 | 验收 |
|---|---|---|
| MD1 | 云端 `GET /pair/list`（按 claimant_id 分组）+ `PairsByClaimant` 双 store 实现 + `idx_claimant` 索引 + 单测 | 同一 claimant 的两台 PC 查到 2 个 pair；不同 claimant 互不可见；无凭据/pairToken/空 claimant 均 401 ✅ **已完成**（2026-12-16） |
| MD2 | 凭据 v2 + v1 迁移（含坏数据兜底备份）+ app.ts 写凭据路径改走 devices 真相源 | 老用户升级后凭据无损；清 localStorage 后 IndexedDB 自愈仍工作；配第二台 PC 批准成功自动切换 ✅ **已完成**（2026-12-16） |
| MD3 | `activePairId` 抽象 + 切换流程（SSE 断/连/游标保留/失败回滚）+ `#refreshDevices` 设备表同步 + `revokePair` 支持按 pairId 撤销 | 两台 PC 来回切换，断档事件按游标补齐，无串台 ✅ **已完成**（2026-12-16，逻辑层；UI 在 MD4） |
| MD4 | 设备切换 UI + 配对页"再配一台" + 撤销入口 + 详情顶栏设备名 | G1/G2/G5 全过 ✅ **已完成**（2026-12-16） |
| MD5 | 离线/被撤销边界（§7.3 表全行）+ 通知带 pairId 点击先切设备 | 按表逐行验证 ✅ **代码完成**（2026-12-16，待真机两台 PC 端到端验证） |

> **验证状态**：MD1 云端单测全过（同 claimant 两台 PC / 不同 claimant 隔离 / 401 三态）；MD2 credential 逻辑 23 断言全过（node 脚本）；
> MD3/MD4/MD5 通过 vue-tsc + 构建，但 `switchDevice`/通知切台的**端到端行为需要两台已配对 PC 实测**（本机只有 1 台 bridge）。
> 上线顺序：前端 + 云端同发；旧云端上 `/pair/list` 404 被 `#refreshDevices` 静默吞掉（单设备体验零退化）。

## 11. 已否决的方案（记录理由）

| 方案 | 否决理由 |
|---|---|
| 任务列表跨设备聚合（一个列表混流） | 事件流按 pair 路由，聚合要合并多 SSE/多游标；"当前设备"模型用 1/3 的量达到 90% 价值，先做这个 |
| 复用 `TokenUser` 分支做设备列表 | L1 无登录（D17），手机拿不到 user token；且该分支是 M4 账号体系预留，语义不应提前混用 |
| 凭据 v2 用"一个 refreshToken 管全部 pair" | 云端签发逻辑是 per-pair token（pair 撤销即吊销），改 user 级 token 要动签发/撤销/审计，代价远超收益 |
| 切换设备保留旧 SSE 不重连 | 一条 SSE 只能绑一个 pairId（D12），双开会翻倍连接与带宽；断-连的游标 resume 已存在，无新增复杂度 |
| 每台设备独立"应用实例"（多窗口/多 tab 切换） | 手机单屏，多 tab 体验差；切设备改状态比开新实例简单 |
