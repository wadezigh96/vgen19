/**
 * The routed model client: the one seam later tickets use to talk to a
 * model. It routes each call by task kind (cheap work to a fast model,
 * expensive work to a stronger model), tries the providers in order
 * and the next one once on failure, and enforces a per-cycle call
 * budget. Fail-closed throughout: no retries past a failure, no calls
 * past the budget, no paid tier anywhere.
 *
 * One client instance owns one mining cycle's budget. The count resets
 * only when a new client is created for the next cycle.
 */

import { requireKey, type Vgen19Config } from "../config.js";
import { DEFAULT_MODEL_CALL_BUDGET } from "../policy/limits.js";
import { errorMessage } from "../util.js";
import { GeminiProvider } from "./gemini.js";
import { GroqProvider } from "./groq.js";
import type { FetchFn } from "./http.js";
import { OpenRouterProvider } from "./openrouter.js";
import type {
  ChatMessage,
  CompleteOptions,
  JsonSchema,
  ModelProvider,
  ModelTier,
  TaskKind,
} from "./types.js";
import { BudgetExhaustedError, ProviderError } from "./types.js";

export { DEFAULT_MODEL_CALL_BUDGET } from "../policy/limits.js";

/** Fast and strong model IDs for one provider. */
export interface ProviderModels {
  fast: string;
  strong: string;
}

export interface RoutedModelClientOptions {
  /** Default provider (Gemini). Tried first for every call. */
  primary: ModelProvider;
  /** Fallback provider (OpenRouter). Tried once when the default fails. */
  fallback?: ModelProvider;
  /**
   * Extra providers, tried in order after the fallback fails
   * (Groq today). Each entry needs a matching models entry.
   */
  extraFallbacks?: ModelProvider[];
  /** Model IDs per provider and tier. */
  models: {
    primary: ProviderModels;
    fallback?: ProviderModels;
    extraFallbacks?: ProviderModels[];
  };
  /** Per-cycle call budget. Defaults to `DEFAULT_MODEL_CALL_BUDGET`. */
  budget?: number;
}

/**
 * Route a task kind to a model tier: triage and extraction are cheap
 * work for the fast model; drafting and judging need the stronger
 * model (spec story 28).
 */
export function route(taskKind: TaskKind): ModelTier {
  switch (taskKind) {
    case "triage":
    case "extraction":
      return "fast";
    case "drafting":
    case "judging":
      return "strong";
  }
}

export class RoutedModelClient {
  readonly budget: number;

  private readonly primary: ModelProvider;
  private readonly fallback: ModelProvider | undefined;
  private readonly extraFallbacks: ModelProvider[];
  private readonly models: RoutedModelClientOptions["models"];
  private used = 0;

  constructor(options: RoutedModelClientOptions) {
    const extraFallbacks = options.extraFallbacks ?? [];
    const extraModels = options.models.extraFallbacks ?? [];
    if (extraFallbacks.length !== extraModels.length) {
      throw new Error(
        `Mismatched extra fallback providers and models: ` +
          `${extraFallbacks.length} providers but ${extraModels.length} ` +
          `model sets. Each extra fallback needs its own model set.`,
      );
    }
    this.primary = options.primary;
    this.fallback = options.fallback;
    this.extraFallbacks = extraFallbacks;
    this.models = options.models;
    this.budget = options.budget ?? DEFAULT_MODEL_CALL_BUDGET;
  }

  /** Model calls made so far in this cycle (primary and fallback attempts). */
  get callsUsed(): number {
    return this.used;
  }

  /** Model calls left in this cycle's budget. */
  get callsRemaining(): number {
    return Math.max(0, this.budget - this.used);
  }

  /** Chat completion for a task kind, routed and budgeted. */
  async completeChat(
    taskKind: TaskKind,
    messages: ChatMessage[],
    options: CompleteOptions = {},
  ): Promise<string> {
    const tier = route(taskKind);
    return this.attempt(tier, (provider, model) =>
      provider.completeChat(messages, { ...options, model }),
    );
  }

  /** Structured JSON output for a task kind, routed and budgeted. */
  async completeJson<T>(
    taskKind: TaskKind,
    messages: ChatMessage[],
    schema: JsonSchema,
    options: CompleteOptions = {},
  ): Promise<T> {
    const tier = route(taskKind);
    return this.attempt(tier, (provider, model) =>
      provider.completeJson<T>(messages, schema, { ...options, model }),
    );
  }

