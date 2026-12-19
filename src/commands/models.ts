import {
  fetchCatalogue,
  formatCapabilities,
  formatContextLength,
  formatPriceRange,
  modelFamilyPrefix,
} from "../catalogue.js";
import type { TargetEnv } from "../credentials.js";

export interface RunModelsOptions {
  target: TargetEnv;
  query?: string;
  json: boolean;
  toolsOnly?: boolean;
  activeOnly?: boolean;
  family?: string;
  writeOut?: (text: string) => void;
}

export async function runModels(opts: RunModelsOptions): Promise<number> {
  const write = opts.writeOut ?? ((text: string) => process.stdout.write(text));
  const allModels = await fetchCatalogue(opts.target.apiOrigin, 10_000);

  const needle = opts.query?.trim().toLowerCase();
  const familyNeedle = opts.family?.trim().toLowerCase();
  const filtered = allModels
    .filter((m) => {
      if (opts.toolsOnly && !m.supportsTools) return false;
      if (opts.activeOnly && m.retiringOn) return false;
      if (familyNeedle && modelFamilyPrefix(m.id) !== familyNeedle) return false;
      if (needle) {
        const hitId = m.id.toLowerCase().includes(needle);
        const hitName = m.name ? m.name.toLowerCase().includes(needle) : false;
        if (!hitId && !hitName) return false;
      }
      return true;
    })
    .sort((a, b) => a.id.localeCompare(b.id));

  if (opts.json) {
    const jsonRows = filtered.map((m) => ({
      id: m.id,
      ...(m.name ? { name: m.name } : {}),
      ...(m.contextLength !== undefined ? { context_length: m.contextLength } : {}),
      ...(m.pricing
        ? {
            pricing: {
              prompt: String(m.pricing.promptPerToken),
              completion: String(m.pricing.completionPerToken),
            },
          }
        : {}),
      supported_parameters: m.supportedParameters,
      ...(m.inputModalities.length > 0 ? { input_modalities: m.inputModalities } : {}),
      capabilities: {
        tools: m.supportsTools,
        reasoning_effort: m.supportsReasoningEffort,
        vision: m.supportsVision,
      },
      retiring_on: m.retiringOn,
      ...(m.replacement ? { replacement: m.replacement } : {}),
    }));
    write(JSON.stringify(jsonRows, null, 2) + "\n");
    return 0;
  }

  if (filtered.length === 0) {
    const criteria: string[] = [];
    if (needle) criteria.push(`"${opts.query}"`);
    if (familyNeedle) criteria.push(`family=${familyNeedle}`);
    if (opts.toolsOnly) criteria.push("--tools");
    if (opts.activeOnly) criteria.push("--active");
    write(
      criteria.length > 0
        ? `No models matching ${criteria.join(", ")} on ${opts.target.apiOrigin}.\n`
        : `No models returned from ${opts.target.apiOrigin}.\n`,
    );
    return 0;
  }

  const rows = filtered.map((m) => ({
    id: m.id,
    ctx: formatContextLength(m.contextLength),
    price: formatPriceRange(m.pricing),
    caps: formatCapabilities(m),
    status: m.retiringOn ? `retiring ${m.retiringOn}` : "active",
  }));

  const idW = Math.max("MODEL ID".length, ...rows.map((r) => r.id.length));
  const ctxW = Math.max("CONTEXT".length, ...rows.map((r) => r.ctx.length));
  const priceW = Math.max("IN / OUT (PER 1M)".length, ...rows.map((r) => r.price.length));
  const capsW = Math.max("CAPS".length, ...rows.map((r) => r.caps.length));

  const header = `${"MODEL ID".padEnd(idW)}  ${"CONTEXT".padEnd(ctxW)}  ${"IN / OUT (PER 1M)".padEnd(priceW)}  ${"CAPS".padEnd(capsW)}  STATUS`;
  write(`${header}\n`);
  write(`${"-".repeat(header.length)}\n`);
  for (const r of rows) {
    write(
      `${r.id.padEnd(idW)}  ${r.ctx.padEnd(ctxW)}  ${r.price.padEnd(priceW)}  ${r.caps.padEnd(capsW)}  ${r.status}\n`,
    );
  }
  write(
    `\n${rows.length} model(s) — pass any ID via '--model <id>' or save a default with 'aihub config set <harness>.model <id>'.\n`,
  );
  return 0;
}
