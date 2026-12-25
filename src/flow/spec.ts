import path from "node:path";
import { AGY_DEFAULT_CLIENT_MODEL } from "../adapters/agy.js";
import { CLAUDE_DEFAULT_TIERED_ROLES } from "../adapters/claude.js";
import { CODEX_DEFAULT_MODEL } from "../adapters/codex.js";
import { DSH_DEFAULT_MODEL } from "../adapters/dsh.js";
import { OPENCODE_DEFAULT_MODEL } from "../adapters/opencode.js";
import { scrubSecrets } from "../redact.js";

export type FlowCliBackend = "claude" | "codex" | "agy" | "dsh" | "opencode";
export type ReadOnlyCliBackend = "codex" | "claude" | "agy";
export type FlowBackend = "api" | FlowCliBackend;

export type ReadOnlyMcpAllowlist = Record<string, string[]>;

export interface AcceptanceCriterionItem {
  id: string;
  text: string;
}

export function supportsReadOnlyCliStage(backend: FlowBackend): backend is ReadOnlyCliBackend {
  return backend === "codex" || backend === "claude" || backend === "agy";
}

export function formatReadOnlyMcpSummary(readOnlyMcp?: ReadOnlyMcpAllowlist): string {
  if (!readOnlyMcp) return "MCP disabled";
  const entries = Object.entries(readOnlyMcp)
    .filter(([, tools]) => tools.length > 0)
    .sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return "MCP disabled";
  return `MCP allowlist: ${entries.map(([srv, tools]) => `${srv}:${tools.join(",")}`).join("; ")}`;
}

export function readOnlyPermissionSummary(
  backend: ReadOnlyCliBackend,
  readOnlyMcp?: ReadOnlyMcpAllowlist,
): string {
  const mcp = formatReadOnlyMcpSummary(readOnlyMcp);
  switch (backend) {
    case "codex":
      return `codex exec -s read-only (ephemeral CODEX_HOME, untrusted project, hooks/plugins off; ${mcp})`;
    case "claude":
      return `claude -p --permission-mode dontAsk --setting-sources "" (Read/Glob/Grep only; ${mcp})`;
    case "agy":
      return `agy --sandbox --input-format stream-json (ephemeral HOME, write/command/web denied; ${mcp})`;
  }
}

const MCP_IDENT_RE = /^[A-Za-z0-9._-]+$/;

export function parseRoMcpFlag(raw: string): { server: string; tools: string[] } {
  const trimmed = raw.trim();
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx <= 0 || colonIdx === trimmed.length - 1) {
    throw new Error(
      `Invalid --ro-mcp value "${raw}": expected "<server>:<tool1,tool2>" (explicit tool names required; wildcards are not allowed).`,
    );
  }
  const server = trimmed.slice(0, colonIdx).trim();
  const toolsPart = trimmed.slice(colonIdx + 1).trim();
  if (!MCP_IDENT_RE.test(server)) {
    throw new Error(
      `Invalid MCP server name "${server}" in --ro-mcp "${raw}": expected letters, digits, ".", "_", or "-".`,
    );
  }
  const tools = toolsPart
    .split(",")
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  if (tools.length === 0) {
    throw new Error(`Invalid --ro-mcp value "${raw}": specify at least one explicit tool name after "${server}:".`);
  }
  for (const tool of tools) {
    if (!MCP_IDENT_RE.test(tool)) {
      throw new Error(
        `Invalid MCP tool name "${tool}" in --ro-mcp "${raw}": wildcards and special characters are not allowed.`,
      );
    }
  }
  return { server, tools: [...new Set(tools)] };
}