  /**
   * One logical call: try each provider in order, once, until one
   * succeeds. An attempt spends one budget unit only once the provider
   * call has actually started (the provider returned a promise): a
   * synchronous throw, such as a provider refusing its model before
   * any network call, costs nothing. When every provider fails, the
   * error names every failure; there are no further retries. When the
   * budget runs out mid-chain, the `BudgetExhaustedError` carries the
   * first failure as its cause instead of masking it.
   */
  private async attempt<T>(
    tier: ModelTier,
    run: (provider: ModelProvider, model: string) => Promise<T>,
  ): Promise<T> {
    const entries: Array<{ models: ProviderModels; provider: ModelProvider }> =
      [{ models: this.models.primary, provider: this.primary }];
    if (this.fallback !== undefined && this.models.fallback !== undefined) {
      entries.push({
        models: this.models.fallback,
        provider: this.fallback,
      });
    }
    const extraModels = this.models.extraFallbacks ?? [];
    this.extraFallbacks.forEach((provider, index) => {
      const models = extraModels[index];
      if (models !== undefined) {
        entries.push({ models, provider });
      }
    });

    const failures: Array<{ error: unknown; name: string }> = [];
    for (const entry of entries) {
      try {
        return await this.tryOnce(() =>
          run(entry.provider, entry.models[tier]),
        );
      } catch (error) {
        if (error instanceof BudgetExhaustedError) {
          if (failures.length > 0) {
            error.cause = failures[0]?.error;
          }
          throw error;
        }
        failures.push({ error, name: entry.provider.name });
      }
    }
    const first = failures[0];
    if (first === undefined) {
      throw new Error("No model provider was attempted.");
    }
    if (failures.length === 1) {
      throw first.error;
    }
    throw new ProviderError(
      `All model providers failed (${failures
        .map(
          (failure) => `${failure.name}: ${errorMessage(failure.error)}`,
        )
        .join("; ")}).`,
    );
  }

  /**
   * One attempt against the budget. The budget is checked before the
   * call and spent only once the provider call has actually started:
   * a synchronous throw means no call was attempted and costs
   * nothing, while an asynchronous failure still spent its unit.
   */
  private async tryOnce<T>(run: () => Promise<T>): Promise<T> {
    if (this.used >= this.budget) {
      throw new BudgetExhaustedError(this.used, this.budget);
    }
    // A synchronous throw means no call was attempted: it propagates
    // here, before the budget is spent.
    const promise = run();
    this.used += 1;
    return promise;
  }
}

/**
 * The second reviewer for Gate 3: a Groq-primary client that re-reviews
 * a draft the first reviewer passed, or `undefined` when Gate 3 must
 * skip, with the reason why.
 */
export interface SecondReviewClient {
  /** Groq-primary client, or undefined when Gate 3 skips. */
  client: RoutedModelClient | undefined;
  /** Why Gate 3 skips, when `client` is undefined. */
  skipReason: string | undefined;
}

/**
 * Build the Gate-3 second reviewer from loaded config: a client
 * whose ONLY provider is Groq (no fallback), so the second opinion
 * is genuinely a different provider's. Gate 3 skips — never errors —
 * when the Groq key is absent (the draft proceeds on Gates 1+2) or
 * when Groq is already the primary provider (Gemini and OpenRouter
 * keys both absent), because then there is no different provider to
 * review with. A missing Groq key is the normal no-key setup, not a
 * misconfiguration.
 */
export function createSecondReviewClient(
  config: Vgen19Config,
  options: CreateRoutedClientOptions = {},
): SecondReviewClient {
  if (config.groqApiKey === undefined) {
    return {
      client: undefined,
      skipReason:
        "No key for Groq (GROQ_API_KEY) is set; Gate 3 is skipped and " +
        "the draft proceeds on Gates 1+2.",
    };
  }
  if (
    config.geminiApiKey === undefined &&
    config.openrouterApiKey === undefined
  ) {
    return {
      client: undefined,
      skipReason:
        "Groq is the primary provider; there is no different provider " +
        "to review with, so Gate 3 is skipped.",
    };
  }
  return {
    client: new RoutedModelClient({
      budget: config.modelCallBudget,
      models: {
        primary: {
          fast: config.groqFastModel,
          strong: config.groqStrongModel,
        },
      },
      primary: new GroqProvider({
        apiKey: requireKey(config.groqApiKey, "GROQ_API_KEY"),
        defaultModel: config.groqFastModel,
        fetchFn: options.fetchFn,
      }),
    }),
    skipReason: undefined,
  };
}

