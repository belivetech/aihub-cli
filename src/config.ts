import fs from "node:fs";
import path from "node:path";
import {
  getPreset,
  parseRoleSpec,
  supportsReadOnlyCliStage,
  validateReadOnlyMcpAllowlist,
  type ReadOnlyMcpAllowlist,
} from "./flow/spec.js";

export type ConfigHarnessName = "claude" | "codex" | "dsh" | "opencode" | "agy";
export type FlowConfigField = "preset" | "planner" | "reviewer" | "implementer" | "verifier";
export type McpConfigField = "reviewer" | "verifier";

export interface HarnessDefaults {
  model?: string;
  effort?: string;
}

export interface FlowDefaults {
  preset?: string;
  planner?: string;
  reviewer?: string;
  implementer?: string;
  verifier?: string;
  readOnlyMcp?: ReadOnlyMcpAllowlist;
  readOnlyMcpError?: string;
}

export interface McpDefaults {
  reviewer?: string;
  verifier?: string;
}

export interface UserConfig {
  defaults: Partial<Record<ConfigHarnessName, HarnessDefaults>>;
  flow?: FlowDefaults;
  mcp?: McpDefaults;
}

const ALL_HARNESSES: readonly ConfigHarnessName[] = ["claude", "codex", "dsh", "opencode", "agy"];
const VALID_HARNESSES = new Set<ConfigHarnessName>(ALL_HARNESSES);
const ALL_FLOW_FIELDS: readonly FlowConfigField[] = [
  "preset",
  "planner",
  "reviewer",
  "implementer",
  "verifier",
];
const VALID_FLOW_FIELDS = new Set<FlowConfigField>(ALL_FLOW_FIELDS);
const ALL_MCP_FIELDS: readonly McpConfigField[] = ["reviewer", "verifier"];
const VALID_MCP_FIELDS = new Set<McpConfigField>(ALL_MCP_FIELDS);
const EFFORT_HARNESSES = new Set<ConfigHarnessName>(["claude", "codex", "dsh", "agy"]);
const VALID_CLAUDE_EFFORTS = new Set(["low", "medium", "high", "max"]);
const VALID_STD_EFFORTS = new Set(["low", "medium", "high", "xhigh"]);
const CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/;

const BUILTIN_DISPLAY_DEFAULTS: Record<ConfigHarnessName, { model: string; effort: string }> = {
  claude: { model: "tiered (opus-5-5 / sonnet-5-5 / haiku-5-5 / fable-5-2)", effort: "(claude default)" },
  codex: { model: "openai/gpt-6.3-astra", effort: "low" },
  dsh: { model: "qwen/qwen3.8-flash", effort: "high" },
  opencode: { model: "deepseek/deepseek-v4-pro-0813", effort: "-" },
  agy: { model: "gemini-4-argon-medium", effort: "medium" },
};

export const COMMENTED_CONFIG_TEMPLATE = `// BeLive AI Hub CLI defaults (~/.aihub/config.jsonc)
// Uncomment any line to override the built-in default, or run:
//   aihub config set <harness>.model <author/slug>
//   aihub config set <harness>.effort <level>
// Find valid model IDs with: aihub models
{
  "defaults": {
    "claude": {
      // Built-in tiers: opus-5-5 / sonnet-5-5 / haiku-5-5 / fable-5-2.
      // Uncomment "model" to pin all roles to one model:
      // "model": "anthropic/claude-sonnet-5-5",
      // "effort": "high"
    },
    "codex": {
      // "model": "openai/gpt-6.3-astra",
      // "effort": "low"
    },
    "dsh": {
      // "model": "qwen/qwen3.8-flash",
      // "effort": "high"
    },
    "opencode": {
      // "model": "deepseek/deepseek-v4-pro-0813"
    },
    "agy": {
      // "model": "gemini-4-argon-medium",
      // "effort": "medium"
    }
  },
  // Optional defaults for 'aihub flow' (override with --preset / --planner / --reviewer / --implementer / --verifier)
  // planner / reviewer / verifier accept api:<model> or read-only CLI backends (codex / claude / agy)
  // "flow": {
  //   "preset": "balanced",
  //   "planner": "api:anthropic/claude-opus-5-5@medium",
  //   "reviewer": "api:openai/gpt-6.3-astra@medium",
  //   "implementer": "auto",
  //   "verifier": "api:google/gemini-4-hydrogen@medium",
  //   // Optional explicit read-only MCP allowlist for CLI planner/reviewer/verifier stages (MCP is disabled by default):
  //   // "readOnlyMcp": {
  //   //   "atlassian": ["getJiraIssue", "searchJiraIssuesUsingJql"]
  //   // }
  // },
  // Optional default models for 'aihub mcp' (used when tool calls omit 'model'; per-call 'model' still overrides)
  // "mcp": {
  //   "reviewer": "openai/gpt-6.3-astra@medium",
  //   "verifier": "google/gemini-4-hydrogen@medium"
  // }
}
`;

