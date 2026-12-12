import { saveFlowDefaults } from "../config.js";
import type { CatalogueModelInfo } from "./api-runner.js";
import {
  AUTO_CLI_ORDER,
  formatRoleSpec,
  parseRoleSpec,
  supportsReadOnlyCliStage,
  type FlowBackend,
  type FlowCliBackend,
  type ModelPricing,
  type ReadOnlyCliBackend,
  type RoleSpec,
} from "./spec.js";
import type { FlowRunRoles } from "./store.js";

const READONLY_CLI_ORDER: readonly ReadOnlyCliBackend[] = ["codex", "claude", "agy"];

function formatPricePerM(pricing: ModelPricing | null): string {
  if (!pricing) return "pricing unavailable";
  const fmt = (perTok: number) => {
    const perM = perTok * 1_000_000;
    if (perM === 0) return "$0";
    if (perM < 0.01) return `$${perM.toFixed(4)}`;
    return `$${perM.toFixed(2)}`;
  };
  return `${fmt(pricing.promptPerToken)} / ${fmt(pricing.completionPerToken)} per 1M`;
}

export function modelFamilyOf(modelId: string): string {
  const lower = modelId.trim().toLowerCase();
  const slash = lower.indexOf("/");
  if (slash > 0) return lower.slice(0, slash);
  if (lower.startsWith("claude")) return "anthropic";
  if (lower.startsWith("gpt") || lower.startsWith("o1") || lower.startsWith("o3") || lower.startsWith("o4")) {
    return "openai";
  }
  if (lower.startsWith("gemini")) return "google";
  if (lower.startsWith("deepseek")) return "deepseek";
  if (lower.startsWith("qwen")) return "qwen";
  if (lower.startsWith("glm")) return "z-ai";
  return lower;
}

const CLI_DEFAULT_MODEL: Record<FlowCliBackend, { model: string; effort?: string }> = {
  codex: { model: "openai/gpt-6.3-astra", effort: "medium" },
  claude: { model: "anthropic/claude-opus-5-5", effort: "medium" },
  opencode: { model: "deepseek/deepseek-v4-pro" },
  dsh: { model: "qwen/qwen3.8-flash", effort: "high" },
  agy: { model: "gemini-4-argon-medium", effort: "medium" },
};

export interface RunFlowPickerOptions {
  aihubHome: string;
  currentRoles: FlowRunRoles;
  catalogue: Map<string, CatalogueModelInfo>;
  findBinary: (bin: FlowCliBackend) => string | null;
  askUser: (prompt: string) => Promise<string>;
  writeOut: (s: string) => void;
}

export interface RunFlowPickerResult {
  roles: FlowRunRoles;
  saved: boolean;
  savedPath?: string;
  warnings: string[];
}

async function pickApiModelForRole(
  roleLabel: string,
  current: RoleSpec,
  toolModels: readonly CatalogueModelInfo[],
  askUser: (prompt: string) => Promise<string>,
  writeOut: (s: string) => void,
): Promise<RoleSpec> {
  if (toolModels.length === 0) {
    throw new Error(`No active tool-capable models returned by /api/v1/models for ${roleLabel}.`);
  }
  const currentApiModel = current.backend === "api" ? current.model : toolModels[0]!.id;
  let filtered = [...toolModels];
  let filterText = "";

  while (true) {
    writeOut(
      `\nSelect ${roleLabel} model (current: ${current.backend === "api" ? formatRoleSpec(current) : `api:${currentApiModel}`})${filterText ? ` [filter: "${filterText}"]` : ""}:\n`,
    );
    if (filtered.length === 0) {
      writeOut('  (no models match filter — type another filter, "*" to reset, or press Enter to keep current)\n');
    } else {
      const idW = Math.max(...filtered.map((m) => m.id.length));
      for (let i = 0; i < filtered.length; i++) {
        const m = filtered[i]!;
        const mark = m.id === currentApiModel ? " *" : "";
        writeOut(`  ${String(i + 1).padStart(2)}) ${m.id.padEnd(idW)}  (${formatPricePerM(m.pricing)})${mark}\n`);
      }
    }

    const raw = (await askUser("Enter number, substring to filter ('*' resets), or Enter to keep current > ")).trim();
    if (!raw) {
      return current.backend === "api"
        ? current
        : { backend: "api", model: currentApiModel, effort: "medium" };
    }
    if (raw === "*" || raw.toLowerCase() === "all") {
      filtered = [...toolModels];
      filterText = "";
      continue;
    }
    if (/^\d+$/.test(raw)) {
      const idx = Number(raw) - 1;
      if (idx >= 0 && idx < filtered.length) {
        const chosen = filtered[idx]!;
        const keepEffort =
          current.effort && chosen.supportsReasoningEffort !== false ? current.effort : undefined;
        return keepEffort
          ? { backend: "api", model: chosen.id, effort: keepEffort }
          : { backend: "api", model: chosen.id };
      }
      writeOut(`Invalid selection "${raw}". Pick 1..${filtered.length}.\n`);
      continue;
    }
    const needle = raw.toLowerCase();
    filterText = raw;
    filtered = toolModels.filter((m) => m.id.toLowerCase().includes(needle));
  }
}

