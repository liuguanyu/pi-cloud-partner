/**
 * 工具卡片的「人话化」：
 *
 * pi 的 tool_execution_start/end 里参数与结果都是结构化对象。直接
 * JSON.stringify 打出来，手机上是一串没换行的裸串——既难读也看不出重点
 * （实测用户反馈："参数和结果都是用 json 裸串打的"）。
 *
 * 这里的规则刻意保守：只做能确定语义的提取，认不出就退回美化后的 JSON，
 * 绝不为了好看丢信息。
 */

const ARGS_MAX = 1200;
const RESULT_MAX = 4000;

/** 美化 JSON；非对象原样返回。 */
export function prettyJson(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

/**
 * 参数展示。
 *
 * bash 只显示命令本身（这是唯一有用的部分）；文件类工具把路径提出来；
 * 其余给缩进 JSON。
 */
export function formatToolArgs(toolName: string, args: unknown): string {
  if (typeof args === "string") return clamp(args, ARGS_MAX);
  if (typeof args !== "object" || args === null) return "";

  const input = args as Record<string, unknown>;
  if (toolName === "bash" && typeof input.command === "string") {
    return clamp(input.command, ARGS_MAX);
  }

  const path = typeof input.path === "string" ? input.path : typeof input.file_path === "string" ? input.file_path : "";
  const pattern = typeof input.pattern === "string" ? input.pattern : "";
  const lines: string[] = [];
  if (path) lines.push(path);
  if (pattern) lines.push(`pattern: ${pattern}`);
  if (lines.length > 0) {
    // 有路径/匹配串时，其余参数用缩进 JSON 跟在后头，避免把重点埋掉
    const rest = { ...input };
    delete rest.path;
    delete rest.file_path;
    delete rest.pattern;
    const tail = Object.keys(rest).length > 0 ? prettyJson(rest) : "";
    return clamp([lines.join("\n"), tail].filter(Boolean).join("\n"), ARGS_MAX);
  }
  return clamp(prettyJson(args), ARGS_MAX);
}

/**
 * 结果展示。
 *
 * pi 的 tool_execution_end.result 形如：
 *   { content: [{type:"text",text}, ...], structuredContent?: {...}, details?: {...} }
 * 优先取 content 里的文本；其次是 structuredContent.output（bash 的 stdout）；
 * 有退出码时补一行；含图片时注明张数。全都认不出就退回 JSON。
 */
export function formatToolResult(result: unknown, isError = false): string {
  if (result === undefined || result === null) return "";
  if (typeof result === "string") return clamp(result, RESULT_MAX);

  if (typeof result === "object") {
    const obj = result as {
      content?: unknown;
      structuredContent?: Record<string, unknown>;
      details?: Record<string, unknown>;
    };
    const parts: string[] = [];
    let images = 0;

    if (Array.isArray(obj.content)) {
      for (const raw of obj.content) {
        if (typeof raw !== "object" || raw === null) continue;
        const block = raw as { type?: string; text?: string };
        if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
        else if (block.type === "image") images += 1;
      }
    }

    const structured = obj.structuredContent;
    const output = structured && typeof structured.output === "string" ? structured.output : "";
    if (output && !parts.join("").includes(output)) parts.push(output);

    let text = parts.join("\n").trim();
    if (structured) {
      const exit = structured.exit_code;
      if (typeof exit === "number" && exit !== 0) text += `\n[exit ${exit}]`;
      const truncated = structured.truncated;
      if (truncated === true) text += "\n[输出已截断]";
    }
    if (images > 0) text += `\n[含 ${images} 张图片，见上方图片块]`;

    if (!text) {
      const details = obj.details;
      text = prettyJson(details && Object.keys(details).length > 0 ? details : result);
    }
    if (!text && isError) text = "（失败，无输出）";
    return clamp(text, RESULT_MAX);
  }

  return clamp(prettyJson(result), RESULT_MAX);
}

function clamp(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n…（已截断，共 ${text.length} 字符）`;
}
