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
  const url = `${apiOrigin}/api/v1/models`;
  const combinedSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs);
  const res = await fetch(url, {
    method: "GET",
    signal: combinedSignal,
  });
  if (!res.ok) {
    throw new Error(`GET ${url} failed with HTTP ${res.status}.`);
  }
  const body = (await res.json()) as { data?: unknown };
  if (!body || typeof body !== "object" || !Array.isArray(body.data)) {
    throw new Error(`Unexpected response from ${url}: expected { data: [...] }.`);
  }

  const map = new Map<string, CatalogueModelInfo>();
  for (const raw of body.data) {
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    if (typeof rec.id !== "string" || !rec.id) continue;
    const sp = Array.isArray(rec.supported_parameters)
      ? rec.supported_parameters.filter((v): v is string => typeof v === "string")
      : [];
    let pricing: ModelPricing | null = null;
    if (rec.pricing && typeof rec.pricing === "object" && !Array.isArray(rec.pricing)) {
      const p = rec.pricing as Record<string, unknown>;
      const prompt = Number(p.prompt);
      const completion = Number(p.completion);
      if (Number.isFinite(prompt) && prompt >= 0 && Number.isFinite(completion) && completion >= 0) {
        pricing = { promptPerToken: prompt, completionPerToken: completion };
      }
    }
    map.set(rec.id, {
      id: rec.id,
      supportsTools: sp.includes("tools"),
      supportsReasoningEffort: sp.includes("reasoning_effort"),
      retiringOn: typeof rec.retiring_on === "string" ? rec.retiring_on : null,
      pricing,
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

function estimateCallUsd(
  pricing: ModelPricing | null | undefined,
  promptTokens: number,
  completionTokens: number,
): number {
  if (!pricing) return 0;
  return promptTokens * pricing.promptPerToken + completionTokens * pricing.completionPerToken;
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
    const payload: Record<string, unknown> = {
      model: opts.model,
      messages,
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
      const pt = typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : 0;
      const ct = typeof usage.completion_tokens === "number" ? usage.completion_tokens : 0;
      const details = usage.prompt_tokens_details as Record<string, unknown> | undefined;
      const cached = typeof details?.cached_tokens === "number" ? details.cached_tokens : 0;
      cost.promptTokens += pt;
      cost.completionTokens += ct;
      cost.cachedTokens += cached;
      cost.estimatedUsd += estimateCallUsd(opts.pricing, pt, ct);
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