export function defaultConfigFilePath(aihubHome: string): string {
  return path.join(aihubHome, "config.jsonc");
}

export function legacyConfigFilePath(aihubHome: string): string {
  return path.join(aihubHome, "config.json");
}

/**
 * Resolves the active config file path: prefers `config.jsonc`, falls back to legacy
 * `config.json` when only `config.json` exists, and defaults to `config.jsonc` otherwise.
 */
export function configFilePath(aihubHome: string): string {
  const jsonc = defaultConfigFilePath(aihubHome);
  if (fs.existsSync(jsonc)) return jsonc;
  const legacy = legacyConfigFilePath(aihubHome);
  if (fs.existsSync(legacy)) return legacy;
  return jsonc;
}

/** Strips // and /* *\/ comments plus trailing commas outside double-quoted strings (JSONC). */
export function stripJsonc(raw: string): string {
  let out = "";
  let inString = false;
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i]!;
    const next = raw[i + 1];
    if (inString) {
      out += ch;
      if (ch === "\\" && next !== undefined) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < raw.length && raw[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out.replace(/,\s*([}\]])/g, "$1");
}

type ParsedConfigKey =
  | { kind: "harness"; harness: ConfigHarnessName; field: "model" | "effort" }
  | { kind: "flow"; field: FlowConfigField }
  | { kind: "mcp"; field: McpConfigField };

function parseConfigKey(rawKey: string): ParsedConfigKey {
  const parts = rawKey.trim().split(".");
  if (parts.length !== 2) {
    throw new Error(
      `Invalid config key "${rawKey}". Expected "<harness>.model", "<harness>.effort", "flow.<preset|planner|reviewer|implementer|verifier>", or "mcp.<reviewer|verifier>".`,
    );
  }
  const [rawScope, rawField] = parts as [string, string];
  if (rawScope === "flow") {
    if (!VALID_FLOW_FIELDS.has(rawField as FlowConfigField)) {
      throw new Error(
        `Unknown flow config field "${rawField}" in "${rawKey}". Expected one of: ${ALL_FLOW_FIELDS.join(", ")}.`,
      );
    }
    return { kind: "flow", field: rawField as FlowConfigField };
  }
  if (rawScope === "mcp") {
    if (!VALID_MCP_FIELDS.has(rawField as McpConfigField)) {
      throw new Error(
        `Unknown mcp config field "${rawField}" in "${rawKey}". Expected one of: ${ALL_MCP_FIELDS.join(", ")}.`,
      );
    }
    return { kind: "mcp", field: rawField as McpConfigField };
  }
  if (!VALID_HARNESSES.has(rawScope as ConfigHarnessName)) {
    throw new Error(
      `Unknown harness "${rawScope}" in config key "${rawKey}". Expected one of: claude, codex, dsh, opencode, agy, flow, mcp.`,
    );
  }
  const harness = rawScope as ConfigHarnessName;
  if (rawField !== "model" && rawField !== "effort") {
    throw new Error(`Unknown config field "${rawField}" in "${rawKey}". Expected "model" or "effort".`);
  }
  if (rawField === "effort" && !EFFORT_HARNESSES.has(harness)) {
    throw new Error(`"${harness}.effort" is not supported. Effort defaults apply to: claude, codex, dsh, agy.`);
  }
  return { kind: "harness", harness, field: rawField };
}

