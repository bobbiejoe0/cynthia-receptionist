export interface ToolCall {
  id: string;
  name: string;
  arguments: string; // JSON string
}

export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[] }
  | { role: "tool"; tool_call_id: string; content: string };

export interface ToolSpec {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface LlmRequest {
  messages: ChatMessage[];
  tools?: ToolSpec[];
  signal?: AbortSignal;
  /** Called with text deltas as they stream in (for low-latency speech). */
  onText?: (delta: string) => void;
  maxTokens?: number;
  temperature?: number;
}

export interface LlmResponse {
  text: string;
  toolCalls: ToolCall[];
}

export interface LlmClient {
  complete(req: LlmRequest): Promise<LlmResponse>;
}

/**
 * Client for any OpenAI-compatible /chat/completions endpoint
 * (Groq by default; also OpenAI, Together, OpenRouter, a local vLLM / Ollama, ...).
 */
/** Pause before retrying when every model is rate limited. */
export const LLM_RETRY_WAIT_MS = 2500;

export class OpenAICompatibleLlm implements LlmClient {
  constructor(
    private readonly opts: { baseUrl: string; apiKey: string; model: string; stream: boolean; fallbackModels?: string[] },
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async complete(req: LlmRequest): Promise<LlmResponse> {
    // No key configured: fail fast (no network round trip); the call falls back to the polite callback path.
    if (!this.opts.apiKey) throw new Error("LLM_API_KEY is not set");
    // Rate limits (429) or provider errors (5xx) before any text: try the next model, so a busy free tier
    // does not drop the call mid-conversation.
    const models = [this.opts.model, ...(this.opts.fallbackModels ?? [])];
    let lastErr: Error | undefined;
    // If every model is busy, wait a moment and go round once more (per-minute limits free up quickly).
    for (let round = 0; round < 2; round++) {
      if (round > 0) await new Promise((r) => setTimeout(r, LLM_RETRY_WAIT_MS));
      for (const model of models) {
        try {
          return await this.completeWith(model, req);
        } catch (err) {
          lastErr = err as Error;
          if (!/LLM HTTP (429|5\d\d)/.test(lastErr.message)) throw lastErr;
          console.warn(`[llm] ${model} unavailable (${lastErr.message.slice(0, 40)}), trying next model`);
        }
      }
    }
    throw lastErr ?? new Error("no LLM model available");
  }

  private async completeWith(model: string, req: LlmRequest): Promise<LlmResponse> {
    const body: Record<string, unknown> = {
      model,
      messages: req.messages,
      temperature: req.temperature ?? 0.3,
      max_tokens: req.maxTokens ?? 300,
      stream: this.opts.stream,
    };
    if (req.tools?.length) {
      body.tools = req.tools;
      body.tool_choice = "auto";
    }
    const res = await this.fetchImpl(`${this.opts.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.opts.apiKey}` },
      body: JSON.stringify(body),
      signal: req.signal,
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`LLM HTTP ${res.status}: ${detail.slice(0, 300)}`);
    }
    if (!this.opts.stream || !res.body) {
      const json = (await res.json()) as any;
      const msg = json.choices?.[0]?.message ?? {};
      if (msg.content) req.onText?.(msg.content);
      return {
        text: msg.content ?? "",
        toolCalls: (msg.tool_calls ?? []).map((t: any) => ({ id: t.id, name: t.function.name, arguments: t.function.arguments ?? "{}" })),
      };
    }
    return parseSseStream(res.body, req.onText);
  }
}

/** Parse an OpenAI-style SSE stream, accumulating text and tool-call fragments. */
export async function parseSseStream(body: ReadableStream<Uint8Array>, onText?: (d: string) => void): Promise<LlmResponse> {
  const decoder = new TextDecoder();
  const reader = body.getReader();
  let buffer = "";
  let text = "";
  const calls = new Map<number, ToolCall>();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") continue;
      let chunk: any;
      try {
        chunk = JSON.parse(data);
      } catch {
        continue;
      }
      const delta = chunk.choices?.[0]?.delta ?? {};
      if (typeof delta.content === "string" && delta.content) {
        text += delta.content;
        onText?.(delta.content);
      }
      for (const tc of delta.tool_calls ?? []) {
        const idx = tc.index ?? 0;
        const cur = calls.get(idx) ?? { id: "", name: "", arguments: "" };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.name += tc.function.name;
        if (tc.function?.arguments) cur.arguments += tc.function.arguments;
        calls.set(idx, cur);
      }
    }
  }
  const toolCalls = [...calls.values()].map((c, i) => ({ ...c, id: c.id || `call_${i}`, arguments: c.arguments || "{}" }));
  return { text, toolCalls };
}
