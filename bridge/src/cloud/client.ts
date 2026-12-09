/**
 * 云侧 WSS 传输层。
 *
 * 职责边界：只管「连接 + 帧」，不理解业务。重连、心跳、握手都在这里做完，
 * 上层只看到 online / offline / frame 三种回调。
 *
 * 为什么用 `ws` 而不是 Node 内置的全局 WebSocket：
 * 内置实现是 WHATWG 严格版，**不接受自定义请求头**，而 bridge 必须带
 * `Authorization: Device <token>`。`ws` 本身零依赖，且提供 headers / ping / 背压。
 *
 * 保活仍走应用层 `bridge.ping` 帧（而不是 WS ping）：它同时更新云端的 device.last_seen，
 * 且能穿过 nginx 与忽略 TCP keepalive 的中间设备。
 */
import WS from "ws";
import { envelope, PROTOCOL_VERSION, Up, type BridgeHello, type BridgeWelcome, type Envelope } from "./protocol.ts";

export type CloudStatus = "idle" | "connecting" | "online" | "offline";

export interface CloudClientOptions {
  /** 形如 wss://host/ws/bridge */
  url: string;
  deviceToken: string;
  deviceId: string;
  deviceName: string;
  workspaces: string[];
  maxRunning: number;
  /** 当前模型标识，上报给云端供手机端展示 */
  model?: string;
  getLiveChildren: () => number;
  /** 每次（重）连时取一次候选目录，用于 hello 帧 */
  getDirs?: () => Array<{ path: string; name: string; depth: number; isGit: boolean }>;
  /** 心跳间隔，默认 30s（实测链路空闲 130s 不断，留足余量） */
  heartbeatMs?: number;
  /** 握手超时 */
  handshakeTimeoutMs?: number;
  onFrame: (env: Envelope) => void;
  onStatus: (status: CloudStatus, detail?: string) => void;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

const BACKOFF_START_MS = 1_000;
/**
 * 退避上限。
 *
 * 实测这台 Mac 到云端的链路会频繁抖动（DNS ENOTFOUND 338 次、握手超时 209 次），
 * 上限 30s 意味着一次抖动就要瞎等半分钟，期间所有上行帧全丢。压到 8s：
 * 抖动结束能立刻恢复，代价只是失败时多几次握手。
 */
const BACKOFF_MAX_MS = 8_000;
/** 离线期间允许排队的帧数（只排「重放到也安全」的类型，见 QUEUEABLE）。 */
const PENDING_MAX = 32;
/**
 * 允许离线排队的帧类型：必须是**幂等的全量快照**，补发不会造成重复渲染。
 * 增量事件（pi.event / task.summary）不进队列——它们靠下次状态变化自然补齐。
 */
const QUEUEABLE = new Set(["history.data"]);

export class CloudClient {
  #opts: CloudClientOptions;
  #ws: WS | null = null;
  #status: CloudStatus = "idle";
  #stopped = false;
  #ready: Promise<BridgeWelcome> | null = null;
  #resolveReady: ((w: BridgeWelcome) => void) | null = null;
  #rejectReady: ((e: Error) => void) | null = null;
  #heartbeat: ReturnType<typeof setInterval> | null = null;
  #attempt = 0;
  /** 离线期间积压的、可安全补发的上行帧 */
  #pending: Envelope[] = [];
  #welcome: BridgeWelcome | null = null;
  /** 最近一次收到任何字节（数据帧/pong）的时间，供活性看门狗判定 */
  #lastSeen = 0;

  constructor(opts: CloudClientOptions) {
    this.#opts = opts;
  }

  get status(): CloudStatus {
    return this.#status;
  }

  get welcome(): BridgeWelcome | null {
    return this.#welcome;
  }

  /** 启动连接循环（不抛错；失败会退避重试）。 */
  start(): void {
    this.#stopped = false;
    void this.#loop();
  }