async function pickCliModel(
  roleLabel: string,
  chosenBackend: FlowCliBackend,
  defaultModel: string,
  toolModels: readonly CatalogueModelInfo[],
  catalogue: Map<string, CatalogueModelInfo>,
  askUser: (prompt: string) => Promise<string>,
  writeOut: (s: string) => void,
): Promise<string> {
  // agy uses client model aliases (e.g. gemini-4-argon-medium) rather than author/slug catalogue IDs.
  if (chosenBackend === "agy" || toolModels.length === 0) {
    const rawModel = (
      await askUser(`${roleLabel} model for ${chosenBackend} (Enter to keep "${defaultModel}") > `)
    ).trim();
    return rawModel || defaultModel;
  }

  let filtered = [...toolModels];
  let filterText = "";
  while (true) {
    writeOut(
      `\nSelect ${roleLabel} model for ${chosenBackend} (current: ${defaultModel})${filterText ? ` [filter: "${filterText}"]` : ""}:\n`,
    );
    if (filtered.length === 0) {
      writeOut(
        '  (no models match filter — type another filter, "*" to reset, an exact author/slug, or Enter to keep current)\n',
      );
    } else {
      const idW = Math.max(...filtered.map((m) => m.id.length));
      for (let i = 0; i < filtered.length; i++) {
        const m = filtered[i]!;
        const mark = m.id === defaultModel ? " *" : "";
        writeOut(`  ${String(i + 1).padStart(2)}) ${m.id.padEnd(idW)}  (${formatPricePerM(m.pricing)})${mark}\n`);
      }
    }

    const raw = (
      await askUser(
        "Enter number, substring to filter ('*' resets), exact author/slug, or Enter to keep current > ",
      )
    ).trim();
    if (!raw) {
      return defaultModel;
    }
    if (raw === "*" || raw.toLowerCase() === "all") {
      filtered = [...toolModels];
      filterText = "";
      continue;
    }
    if (/^\d+$/.test(raw)) {
      const idx = Number(raw) - 1;
      if (idx >= 0 && idx < filtered.length) {
        return filtered[idx]!.id;
      }
      writeOut(`Invalid selection "${raw}". Pick 1..${filtered.length}.\n`);
      continue;
    }
    const exact = catalogue.get(raw);
    if (exact) {
      if (exact.retiringOn) {
        writeOut(`Warning: model "${exact.id}" is retiring on ${exact.retiringOn}.\n`);
      }
      return exact.id;
    }
    if (raw.includes("/") && !/\s/.test(raw)) {
      writeOut(
        `Warning: "${raw}" was not found in the active AI Hub catalogue (/api/v1/models). Type a number from the list, or enter "${raw}" again to use it anyway.\n`,
      );
      const confirm = (await askUser(`Use "${raw}" anyway? [y/N] > `)).trim().toLowerCase();
      if (confirm === "y" || confirm === "yes") {
        return raw;
      }
      continue;
    }
    const needle = raw.toLowerCase();
    filterText = raw;
    filtered = toolModels.filter((m) => m.id.toLowerCase().includes(needle));
  }
}