export function validateReadOnlyMcpAllowlist(raw: unknown, sourceLabel: string): ReadOnlyMcpAllowlist {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Invalid ${sourceLabel}: expected an object mapping "<server>" to an array of tool names.`);
  }
  const out: ReadOnlyMcpAllowlist = {};
  for (const [serverRaw, toolsRaw] of Object.entries(raw as Record<string, unknown>)) {
    const server = serverRaw.trim();
    if (!MCP_IDENT_RE.test(server)) {
      throw new Error(
        `Invalid ${sourceLabel}: server name "${serverRaw}" must contain only letters, digits, ".", "_", or "-".`,
      );
    }
    if (!Array.isArray(toolsRaw) || toolsRaw.length === 0) {
      throw new Error(
        `Invalid ${sourceLabel}.${server}: expected a non-empty array of explicit read-only tool names.`,
      );
    }
    const dedup = new Set<string>();
    for (const item of toolsRaw) {
      if (typeof item !== "string" || !MCP_IDENT_RE.test(item.trim())) {
        throw new Error(
          `Invalid ${sourceLabel}.${server}: tool name "${String(item)}" must be an explicit identifier (no wildcards or whitespace).`,
        );
      }
      dedup.add(item.trim());
    }
    out[server] = [...dedup];
  }
  return out;
}

export function mergeRoMcpFlags(flags: readonly string[]): ReadOnlyMcpAllowlist | undefined {
  if (flags.length === 0) return undefined;
  const merged: Record<string, Set<string>> = {};
  for (const raw of flags) {
    const { server, tools } = parseRoMcpFlag(raw);
    if (!merged[server]) merged[server] = new Set<string>();
    for (const t of tools) merged[server]!.add(t);
  }
  const out: ReadOnlyMcpAllowlist = {};
  for (const [srv, set] of Object.entries(merged)) {
    out[srv] = [...set];
  }
  return out;
}

export const REVIEW_VERDICT_JSON_SCHEMA = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["approve", "revise", "escalate"] },
    summary: { type: "string" },
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          severity: { type: "string", enum: ["blocker", "major", "minor", "followup"] },
          location: { type: "string" },
          issue: { type: "string" },
          suggestion: { type: "string" },
        },
        required: ["id", "severity", "location", "issue", "suggestion"],
        additionalProperties: false,
      },
    },
  },
  required: ["verdict", "summary", "findings"],
  additionalProperties: false,
} as const;

export const VERIFY_VERDICT_JSON_SCHEMA = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["pass", "fail"] },
    summary: { type: "string" },
    criteria: {
      type: "array",
      items: {
        type: "object",
        properties: {
          criterion: { type: "string" },
          status: { type: "string", enum: ["pass", "fail", "unverified"] },
          evidence: { type: "string" },
        },
        required: ["criterion", "status", "evidence"],
        additionalProperties: false,
      },
    },
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          severity: { type: "string", enum: ["blocker", "major", "minor", "followup"] },
          location: { type: "string" },
          issue: { type: "string" },
          suggestion: { type: "string" },
        },
        required: ["id", "severity", "location", "issue", "suggestion"],
        additionalProperties: false,
      },
    },
  },
  required: ["verdict", "summary", "criteria", "findings"],
  additionalProperties: false,
} as const;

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
  verdict: "pass" | "fail" | "unverified";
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
  cacheWriteTokens?: number;
  estimatedUsd: number;
  generationIds: string[];
  elapsedMs: number;
}

export interface ModelPricing {
  promptPerToken: number;
  completionPerToken: number;
  /** Per-token price for cached prompt (cache-read) tokens, when the catalogue publishes one. */
  cachedPromptPerToken?: number;
  /** Per-token price for prompt cache creation (cache-write) tokens, when the catalogue publishes one. */
  cacheWritePerToken?: number;
}

export const AUTO_CLI_ORDER: readonly FlowCliBackend[] = [
  "codex",
  "claude",
  "opencode",
  "dsh",
  "agy",
];

export const CLI_DEFAULT_ROLE: Record<FlowCliBackend, { model: string; effort?: string }> = {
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
// The api backend sends reasoning_effort to AI Hub as given; "minimal" is accepted there (Gemini Helium) and refused
// by AI Hub with a clear message on a model that lacks it.
const VALID_API_EFFORTS = new Set(["minimal", ...VALID_STD_EFFORTS]);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export const BUILTIN_PRESETS: Record<FlowPresetName, FlowPreset> = {
  balanced: {
    name: "balanced",
    description:
      "Medium-effort stack: Claude Opus plans, GPT-6.3 Astra reviews, installed aihub CLI builds (medium / config.jsonc), Gemini Helium verifies",
    planner: { backend: "api", model: "anthropic/claude-opus-5-6", effort: "medium" },
    reviewer: { backend: "api", model: "openai/gpt-6.3-astra", effort: "medium" },
    implementer: { backend: "auto" },
    verifier: { backend: "api", model: "google/gemini-helium", effort: "medium" },
  },
  thorough: {
    name: "thorough",
    description:
      "High-rigor stack: Claude Opus @high plans, GPT-6.3 Astra @high reviews, aihub CLI @high builds, Claude Fable @high verifies",
    planner: { backend: "api", model: "anthropic/claude-opus-5-6", effort: "high" },
    reviewer: { backend: "api", model: "openai/gpt-6.3-astra", effort: "high" },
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
  if (backend === "api") {
    if (!VALID_API_EFFORTS.has(effort)) {
      throw new Error(`Invalid effort "${effort}" for api. Expected: minimal, low, medium, high, xhigh.`);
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

export interface ParsedAcceptanceCriteria {
  sectionPresent: boolean;
  items: AcceptanceCriterionItem[];
}

export function parseAcceptanceCriteriaSection(planMarkdown: string): ParsedAcceptanceCriteria {
  const lines = planMarkdown.split(/\r?\n/);
  let sectionPresent = false;
  let inSection = false;
  let inFence = false;
  const rawItems: Array<{ explicitId: string | null; text: string }> = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    if (/^##\s+/.test(trimmed)) {
      if (inSection) break;
      if (/^##\s+acceptance\s+criteria\b/i.test(trimmed)) {
        sectionPresent = true;
        inSection = true;
      }
      continue;
    }
    if (!inSection || !trimmed) continue;

    // Match bullet (`- `, `* `, `+ `, `- [ ] `) or numbered (`1. `, `1) `) items,
    // OR plain lines starting with an explicit ACn label (`AC1: ...`, `**AC1:** ...`, `[AC1] ...`),
    // OR markdown table rows starting with `| AC1 | ... |`.
    const explicitIdRe = /^\*{0,2}\[?(AC\d+)\]?(?:[:.)\-–—]\*{1,2}|\*{0,2}\s*[:.)\-–—]|\*{0,2}\s+)\s*(.+)$/i;
    const listMatch = /^(?:[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)(.+)$/.exec(trimmed);
    let body: string | null = null;
    let explicitId: string | null = null;

    if (listMatch && listMatch[1]) {
      body = listMatch[1].trim();
      const explicitMatch = explicitIdRe.exec(body);
      if (explicitMatch && explicitMatch[1] && explicitMatch[2]) {
        explicitId = explicitMatch[1].toUpperCase();
        body = explicitMatch[2].trim();
      }
    } else {
      // Plain `AC1: ...` / `**AC1:** ...` / `[AC1] ...` / `### AC1: ...` line (no bullet prefix)
      const withoutSubheading = trimmed.replace(/^#{3,6}\s+/, "");
      const plainExplicit = explicitIdRe.exec(withoutSubheading);
      if (plainExplicit && plainExplicit[1] && plainExplicit[2]) {
        explicitId = plainExplicit[1].toUpperCase();
        body = plainExplicit[2].trim();
      } else if (trimmed.startsWith("|")) {
        // Markdown table row: `| AC1 | description |`
        const cells = trimmed
          .split("|")
          .slice(1, -1)
          .map((c) => c.trim());
        if (cells.length >= 2) {
          const cellId = /^\*{0,2}\[?(AC\d+)\]?\*{0,2}$/i.exec(cells[0]!);
          const desc = cells.slice(1).join(" — ").trim();
          if (cellId && cellId[1] && desc && !/^[-:\s|]+$/.test(desc)) {
            explicitId = cellId[1].toUpperCase();
            body = desc;
          }
        }
      }
    }

    if (!body) continue;
    rawItems.push({ explicitId, text: body });
  }

  // Reserve explicit IDs first so unlabeled items and colliding duplicate IDs never reuse an ACn ID
  const reservedIds = new Set<string>();
  for (const item of rawItems) {
    if (item.explicitId) reservedIds.add(item.explicitId);
  }
  const emittedIds = new Set<string>();
  let nextSeq = 1;
  const nextUniqueId = (): string => {
    while (reservedIds.has(`AC${nextSeq}`) || emittedIds.has(`AC${nextSeq}`)) {
      nextSeq++;
    }
    const id = `AC${nextSeq}`;
    nextSeq++;
    return id;
  };

  const items: AcceptanceCriterionItem[] = [];
  for (const item of rawItems) {
    let id: string;
    if (item.explicitId && !emittedIds.has(item.explicitId)) {
      id = item.explicitId;
    } else {
      id = nextUniqueId();
    }
    emittedIds.add(id);
    items.push({ id, text: item.text });
  }
  return { sectionPresent, items };
}

