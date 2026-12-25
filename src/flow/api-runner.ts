import { fetchCatalogueMap } from "../catalogue.js";
import { scrubFlowOutput, type ModelPricing, type StageCostRecord } from "./spec.js";
import type { RepoToolset } from "./repo-tools.js";

export interface CatalogueModelInfo {
  id: string;
  supportsTools: boolean;
  supportsReasoningEffort?: boolean;
  retiringOn: string | null;
  pricing: ModelPricing | null;
}

export class BudgetExceededError extends Error {
  readonly spentUsd: number;
  readonly maxUsd: number;
  readonly cost: StageCostRecord;

  constructor(spentUsd: number, maxUsd: number, cost: StageCostRecord) {
    super(
      `Spend cap reached: estimated API spend $${spentUsd.toFixed(4)} reached --max-usd $${maxUsd.toFixed(2)}.`,
    );
    this.name = "BudgetExceededError";
    this.spentUsd = spentUsd;
    this.maxUsd = maxUsd;
    this.cost = cost;
  }
}

export async function fetchCatalogueModels(
  apiOrigin: string,
  timeoutMs = 15_000,
  signal?: AbortSignal,
): Promise<Map<string, CatalogueModelInfo>> {
  const parsed = await fetchCatalogueMap(apiOrigin, timeoutMs, signal);
  const map = new Map<string, CatalogueModelInfo>();
  for (const [id, m] of parsed) {
    map.set(id, {
      id: m.id,
      supportsTools: m.supportsTools,
      supportsReasoningEffort: m.supportsReasoningEffort,
      retiringOn: m.retiringOn,
      pricing: m.pricing,
    });
  }
  return map;
}

export function extractJsonObject(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) throw new Error("Empty response when JSON object was expected.");
  try {
    return JSON.parse(trimmed);
  } catch {
    // Fall through to fence / brace extraction
  }
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenceMatch && fenceMatch[1]) {
    try {
      return JSON.parse(fenceMatch[1].trim());
    } catch {
      // Fall through to balanced brace scan
    }
  }
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
  }
  throw new Error("No valid JSON object found in model response.");
}

interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  reasoning?: unknown;
  reasoning_content?: unknown;
  reasoning_details?: unknown;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
}

export interface RunApiAgentOptions<T = unknown> {
  stage: string;
  round: number;
  apiOrigin: string;
  apiKey: string;
  model: string;
  effort?: string;
  pricing?: ModelPricing | null;
  systemPrompt: string;
  userPrompt: string;
  toolset: RepoToolset;
  maxTurns?: number;
  timeoutMs?: number;
  deadlineMs?: number;
  signal?: AbortSignal;
  budget?: { maxUsd: number; spentUsd: number };
  expectJson?: boolean;
  validateJson?: (parsed: unknown) => T;
  onProgress?: (msg: string) => void;
}

export interface RunApiAgentResult<T = unknown> {
  text: string;
  parsedJson?: T;
  toolCallsCount: number;
  turnsUsed?: number;
  pricingKnown?: boolean;
  cost: StageCostRecord;
}

/**
 * Whether explicit Anthropic `cache_control: { type: "ephemeral" }` breakpoints should be sent on
 * `/api/v1/chat/completions`. Non-Claude models either cache implicitly or reject `cache_control`.
 */
export function supportsExplicitPromptCaching(model: string): boolean {
  return model.trim().toLowerCase().startsWith("anthropic/claude-");
}

/**
 * Returns a serialized copy of `messages` with at most 3 Anthropic `cache_control` breakpoints:
 * 1. The initial non-empty `user` message (static `tools + system + initial prompt` prefix).
 * 2. The previous turn's tail `user`/`tool` message (explicit cache-read anchor).
 * 3. The current tail non-empty `user`/`tool` message (cache-write frontier for the next turn).
 *
 * The input array is never mutated. Total breakpoints never exceed 3 (Anthropic allows 4).
 */