function validateFlowConfigValue(field: FlowConfigField, rawValue: string): string {
  const value = rawValue.trim();
  if (!value || CONTROL_CHAR_RE_CONFIG.test(value) || /\s/.test(value)) {
    throw new Error(`Invalid value for "flow.${field}": must be a non-empty token with no whitespace.`);
  }
  if (field === "preset") {
    getPreset(value);
    return value.toLowerCase();
  }
  const spec = parseRoleSpec(value);
  if (field !== "implementer") {
    if (spec.backend === "auto") {
      throw new Error(`Invalid value "${value}" for "flow.${field}": "auto" is only valid for flow.implementer.`);
    }
    if (spec.backend !== "api" && !supportsReadOnlyCliStage(spec.backend)) {
      throw new Error(
        `Invalid value "${value}" for "flow.${field}": expected api, codex, claude, or agy (got "${spec.backend}").`,
      );
    }
  } else if (spec.backend === "api") {
    throw new Error(`Invalid value "${value}" for "flow.implementer": requires a CLI backend or "auto", not "api".`);
  }
  return value;
}

const CONTROL_CHAR_RE_CONFIG = CONTROL_CHAR_REGEX;

function validateMcpConfigValue(field: McpConfigField, rawValue: string): string {
  const value = rawValue.trim();
  if (!value || CONTROL_CHAR_RE_CONFIG.test(value) || /\s/.test(value)) {
    throw new Error(`Invalid value for "mcp.${field}": must be a non-empty token with no whitespace.`);
  }
  const atIdx = value.lastIndexOf("@");
  if (atIdx === 0 || (atIdx > 0 && atIdx === value.length - 1)) {
    throw new Error(`Invalid value "${value}" for "mcp.${field}": expected "<model>" or "<model>@<effort>".`);
  }
  return value;
}

function validateConfigValue(harness: ConfigHarnessName, field: "model" | "effort", rawValue: string): string {
  const value = rawValue.trim();
  if (!value || CONTROL_CHAR_REGEX.test(value) || /\s/.test(value)) {
    throw new Error(`Invalid value for "${harness}.${field}": must be a non-empty token with no whitespace.`);
  }
  if (field === "effort") {
    if (harness === "claude" && !VALID_CLAUDE_EFFORTS.has(value)) {
      throw new Error(`Invalid value "${value}" for "claude.effort". Expected one of: low, medium, high, max.`);
    }
    if ((harness === "codex" || harness === "agy") && !VALID_STD_EFFORTS.has(value)) {
      throw new Error(`Invalid value "${value}" for "${harness}.effort". Expected one of: low, medium, high, xhigh.`);
    }
  }
  return value;
}

export function loadUserConfig(aihubHome: string): UserConfig {
  const filePath = configFilePath(aihubHome);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { defaults: {} };
    }
    throw err;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Refusing non-regular config file ${filePath}.`);
  }
  let parsed: unknown;
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    parsed = JSON.parse(stripJsonc(raw));
  } catch {
    throw new Error(`Config file ${filePath} is not valid JSON/JSONC. Fix or remove it and retry.`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Config file ${filePath} must be a JSON object.`);
  }
  const rawDefaults = (parsed as { defaults?: unknown }).defaults;
  const defaults: Partial<Record<ConfigHarnessName, HarnessDefaults>> = {};
  if (rawDefaults && typeof rawDefaults === "object" && !Array.isArray(rawDefaults)) {
    for (const [k, v] of Object.entries(rawDefaults as Record<string, unknown>)) {
      if (!VALID_HARNESSES.has(k as ConfigHarnessName)) continue;
      if (!v || typeof v !== "object" || Array.isArray(v)) continue;
      const rec = v as Record<string, unknown>;
      const entry: HarnessDefaults = {};
      if (typeof rec.model === "string" && rec.model.trim().length > 0) {
        entry.model = rec.model.trim();
      }
      if (typeof rec.effort === "string" && rec.effort.trim().length > 0) {
        entry.effort = rec.effort.trim();
      }
      if (entry.model !== undefined || entry.effort !== undefined) {
        defaults[k as ConfigHarnessName] = entry;
      }
    }
  }
  const rawFlow = (parsed as { flow?: unknown }).flow;
  let flow: FlowDefaults | undefined;
  if (rawFlow && typeof rawFlow === "object" && !Array.isArray(rawFlow)) {
    const rec = rawFlow as Record<string, unknown>;
    const flowEntry: FlowDefaults = {};
    for (const field of ALL_FLOW_FIELDS) {
      if (rec[field] === undefined) continue;
      if (typeof rec[field] === "string") {
        const trimmed = rec[field].trim();
        if (trimmed.length > 0) flowEntry[field] = trimmed;
      } else {
        // Keep a stringified marker so preflight fails clearly naming flow.<field>
        flowEntry[field] = String(rec[field]);
      }
    }
    if (rec.readOnlyMcp !== undefined) {
      try {
        const validated = validateReadOnlyMcpAllowlist(rec.readOnlyMcp, 'saved config "flow.readOnlyMcp"');
        if (Object.keys(validated).length > 0) {
          flowEntry.readOnlyMcp = validated;
        }
      } catch (err) {
        flowEntry.readOnlyMcpError = err instanceof Error ? err.message : String(err);
      }
    }
    if (Object.keys(flowEntry).length > 0) {
      flow = flowEntry;
    }
  }
  const rawMcp = (parsed as { mcp?: unknown }).mcp;
  let mcp: McpDefaults | undefined;
  if (rawMcp && typeof rawMcp === "object" && !Array.isArray(rawMcp)) {
    const rec = rawMcp as Record<string, unknown>;
    const mcpEntry: McpDefaults = {};
    for (const field of ALL_MCP_FIELDS) {
      if (rec[field] === undefined) continue;
      if (typeof rec[field] === "string") {
        const trimmed = rec[field].trim();
        if (trimmed.length > 0) mcpEntry[field] = trimmed;
      } else {
        mcpEntry[field] = String(rec[field]);
      }
    }
    if (Object.keys(mcpEntry).length > 0) {
      mcp = mcpEntry;
    }
  }
  return {
    defaults,
    ...(flow ? { flow } : {}),
    ...(mcp ? { mcp } : {}),
  };
}