export function extractAcceptanceCriteria(planMarkdown: string): AcceptanceCriterionItem[] {
  return parseAcceptanceCriteriaSection(planMarkdown).items;
}

function extractExplicitAcIds(text: string): string[] {
  const matches = text.match(/\bAC\d+\b/gi) ?? [];
  return [...new Set(matches.map((m) => m.toUpperCase()))];
}

/**
 * Strict exact-ID matching for plan-defined acceptance criteria.
 * When `plan.md` defines acceptance criteria, every required criterion MUST be
 * covered by a distinct verdict entry citing its exact `ACn` ID (never fuzzy
 * substring or token-overlap prose matching).
 */
function criterionMatchesExpected(
  reported: string,
  expected: AcceptanceCriterionItem,
): boolean {
  const explicitIds = extractExplicitAcIds(reported);
  const expectedId = expected.id.trim().toUpperCase();
  return explicitIds.length === 1 && explicitIds[0] === expectedId;
}

/**
 * Maximum bipartite matching (Kuhn's augmenting path) ensuring every expected
 * acceptance criterion maps to a DISTINCT reported verdict criterion entry.
 */
function findMissingCriteriaDistinct(
  expectedCriteria: readonly AcceptanceCriterionItem[],
  reportedCriteria: readonly VerifyCriterion[],
): AcceptanceCriterionItem[] {
  const adj: number[][] = expectedCriteria.map((exp) => {
    const edges: number[] = [];
    for (let j = 0; j < reportedCriteria.length; j++) {
      if (criterionMatchesExpected(reportedCriteria[j]!.criterion, exp)) {
        edges.push(j);
      }
    }
    return edges;
  });

  // matchRight[j] = index of expectedCriteria matched to reportedCriteria[j]
  const matchRight = new Array<number>(reportedCriteria.length).fill(-1);
  const tryAugment = (leftIdx: number, seen: Set<number>): boolean => {
    for (const rightIdx of adj[leftIdx]!) {
      if (seen.has(rightIdx)) continue;
      seen.add(rightIdx);
      if (matchRight[rightIdx] === -1 || tryAugment(matchRight[rightIdx]!, seen)) {
        matchRight[rightIdx] = leftIdx;
        return true;
      }
    }
    return false;
  };

  const matchedLeft = new Set<number>();
  for (let i = 0; i < expectedCriteria.length; i++) {
    if (tryAugment(i, new Set<number>())) {
      matchedLeft.add(i);
    }
  }

  const missing: AcceptanceCriterionItem[] = [];
  for (let i = 0; i < expectedCriteria.length; i++) {
    if (!matchedLeft.has(i)) missing.push(expectedCriteria[i]!);
  }
  return missing;
}

