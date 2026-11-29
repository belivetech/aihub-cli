import type { TargetEnv } from "../credentials.js";

export interface RunModelsOptions {
  target: TargetEnv;
  query?: string;
  json: boolean;
  writeOut?: (text: string) => void;
}

interface CatalogueModel {
  id: string;
  name?: string;
  context_length?: number;
  pricing?: {
    prompt?: string | number;
    completion?: string | number;
  };
  retiring_on?: string | null;
}

function formatContext(ctx: number | undefined): string {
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

function formatPerMillion(perToken: string | number | undefined): string {
  if (perToken === undefined || perToken === null || perToken === "") return "-";
  const num = typeof perToken === "number" ? perToken : Number(perToken);
  if (!Number.isFinite(num) || num < 0) return "-";
  const perM = num * 1_000_000;
  if (perM === 0) return "$0";
  if (perM < 0.01) return `$${perM.toFixed(4)}`;
  return `$${perM.toFixed(2)}`;
}

function formatPrice(pricing: CatalogueModel["pricing"]): string {
  if (!pricing) return "-";
  const p = formatPerMillion(pricing.prompt);
  const c = formatPerMillion(pricing.completion);
  if (p === "-" && c === "-") return "-";
  return `${p} / ${c}`;
}

export async function runModels(opts: RunModelsOptions): Promise<number> {
  const write = opts.writeOut ?? ((text: string) => process.stdout.write(text));
  const url = `${opts.target.apiOrigin}/api/v1/models`;

  const res = await fetch(url, {
    method: "GET",
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) {
    throw new Error(`GET ${url} failed with HTTP ${res.status}.`);
  }
  const body = (await res.json()) as { data?: unknown };
  if (!body || typeof body !== "object" || !Array.isArray(body.data)) {
    throw new Error(`Unexpected response from ${url}: expected { data: [...] }.`);
  }

  const allModels: CatalogueModel[] = [];
  for (const item of body.data) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== "string" || !rec.id) continue;
    allModels.push({
      id: rec.id,
      name: typeof rec.name === "string" ? rec.name : undefined,
      context_length: typeof rec.context_length === "number" ? rec.context_length : undefined,
      pricing:
        rec.pricing && typeof rec.pricing === "object" && !Array.isArray(rec.pricing)
          ? (rec.pricing as CatalogueModel["pricing"])
          : undefined,
      retiring_on: typeof rec.retiring_on === "string" ? rec.retiring_on : null,
    });
  }

  const needle = opts.query?.trim().toLowerCase();
  const filtered = (
    needle
      ? allModels.filter(
          (m) =>
            m.id.toLowerCase().includes(needle) ||
            (m.name ? m.name.toLowerCase().includes(needle) : false),
        )
      : allModels
  ).sort((a, b) => a.id.localeCompare(b.id));

  if (opts.json) {
    write(JSON.stringify(filtered, null, 2) + "\n");
    return 0;
  }

  if (filtered.length === 0) {
    write(
      needle
        ? `No models matching "${opts.query}" on ${opts.target.apiOrigin}.\n`
        : `No models returned from ${opts.target.apiOrigin}.\n`,
    );
    return 0;
  }

  const rows = filtered.map((m) => ({
    id: m.id,
    ctx: formatContext(m.context_length),
    price: formatPrice(m.pricing),
    status: m.retiring_on ? `retiring ${m.retiring_on}` : "active",
  }));

  const idW = Math.max("MODEL ID".length, ...rows.map((r) => r.id.length));
  const ctxW = Math.max("CONTEXT".length, ...rows.map((r) => r.ctx.length));
  const priceW = Math.max("IN / OUT (PER 1M)".length, ...rows.map((r) => r.price.length));

  const header = `${"MODEL ID".padEnd(idW)}  ${"CONTEXT".padEnd(ctxW)}  ${"IN / OUT (PER 1M)".padEnd(priceW)}  STATUS`;
  write(`${header}\n`);
  write(`${"-".repeat(header.length)}\n`);
  for (const r of rows) {
    write(`${r.id.padEnd(idW)}  ${r.ctx.padEnd(ctxW)}  ${r.price.padEnd(priceW)}  ${r.status}\n`);
  }
  write(`\n${rows.length} model(s) — pass any ID via '--model <id>' or save a default with 'aihub config set <harness>.model <id>'.\n`);
  return 0;
}
