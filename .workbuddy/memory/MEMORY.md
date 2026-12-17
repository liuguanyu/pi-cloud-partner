# pi-cloud-partner 项目长期笔记

## 产品定位（用户 2026-11-26 明确）
pcp 是一个**独立服务**，解决的是「云转发 + 手机发指令 + 看进度」，不是"另一个 ADP"、也不做"口喷构建 Agent"。护城河在云转发层和进度回传，不在构建 Agent。

由此推出的选型判据：
- 任何 IM / 渠道（企微机器人、微信公众号、小程序）都只是**可替换的薄入口**：把消息转成 pcp 的 task.start，把 pcp hub 的进度推回用户。要守的是 pcp 内部稳定 API（start / tasks / hub）。
- 判断一个渠道能否接入，看**服务器端是否归自己控制**：企微机器人长连接（BotID/Secret 自持、服务器自写）可接；ADP 远程终端（服务端在腾讯、消息只进 ADP Agent、无回调自有转发层）不可接，不要把核心迁进去。
- 接入企微时，机器人服务器需要**长期服务凭据**调 pcp，不能复用手机的 refreshToken；现有 token 模型里没有这一项，属于要新增的一小块。

## 与厂里 SEAF 产品矩阵的关系（2026-11-26 调研）
- SEAF（`~/devspace/private-seaf-harness`）15 个项目里**没有 pcp 的生态位**：seaf-agent-api 主后端、seaf-l3-l4-runner / L2-runner 执行引擎、seaf-build-web 构建侧、seaf-user-web 用户门户、seaf-management-* 管理后台、推推 IM 入口、seaf-mcp-server。全部是云端 SaaS 形态，**无设备配对 / WSS 长连接 / 云转发中转**。最接近 pcp 的是 seaf-agent-api 的推推 IM 通道（手机发指令+机器人回复），但指令目标是云端智能体，不是本机开发机。
- 结论：**pcp 必须独立，不能合并进 SEAF**。SEAF 架构里没有"指挥我面前这台具体机器"的概念，合并等于把 pcp 重写一遍塞进别人仓。
- 但执行侧不该重造：SEAF 有完整的构建 Agent / 跑工作流能力。合理形态是 pcp 守「云转发+手机入口+进度回传」薄层，需要 Agent 能力时对接 seaf-agent-api（PAT 鉴权），执行复用 SEAF。
- 对接面：pcp `task.start{prompt,workspace,isolation}` ↔ seaf `execute{agent_id,query,session_id}`；seaf SSE 事件（taskId/taskStatus/type/data）转 pcp hub 帧。**语义鸿沟**：pcp 的 workspace（本地工作区+白名单+本地 JSONL 会话）在 seaf 里无对应物，seaf 把代码和会话抽象到工作区服务/沙盒。对接前必须先定「哪类任务必须落本地工作区」。
- seaf-agent-api 鉴权：PAT = `pat_` + 48 字节随机，HMAC-SHA256 单向哈希存库，明文只回一次，scopes 限 teams/paths。执行入口 `POST /api/v2/openapi/agents/{agent_id}/execute` 和 `/api/v2/client/agents/{agent_id}/execute`（SSE）；构建 Agent 是 `/api/v2/chat`、`/api/v2/create_agent`。
- seaf-l3-l4-runner：`/l3/run`（单 agent）、`/l4/run`（flow），SSE 帧 `event: message` + `data:{taskId,taskStatus,type,data}`；L3 结束发 `"[DONE]"`，L4 发裸 `DONE`。`/l3/run`、`/l4/run` **无鉴权**，只能经网关/API 层调用，不能直连。taskId 是 span id，L4 每节点重新生成，非全局任务 ID。

## 模型选择语义（2026-11-27 定）
- 手机端是**按任务指定模型**：新建任务时选 `provider/model-id`，随 task.start 下发；全局切换被否决（会污染同 workspace 的其它任务）。续聊沿用原任务模型。
- pi 模型在子进程启动时由 `--model` 固定，不能对活跃进程 set_model；runner 的 child 复用键因此是 workspace + model，同目录换模型另起进程，仍保持同 workspace 串行。
- 模型列表复用 `control.exec /model`（无 args = 查询）；无 child 时 bridge 临时起 pi 进程应答。不要为这个再加一对专用协议消息。

## 运维与部署
- 云端：49.232.93.6，`/opt/pcp/pcpd`（systemd），MySQL 库 `pcp`，凭据在 `/etc/pcp/mysql.env`；公网入口 https://lab.leon82.com。
- 改 web 必须**同时**更新本机 bridge 的 dist 和服务器 `/srv/pcp-web`，否则手机扫码访问公网站会拿到旧版。
- 本地控制台 http://127.0.0.1:8788/device 由本机 bridge 提供，改代码后需重启 bridge 才加载新本地 API。

## 凭据模型要点
- iOS 系统扫码器 / Safari / 主屏幕 PWA 是三个独立存储容器，凭据只存当前容器；指纹自动批准只省 PC 点允许，省不掉配对码。
- 恢复码绑定 device 不绑定 pair，takeover 不过期；fragment（#）传码避免 bearer secret 进 nginx 日志/Referer。