function validateStrictFindingsArray(raw: unknown, label: string): void {
  if (!Array.isArray(raw)) {
    throw new Error(`${label} must include a "findings" array.`);
  }
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`${label}.findings[${i}] must be a JSON object.`);
    }
    const rec = item as Record<string, unknown>;
    const sev = typeof rec.severity === "string" ? rec.severity.trim().toLowerCase() : "";
    if (!VALID_SEVERITIES.has(sev as FindingSeverity)) {
      throw new Error(
        `${label}.findings[${i}].severity "${String(rec.severity)}" must be blocker, major, minor, or followup.`,
      );
    }
    if (typeof rec.location !== "string" || !rec.location.trim()) {
      throw new Error(`${label}.findings[${i}].location must be a non-empty string.`);
    }
    if (typeof rec.issue !== "string" || !rec.issue.trim()) {
      throw new Error(`${label}.findings[${i}].issue must be a non-empty string.`);
    }
  }
}

export function validateStrictReviewVerdictRaw(raw: unknown): ReviewVerdict {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Review verdict must be a JSON object.");
  }
  const rec = raw as Record<string, unknown>;
  const rawVerdict = typeof rec.verdict === "string" ? rec.verdict.trim().toLowerCase() : "";
  if (rawVerdict !== "approve" && rawVerdict !== "revise" && rawVerdict !== "escalate") {
    throw new Error(`Invalid review verdict "${String(rec.verdict)}": expected approve, revise, or escalate.`);
  }
  if (typeof rec.summary !== "string" || !rec.summary.trim()) {
    throw new Error('Review verdict must include a non-empty "summary" string.');
  }
  validateStrictFindingsArray(rec.findings, "Review verdict");
  const rawFindings = rec.findings as unknown[];
  if (rawVerdict === "revise" && rawFindings.length === 0) {
    throw new Error(
      'Review verdict returned "revise" with empty "findings"; refusing to normalize a missing-findings revise into approve.',
    );
  }
  return normalizeReviewVerdict(raw);
}

