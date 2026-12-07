import path from "node:path";
import { AGY_DEFAULT_CLIENT_MODEL } from "../adapters/agy.js";
import { CLAUDE_DEFAULT_TIERED_ROLES } from "../adapters/claude.js";
import { CODEX_DEFAULT_MODEL } from "../adapters/codex.js";
import { DSH_DEFAULT_MODEL } from "../adapters/dsh.js";
import { OPENCODE_DEFAULT_MODEL } from "../adapters/opencode.js";
import { scrubSecrets } from "../redact.js";

export type FlowCliBackend = "claude" | "codex" | "agy" | "dsh" | "opencode";
export type FlowBackend = "api" | FlowCliBackend;

export interface RoleSpec {
  backend: FlowBackend;
  model: string;
  effort?: string;
}

export type AutoRoleSpec = RoleSpec | { backend: "auto"; effort?: string };

export type FlowPresetName = "balanced" | "thorough";

export interface FlowPreset {
  name: FlowPresetName;
  description: string;
  planner: RoleSpec;
  reviewer: RoleSpec;
  implementer: AutoRoleSpec;
  verifier: RoleSpec;
}

export type FindingSeverity = "blocker" | "major" | "minor" | "followup";

export interface ReviewFinding {
  id: string;
  severity: FindingSeverity;
  location: string;
  issue: string;
  suggestion?: string;
}

export interface ReviewVerdict {
  verdict: "approve" | "revise" | "escalate";
  summary: string;
  findings: ReviewFinding[];
  normalizedFrom?: "revise";
}

export interface VerifyCriterion {
  criterion: string;
  status: "pass" | "fail" | "unverified";
  evidence: string;
}

export interface VerifyVerdict {
  verdict: "pass" | "fail";
  summary: string;
  criteria: VerifyCriterion[];
  findings: ReviewFinding[];
}

export interface StageCostRecord {
  stage: string;
  round: number;
  backend: FlowBackend;
  model: string;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  estimatedUsd: number;
  generationIds: string[];
  elapsedMs: number;
}

export interface ModelPricing {
  promptPerToken: number;
  completionPerToken: number;
}

export const AUTO_CLI_ORDER: readonly FlowCliBackend[] = [
  "codex",
  "claude",
  "opencode",
  "dsh",
  "agy",
];

const CLI_DEFAULT_ROLE: Record<FlowCliBackend, { model: string; effort?: string }> = {
  codex: { model: CODEX_DEFAULT_MODEL, effort: "medium" },
  claude: { model: CLAUDE_DEFAULT_TIERED_ROLES.sessionModel, effort: "medium" },
  opencode: { model: OPENCODE_DEFAULT_MODEL },
  dsh: { model: DSH_DEFAULT_MODEL, effort: "high" },
  agy: { model: AGY_DEFAULT_CLIENT_MODEL, effort: "medium" },
};

export interface SavedCliDefaults {
  model?: string;
  effort?: string;
}

const VALID_BACKENDS = new Set<FlowBackend>(["api", "claude", "codex", "agy", "dsh", "opencode"]);
const VALID_CLAUDE_EFFORTS = new Set(["low", "medium", "high", "max"]);
const VALID_STD_EFFORTS = new Set(["low", "medium", "high", "xhigh"]);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export const BUILTIN_PRESETS: Record<FlowPresetName, FlowPreset> = {
  balanced: {
    name: "balanced",
    description:
      "Medium-effort stack: Claude Opus plans, GPT-6.2 Sol reviews, installed aihub CLI builds (medium / config.jsonc), Gemini 4 Hydrogen verifies",
    planner: { backend: "api", model: "anthropic/claude-opus-5-5", effort: "medium" },
    reviewer: { backend: "api", model: "openai/gpt-6.2-sol", effort: "medium" },
    implementer: { backend: "auto" },
    verifier: { backend: "api", model: "google/gemini-4-hydrogen", effort: "medium" },
  },
  thorough: {
    name: "thorough",
    description:
      "High-rigor stack: Claude Opus @high plans, GPT-6 Astra @high reviews, aihub CLI @high builds, Claude Fable @high verifies",
    planner: { backend: "api", model: "anthropic/claude-opus-5-5", effort: "high" },
    reviewer: { backend: "api", model: "openai/gpt-6-astra", effort: "high" },
    implementer: { backend: "auto", effort: "high" },
    verifier: { backend: "api", model: "anthropic/claude-fable-5-2", effort: "high" },
  },
};

export function getPreset(name: string): FlowPreset {
  const key = name.trim().toLowerCase() as FlowPresetName;
  const preset = BUILTIN_PRESETS[key];
  if (!preset) {
    throw new Error(
      `Unknown preset "${name}". Available presets: ${Object.keys(BUILTIN_PRESETS).join(", ")}.`,
    );
  }
  return preset;
}