  /** 等待当前这一轮握手完成。 */
  async whenOnline(): Promise<BridgeWelcome> {
    if (this.#status === "online" && this.#welcome) return this.#welcome;
    if (!this.#ready) {
      this.#ready = new Promise<BridgeWelcome>((resolve, reject) => {
        this.#resolveReady = resolve;
        this.#rejectReady = reject;
      });
    }
    return this.#ready;
  }

  /**
   * 发送一帧。
   *
   * 实时增量（pi.event 等）离线时直接丢——重放旧增量只会让手机看到过期内容，
   * 新状态本来就会再来一次。但 **history.data 是幂等的全量替换**，补发完全安全，
   * 而且它的请求是走 WS 下来的：云端把请求推给 bridge 后链路正好断了，回复
   * 就会人间蒸发，手机表现为「历史一直空白」，还每 10 秒重试一次（实测踩过）。
   * 所以这类帧进小队列，重连后补发。
   */
  send(env: Envelope): boolean {
    const ws = this.#ws;
    if (!ws || ws.readyState !== WS.OPEN) {
      if (QUEUEABLE.has(env.type)) {
        this.#pending.push(env);
        if (this.#pending.length > PENDING_MAX) this.#pending.shift();
        this.#log("离线，已排队待补发", { type: env.type, queued: this.#pending.length });
      } else {
        this.#log("发送失败：连接未就绪", { type: env.type });
      }
      return false;
    }
    try {
      ws.send(JSON.stringify(env));
      this.#flushPending(ws);
      return true;
    } catch (error) {
      this.#log("发送异常", { type: env.type, error: String(error) });
      return false;
    }
  }

  /** 重连成功后把排队的帧补发出去。 */
  #flushPending(ws: WS): void {
    if (this.#pending.length === 0) return;
    const queued = this.#pending.splice(0, this.#pending.length);
    for (const env of queued) {
      try {
        ws.send(JSON.stringify(env));
      } catch {
        // 又断了：放回队首，下次重连再试
        this.#pending.unshift(env);
        break;
      }
    }
    this.#log("已补发排队帧", { count: queued.length - this.#pending.length });
  }

  stop(): void {
    this.#stopped = true;
    this.#clearHeartbeat();
    const ws = this.#ws;
    this.#ws = null;
    if (ws) {
      try {
        ws.close(1000, "bridge shutting down");
      } catch {
        /* ignore */
      }
    }
    this.#setStatus("idle");
  }

  // ── 内部 ────────────────────────────────────────────────────

  #log(msg: string, data?: Record<string, unknown>): void {
    this.#opts.log?.(msg, data);
  }

  #setStatus(status: CloudStatus, detail?: string): void {
    if (this.#status === status) return;
    this.#status = status;
    this.#opts.onStatus(status, detail);
  }

  async #loop(): Promise<void> {
    while (!this.#stopped) {
      try {
        await this.#connectOnce();
      } catch (error) {
        this.#log("连接失败", { error: String(error) });
      }
      this.#clearHeartbeat();
      this.#ws = null;
      if (this.#stopped) break;
      this.#setStatus("offline");

      const backoff = Math.min(BACKOFF_MAX_MS, BACKOFF_START_MS * 2 ** this.#attempt);
      const jitter = Math.floor(backoff * 0.2 * Math.random());
      this.#attempt += 1;
      this.#log("退避重连", { waitMs: backoff + jitter, attempt: this.#attempt });
      await new Promise((resolve) => setTimeout(resolve, backoff + jitter));
    }
    this.#setStatus("idle");
  }

  async #connectOnce(): Promise<void> {
    this.#setStatus("connecting");
    const ws = new WS(this.#opts.url, {
      headers: { Authorization: `Device ${this.#opts.deviceToken}` },
      handshakeTimeout: this.#opts.handshakeTimeoutMs ?? 10_000,
    });
    this.#ws = ws;

