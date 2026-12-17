/**
 * HTTP 传输层（纯 TS）。
 *
 * 职责单一：拼请求、解响应、把服务端错误翻译成 ApiError。
 * **不认识状态、不发事件、不做重试** —— 重试与续传属于 sse.ts / bridge.ts。
 */
import type { Capacity, TaskSummary } from "@wire";

// 签名 URL 缓存：<img src> 无法带 Authorization，必须换成预签名链接
const blobUrlCache = new Map<string, { url: string; expiresAt: number }>();

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }

  /** 凭据失效（需要重新配对或重登） */
  get isAuthFailure(): boolean {
    return this.status === 401 || this.status === 403;
  }
}

export interface ApiClientOptions {
  baseUrl: string;
}

type Auth =
  | { kind: "device"; token: string }
  | { kind: "bearer"; token: string }
  | { kind: "none" };

export interface PairClaimResult {
  pairId: string;
  status: string;
  refreshToken: string;
  refreshExpiresAt: number;
}

export interface PairView {
  pairId: string;
  status: string;
  claimIp?: string;
  device?: { deviceId: string; name: string; online: boolean; approvalMode?: string };
  user?: { userId: string; displayName: string };
}

export interface SessionResult {
  pairToken: string;
  expiresAt: number;
}

export interface DirEntry {
  path: string;
  name: string;
  depth: number;
  isGit: boolean;
}

export interface WorkspacesResult {
  online: boolean;
  defaultModel?: string;
  workspaces: string[];
  /** 白名单下扫描出的候选目录，供选择器使用 */
  dirs?: DirEntry[];
  capacity?: Capacity;
}

export interface BlobRef {
  blobId: string;
  kind?: string;
  name?: string;
  mimeType?: string;
}

export interface TaskInput {
  messageId: string;
  text: string;
  mode: "steer" | "follow_up";
  model?: string;
  blobs?: BlobRef[];
}

export interface UploadResult extends BlobRef {
  bytes: number;
  url?: string;
  deduplicated?: boolean;
}

export interface TaskStartInput {
  prompt: string;
  workspace: string;
  isolation?: "shared" | "worktree";
  /** 本次任务使用的 provider/model-id；留空 = PC 端 bridge 配置的默认模型 */
  model?: string;
  /** 手机上传的附件：图片会直接喂给模型，其它落地到工作区 */
  blobs?: BlobRef[];
}

export interface TaskStartResult {
  taskId: string;
  title: string;
  status: string;
}

export class ApiClient {
  readonly #base: string;

  constructor(opts: ApiClientOptions) {
    this.#base = opts.baseUrl.replace(/\/+$/, "");
  }

  // ── 配对 ──────────────────────────────────────────────────

  requestPairCode(deviceToken: string): Promise<{ code: string; expiresAt: number }> {
    return this.#json("POST", "/pair/request", { kind: "device", token: deviceToken }, {});
  }

  /**
   * 认领配对码。**不需要登录**（L1）：授权发生在 PC 侧的 approve。
   * claimantId 仅用于幂等与抢码判定。
   */
  claim(code: string, deviceName: string, claimantId: string, fingerprint?: string): Promise<PairClaimResult> {
    return this.#json("POST", "/pair/claim", { kind: "none" }, { code, deviceName, claimantId, fingerprint });
  }

  /** 用 refreshToken 查自己这个 pair 的状态（等待批准时轮询用）。 */
  pairCurrent(refreshToken: string): Promise<{ pairs: PairView[] }> {
    return this.#json("GET", "/pair/current", { kind: "bearer", token: refreshToken }, undefined);
  }

  /**
   * 同一台手机（claimant）配过的全部 PC（docs/MULTI-DEVICE.md §6.1）。
   * 用任一该手机的 refreshToken 查；设备切换 UI 的数据源。
   */
  pairList(refreshToken: string): Promise<{ pairs: PairView[] }> {
    return this.#json("GET", "/pair/list", { kind: "bearer", token: refreshToken }, undefined);
  }

  revokePair(refreshToken: string, pairId: string, reason?: string): Promise<{ status: string }> {
    return this.#json("POST", "/pair/revoke", { kind: "bearer", token: refreshToken }, { pairId, reason });
  }