function validateEffortForBackend(backend: FlowBackend | "auto", effort: string): void {
  if (backend === "opencode") {
    throw new Error(`Backend "opencode" does not support an "@${effort}" effort suffix.`);
  }
  if (backend === "claude") {
    if (!VALID_CLAUDE_EFFORTS.has(effort)) {
      throw new Error(`Invalid effort "${effort}" for claude. Expected: low, medium, high, max.`);
    }
    return;
  }
  if (!VALID_STD_EFFORTS.has(effort)) {
    throw new Error(`Invalid effort "${effort}" for ${backend}. Expected: low, medium, high, xhigh.`);
  }
}

export function parseRoleSpec(raw: string): AutoRoleSpec {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('Invalid role spec "": expected "<backend>:<model>[@<effort>]" or "auto[@<effort>]".');
  }
  if (CONTROL_CHAR_RE.test(trimmed) || /\s/.test(trimmed)) {
    throw new Error(`Invalid role spec "${raw}": whitespace and control characters are not allowed.`);
  }
  if (trimmed === "auto" || trimmed.startsWith("auto@")) {
    const effort = trimmed.includes("@") ? trimmed.slice("auto@".length) : undefined;
    if (effort !== undefined) {
      if (!effort) throw new Error(`Invalid role spec "${raw}": empty effort suffix.`);
      validateEffortForBackend("auto", effort);
      return { backend: "auto", effort };
    }
    return { backend: "auto" };
  }

  const colonIdx = trimmed.indexOf(":");
  if (colonIdx <= 0) {
    throw new Error(
      `Invalid role spec "${raw}": expected "<backend>:<model>[@<effort>]" (backends: api, claude, codex, agy, dsh, opencode).`,
    );
  }
  const backendRaw = trimmed.slice(0, colonIdx) as FlowBackend;
  if (!VALID_BACKENDS.has(backendRaw)) {
    throw new Error(
      `Unknown backend "${backendRaw}" in role spec "${raw}". Expected: api, claude, codex, agy, dsh, opencode.`,
    );
  }
  const rest = trimmed.slice(colonIdx + 1);
  if (!rest) {
    throw new Error(`Invalid role spec "${raw}": missing model after "${backendRaw}:".`);
  }

  const atIdx = rest.lastIndexOf("@");
  let model = rest;
  let effort: string | undefined;
  if (atIdx >= 0) {
    model = rest.slice(0, atIdx);
    effort = rest.slice(atIdx + 1);
    if (!model) {
      throw new Error(`Invalid role spec "${raw}": missing model before "@${effort}".`);
    }
    if (!effort) {
      throw new Error(`Invalid role spec "${raw}": empty effort suffix.`);
    }
    validateEffortForBackend(backendRaw, effort);
  }

  return effort ? { backend: backendRaw, model, effort } : { backend: backendRaw, model };
}

export function formatRoleSpec(spec: AutoRoleSpec): string {
  if (spec.backend === "auto") {
    return spec.effort ? `auto@${spec.effort}` : "auto";
  }
  return spec.effort ? `${spec.backend}:${spec.model}@${spec.effort}` : `${spec.backend}:${spec.model}`;
}

export function resolveAutoImplementer(
  spec: AutoRoleSpec,
  findBinary: (binName: FlowCliBackend) => string | null,
  savedDefaults?: Partial<Record<FlowCliBackend, SavedCliDefaults>>,
): RoleSpec {
  if (spec.backend !== "auto") return spec;
  for (const candidate of AUTO_CLI_ORDER) {
    if (findBinary(candidate)) {
      const defaults = CLI_DEFAULT_ROLE[candidate];
      const saved = savedDefaults?.[candidate];
      const model = saved?.model ?? defaults.model;
      let effort =
        candidate === "opencode" ? undefined : (spec.effort ?? saved?.effort ?? defaults.effort);
      if (candidate === "claude" && effort === "xhigh") {
        effort = "max";
      }
      return effort
        ? { backend: candidate, model, effort }
        : { backend: candidate, model };
    }
  }
  throw new Error(
    `No supported coding CLI found on PATH (checked: ${AUTO_CLI_ORDER.join(", ")}). ` +
      "Install one (for example 'codex' or 'claude') or pass --implementer <backend>:<model>.",
  );
}

const VALID_SEVERITIES = new Set<FindingSeverity>(["blocker", "major", "minor", "followup"]);

function normalizeFindings(raw: unknown): ReviewFinding[] {
  if (!Array.isArray(raw)) return [];
  const out: ReviewFinding[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const rawSev = typeof rec.severity === "string" ? rec.severity.trim().toLowerCase() : "minor";
    const severity: FindingSeverity = VALID_SEVERITIES.has(rawSev as FindingSeverity)
      ? (rawSev as FindingSeverity)
      : "minor";
    const issue = typeof rec.issue === "string" ? rec.issue.trim() : "";
    if (!issue) continue;
    const id = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : `F${i + 1}`;
    const location =
      typeof rec.location === "string" && rec.location.trim() ? rec.location.trim() : "(unspecified)";
    const suggestion =
      typeof rec.suggestion === "string" && rec.suggestion.trim() ? rec.suggestion.trim() : undefined;
    out.push(suggestion ? { id, severity, location, issue, suggestion } : { id, severity, location, issue });
  }
  return out;
}