function writeRawConfigAtomically(aihubHome: string, content: string, targetPath?: string): string {
  fs.mkdirSync(aihubHome, { recursive: true, mode: 0o700 });
  fs.chmodSync(aihubHome, 0o700);
  const filePath = targetPath ?? configFilePath(aihubHome);
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, filePath);
  fs.chmodSync(filePath, 0o600);
  return filePath;
}

export function initUserConfigFile(aihubHome: string, force = false): { path: string; created: boolean } {
  const filePath = defaultConfigFilePath(aihubHome);
  if (!force && fs.existsSync(filePath)) {
    return { path: filePath, created: false };
  }
  writeRawConfigAtomically(aihubHome, COMMENTED_CONFIG_TEMPLATE, filePath);
  return { path: filePath, created: true };
}

function serializeUserConfig(cfg: UserConfig): string {
  const out: Record<string, unknown> = { defaults: cfg.defaults };
  if (cfg.flow) {
    const cleanFlow: Record<string, unknown> = {};
    for (const field of ALL_FLOW_FIELDS) {
      if (cfg.flow[field] !== undefined) cleanFlow[field] = cfg.flow[field];
    }
    if (cfg.flow.readOnlyMcp && Object.keys(cfg.flow.readOnlyMcp).length > 0) {
      cleanFlow.readOnlyMcp = cfg.flow.readOnlyMcp;
    }
    if (Object.keys(cleanFlow).length > 0) {
      out.flow = cleanFlow;
    }
  }
  if (cfg.mcp) {
    const cleanMcp: Record<string, unknown> = {};
    for (const field of ALL_MCP_FIELDS) {
      if (cfg.mcp[field] !== undefined) cleanMcp[field] = cfg.mcp[field];
    }
    if (Object.keys(cleanMcp).length > 0) {
      out.mcp = cleanMcp;
    }
  }
  return JSON.stringify(out, null, 2) + "\n";
}

export function saveFlowDefaults(aihubHome: string, flowDefaults: FlowDefaults): string {
  const current = loadUserConfig(aihubHome);
  const cleaned: FlowDefaults = {};
  for (const field of ALL_FLOW_FIELDS) {
    const val = flowDefaults[field];
    if (val !== undefined && val.trim().length > 0) {
      cleaned[field] = validateFlowConfigValue(field, val);
    }
  }
  const next: UserConfig =
    Object.keys(cleaned).length > 0
      ? {
          defaults: current.defaults,
          flow: { ...(current.flow ?? {}), ...cleaned },
          ...(current.mcp ? { mcp: current.mcp } : {}),
        }
      : { defaults: current.defaults, ...(current.mcp ? { mcp: current.mcp } : {}) };
  return writeRawConfigAtomically(aihubHome, serializeUserConfig(next));
}

