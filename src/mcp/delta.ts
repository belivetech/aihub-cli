import { scrubFlowOutput } from "../flow/spec.js";

export interface PriorFindingInput {
  id: string;
  severity: string;
  location: string;
  issue: string;
  suggestion?: string;
}

const MAX_PRIOR_FINDINGS = 100;
const MAX_LCS_CELLS = 2_000_000;
const DEFAULT_MAX_DELTA_CHARS = 24_000;
const ALLOWED_PRIOR_FINDING_KEYS = new Set(["id", "severity", "location", "issue", "suggestion"]);

export function parsePriorFindings(raw: unknown): PriorFindingInput[] {
  if (!Array.isArray(raw)) {
    throw new Error("Parameter 'prior_findings' must be an array of finding objects.");
  }
  if (raw.length > MAX_PRIOR_FINDINGS) {
    throw new Error(`Parameter 'prior_findings' exceeds maximum length of ${MAX_PRIOR_FINDINGS}.`);
  }
  return raw.map((item, idx) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`prior_findings[${idx}] must be an object.`);
    }
    const obj = item as Record<string, unknown>;
    for (const key of Object.keys(obj)) {
      if (!ALLOWED_PRIOR_FINDING_KEYS.has(key)) {
        throw new Error(`Unknown key "${key}" in prior_findings[${idx}].`);
      }
    }
    for (const req of ["id", "severity", "location", "issue"] as const) {
      if (typeof obj[req] !== "string" || !obj[req].trim()) {
        throw new Error(`prior_findings[${idx}].${req} must be a non-empty string.`);
      }
    }
    if (obj.suggestion !== undefined && typeof obj.suggestion !== "string") {
      throw new Error(`prior_findings[${idx}].suggestion must be a string when provided.`);
    }
    return {
      id: (obj.id as string).trim(),
      severity: (obj.severity as string).trim(),
      location: (obj.location as string).trim(),
      issue: (obj.issue as string).trim(),
      ...(typeof obj.suggestion === "string" && obj.suggestion.trim()
        ? { suggestion: obj.suggestion.trim() }
        : {}),
    };
  });
}

export function formatPriorFindings(
  findings: readonly PriorFindingInput[],
  extraSecrets: readonly string[] = [],
): string {
  if (findings.length === 0) return "(none)";
  return findings
    .map((f) => {
      const id = scrubFlowOutput(f.id, extraSecrets);
      const severity = scrubFlowOutput(f.severity, extraSecrets);
      const location = scrubFlowOutput(f.location, extraSecrets);
      const issue = scrubFlowOutput(f.issue, extraSecrets);
      const suggestion = f.suggestion ? scrubFlowOutput(f.suggestion, extraSecrets) : undefined;
      return suggestion
        ? `- [${id}] (${severity}) \`${location}\`: ${issue} — Suggested fix: ${suggestion}`
        : `- [${id}] (${severity}) \`${location}\`: ${issue}`;
    })
    .join("\n");
}

interface DiffOp {
  kind: " " | "-" | "+";
  line: string;
}

function computeLineOps(a: readonly string[], b: readonly string[]): DiffOp[] {
  // Trim common prefix and suffix first so large identical sections cost O(n).
  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) prefix++;

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
  const ops: DiffOp[] = [];

  for (let i = 0; i < prefix; i++) ops.push({ kind: " ", line: a[i]! });

  if (midA.length === 0) {
    for (const line of midB) ops.push({ kind: "+", line });
  } else if (midB.length === 0) {
    for (const line of midA) ops.push({ kind: "-", line });
  } else if (midA.length * midB.length > MAX_LCS_CELLS) {
    // Bounded fallback when the changed region is huge.
    for (const line of midA) ops.push({ kind: "-", line });
    for (const line of midB) ops.push({ kind: "+", line });
  } else {
    const m = midA.length;
    const n = midB.length;
    const dp = new Uint32Array((m + 1) * (n + 1));
    const stride = n + 1;
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (midA[i] === midB[j]) {
          dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)]! + 1;
        } else {
          const down = dp[(i + 1) * stride + j]!;
          const right = dp[i * stride + (j + 1)]!;
          dp[i * stride + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        ops.push({ kind: " ", line: midA[i]! });
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + (j + 1)]!) {
        ops.push({ kind: "-", line: midA[i]! });
        i++;
      } else {
        ops.push({ kind: "+", line: midB[j]! });
        j++;
      }
    }
    while (i < m) ops.push({ kind: "-", line: midA[i++]! });
    while (j < n) ops.push({ kind: "+", line: midB[j++]! });
  }

  for (let i = a.length - suffix; i < a.length; i++) ops.push({ kind: " ", line: a[i]! });
  return ops;
}

/**
 * Produces a bounded, zero-dependency unified-style line diff between `priorPlanMd`
 * and `currentPlanMd` with 2 lines of context around changed hunks.
 */
export function buildPlanDelta(
  priorPlanMd: string,
  currentPlanMd: string,
  maxChars = DEFAULT_MAX_DELTA_CHARS,
): string {
  const normPrior = priorPlanMd.replace(/\r\n/g, "\n");
  const normCurrent = currentPlanMd.replace(/\r\n/g, "\n");
  if (normPrior.trim() === normCurrent.trim()) {
    return "(no textual changes since prior round)";
  }

  const a = normPrior.split("\n");
  const b = normCurrent.split("\n");
  const ops = computeLineOps(a, b);

  // Mark indices within 2 lines of any insertion/deletion.
  const keep = new Uint8Array(ops.length);
  const context = 2;
  for (let i = 0; i < ops.length; i++) {
    if (ops[i]!.kind !== " ") {
      const start = Math.max(0, i - context);
      const end = Math.min(ops.length - 1, i + context);
      for (let k = start; k <= end; k++) keep[k] = 1;
    }
  }

  const out: string[] = [];
  let inHunk = false;
  for (let i = 0; i < ops.length; i++) {
    if (!keep[i]) {
      inHunk = false;
      continue;
    }
    if (!inHunk) {
      if (out.length > 0) out.push("@@ ... @@");
      inHunk = true;
    }
    const op = ops[i]!;
    out.push(`${op.kind}${op.line}`);
  }

  if (out.length === 0) return "(no textual changes since prior round)";
  const joined = out.join("\n");
  if (joined.length <= maxChars) return joined;
  return `${joined.slice(0, maxChars)}\n... [plan delta truncated at ${maxChars} chars]`;
}
