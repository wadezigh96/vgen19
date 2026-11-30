/**
 * Groq provider: the second model provider in the chain, on Groq's
 * free plan.
 *
 * Endpoint (verified 29 Nov 2026): POST
 * https://api.groq.com/openai/v1/chat/completions, OpenAI-compatible,
 * with an `Authorization: Bearer <key>` header; the reply text is
 * `choices[0].message.content`. Source: console.groq.com/docs/models
 * (the OpenAI-compatible models endpoint lives under
 * https://api.groq.com/openai/v1) and console.groq.com/docs/quickstart
 * (the `GROQ_API_KEY` variable), checked 29 Nov 2026.
 *
 * Free-plan guard: Groq's free plan needs no card and never expires;
 * its production chat models are `openai/gpt-oss-120b` (strong,
 * ~500 tokens/sec) and `openai/gpt-oss-20b` (fast, ~1000 tokens/sec),
 * each at 30 requests/min, 1,000 requests/day, 8,000 tokens/min and
 * 200,000 tokens/day. Source: console.groq.com/docs/rate-limits and
 * console.groq.com/docs/models, checked 29 Nov 2026. This provider
 * refuses any other model ID, at construction and per call, so a
 * misconfiguration can never turn into a paid or Enterprise-only call:
 * the Llama models are Enterprise-only, and the Qwen preview model is
 * evaluation-only and may be discontinued at short notice. Add new IDs
 * to the allowlist here when Groq ships new production free models.
 */

import { BaseModelProvider } from "./base.js";
import {
  DEFAULT_MODEL_TIMEOUT_MS,
  defaultFetch,
  type FetchFn,
} from "./http.js";
import type { ChatMessage, CompleteOptions } from "./types.js";
import { ProviderError } from "./types.js";
import { errorMessage } from "../util.js";

const GROQ_CHAT_URL = "https://api.groq.com/openai/v1/chat/completions";

/**
 * Production chat models on Groq's free plan, verified 29 Nov 2026.
 * Nothing else is callable for free: other listed models are
 * Enterprise-only or preview (evaluation-only).
 */
const FREE_GROQ_MODELS: ReadonlySet<string> = new Set([
  "openai/gpt-oss-120b",
  "openai/gpt-oss-20b",
]);

export interface GroqProviderOptions {
  apiKey: string;
  /** Model used when a call does not name one. Must be a free-plan model. */
  defaultModel: string;
  /** Injectable fetch; defaults to the global fetch. Tests stub this. */
  fetchFn?: FetchFn;
  /** Per-call timeout in milliseconds. Defaults to 60 seconds. */
  timeoutMs?: number;
}

/** True when the model ID is a production chat model on Groq's free plan. */
export function isFreeGroqModel(model: string): boolean {
  return FREE_GROQ_MODELS.has(model);
}

function requireFreeModel(model: string): void {
  if (!isFreeGroqModel(model)) {
    throw new Error(
      `Refusing non-free Groq model "${model}": Vgen19 only ever ` +
        `calls Groq's free-plan production models ` +
        `("openai/gpt-oss-120b", "openai/gpt-oss-20b").`,
    );
  }
}

function extractText(data: unknown): string {
  if (typeof data !== "object" || data === null) {
    return "";
  }
  const choices = (data as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    return "";
  }
  const first = choices[0] as { message?: { content?: unknown } };
  const content = first.message?.content;
  return typeof content === "string" ? content : "";
}

export class GroqProvider extends BaseModelProvider {
  readonly name = "groq";

  private readonly apiKey: string;
  private readonly defaultModel: string;
  private readonly fetchFn: FetchFn;
  private readonly timeoutMs: number;

  constructor(options: GroqProviderOptions) {
    super();
    requireFreeModel(options.defaultModel);
    this.apiKey = options.apiKey;
    this.defaultModel = options.defaultModel;
    this.fetchFn = options.fetchFn ?? defaultFetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_MODEL_TIMEOUT_MS;
  }

  override async completeChat(
    messages: ChatMessage[],
    options: CompleteOptions = {},
  ): Promise<string> {
    const model = options.model ?? this.defaultModel;
    requireFreeModel(model);

    const body: Record<string, unknown> = {
      messages: messages.map((message) => ({
        content: message.content,
        role: message.role,
      })),
      model,
    };
    if (options.jsonMode === true) {
      body["response_format"] = { type: "json_object" };
    }
    if (options.temperature !== undefined) {
      body["temperature"] = options.temperature;
    }
    if (options.maxTokens !== undefined) {
      body["max_tokens"] = options.maxTokens;
    }

    let response;
    try {
      response = await this.fetchFn(GROQ_CHAT_URL, {
        body: JSON.stringify(body),
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
        },
        method: "POST",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new ProviderError(`Groq request failed: ${errorMessage(error)}`);
    }

    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new ProviderError(
        `Groq request failed with status ${response.status}` +
          (detail === "" ? "." : `: ${detail.slice(0, 300)}`),
      );
    }

    let data: unknown;
    try {
      data = await response.json();
    } catch (error) {
      throw new ProviderError(
        `Groq returned invalid JSON: ${errorMessage(error)}`,
      );
    }
    const text = extractText(data);
    if (text === "") {
      throw new ProviderError("Groq returned no text in its reply.");
    }
    return text;
  }
}