export function setUserConfigKey(aihubHome: string, rawKey: string, rawValue: string): string {
  const parsedKey = parseConfigKey(rawKey);
  const current = loadUserConfig(aihubHome);
  if (parsedKey.kind === "flow") {
    const value = validateFlowConfigValue(parsedKey.field, rawValue);
    const next: UserConfig = {
      defaults: current.defaults,
      flow: {
        ...(current.flow ?? {}),
        [parsedKey.field]: value,
      },
      ...(current.mcp ? { mcp: current.mcp } : {}),
    };
    return writeRawConfigAtomically(aihubHome, serializeUserConfig(next));
  }
  if (parsedKey.kind === "mcp") {
    const value = validateMcpConfigValue(parsedKey.field, rawValue);
    const next: UserConfig = {
      defaults: current.defaults,
      ...(current.flow ? { flow: current.flow } : {}),
      mcp: {
        ...(current.mcp ?? {}),
        [parsedKey.field]: value,
      },
    };
    return writeRawConfigAtomically(aihubHome, serializeUserConfig(next));
  }
  const { harness, field } = parsedKey;
  const value = validateConfigValue(harness, field, rawValue);
  const next: UserConfig = {
    defaults: {
      ...current.defaults,
      [harness]: {
        ...(current.defaults[harness] ?? {}),
        [field]: value,
      },
    },
    ...(current.flow ? { flow: current.flow } : {}),
    ...(current.mcp ? { mcp: current.mcp } : {}),
  };
  return writeRawConfigAtomically(aihubHome, serializeUserConfig(next));
}

export function unsetUserConfigKey(aihubHome: string, rawKey: string): boolean {
  const parsedKey = parseConfigKey(rawKey);
  const current = loadUserConfig(aihubHome);
  if (parsedKey.kind === "flow") {
    if (!current.flow || current.flow[parsedKey.field] === undefined) return false;
    const nextFlow: FlowDefaults = { ...current.flow };
    delete nextFlow[parsedKey.field];
    const next: UserConfig = {
      defaults: current.defaults,
      ...(Object.keys(nextFlow).length > 0 ? { flow: nextFlow } : {}),
      ...(current.mcp ? { mcp: current.mcp } : {}),
    };
    writeRawConfigAtomically(aihubHome, serializeUserConfig(next));
    return true;
  }
  if (parsedKey.kind === "mcp") {
    if (!current.mcp || current.mcp[parsedKey.field] === undefined) return false;
    const nextMcp: McpDefaults = { ...current.mcp };
    delete nextMcp[parsedKey.field];
    const next: UserConfig = {
      defaults: current.defaults,
      ...(current.flow ? { flow: current.flow } : {}),
      ...(Object.keys(nextMcp).length > 0 ? { mcp: nextMcp } : {}),
    };
    writeRawConfigAtomically(aihubHome, serializeUserConfig(next));
    return true;
  }
  const { harness, field } = parsedKey;
  const existing = current.defaults[harness];
  if (!existing || existing[field] === undefined) return false;
  const updatedHarness: HarnessDefaults = { ...existing };
  delete updatedHarness[field];
  const nextDefaults = { ...current.defaults };
  if (updatedHarness.model === undefined && updatedHarness.effort === undefined) {
    delete nextDefaults[harness];
  } else {
    nextDefaults[harness] = updatedHarness;
  }
  const next: UserConfig = {
    defaults: nextDefaults,
    ...(current.flow ? { flow: current.flow } : {}),
    ...(current.mcp ? { mcp: current.mcp } : {}),
  };
  writeRawConfigAtomically(aihubHome, serializeUserConfig(next));
  return true;
}

export interface RunConfigOptions {
  aihubHome: string;
  args: readonly string[];
  writeOut?: (s: string) => void;
}