async function pickCliModelAndEffort(
  roleLabel: string,
  chosenBackend: FlowCliBackend,
  current: RoleSpec,
  toolModels: readonly CatalogueModelInfo[],
  catalogue: Map<string, CatalogueModelInfo>,
  askUser: (prompt: string) => Promise<string>,
  writeOut: (s: string) => void,
): Promise<RoleSpec> {
  const defaultModel =
    current.backend === chosenBackend ? current.model : CLI_DEFAULT_MODEL[chosenBackend].model;
  const chosenModel = await pickCliModel(
    roleLabel,
    chosenBackend,
    defaultModel,
    toolModels,
    catalogue,
    askUser,
    writeOut,
  );

  if (chosenBackend === "opencode") {
    return { backend: chosenBackend, model: chosenModel };
  }

  const defaultEffort =
    current.backend === chosenBackend ? (current.effort ?? "") : (CLI_DEFAULT_MODEL[chosenBackend].effort ?? "");
  const effortHint = chosenBackend === "claude" ? "low|medium|high|max" : "low|medium|high|xhigh";
  while (true) {
    const rawEffort = (
      await askUser(
        `Effort for ${chosenBackend} [${effortHint}] (Enter to keep "${defaultEffort || "default"}", "-" to clear) > `,
      )
    ).trim();
    if (!rawEffort) {
      return defaultEffort
        ? { backend: chosenBackend, model: chosenModel, effort: defaultEffort }
        : { backend: chosenBackend, model: chosenModel };
    }
    if (rawEffort === "-") {
      return { backend: chosenBackend, model: chosenModel };
    }
    try {
      const validated = parseRoleSpec(`${chosenBackend}:${chosenModel}@${rawEffort}`);
      if (validated.backend !== "auto") return validated;
    } catch (err) {
      writeOut(`${err instanceof Error ? err.message : String(err)}\n`);
    }
  }
}

async function pickReadOnlyRole(
  roleLabel: "planner" | "reviewer" | "verifier",
  current: RoleSpec,
  toolModels: readonly CatalogueModelInfo[],
  catalogue: Map<string, CatalogueModelInfo>,
  findBinary: (bin: FlowCliBackend) => string | null,
  askUser: (prompt: string) => Promise<string>,
  writeOut: (s: string) => void,
): Promise<RoleSpec> {
  const installedRoClis = READONLY_CLI_ORDER.filter((b) => Boolean(findBinary(b)));
  const backendChoices: FlowBackend[] = ["api", ...installedRoClis];
  let chosenBackend: FlowBackend =
    current.backend === "api" || (supportsReadOnlyCliStage(current.backend) && installedRoClis.includes(current.backend))
      ? current.backend
      : "api";

  if (backendChoices.length > 1) {
    while (true) {
      writeOut(`\nSelect ${roleLabel} backend (current: ${formatRoleSpec(current)}):\n`);
      for (let i = 0; i < backendChoices.length; i++) {
        const b = backendChoices[i]!;
        const mark = b === chosenBackend ? " *" : "";
        const desc =
          b === "api" ? "built-in AI Hub loop" : `read-only via aihub ${b} (supports skills & --ro-mcp)`;
        writeOut(`  ${i + 1}) ${b.padEnd(7)} — ${desc}${mark}\n`);
      }
      const raw = (await askUser("Enter backend number or Enter to keep current > ")).trim();
      if (!raw) break;
      if (/^\d+$/.test(raw)) {
        const idx = Number(raw) - 1;
        if (idx >= 0 && idx < backendChoices.length) {
          chosenBackend = backendChoices[idx]!;
          break;
        }
      }
      writeOut(`Invalid selection "${raw}". Pick 1..${backendChoices.length}.\n`);
    }
  }

  if (chosenBackend === "api") {
    return pickApiModelForRole(roleLabel, current, toolModels, askUser, writeOut);
  }
  return pickCliModelAndEffort(roleLabel, chosenBackend, current, toolModels, catalogue, askUser, writeOut);
}