export function normalizeReviewVerdict(raw: unknown): ReviewVerdict {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Review verdict must be a JSON object.");
  }
  const rec = raw as Record<string, unknown>;
  const rawVerdict = typeof rec.verdict === "string" ? rec.verdict.trim().toLowerCase() : "";
  if (rawVerdict !== "approve" && rawVerdict !== "revise" && rawVerdict !== "escalate") {
    throw new Error(`Invalid review verdict "${String(rec.verdict)}": expected approve, revise, or escalate.`);
  }
  const summary =
    typeof rec.summary === "string" && rec.summary.trim()
      ? rec.summary.trim()
      : "No summary provided.";
  const findings = normalizeFindings(rec.findings);
  const hasBlocking = findings.some((f) => f.severity === "blocker" || f.severity === "major");

  if (rawVerdict === "revise" && !hasBlocking) {
    return {
      verdict: "approve",
      summary,
      findings,
      normalizedFrom: "revise",
    };
  }
  return { verdict: rawVerdict, summary, findings };
}

export function normalizeVerifyVerdict(raw: unknown): VerifyVerdict {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Verify verdict must be a JSON object.");
  }
  const rec = raw as Record<string, unknown>;
  const rawVerdict = typeof rec.verdict === "string" ? rec.verdict.trim().toLowerCase() : "";
  if (rawVerdict !== "pass" && rawVerdict !== "fail") {
    throw new Error(`Invalid verify verdict "${String(rec.verdict)}": expected pass or fail.`);
  }
  const summary =
    typeof rec.summary === "string" && rec.summary.trim()
      ? rec.summary.trim()
      : "No summary provided.";
  const findings = normalizeFindings(rec.findings);
  const criteria: VerifyCriterion[] = [];
  if (Array.isArray(rec.criteria)) {
    for (const item of rec.criteria) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const c = item as Record<string, unknown>;
      const criterion = typeof c.criterion === "string" ? c.criterion.trim() : "";
      if (!criterion) continue;
      const st = typeof c.status === "string" ? c.status.trim().toLowerCase() : "unverified";
      const status: VerifyCriterion["status"] =
        st === "pass" || st === "fail" || st === "unverified" ? st : "unverified";
      const evidence = typeof c.evidence === "string" ? c.evidence.trim() : "";
      criteria.push({ criterion, status, evidence });
    }
  }
  const hasFail =
    criteria.some((c) => c.status === "fail") ||
    findings.some((f) => f.severity === "blocker" || f.severity === "major");
  return {
    verdict: hasFail ? "fail" : rawVerdict,
    summary,
    criteria,
    findings,
  };
}

// Sensitive-path denylist shared by read_file, list_files, search_text, git_diff, and untracked snapshots.
// Narrowed for *credentials* and *secret* so real source files (e.g. src/credentials.ts) stay readable.
const ALWAYS_SECRET_EXTENSIONS = new Set([".pem", ".key", ".p12", ".pfx", ".kdbx"]);
const ALWAYS_SECRET_BASENAMES = new Set([".npmrc", ".pypirc", ".netrc"]);
const DATA_OR_CONFIG_EXTENSIONS = new Set([
  "",
  ".json",
  ".jsonc",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".txt",
  ".cfg",
  ".conf",
  ".xml",
  ".properties",
  ".env",
  ".csv",
]);

export function isSensitiveRepoPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
  if (!normalized) return false;
  if (normalized === ".git/config" || normalized.endsWith("/.git/config")) return true;

  const base = path.posix.basename(normalized);
  if (base === ".env" || base.startsWith(".env.")) return true;
  if (ALWAYS_SECRET_BASENAMES.has(base)) return true;
  if (base === "id_rsa" || base.startsWith("id_rsa.") || base === "id_ed25519" || base.startsWith("id_ed25519.")) {
    return true;
  }
  const ext = path.posix.extname(base);
  if (ALWAYS_SECRET_EXTENSIONS.has(ext)) return true;

  if (
    (base.includes("credential") || base.includes("secret")) &&
    DATA_OR_CONFIG_EXTENSIONS.has(ext)
  ) {
    return true;
  }
  return false;
}

export function withheldPathNotice(relPath: string): string {
  return `[WITHHELD: sensitive file "${relPath}" excluded by secret policy]`;
}

// Flow-only secret redaction patterns (leaves src/redact.ts scrubSecrets untouched).
// Best-effort defense in depth alongside the filename denylist — not a full DLP guarantee.
const FLOW_SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{30,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\b(?:sk_live|rk_live)_[A-Za-z0-9]{16,}\b/g,
  /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/g,
  /(\bBearer\s+)[A-Za-z0-9._~+/=-]{16,}\b/gi,
];

export function scrubFlowOutput(input: string, extraSecrets: readonly string[] = []): string {
  let out = scrubSecrets(input, extraSecrets);
  for (const pattern of FLOW_SECRET_PATTERNS) {
    out = out.replace(pattern, (match, prefix?: string) =>
      typeof prefix === "string" && /^Bearer\s+/i.test(prefix) ? `${prefix}[REDACTED]` : "[REDACTED]",
    );
  }
  return out;
}
