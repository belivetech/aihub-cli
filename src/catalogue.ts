export interface CatalogueModelPricing {
  promptPerToken: number;
  completionPerToken: number;
  /** Per-token price for cached prompt (cache-read) tokens (`input_cache_read` or `cached_prompt`). */
  cachedPromptPerToken?: number;
  /** Per-token price for prompt cache creation (cache-write) tokens (`cache_write` or `input_cache_write`). */
  cacheWritePerToken?: number;
}

export interface CatalogueModel {
  id: string;
  name?: string;
  contextLength?: number;
  pricing: CatalogueModelPricing | null;
  supportedParameters: string[];
  supportsTools: boolean;
  supportsReasoningEffort: boolean;
  inputModalities: string[];
  supportsVision: boolean;
  retiringOn: string | null;
  replacement: string | null;
}

export function formatContextLength(ctx: number | undefined): string {
  if (typeof ctx !== "number" || !Number.isFinite(ctx) || ctx <= 0) return "-";
  if (ctx >= 1_000_000) {
    const m = ctx / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  if (ctx >= 1_000) {
    return `${Math.round(ctx / 1_000)}K`;
  }
  return String(ctx);
}

export function formatPerMillion(perToken: number | string | undefined): string {
  if (perToken === undefined || perToken === null || perToken === "") return "-";
  const num = typeof perToken === "number" ? perToken : Number(perToken);
  if (!Number.isFinite(num) || num < 0) return "-";
  const perM = num * 1_000_000;
  if (perM === 0) return "$0";
  if (perM < 0.01) return `$${perM.toFixed(4)}`;
  return `$${perM.toFixed(2)}`;
}

export function formatPriceRange(pricing: CatalogueModelPricing | null | undefined): string {
  if (!pricing) return "-";
  const p = formatPerMillion(pricing.promptPerToken);
  const c = formatPerMillion(pricing.completionPerToken);
  if (p === "-" && c === "-") return "-";
  return `${p} / ${c}`;
}

export function formatCapabilities(model: Pick<CatalogueModel, "supportsTools" | "supportsReasoningEffort" | "supportsVision">): string {
  const caps: string[] = [];
  if (model.supportsTools) caps.push("tools");
  if (model.supportsReasoningEffort) caps.push("effort");
  if (model.supportsVision) caps.push("vision");
  return caps.length > 0 ? caps.join(",") : "-";
}

export function modelFamilyPrefix(id: string): string {
  const slash = id.indexOf("/");
  return slash > 0 ? id.slice(0, slash).toLowerCase() : id.toLowerCase();
}

export function parseCataloguePayload(body: unknown, url: string): CatalogueModel[] {
  if (!body || typeof body !== "object" || !Array.isArray((body as { data?: unknown }).data)) {
    throw new Error(`Unexpected response from ${url}: expected { data: [...] }.`);
  }
  const models: CatalogueModel[] = [];
  for (const raw of (body as { data: unknown[] }).data) {
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    if (typeof rec.id !== "string" || !rec.id) continue;

    const supportedParameters = Array.isArray(rec.supported_parameters)
      ? rec.supported_parameters.filter((v): v is string => typeof v === "string")
      : [];

    let pricing: CatalogueModelPricing | null = null;
    if (rec.pricing && typeof rec.pricing === "object" && !Array.isArray(rec.pricing)) {
      const p = rec.pricing as Record<string, unknown>;
      const parseNumericField = (v: unknown): number | null => {
        if (typeof v === "number") return Number.isFinite(v) && v >= 0 ? v : null;
        if (typeof v === "string" && v.trim() !== "") {
          const n = Number(v);
          return Number.isFinite(n) && n >= 0 ? n : null;
        }
        return null;
      };
      const prompt = parseNumericField(p.prompt);
      const completion = parseNumericField(p.completion);
      if (prompt !== null && completion !== null) {
        pricing = { promptPerToken: prompt, completionPerToken: completion };
        const cachedPrompt = parseNumericField(p.input_cache_read) ?? parseNumericField(p.cached_prompt);
        if (cachedPrompt !== null) pricing.cachedPromptPerToken = cachedPrompt;
        const cacheWrite = parseNumericField(p.cache_write) ?? parseNumericField(p.input_cache_write);
        if (cacheWrite !== null) pricing.cacheWritePerToken = cacheWrite;
      }
    }

    const arch =
      rec.architecture && typeof rec.architecture === "object" && !Array.isArray(rec.architecture)
        ? (rec.architecture as Record<string, unknown>)
        : undefined;
    const inputModalities = Array.isArray(arch?.input_modalities)
      ? arch!.input_modalities.filter((v): v is string => typeof v === "string")
      : [];

    const contextLength =
      typeof rec.context_length === "number" && Number.isFinite(rec.context_length)
        ? rec.context_length
        : undefined;

    models.push({
      id: rec.id,
      name: typeof rec.name === "string" ? rec.name : undefined,
      contextLength,
      pricing,
      supportedParameters,
      supportsTools: supportedParameters.includes("tools"),
      supportsReasoningEffort: supportedParameters.includes("reasoning_effort"),
      inputModalities,
      supportsVision: inputModalities.includes("image"),
      retiringOn: typeof rec.retiring_on === "string" && rec.retiring_on.length > 0 ? rec.retiring_on : null,
      replacement:
        typeof rec.replacement === "string" && rec.replacement.length > 0 ? rec.replacement : null,
    });
  }
  return models;
}

export async function fetchCatalogue(
  apiOrigin: string,
  timeoutMs = 15_000,
  signal?: AbortSignal,
): Promise<CatalogueModel[]> {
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
  const body = (await res.json()) as unknown;
  return parseCataloguePayload(body, url);
}

export async function fetchCatalogueMap(
  apiOrigin: string,
  timeoutMs = 15_000,
  signal?: AbortSignal,
): Promise<Map<string, CatalogueModel>> {
  const models = await fetchCatalogue(apiOrigin, timeoutMs, signal);
  const map = new Map<string, CatalogueModel>();
  for (const m of models) {
    map.set(m.id, m);
  }
  return map;
}
