import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  fetchModels,
  getModelQueueLabel,
  streamWithFailover,
  type ChatMessage,
  type HordeModel,
} from "./horde";

type WaitSeconds = 3 | 5 | 6;

export default function App() {
  const [models, setModels] = useState<HordeModel[]>([]);
  const [selectedModel, setSelectedModel] = useState("auto");
  const [waitSeconds, setWaitSeconds] = useState<WaitSeconds>(5);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [loadingModels, setLoadingModels] = useState(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [routeStatus, setRouteStatus] = useState("");
  const controllerRef = useRef<AbortController | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);

  async function loadModels(signal?: AbortSignal) {
    setLoadingModels(true);
    setError("");
    try {
      const available = await fetchModels(signal);
      setModels(available);
    } catch (loadError) {
      if (signal?.aborted) {
        return;
      }
      setError(loadError instanceof Error ? loadError.message : String(loadError));
    } finally {
      if (!signal?.aborted) {
        setLoadingModels(false);
      }
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    void loadModels(controller.signal);
    return () => controller.abort();
  }, []);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, routeStatus]);

  function stopGenerating() {
    controllerRef.current?.abort();
  }

  async function submitMessage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const content = input.trim();
    if (!content || sending || models.length === 0) {
      return;
    }

    const conversation = [...messages, { role: "user", content } satisfies ChatMessage];
    setMessages([...conversation, { role: "assistant", content: "" }]);
    setInput("");
    setSending(true);
    setError("");
    setRouteStatus("正在连接公共模型…");

    const controller = new AbortController();
    controllerRef.current = controller;
    let assistantText = "";
    try {
      const usedModel = await streamWithFailover({
        models,
        preferredModel: selectedModel,
        messages: conversation,
        waitSeconds,
        signal: controller.signal,
        onAttempt: (model, attempt) => {
          setRouteStatus(
            attempt === 1
              ? `尝试 ${model}`
              : `前一路由等待过久，切换到 ${model}（第 ${attempt} 次尝试）`,
          );
        },
        onText: (text) => {
          assistantText += text;
          setMessages([...conversation, { role: "assistant", content: assistantText }]);
        },
      });
      setRouteStatus(`已由 ${usedModel} 回复`);
    } catch (sendError) {
      if (controller.signal.aborted) {
        setRouteStatus("已停止生成");
      } else {
        const message =
          sendError instanceof Error ? sendError.message : String(sendError);
        setError(message);
        setRouteStatus("请求未完成");
        if (assistantText) {
          setMessages([
            ...conversation,
            { role: "assistant", content: `${assistantText}\n\n（${message}）` },
          ]);
        }
      }
    } finally {
      controllerRef.current = null;
      setSending(false);
    }
  }

  return (
    <main className="app-shell">
      <header className="topbar">
        <a className="brand" href="/" aria-label="云端 AI 助手首页">
          <span className="brand-mark" aria-hidden="true">✦</span>
          <span>云端 AI 助手</span>
        </a>
        <span className="service-badge">
          <span className="status-dot" />
          AI Horde 公共模型
        </span>
      </header>

      <section className="workspace">
        <aside className="settings-panel" aria-label="模型与排队设置">
          <div className="panel-heading">
            <span className="eyebrow">设置</span>
            <h2>模型路由</h2>
          </div>

          <label className="field-label" htmlFor="model-select">首选模型</label>
          <select
            id="model-select"
            value={selectedModel}
            onChange={(event) => setSelectedModel(event.target.value)}
            disabled={loadingModels || models.length === 0 || sending}
          >
            <option value="auto">自动选择最快队列</option>
            {models.map((model) => (
              <option key={model.id} value={model.id}>
                {model.id} · {getModelQueueLabel(model)}
              </option>
            ))}
          </select>

          <label className="field-label" htmlFor="wait-select">排队切换阈值</label>
          <select
            id="wait-select"
            value={waitSeconds}
            onChange={(event) => setWaitSeconds(Number(event.target.value) as WaitSeconds)}
            disabled={sending}
          >
            <option value={3}>3 秒</option>
            <option value={5}>5 秒（默认）</option>
            <option value={6}>6 秒</option>
          </select>
          <p className="field-hint">
            首选模型未能在阈值内开始回复时，会自动尝试当前队列更短的在线模型。
          </p>

          <button
            className="refresh-button"
            type="button"
            onClick={() => void loadModels()}
            disabled={loadingModels || sending}
          >
            <span aria-hidden="true">↻</span>
            {loadingModels ? "正在读取在线模型…" : "刷新模型队列"}
          </button>

          <div className="privacy-note">
            <strong>免费 · 无需个人密钥</strong>
            <p>
              使用 AI Horde 志愿者提供的云端算力。匿名请求优先级较低，实际排队时间取决于在线工作者。
              请勿发送密码或敏感信息。
            </p>
          </div>
        </aside>

        <section className="chat-panel" aria-label="聊天">
          <div className="chat-header">
            <div>
              <span className="eyebrow">对话</span>
              <h1>今天有什么想聊的？</h1>
              <p>由社区云端模型驱动，队列拥挤时自动切换。</p>
            </div>
            <button
              className="clear-button"
              type="button"
              onClick={() => {
                setMessages([]);
                setError("");
                setRouteStatus("");
              }}
              disabled={sending || messages.length === 0}
            >
              清空对话
            </button>
          </div>

          <div className="conversation" aria-live="polite">
            {messages.length === 0 ? (
              <div className="welcome-card">
                <div className="welcome-icon" aria-hidden="true">✧</div>
                <h2>你好，我是你的 AI 助手</h2>
                <p>提问、构思或一起解决问题。回复由真实云端模型生成。</p>
                <div className="suggestions">
                  {["帮我规划一周的学习安排", "解释一下什么是机器学习", "给我一个写作灵感"].map(
                    (suggestion) => (
                      <button
                        type="button"
                        key={suggestion}
                        onClick={() => setInput(suggestion)}
                        disabled={sending || models.length === 0}
                      >
                        {suggestion}
                        <span aria-hidden="true">↗</span>
                      </button>
                    ),
                  )}
                </div>
              </div>
            ) : (
              <div className="message-list">
                {messages.map((message, index) => (
                  <article
                    className={`message ${message.role}`}
                    key={`${message.role}-${index}`}
                  >
                    {message.role === "assistant" && (
                      <div className="avatar assistant-avatar" aria-hidden="true">✦</div>
                    )}
                    <div className="message-content">
                      <span className="message-author">
                        {message.role === "user" ? "你" : "AI 助手"}
                      </span>
                      <p>
                        {message.content ||
                          (sending && index === messages.length - 1 ? (
                            <span className="typing-indicator" aria-label="正在生成">
                              <i /><i /><i />
                            </span>
                          ) : null)}
                      </p>
                    </div>
                    {message.role === "user" && (
                      <div className="avatar user-avatar" aria-hidden="true">你</div>
                    )}
                  </article>
                ))}
              </div>
            )}
            <div ref={bottomRef} />
          </div>

          {(error || routeStatus) && (
            <div className={`status-message ${error ? "error" : ""}`} role="status">
              <span>{error || routeStatus}</span>
              {error && models.length === 0 && (
                <button type="button" onClick={() => void loadModels()}>
                  重试
                </button>
              )}
            </div>
          )}

          <form className="composer" onSubmit={submitMessage}>
            <label className="sr-only" htmlFor="prompt">发送消息</label>
            <textarea
              id="prompt"
              value={input}
              onChange={(event) => setInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }
              }}
              placeholder={
                loadingModels
                  ? "正在连接模型服务…"
                  : models.length === 0
                    ? "模型暂不可用，请稍后重试"
                    : "输入消息…（Enter 发送，Shift + Enter 换行）"
              }
              rows={2}
              disabled={loadingModels || models.length === 0 || sending}
            />
            {sending ? (
              <button
                className="send-button stop-button"
                type="button"
                onClick={stopGenerating}
                aria-label="停止生成"
              >
                <span aria-hidden="true">■</span>
              </button>
            ) : (
              <button
                className="send-button"
                type="submit"
                disabled={!input.trim() || loadingModels || models.length === 0}
                aria-label="发送消息"
              >
                <span aria-hidden="true">↑</span>
              </button>
            )}
          </form>
          <p className="disclaimer">
            AI 回复可能不准确。消息会发送至 AI Horde 社区服务处理。
          </p>
        </section>
      </section>
    </main>
  );
}
