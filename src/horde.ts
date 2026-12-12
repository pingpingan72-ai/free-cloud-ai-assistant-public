const HORDE_URL = "https://oai.aihorde.net/v1";

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

export interface HordeModel {
  id: string;
  x_horde?: {
    queued?: number;
    workers?: number;
  };
}

interface ModelListResponse {
  data?: HordeModel[];
}

interface CompletionChunk {
  choices?: Array<{
    delta?: {
      content?: string | Array<{ text?: string; type?: string }>;
    };
  }>;
  error?: {
    message?: string;
  };
}

export class QueueTimeoutError extends Error {
  constructor(model: string, seconds: number) {
    super(`${model} 在 ${seconds} 秒内没有开始回复`);
    this.name = "QueueTimeoutError";
  }
}

function queueScore(model: HordeModel): number {
  const workers = Math.max(model.x_horde?.workers ?? 0, 1);
  return (model.x_horde?.queued ?? Number.POSITIVE_INFINITY) / workers;
}

export async function fetchModels(signal?: AbortSignal): Promise<HordeModel[]> {
  let response: Response;
  try {
    response = await fetch(`${HORDE_URL}/models`, { signal });
  } catch (error) {
    if (signal?.aborted) {
      throw error;
    }
    throw new Error("无法连接 AI Horde 公共服务，请检查网络后重试。");
  }
  if (!response.ok) {
    throw new Error(`读取在线模型失败（HTTP ${response.status}）`);
  }

  const result = (await response.json()) as ModelListResponse;
  const models = (result.data ?? []).filter(
    (model): model is HordeModel =>
      typeof model.id === "string" && model.id.length > 0,
  );
  if (models.length === 0) {
    throw new Error("AI Horde 当前没有可用的聊天模型，请稍后重试。");
  }

  return models.sort(
    (a, b) =>
      queueScore(a) - queueScore(b) ||
      (b.x_horde?.workers ?? 0) - (a.x_horde?.workers ?? 0) ||
      a.id.localeCompare(b.id),
  );
}

export function getModelQueueLabel(model: HordeModel): string {
  const queued = model.x_horde?.queued;
  const workers = model.x_horde?.workers;
  if (queued === undefined || workers === undefined) {
    return "队列信息未知";
  }
  return `${queued.toFixed(1)} 队列 / ${workers} 个在线工作者`;
}

function getErrorMessage(body: string, status: number): string {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string }; message?: string };
    return parsed.error?.message ?? parsed.message ?? `HTTP ${status}`;
  } catch {
    return body.slice(0, 240) || `HTTP ${status}`;
  }
}

function getDeltaText(chunk: CompletionChunk): string {
  const content = chunk.choices?.[0]?.delta?.content;
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .filter((part) => part.type === "text" || part.type === undefined)
      .map((part) => part.text ?? "")
      .join("");
  }
  return "";
}

async function streamModelReply(
  model: string,
  messages: ChatMessage[],
  waitSeconds: number,
  signal: AbortSignal,
  onText: (text: string) => void,
): Promise<void> {
  const controller = new AbortController();
  let queueTimedOut = false;
  const abortFromCaller = () => controller.abort(signal.reason);
  signal.addEventListener("abort", abortFromCaller, { once: true });

  const timeoutId = window.setTimeout(() => {
    queueTimedOut = true;
    controller.abort();
  }, waitSeconds * 1000);

  try {
    const response = await fetch(`${HORDE_URL}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        messages,
        stream: true,
        max_tokens: 1024,
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`模型 ${model} 不可用：${getErrorMessage(body, response.status)}`);
    }
    if (!response.body) {
      throw new Error(`模型 ${model} 没有返回可读取的响应流`);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let receivedText = false;

    const processLine = (line: string) => {
      if (!line.startsWith("data:")) {
        return;
      }
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") {
        return;
      }

      let chunk: CompletionChunk;
      try {
        chunk = JSON.parse(data) as CompletionChunk;
      } catch {
        return;
      }

      if (chunk.error?.message) {
        throw new Error(`模型 ${model} 返回错误：${chunk.error.message}`);
      }
      const text = getDeltaText(chunk);
      if (text) {
        if (!receivedText) {
          receivedText = true;
          window.clearTimeout(timeoutId);
        }
        onText(text);
      }
    };

    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      lines.forEach(processLine);
      if (done) {
        if (buffer) {
          processLine(buffer);
        }
        break;
      }
    }
    if (!receivedText) {
      throw new Error(`模型 ${model} 结束了响应，但没有生成文本`);
    }
  } catch (error) {
    if (queueTimedOut) {
      throw new QueueTimeoutError(model, waitSeconds);
    }
    if (signal.aborted) {
      throw new DOMException("已停止生成", "AbortError");
    }
    if (error instanceof TypeError) {
      throw new Error("无法连接 AI Horde 公共服务，请检查网络后重试。");
    }
    throw error;
  } finally {
    window.clearTimeout(timeoutId);
    signal.removeEventListener("abort", abortFromCaller);
  }
}

export async function streamWithFailover(options: {
  models: HordeModel[];
  preferredModel: string;
  messages: ChatMessage[];
  waitSeconds: number;
  signal: AbortSignal;
  onAttempt: (model: string, attempt: number) => void;
  onText: (text: string) => void;
}): Promise<string> {
  const { models, preferredModel, messages, waitSeconds, signal, onAttempt, onText } =
    options;
  const ranked = [...models].sort(
    (a, b) =>
      queueScore(a) - queueScore(b) ||
      (b.x_horde?.workers ?? 0) - (a.x_horde?.workers ?? 0),
  );
  const preferred = ranked.find((model) => model.id === preferredModel);
  const candidates = [
    ...(preferred ? [preferred] : []),
    ...ranked.filter((model) => model.id !== preferredModel).slice(0, 4),
  ].slice(0, 5);
  if (candidates.length === 0) {
    throw new Error("没有可尝试的在线模型。请刷新模型列表后重试。");
  }

  const failures: string[] = [];
  for (const [index, model] of candidates.entries()) {
    if (signal.aborted) {
      throw new DOMException("已停止生成", "AbortError");
    }
    onAttempt(model.id, index + 1);
    let modelText = "";
    try {
      await streamModelReply(
        model.id,
        messages,
        waitSeconds,
        signal,
        (text) => {
          modelText += text;
          onText(text);
        },
      );
      return model.id;
    } catch (error) {
      if (signal.aborted || (error instanceof DOMException && error.name === "AbortError")) {
        throw error;
      }
      if (modelText) {
        throw new Error(
          `模型 ${model.id} 已开始回复，但连接中断；为避免重复回答，没有自动重试。`,
        );
      }
      failures.push(error instanceof Error ? error.message : String(error));
    }
  }

  throw new Error(`所有在线模型都未能完成请求：${failures.join("；")}`);
}