async function pickImplementerRole(
  current: RoleSpec,
  toolModels: readonly CatalogueModelInfo[],
  catalogue: Map<string, CatalogueModelInfo>,
  findBinary: (bin: FlowCliBackend) => string | null,
  askUser: (prompt: string) => Promise<string>,
  writeOut: (s: string) => void,
): Promise<RoleSpec> {
  const installed = AUTO_CLI_ORDER.filter((b) => Boolean(findBinary(b)));
  if (installed.length === 0) {
    throw new Error(
      `No supported coding CLI found on PATH (checked: ${AUTO_CLI_ORDER.join(", ")}). Install one first.`,
    );
  }

  let chosenBackend: FlowCliBackend =
    current.backend !== "api" && installed.includes(current.backend) ? current.backend : installed[0]!;

  while (true) {
    writeOut(`\nSelect implementer CLI (runs via aihub adapter; current: ${formatRoleSpec(current)}):\n`);
    for (let i = 0; i < installed.length; i++) {
      const b = installed[i]!;
      const mark = b === chosenBackend ? " *" : "";
      writeOut(`  ${i + 1}) ${b}${mark}\n`);
    }
    const raw = (await askUser("Enter number or press Enter to keep current > ")).trim();
    if (!raw) break;
    if (/^\d+$/.test(raw)) {
      const idx = Number(raw) - 1;
      if (idx >= 0 && idx < installed.length) {
        chosenBackend = installed[idx]!;
        break;
      }
    }
    writeOut(`Invalid selection "${raw}". Pick 1..${installed.length}.\n`);
  }

  return pickCliModelAndEffort("implementer", chosenBackend, current, toolModels, catalogue, askUser, writeOut);
}

export async function runFlowModelPicker(opts: RunFlowPickerOptions): Promise<RunFlowPickerResult> {
  const toolModels = [...opts.catalogue.values()]
    .filter((m) => m.supportsTools && !m.retiringOn)
    .sort((a, b) => a.id.localeCompare(b.id));

  const planner = await pickReadOnlyRole(
    "planner",
    opts.currentRoles.planner,
    toolModels,
    opts.catalogue,
    opts.findBinary,
    opts.askUser,
    opts.writeOut,
  );
  const reviewer = await pickReadOnlyRole(
    "reviewer",
    opts.currentRoles.reviewer,
    toolModels,
    opts.catalogue,
    opts.findBinary,
    opts.askUser,
    opts.writeOut,
  );
  const implementer = await pickImplementerRole(
    opts.currentRoles.implementer,
    toolModels,
    opts.catalogue,
    opts.findBinary,
    opts.askUser,
    opts.writeOut,
  );
  const verifier = await pickReadOnlyRole(
    "verifier",
    opts.currentRoles.verifier,
    toolModels,
    opts.catalogue,
    opts.findBinary,
    opts.askUser,
    opts.writeOut,
  );

  const roles: FlowRunRoles = { planner, reviewer, implementer, verifier };
  const warnings: string[] = [];
  const plannerFam = modelFamilyOf(planner.model);
  if (modelFamilyOf(reviewer.model) === plannerFam) {
    warnings.push(
      `Warning: reviewer (${reviewer.model}) is the same model family (${plannerFam}) as planner (${planner.model}).`,
    );
  }
  if (modelFamilyOf(verifier.model) === plannerFam) {
    warnings.push(
      `Warning: verifier (${verifier.model}) is the same model family (${plannerFam}) as planner (${planner.model}).`,
    );
  }

  opts.writeOut(
    [
      "\nSelected flow roles:",
      `  planner     = ${formatRoleSpec(planner)}`,
      `  reviewer    = ${formatRoleSpec(reviewer)}`,
      `  implementer = ${formatRoleSpec(implementer)}`,
      `  verifier    = ${formatRoleSpec(verifier)}`,
      ...warnings.map((w) => `  ${w}`),
      "",
    ].join("\n"),
  );

  const saveAns = (await opts.askUser("Save as default? [y/N] > ")).trim().toLowerCase();
  if (saveAns === "y" || saveAns === "yes") {
    const savedPath = saveFlowDefaults(opts.aihubHome, {
      planner: formatRoleSpec(planner),
      reviewer: formatRoleSpec(reviewer),
      implementer: formatRoleSpec(implementer),
      verifier: formatRoleSpec(verifier),
    });
    opts.writeOut(`Saved flow defaults to ${savedPath}\n`);
    return { roles, saved: true, savedPath, warnings };
  }
  return { roles, saved: false, warnings };
}
