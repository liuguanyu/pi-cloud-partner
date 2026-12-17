/**
 * 语音输入（Web Speech API）。
 *
 * 交互：点麦克风 → 开始识别 → 实时把 transcript 追加到输入框 → 再点/停顿停止。
 * 识别结果**不自动发送**，进输入框给用户改错别字的机会（中文语音识别错字不少）。
 *
 * 兼容性：iOS Safari（webkitSpeechRecognition）/ Android Chrome 支持；
 * Firefox 桌面等不支持 → isSupported=false，调用方隐藏按钮。
 *
 * 限制：
 *   - iOS 要求用户手势触发（点按钮），不能自动启动
 *   - 连续识别有最长时限（iOS 约 1 分钟会 onend），这里自动重启保持"一直听"
 *   - lang 跟随传入（默认 zh-CN）
 */
import { ref } from "vue";

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
}

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: ArrayLike<{
    isFinal: boolean;
    0: { transcript: string; confidence: number };
  }>;
}

function getCtor(): SpeechRecognitionCtor | null {
  const w = window as unknown as Record<string, unknown>;
  return (w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null) as SpeechRecognitionCtor | null;
}

/** iOS（iPhone/iPad/iPod）检测：webkitSpeechRecognition 存在但网页调用必被拒
 *  （service-not-allowed，Apple 只允许自家 App 调用）→ 按钮不该显示，
 *  引导用系统键盘麦克风。iPadOS 13+ 默认 Safari UA 含 "Macintosh"，
 *  需额外用 touch 点数判。 */
function isIOS(): boolean {
  const ua = navigator.userAgent;
  if (/iPhone|iPad|iPod/.test(ua)) return true;
  // iPadOS 13+ 桌面模式：UA 伪装成 Mac，但触屏 + MaxTouchPoints > 1
  return /Macintosh/.test(ua) && typeof navigator.maxTouchPoints === "number" && navigator.maxTouchPoints > 1;
}

export interface UseSpeechInputOptions {
  /** 识别语言，默认 zh-CN */
  lang?: string;
  /** 识别到最终结果时回调（transcript 片段） */
  onFinal?: (text: string) => void;
  /** 识别到临时结果时回调（用于实时预览，可选） */
  onInterim?: (text: string) => void;
}

export function useSpeechInput(opts: UseSpeechInputOptions = {}) {
  const listening = ref(false);
  // iOS 上 webkitSpeechRecognition 存在但网页调用必被拒（service-not-allowed），
  // 所以 iOS 直接视为不支持（隐藏按钮，引导用系统键盘麦克风）
  const supported = ref(!isIOS() && !!getCtor());
  const error = ref<string | null>(null);
  const interim = ref("");

  let rec: SpeechRecognitionLike | null = null;
  let manualStop = false;
  let restartTimer: ReturnType<typeof setTimeout> | null = null;

  function start(): boolean {
    const Ctor = getCtor();
    if (!Ctor) {
      error.value = "当前浏览器不支持语音输入";
      return false;
    }
    if (listening.value) return true;
    error.value = null;
    manualStop = false;
    try {
      rec = new Ctor();
    } catch {
      error.value = "语音识别初始化失败";
      return false;
    }
    rec.lang = opts.lang ?? "zh-CN";
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    rec.onresult = (event) => {
      let finalText = "";
      let interimText = "";
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const result = event.results[i];
        if (!result) continue;
        const transcript = result[0]?.transcript ?? "";
        if (result.isFinal) finalText += transcript;
        else interimText += transcript;
      }
      interim.value = interimText;
      if (finalText) opts.onFinal?.(finalText);
      if (interimText) opts.onInterim?.(interimText);
    };
    rec.onerror = (event) => {
      const code = event.error ?? "unknown";
      // no-speech / aborted 是正常停止或没听到，不算错误
      if (code === "no-speech" || code === "aborted") return;
      // service-not-allowed：iOS Safari 只允许 Apple 自家 App 调用语音识别，
      // 第三方网页一律被拒（平台限制，非权限设置问题）→ 给明确指引而非错误码
      if (code === "service-not-allowed") {
        error.value = "iOS 网页不支持语音识别，请用输入框键盘上的麦克风键（系统自带语音转文字）";
      } else if (code === "not-allowed") {
        error.value = "麦克风权限被拒绝，请在系统设置里允许后重试";
      } else {
        error.value = `语音识别错误：${code}`;
      }
      listening.value = false;
      cleanup();
    };
    rec.onend = () => {
      // iOS 连续识别会到时 onend；非手动停止就自动重启，保持"一直听"
      if (!manualStop && listening.value) {
        restartTimer = setTimeout(() => {
          try { rec?.start(); } catch { /* 已在启动中 */ }
        }, 300);
        return;
      }
      listening.value = false;
      interim.value = "";
      cleanup();
    };
    try {
      rec.start();
      listening.value = true;
      return true;
    } catch {
      error.value = "语音识别启动失败";
      listening.value = false;
      cleanup();
      return false;
    }
  }

  function stop(): void {
    manualStop = true;
    if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
    try { rec?.stop(); } catch { /* ignore */ }
    listening.value = false;
    interim.value = "";
  }

  function toggle(): boolean {
    return listening.value ? (stop(), true) : start();
  }

  function cleanup(): void {
    if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
    rec = null;
  }

  /** iOS 上的引导提示（按钮已隐藏，这里告诉用户用键盘麦克风） */
  const iosHint = ref(isIOS() ? "语音输入请用输入框键盘上的麦克风键（系统自带转文字）" : "");

  return { listening, supported, error, interim, iosHint, start, stop, toggle };
}