export function runConfigCommand(opts: RunConfigOptions): number {
  const write = opts.writeOut ?? ((s: string) => process.stdout.write(s));
  const [sub, arg1, arg2, ...rest] = opts.args;

  if (!sub || sub === "show" || sub === "list") {
    if (arg1) {
      throw new Error(`Unexpected argument "${arg1}" for 'aihub config show'.`);
    }
    const cfg = loadUserConfig(opts.aihubHome);
    const filePath = configFilePath(opts.aihubHome);
    const exists = fs.existsSync(filePath);

    write(`Config file: ${filePath}${exists ? "" : " (not created yet — run 'aihub config init')"}\n\n`);
    const rows = ALL_HARNESSES.map((h) => {
      const saved = cfg.defaults[h];
      const model = saved?.model
        ? h === "claude"
          ? `${saved.model} (all roles)`
          : saved.model
        : BUILTIN_DISPLAY_DEFAULTS[h].model;
      const effort = saved?.effort ?? BUILTIN_DISPLAY_DEFAULTS[h].effort;
      const source = saved?.model || saved?.effort ? path.basename(filePath) : "built-in";
      return { harness: h, model, effort, source };
    });

    const hW = Math.max("HARNESS".length, ...rows.map((r) => r.harness.length));
    const mW = Math.max("EFFECTIVE MODEL".length, ...rows.map((r) => r.model.length));
    const eW = Math.max("EFFORT".length, ...rows.map((r) => r.effort.length));
    const header = `${"HARNESS".padEnd(hW)}  ${"EFFECTIVE MODEL".padEnd(mW)}  ${"EFFORT".padEnd(eW)}  SOURCE`;
    write(`${header}\n`);
    write(`${"-".repeat(header.length)}\n`);
    for (const r of rows) {
      write(`${r.harness.padEnd(hW)}  ${r.model.padEnd(mW)}  ${r.effort.padEnd(eW)}  ${r.source}\n`);
    }
    if (cfg.flow && Object.keys(cfg.flow).length > 0) {
      write(`\nFlow defaults (${path.basename(filePath)}):\n`);
      for (const field of ALL_FLOW_FIELDS) {
        if (cfg.flow[field] !== undefined) {
          write(`  flow.${field.padEnd(12)} ${cfg.flow[field]}\n`);
        }
      }
      if (cfg.flow.readOnlyMcp && Object.keys(cfg.flow.readOnlyMcp).length > 0) {
        const formatted = Object.entries(cfg.flow.readOnlyMcp)
          .map(([srv, tools]) => `${srv}:${tools.join(",")}`)
          .join("; ");
        write(`  flow.${"readOnlyMcp".padEnd(12)} ${formatted}\n`);
      } else if (cfg.flow.readOnlyMcpError) {
        write(`  flow.${"readOnlyMcp".padEnd(12)} (invalid: ${cfg.flow.readOnlyMcpError})\n`);
      }
    }
    if (cfg.mcp && Object.keys(cfg.mcp).length > 0) {
      write(`\nMCP defaults (${path.basename(filePath)}):\n`);
      for (const field of ALL_MCP_FIELDS) {
        if (cfg.mcp[field] !== undefined) {
          write(`  mcp.${field.padEnd(13)} ${cfg.mcp[field]}\n`);
        }
      }
    }
    return 0;
  }

  if (sub === "init") {
    const force = arg1 === "--force";
    if (arg1 && !force) {
      throw new Error(`Unknown flag "${arg1}" for 'aihub config init'. Expected optional --force.`);
    }
    if (arg2) {
      throw new Error(`Unexpected argument "${arg2}" for 'aihub config init'.`);
    }
    const res = initUserConfigFile(opts.aihubHome, force);
    if (!res.created) {
      write(`Config file already exists at ${res.path} (pass --force to overwrite).\n`);
      return 0;
    }
    write(`Created ${res.path} (mode 0600) with commented built-in defaults.\n`);
    write(`Uncomment any line to override, or run 'aihub config set <harness>.model <author/slug>'.\n`);
    return 0;
  }

  if (sub === "set") {
    if (!arg1 || !arg2 || rest.length > 0) {
      throw new Error(`Usage: aihub config set <harness>.model <author/slug> | <harness>.effort <level>`);
    }
    const savedPath = setUserConfigKey(opts.aihubHome, arg1, arg2);
    write(`Saved ${arg1} = ${arg2} in ${savedPath}\n`);
    return 0;
  }

  if (sub === "unset") {
    if (!arg1 || arg2 !== undefined) {
      throw new Error(`Usage: aihub config unset <harness>.model | <harness>.effort`);
    }
    const removed = unsetUserConfigKey(opts.aihubHome, arg1);
    write(removed ? `Cleared ${arg1}.\n` : `${arg1} was not set.\n`);
    return 0;
  }

  throw new Error(`Unknown 'aihub config' subcommand "${sub}". Expected: show, init, set, unset.`);
}