export function withClaudeCacheBreakpoints(
  messages: readonly ChatMessage[],
  prevBreakpointIdx: number | null,
): { messages: unknown[]; tailBreakpointIdx: number | null } {
  const isMarkable = (idx: number): boolean => {
    const m = messages[idx];
    return (
      m !== undefined &&
      (m.role === "user" || m.role === "tool") &&
      typeof m.content === "string" &&
      m.content.length > 0
    );
  };

  let initialUserIdx: number | null = null;
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]?.role === "user" && isMarkable(i)) {
      initialUserIdx = i;
      break;
    }
  }

  let tailBreakpointIdx: number | null = null;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isMarkable(i)) {
      tailBreakpointIdx = i;
      break;
    }
  }

  const indices = new Set<number>();
  if (initialUserIdx !== null) indices.add(initialUserIdx);
  if (prevBreakpointIdx !== null && isMarkable(prevBreakpointIdx)) indices.add(prevBreakpointIdx);
  if (tailBreakpointIdx !== null) indices.add(tailBreakpointIdx);

  const out = messages.map((m, idx) => {
    if (!indices.has(idx) || typeof m.content !== "string") return m;
    return {
      ...m,
      content: [
        {
          type: "text",
          text: m.content,
          cache_control: { type: "ephemeral" },
        },
      ],
    };
  });

  return { messages: out, tailBreakpointIdx };
}

/**
 * Estimate one call's USD cost. `prompt_tokens` is the full input partition
 * (`uncached + cached_tokens + cache_write_tokens`), so cache reads are priced at the catalogue
 * cache-read rate, cache writes at the catalogue cache-write rate, and the remainder at the full
 * prompt rate. When either cache rate is absent, those tokens fall back to the full prompt rate.
 */
export function estimateCallUsd(
  pricing: ModelPricing | null | undefined,
  promptTokens: number,
  completionTokens: number,
  cachedTokens = 0,
  cacheWriteTokens = 0,
): number {
  if (!pricing) return 0;
  const safeNum = (v: number) => (Number.isFinite(v) && v > 0 ? v : 0);
  const totalPrompt = safeNum(promptTokens);
  const completion = safeNum(completionTokens);
  const cached = Math.min(safeNum(cachedTokens), totalPrompt);
  const cacheWrite = Math.min(safeNum(cacheWriteTokens), totalPrompt - cached);
  const uncached = totalPrompt - cached - cacheWrite;
  return (
    uncached * pricing.promptPerToken +
    cached * (pricing.cachedPromptPerToken ?? pricing.promptPerToken) +
    cacheWrite * (pricing.cacheWritePerToken ?? pricing.promptPerToken) +
    completion * pricing.completionPerToken
  );
}