export interface CreateRoutedClientOptions {
  /** Injectable fetch for both providers; defaults to the global fetch. */
  fetchFn?: FetchFn;
  /**
   * Injected providers, for tests. When a provider is injected, its key
   * is not required. Omit a fallback here and set no OpenRouter key to
   * build a primary-only client.
   */
  providers?: {
    primary?: ModelProvider;
    fallback?: ModelProvider;
  };
}

/**
 * Build a routed client from loaded config. The providers form one
 * ordered chain — Gemini first, then OpenRouter, then Groq — and a
 * provider joins the chain only when its key is set, so a missing key
 * skips that provider instead of breaking the run: a Gemini-only
 * setup runs with no fallback, a Groq-only setup runs with Groq as
 * primary, and an OpenRouter-only setup runs with OpenRouter as
 * primary. Fails closed naming all three variables only when no key
 * is set. Every provider in the chain is a free tier (see ADR-0002).
 */
export function createRoutedClient(
  config: Vgen19Config,
  options: CreateRoutedClientOptions = {},
): RoutedModelClient {
  const injectedPrimary = options.providers?.primary;
  const injectedFallback = options.providers?.fallback;

  const chain: Array<{ models: ProviderModels; provider: ModelProvider }> =
    [];
  if (injectedPrimary !== undefined) {
    // Test seam: an injected primary keeps its old shape (Gemini
    // models for the primary, OpenRouter models for the fallback),
    // and a live OpenRouter fallback still joins when its key is set.
    chain.push({
      models: {
        fast: config.geminiFastModel,
        strong: config.geminiStrongModel,
      },
      provider: injectedPrimary,
    });
    if (injectedFallback !== undefined) {
      chain.push({
        models: {
          fast: config.openrouterFastModel,
          strong: config.openrouterStrongModel,
        },
        provider: injectedFallback,
      });
    } else if (config.openrouterApiKey !== undefined) {
      chain.push({
        models: {
          fast: config.openrouterFastModel,
          strong: config.openrouterStrongModel,
        },
        provider: new OpenRouterProvider({
          apiKey: config.openrouterApiKey,
          defaultModel: config.openrouterFastModel,
          fetchFn: options.fetchFn,
        }),
      });
    }
  } else {
    if (config.geminiApiKey !== undefined) {
      chain.push({
        models: {
          fast: config.geminiFastModel,
          strong: config.geminiStrongModel,
        },
        provider: new GeminiProvider({
          apiKey: requireKey(config.geminiApiKey, "GEMINI_API_KEY"),
          defaultModel: config.geminiFastModel,
          fetchFn: options.fetchFn,
        }),
      });
    }
    if (config.openrouterApiKey !== undefined) {
      chain.push({
        models: {
          fast: config.openrouterFastModel,
          strong: config.openrouterStrongModel,
        },
        provider: new OpenRouterProvider({
          apiKey: requireKey(config.openrouterApiKey, "OPENROUTER_API_KEY"),
          defaultModel: config.openrouterFastModel,
          fetchFn: options.fetchFn,
        }),
      });
    }
    if (config.groqApiKey !== undefined) {
      chain.push({
        models: {
          fast: config.groqFastModel,
          strong: config.groqStrongModel,
        },
        provider: new GroqProvider({
          apiKey: requireKey(config.groqApiKey, "GROQ_API_KEY"),
          defaultModel: config.groqFastModel,
          fetchFn: options.fetchFn,
        }),
      });
    }
  }
  if (chain.length === 0) {
    throw new Error(
      "Missing required environment variable: GEMINI_API_KEY, " +
        "GROQ_API_KEY, or OPENROUTER_API_KEY. Set at least one before " +
        "running this command (see .env.example).",
    );
  }

  const [primaryEntry, fallbackEntry, ...extraEntries] = chain;
  if (primaryEntry === undefined) {
    // Unreachable: the empty chain throws above. The guard is for the
    // type checker.
    throw new Error("No model provider was configured.");
  }
  return new RoutedModelClient({
    budget: config.modelCallBudget,
    extraFallbacks: extraEntries.map((entry) => entry.provider),
    fallback: fallbackEntry?.provider,
    models: {
      extraFallbacks: extraEntries.map((entry) => entry.models),
      fallback: fallbackEntry?.models,
      primary: primaryEntry.models,
    },
    primary: primaryEntry.provider,
  });
}
