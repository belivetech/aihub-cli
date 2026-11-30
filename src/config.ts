import fs from "node:fs";
import path from "node:path";

export type ConfigHarnessName = "claude" | "codex" | "dsh" | "opencode" | "agy";

export interface HarnessDefaults {
  model?: string;
  effort?: string;
}

export interface UserConfig {
  defaults: Partial<Record<ConfigHarnessName, HarnessDefaults>>;
}

const ALL_HARNESSES: readonly ConfigHarnessName[] = ["claude", "codex", "dsh", "opencode", "agy"];
const VALID_HARNESSES = new Set<ConfigHarnessName>(ALL_HARNESSES);
const EFFORT_HARNESSES = new Set<ConfigHarnessName>(["claude", "codex", "dsh", "agy"]);
const VALID_CLAUDE_EFFORTS = new Set(["low", "medium", "high", "max"]);
const VALID_STD_EFFORTS = new Set(["low", "medium", "high", "xhigh"]);
const CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/;

const BUILTIN_DISPLAY_DEFAULTS: Record<ConfigHarnessName, { model: string; effort: string }> = {
  claude: { model: "tiered (opus-5-5 / sonnet-5-5 / haiku-5-5 / fable-5-2)", effort: "(claude default)" },
  codex: { model: "openai/gpt-6.1-sol", effort: "low" },
  dsh: { model: "qwen/qwen3.8-flash", effort: "high" },
  opencode: { model: "deepseek/deepseek-v4-pro", effort: "-" },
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
      // Built-in default is tiered:
      //   opus:   anthropic/claude-opus-5-5
      //   sonnet: anthropic/claude-sonnet-5-5
      //   haiku:  anthropic/claude-haiku-5-5
      //   fable:  anthropic/claude-fable-5-2
      // Uncomment "model" to pin all roles to one model:
      // "model": "anthropic/claude-sonnet-5-5",
      // "effort": "high"
    },
    "codex": {
      // "model": "openai/gpt-6.1-sol",
      // "effort": "low"
    },
    "dsh": {
      // "model": "qwen/qwen3.8-flash",
      // "effort": "high"
    },
    "opencode": {
      // "model": "deepseek/deepseek-v4-pro"
    },
    "agy": {
      // "model": "gemini-4-argon-medium",
      // "effort": "medium"
    }
  }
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

function parseConfigKey(rawKey: string): { harness: ConfigHarnessName; field: "model" | "effort" } {
  const parts = rawKey.trim().split(".");
  if (parts.length !== 2) {
    throw new Error(
      `Invalid config key "${rawKey}". Expected "<harness>.model" or "<harness>.effort" (harnesses: claude, codex, dsh, opencode, agy).`,
    );
  }
  const [rawHarness, rawField] = parts as [string, string];
  if (!VALID_HARNESSES.has(rawHarness as ConfigHarnessName)) {
    throw new Error(
      `Unknown harness "${rawHarness}" in config key "${rawKey}". Expected one of: claude, codex, dsh, opencode, agy.`,
    );
  }
  const harness = rawHarness as ConfigHarnessName;
  if (rawField !== "model" && rawField !== "effort") {
    throw new Error(`Unknown config field "${rawField}" in "${rawKey}". Expected "model" or "effort".`);
  }
  if (rawField === "effort" && !EFFORT_HARNESSES.has(harness)) {
    throw new Error(`"${harness}.effort" is not supported. Effort defaults apply to: claude, codex, dsh, agy.`);
  }
  return { harness, field: rawField };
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
  return { defaults };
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

export function setUserConfigKey(aihubHome: string, rawKey: string, rawValue: string): string {
  const { harness, field } = parseConfigKey(rawKey);
  const value = validateConfigValue(harness, field, rawValue);
  const current = loadUserConfig(aihubHome);
  const next: UserConfig = {
    defaults: {
      ...current.defaults,
      [harness]: {
        ...(current.defaults[harness] ?? {}),
        [field]: value,
      },
    },
  };
  return writeRawConfigAtomically(aihubHome, JSON.stringify(next, null, 2) + "\n");
}

export function unsetUserConfigKey(aihubHome: string, rawKey: string): boolean {
  const { harness, field } = parseConfigKey(rawKey);
  const current = loadUserConfig(aihubHome);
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
  writeRawConfigAtomically(aihubHome, JSON.stringify({ defaults: nextDefaults }, null, 2) + "\n");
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