export async function runApiAgent<T = unknown>(
  opts: RunApiAgentOptions<T>,
): Promise<RunApiAgentResult<T>> {
  const startedAt = Date.now();
  const maxTurns = Math.max(1, opts.maxTurns ?? 16);
  const timeoutMs = opts.timeoutMs ?? 180_000;
  const url = `${opts.apiOrigin}/api/v1/chat/completions`;

  const cost: StageCostRecord = {
    stage: opts.stage,
    round: opts.round,
    backend: "api",
    model: opts.model,
    promptTokens: 0,
    completionTokens: 0,
    cachedTokens: 0,
    cacheWriteTokens: 0,
    estimatedUsd: 0,
    generationIds: [],
    elapsedMs: 0,
  };

  const checkBudget = () => {
    if (!opts.budget || opts.budget.maxUsd <= 0) return;
    const total = opts.budget.spentUsd + cost.estimatedUsd;
    if (total >= opts.budget.maxUsd) {
      cost.elapsedMs = Date.now() - startedAt;
      throw new BudgetExceededError(total, opts.budget.maxUsd, cost);
    }
  };

  const messages: ChatMessage[] = [
    { role: "system", content: opts.systemPrompt },
    { role: "user", content: opts.userPrompt },
  ];

  let toolCallsCount = 0;
  let turnsUsed = 0;
  let finalText = "";
  let prevCacheBreakpointIdx: number | null = null;
  const useExplicitCaching = supportsExplicitPromptCaching(opts.model);
  const registeredToolNames = new Set(opts.toolset.definitions.map((d) => d.function.name));

  const buildTurnSignal = (): AbortSignal => {
    if (opts.signal?.aborted) {
      throw new Error("Request cancelled.");
    }
    const remainingMs = opts.deadlineMs !== undefined ? opts.deadlineMs - Date.now() : timeoutMs;
    if (remainingMs <= 0) {
      throw new Error(`Request deadline exceeded (${Math.round(timeoutMs / 1000)}s).`);
    }
    const timeoutSignal = AbortSignal.timeout(Math.min(timeoutMs, remainingMs));
    return opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;
  };

  const callOnce = async (allowTools: boolean): Promise<{
    content: string;
    toolCalls: NonNullable<ChatMessage["tool_calls"]>;
    reasoning?: unknown;
    reasoning_content?: unknown;
    reasoning_details?: unknown;
  }> => {
    checkBudget();
    if (turnsUsed >= maxTurns) {
      throw new Error(`API turn limit (${maxTurns}) reached.`);
    }
    const turnSignal = buildTurnSignal();
    turnsUsed++;
    // Skip cache_control on allowTools=false turns (final forced turn / JSON repair): tools are
    // omitted (breaking the tools-prefixed cache) and no turn follows to reuse a cache write.
    const cacheView =
      useExplicitCaching && allowTools
        ? withClaudeCacheBreakpoints(messages, prevCacheBreakpointIdx)
        : null;
    const payload: Record<string, unknown> = {
      model: opts.model,
      messages: cacheView ? cacheView.messages : messages,
      stream: false,
    };
    if (allowTools && opts.toolset.definitions.length > 0) {
      payload.tools = opts.toolset.definitions;
      payload.tool_choice = "auto";
    }
    if (opts.effort) {
      payload.reasoning_effort = opts.effort;
    }

    const res = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${opts.apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: turnSignal,
    });

    const genId = res.headers.get("x-generation-id");
    if (genId) cost.generationIds.push(genId);

    const rawText = await res.text();
    if (!res.ok) {
      const preview = scrubFlowOutput(rawText.slice(0, 400), [opts.apiKey]);
      throw new Error(
        `AI Hub API call (${opts.model}, stage=${opts.stage}) failed with HTTP ${res.status}: ${preview}`,
      );
    }

    let body: Record<string, unknown>;
    try {
      body = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
      throw new Error(`AI Hub API call (${opts.model}) returned non-JSON response.`);
    }

    const usage = body.usage as Record<string, unknown> | undefined;
    if (usage && typeof usage === "object") {
      const readCount = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
      const pt = readCount(usage.prompt_tokens);
      const ct = readCount(usage.completion_tokens);
      const details = usage.prompt_tokens_details as Record<string, unknown> | undefined;
      const cached = readCount(details?.cached_tokens);
      const cacheWrite = readCount(details?.cache_write_tokens);
      cost.promptTokens += pt;
      cost.completionTokens += ct;
      cost.cachedTokens += cached;
      cost.cacheWriteTokens = (cost.cacheWriteTokens ?? 0) + cacheWrite;
      cost.estimatedUsd += estimateCallUsd(opts.pricing, pt, ct, cached, cacheWrite);
    }

    if (cacheView && cacheView.tailBreakpointIdx !== null) {
      prevCacheBreakpointIdx = cacheView.tailBreakpointIdx;
    }

    const choices = Array.isArray(body.choices) ? body.choices : [];
    const first = choices[0] as { message?: ChatMessage } | undefined;
    const msg = first?.message;
    if (!msg) {
      throw new Error(`AI Hub API call (${opts.model}) returned no choices[0].message.`);
    }
    const content = typeof msg.content === "string" ? msg.content : "";
    const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    return {
      content,
      toolCalls,
      ...(msg.reasoning !== undefined ? { reasoning: msg.reasoning } : {}),
      ...(msg.reasoning_content !== undefined ? { reasoning_content: msg.reasoning_content } : {}),
      ...(msg.reasoning_details !== undefined ? { reasoning_details: msg.reasoning_details } : {}),
    };
  };

  const elapsedLabel = () => {
    const secs = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
    const mins = Math.floor(secs / 60);
    return mins > 0 ? `${mins}m${String(secs % 60).padStart(2, "0")}s` : `${secs}s`;
  };

  while (turnsUsed < maxTurns) {
    const turn = turnsUsed + 1;
    const isFinalTurn = turn === maxTurns;
    if (isFinalTurn && toolCallsCount > 0) {
      messages.push({
        role: "user",
        content:
          "Tool turn limit reached. Produce your final response now using the evidence already gathered (do not request more tools).",
      });
    }
    opts.onProgress?.(`turn ${turn}/${maxTurns} (${elapsedLabel()})`);
    const { content, toolCalls, reasoning, reasoning_content, reasoning_details } = await callOnce(!isFinalTurn);
    if (toolCalls.length === 0) {
      finalText = content;
      break;
    }

    messages.push({
      role: "assistant",
      content: content || null,
      ...(reasoning !== undefined ? { reasoning } : {}),
      ...(reasoning_content !== undefined ? { reasoning_content } : {}),
      ...(reasoning_details !== undefined ? { reasoning_details } : {}),
      tool_calls: toolCalls,
    });

    for (const tc of toolCalls) {
      const toolSignal = buildTurnSignal();
      toolCallsCount++;
      let parsedArgs: Record<string, unknown> = {};
      try {
        const maybe = JSON.parse(tc.function.arguments || "{}");
        if (maybe && typeof maybe === "object" && !Array.isArray(maybe)) {
          parsedArgs = maybe as Record<string, unknown>;
        }
      } catch {
        parsedArgs = {};
      }
      const safeToolName = registeredToolNames.has(tc.function.name) ? tc.function.name : "unknown_tool";
      opts.onProgress?.(`turn ${turn}/${maxTurns} (${elapsedLabel()}) · ${safeToolName}`);
      const output = opts.toolset.executeAsync
        ? await opts.toolset.executeAsync(tc.function.name, parsedArgs, toolSignal)
        : opts.toolset.execute(tc.function.name, parsedArgs);
      messages.push({
        role: "tool",
        tool_call_id: tc.id,
        content: output,
      });
    }
  }

  let parsedJson: T | undefined;
  if (opts.expectJson) {
    const parseAndValidate = (raw: string): T => {
      const obj = extractJsonObject(raw);
      return opts.validateJson ? opts.validateJson(obj) : (obj as T);
    };
    try {
      parsedJson = parseAndValidate(finalText);
    } catch (firstErr) {
      // Repair counts against the shared maxTurns budget
      if (turnsUsed >= maxTurns) {
        throw new Error(
          `Model output failed JSON validation (${firstErr instanceof Error ? firstErr.message : String(firstErr)}) and no turns remain within maxTurns (${maxTurns}) for repair.`,
        );
      }
      opts.onProgress?.(`repairing JSON (${elapsedLabel()})`);
      messages.push({ role: "assistant", content: finalText });
      messages.push({
        role: "user",
        content:
          `Your previous response could not be parsed as the required JSON object (${firstErr instanceof Error ? firstErr.message : String(firstErr)}). ` +
          "Return ONLY a single valid JSON object matching the exact requested schema, with no extra prose.",
      });
      const repaired = await callOnce(false);
      finalText = repaired.content;
      parsedJson = parseAndValidate(finalText);
    }
  }

  cost.elapsedMs = Date.now() - startedAt;
  return {
    text: scrubFlowOutput(finalText, [opts.apiKey]),
    parsedJson,
    toolCallsCount,
    turnsUsed,
    pricingKnown: Boolean(opts.pricing),
    cost,
  };
}