  /**
   * 切换「自己控制的这台设备」的审批策略（yolo 等）。
   * 鉴权 = 该设备的 pairToken（只能改自己控制的机器）。
   * mode: balanced | strict | yolo。云端落库 + 实时下发 bridge。
   */
  deviceApproval(pairToken: string, pairId: string, mode: string): Promise<{ status: string; mode: string }> {
    return this.#json(
      "POST",
      `/api/device/approval?pairId=${encodeURIComponent(pairId)}`,
      { kind: "bearer", token: pairToken },
      { mode },
    );
  }

  // ── 会话 ──────────────────────────────────────────────────

  session(refreshToken: string, pairId: string): Promise<SessionResult> {
    return this.#json("POST", "/api/session", { kind: "bearer", token: refreshToken }, { pairId });
  }

  // ── 任务 ──────────────────────────────────────────────────

  /** 上传附件（multipart）。大对象走这里，不进事件流。 */
  async uploadBlob(pairToken: string, pairId: string, file: File, progress?: (n: number) => void): Promise<UploadResult> {
    const form = new FormData();
    form.append("file", file, file.name);
    if (progress) {
      return new Promise<UploadResult>((resolve,reject) => {
        const req = new XMLHttpRequest();
        req.open("POST", this.#base + "/api/blob?pairId=" + encodeURIComponent(pairId));
        req.setRequestHeader("Authorization", "Bearer " + pairToken);
        req.timeout = 120_000;
        req.responseType = "json";
        req.upload.onprogress = event => {
          if (event.lengthComputable) progress(Math.min(99, Math.round(event.loaded * 100 / event.total)));
        };
        req.onerror = req.ontimeout = req.onabort = () => reject(new Error("上传中断，请重试"));
        req.onload = () => {
          if (req.status >= 200 && req.status < 300 && req.response?.blobId) resolve(req.response);
          else reject(new Error(req.response?.message || "上传失败"));
        };
        req.send(form);
      });
    }
    const response = await fetch(`${this.#base}/api/blob?pairId=${encodeURIComponent(pairId)}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${pairToken}` },
      body: form,
    });
    const text = await response.text();
    const payload = text ? (JSON.parse(text) as unknown) : undefined;
    if (!response.ok) {
      const err = payload as { error?: string; message?: string } | undefined;
      throw new ApiError(response.status, err?.error ?? `http_${response.status}`, err?.message ?? "上传失败");
    }
    return payload as UploadResult;
  }

  /** 换取可直接放进 <img src> 的签名链接（浏览器 <img> 带不了 Authorization）。
   *  按 blobId 缓存 50 分钟（签名 1 小时有效），同一图多个任务复用只请求一次。 */
  async blobUrl(pairToken: string, pairId: string, blobId: string, force = false): Promise<string> {
    const short = blobId.replace(/^b_/, "");
    const key = `${pairId}|${short}`;
    const cached = blobUrlCache.get(key);
    const now = Date.now();
    if (!force && cached && cached.expiresAt > now) return cached.url;
    const result = await this.#json<{ url: string; expires: number }>(
      "GET",
      `/api/blob/${encodeURIComponent(short)}/url?pairId=${encodeURIComponent(pairId)}`,
      { kind: "bearer", token: pairToken },
      undefined,
    );
    if (result.url) {
      blobUrlCache.set(key, { url: result.url, expiresAt: now + 50 * 60 * 1000 });
    }
    return result.url;
  }

  workspaces(pairToken: string, pairId: string): Promise<WorkspacesResult> {
    return this.#json("GET", `/api/workspaces?pairId=${encodeURIComponent(pairId)}`, { kind: "bearer", token: pairToken }, undefined);
  }

  /** 下发控制命令；查询类（args 为空）的应答走 SSE 的 control.result。 */
  control(pairToken: string, pairId: string, name: string, args: string[] = []): Promise<{ status: string }> {
    return this.#json(
      "POST",
      `/api/control?pairId=${encodeURIComponent(pairId)}`,
      { kind: "bearer", token: pairToken },
      { name, args, raw: args.join(" ") },
    );
  }

  tasks(pairToken: string, pairId: string): Promise<{ tasks: TaskSummary[] }> {
    return this.#json("GET", `/api/tasks?pairId=${encodeURIComponent(pairId)}`, { kind: "bearer", token: pairToken }, undefined);
  }

  startTask(pairToken: string, pairId: string, input: TaskStartInput): Promise<TaskStartResult> {
    return this.#json("POST", `/api/task/start?pairId=${encodeURIComponent(pairId)}`, { kind: "bearer", token: pairToken }, input);
  }

  inputTask(pairToken: string, pairId: string, taskId: string, input: TaskInput): Promise<{ status: string }> {
    return this.#json("POST", "/api/task/" + encodeURIComponent(taskId) + "/input?pairId=" + encodeURIComponent(pairId),
      { kind: "bearer", token: pairToken }, input);
  }

  cancelTask(pairToken: string, pairId: string, taskId: string): Promise<{ status: string }> {
    return this.#json(
      "POST",
      `/api/task/${encodeURIComponent(taskId)}/cancel?pairId=${encodeURIComponent(pairId)}`,
      { kind: "bearer", token: pairToken },
      {},
    );
  }

  focusTask(pairToken: string, pairId: string, taskId: string): Promise<{ status: string }> {
    return this.#json("POST", `/api/task/focus?pairId=${encodeURIComponent(pairId)}`, { kind: "bearer", token: pairToken }, { taskId });
  }

  history(pairToken: string, pairId: string, taskId: string, revision?: string, beforeMs?: number): Promise<{ status: string }> {
    // beforeMs = "载入更早"游标：上一次 history.data 返回的 beforeMs
    return this.#json("POST", `/api/history?pairId=${encodeURIComponent(pairId)}`, { kind: "bearer", token: pairToken }, { taskId, revision, beforeMs });
  }

  respondUi(
    pairToken: string,
    pairId: string,
    body: { requestId: string; confirmed?: boolean; value?: unknown; cancelled?: boolean },
  ): Promise<{ status: string }> {
    return this.#json("POST", `/api/ui/respond?pairId=${encodeURIComponent(pairId)}`, { kind: "bearer", token: pairToken }, body);
  }

  // ── 内部 ──────────────────────────────────────────────────

  async #json<T>(method: string, path: string, auth: Auth, body: unknown): Promise<T> {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (auth.kind === "device") headers.Authorization = `Device ${auth.token}`;
    if (auth.kind === "bearer") headers.Authorization = `Bearer ${auth.token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";

    const response = await fetch(this.#base + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });

    const text = await response.text();
    let parsed: unknown = undefined;
    if (text) {
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        parsed = undefined;
      }
    }

    if (!response.ok) {
      const payload = parsed as { error?: string; message?: string } | undefined;
      throw new ApiError(
        response.status,
        payload?.error ?? `http_${response.status}`,
        payload?.message ?? response.statusText,
      );
    }
    return (parsed ?? {}) as T;
  }
}