    const welcome = await new Promise<BridgeWelcome>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("握手超时")), this.#opts.handshakeTimeoutMs ?? 10_000);
      const cleanup = () => clearTimeout(timer);

      ws.on("open", () => {
        const hello: BridgeHello = {
          deviceId: this.#opts.deviceId,
          version: PROTOCOL_VERSION,
          workspaces: this.#opts.workspaces,
          ...(this.#opts.getDirs ? { dirs: this.#opts.getDirs() } : {}),
          name: this.#opts.deviceName,
          maxRunning: this.#opts.maxRunning,
          liveChildren: this.#opts.getLiveChildren(),
          ...(this.#opts.model ? { model: this.#opts.model } : {}),
        };
        ws.send(JSON.stringify(envelope(Up.hello, { payload: hello })));
      });

      ws.on("message", (raw: WS.RawData) => {
        let env: Envelope;
        try {
          env = JSON.parse(String(raw)) as Envelope;
        } catch {
          return;
        }
        if (env.type === "bridge.welcome") {
          cleanup();
          // 握手成功后立刻补发离线期间排队的帧（不等下一次 send 顺带触发）
          void (async () => {
            try {
              this.#flushPending(ws);
            } catch {
              /* 忽略：下次重连再补 */
            }
          })();
          resolve((env.payload ?? {}) as BridgeWelcome);
        }
      });

      ws.on("error", (error: Error) => {
        cleanup();
        reject(new Error(`WebSocket error: ${error.message}`));
      });

      ws.on("close", (code: number, reason: Buffer) => {
        cleanup();
        reject(new Error(`连接关闭 code=${code} ${reason.toString()}`.trim()));
      });
    });

    // 握手成功：切换到正式收帧模式
    this.#welcome = welcome;
    this.#attempt = 0;
    this.#ready = null;
    this.#resolveReady?.(welcome);
    this.#resolveReady = null;
    this.#rejectReady = null;
    this.#setStatus("online", `serverTime=${welcome.serverTime}`);

    ws.on("message", (raw: WS.RawData) => {
      this.#lastSeen = Date.now();
      let env: Envelope;
      try {
        env = JSON.parse(String(raw)) as Envelope;
      } catch {
        return;
      }
      if (env.type === "bridge.welcome") return;
      this.#opts.onFrame(env);
    });
    // 协议级 ping/pong 也刷新活性（任一方向的协议帧都证明 TCP 双向活着）
    ws.on("pong", () => {
      this.#lastSeen = Date.now();
    });
    ws.on("ping", () => {
      this.#lastSeen = Date.now();
    });

    this.#startHeartbeat();

    // 阻塞到连接关闭，让 #loop 进入退避
    await new Promise<void>((resolve) => {
      ws.once("close", () => resolve());
    });
  }

  #startHeartbeat(): void {
    this.#clearHeartbeat();
    const ws = this.#ws;
    if (!ws) return;
    const interval = this.#opts.heartbeatMs ?? 30_000;
    this.#lastSeen = Date.now();
    this.#heartbeat = setInterval(() => {
      if (!ws || ws.readyState !== WS.OPEN) return;
      // 应用层 ping（更新云端 last_seen）+ 协议级 ping（验证 TCP 双向活性，
      // 云端的 ws 库会回 pong → on("pong") 刷新 #lastSeen）
      this.send(envelope(Up.ping));
      try {
        ws.ping();
      } catch {
        /* 连接正在关闭，忽略 */
      }
      // 活性看门狗：超过 3 个心跳周期（90s）没收到任何字节
      // （数据帧 / pong / 协议 ping 都算）→ 判定半开死连接，强制断开重连。
      // 背景：2026-11-26 实测发现 NAT 表过期可让死连接存活数小时，
      // 期间下行帧全部写进黑洞；仅靠应用层 ping「能发出去」证明不了链路活着。
      if (Date.now() - this.#lastSeen > interval * 3) {
        this.#log("活性看门狗：90s 未收到任何字节，强制断开重连", { lastSeenAgoMs: Date.now() - this.#lastSeen });
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
      }
    }, interval);
  }

  #clearHeartbeat(): void {
    if (this.#heartbeat) {
      clearInterval(this.#heartbeat);
      this.#heartbeat = null;
    }
  }
}