export function validateStrictVerifyVerdictRaw(
  raw: unknown,
  expectedCriteria: readonly AcceptanceCriterionItem[] = [],
): VerifyVerdict {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Verify verdict must be a JSON object.");
  }
  const rec = raw as Record<string, unknown>;
  const rawVerdict = typeof rec.verdict === "string" ? rec.verdict.trim().toLowerCase() : "";
  if (rawVerdict !== "pass" && rawVerdict !== "fail") {
    throw new Error(`Invalid verify verdict "${String(rec.verdict)}": expected pass or fail.`);
  }
  if (typeof rec.summary !== "string" || !rec.summary.trim()) {
    throw new Error('Verify verdict must include a non-empty "summary" string.');
  }
  validateStrictFindingsArray(rec.findings, "Verify verdict");
  if (!Array.isArray(rec.criteria)) {
    throw new Error('Verify verdict must include a "criteria" array.');
  }
  for (let i = 0; i < rec.criteria.length; i++) {
    const item = rec.criteria[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`Verify verdict.criteria[${i}] must be a JSON object.`);
    }
    const c = item as Record<string, unknown>;
    if (typeof c.criterion !== "string" || !c.criterion.trim()) {
      throw new Error(`Verify verdict.criteria[${i}].criterion must be a non-empty string.`);
    }
    const st = typeof c.status === "string" ? c.status.trim().toLowerCase() : "";
    if (st !== "pass" && st !== "fail" && st !== "unverified") {
      throw new Error(
        `Verify verdict.criteria[${i}].status "${String(c.status)}" must be pass, fail, or unverified.`,
      );
    }
    if (typeof c.evidence !== "string") {
      throw new Error(`Verify verdict.criteria[${i}].evidence must be a string.`);
    }
  }

  const normalized = normalizeVerifyVerdict(raw);

  // Reject any single verdict entry that conflates multiple distinct ACn IDs (e.g. "AC1 and AC2")
  // and reject duplicate ACn IDs across separate verdict entries.
  const seenAcIds = new Set<string>();
  for (let i = 0; i < normalized.criteria.length; i++) {
    const ids = extractExplicitAcIds(normalized.criteria[i]!.criterion);
    if (ids.length > 1) {
      throw new Error(
        `Verify verdict.criteria[${i}] combines multiple acceptance criteria (${ids.join(", ")}); report one distinct entry per criterion.`,
      );
    }
    if (ids.length === 1) {
      const id = ids[0]!;
      if (seenAcIds.has(id)) {
        throw new Error(
          `Verify verdict.criteria[${i}] duplicates acceptance criterion ID ${id}; report each acceptance criterion ID at most once.`,
        );
      }
      seenAcIds.add(id);
    }
  }

  if (expectedCriteria.length > 0) {
    const seenExpectedIds = new Set<string>();
    for (const exp of expectedCriteria) {
      const normId = exp.id.trim().toUpperCase();
      if (normId && seenExpectedIds.has(normId)) {
        throw new Error(
          `Expected acceptance criteria contain duplicate ID ${normId}; every acceptance criterion must have a unique ID.`,
        );
      }
      if (normId) seenExpectedIds.add(normId);
    }
    const missing = findMissingCriteriaDistinct(expectedCriteria, normalized.criteria);
    if (missing.length > 0) {
      throw new Error(
        `Verify verdict is missing a distinct criterion entry for required acceptance criteria from plan.md: ${missing.map((m) => `${m.id} (${m.text})`).join("; ")}`,
      );
    }
  } else if (rawVerdict === "pass" && normalized.criteria.length === 0) {
    throw new Error(
      'Verify verdict returned "pass" with an empty "criteria" array; report at least one verified acceptance criterion with evidence.',
    );
  }

  return normalized;
}

export function extractJsonObjectFromText(rawText: string): unknown {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error("Expected JSON output but received empty text.");
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    // Try ```json ... ``` fenced block
    const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
    if (fence && fence[1]) {
      try {
        return JSON.parse(fence[1].trim());
      } catch {
        // fall through to brace scan
      }
    }
    const firstBrace = trimmed.indexOf("{");
    const lastBrace = trimmed.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
    }
    throw new Error(`Could not extract valid JSON object from CLI output: ${trimmed.slice(0, 200)}`);
  }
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
