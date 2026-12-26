import fs from "node:fs";
import path from "node:path";
import { isSensitiveRepoPath, type ReviewFinding } from "../flow/spec.js";
import { isWithinWorkspaceRoot } from "./snapshot.js";

export type AnchorStatus = true | false | "uncheckable";

export interface AnchoredFinding extends ReviewFinding {
  anchored: AnchorStatus;
  anchor_note?: string;
}

export interface AnchoringSummary {
  anchored: number;
  unanchored: number;
  uncheckable: number;
}

const MAX_ANCHOR_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB

interface ParsedLocation {
  kind: "file" | "non_file";
  rawPath?: string;
  startLine?: number;
  endLine?: number;
}

/**
 * Parses a finding's `location` string into a candidate file path and optional 1-based line range.
 * Recognizes formats such as:
 *   - `src/app.ts:42`
 *   - `src/app.ts:42-58`
 *   - `src/app.ts#L42` / `src/app.ts#L42-L58`
 *   - `src/app.ts`
 * Non-file headings/sections (e.g. `## Acceptance Criteria`, `Verification Commands`, `Scope`)
 * return `{ kind: "non_file" }`.
 */
export function parseFindingLocation(rawLocation: string): ParsedLocation {
  let trimmed = rawLocation.trim();
  // Strip surrounding backticks or quotes if the model formatted the location as inline code.
  if (
    (trimmed.startsWith("`") && trimmed.endsWith("`")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (!trimmed || trimmed.startsWith("#") || trimmed.includes("\0") || trimmed.includes("\n")) {
    return { kind: "non_file" };
  }

  let startLine: number | undefined;
  let endLine: number | undefined;
  let candidate = trimmed;

  const colonRange = /:(\d+)(?:-(\d+))?$/.exec(candidate);
  const hashRange = /#L(\d+)(?:-L?(\d+))?$/i.exec(candidate);
  if (colonRange) {
    startLine = Number.parseInt(colonRange[1]!, 10);
    if (colonRange[2]) endLine = Number.parseInt(colonRange[2], 10);
    candidate = candidate.slice(0, colonRange.index).trim();
  } else if (hashRange) {
    startLine = Number.parseInt(hashRange[1]!, 10);
    if (hashRange[2]) endLine = Number.parseInt(hashRange[2], 10);
    candidate = candidate.slice(0, hashRange.index).trim();
  }

  if (!candidate) return { kind: "non_file" };

  // Strip a trailing punctuation/parenthetical label only if no slash/dot would be confused:
  // If no line range was matched and the string looks like a prose section title (no path
  // separator and no file extension, e.g. "Verification Commands" or "Scope"), treat as non-file.
  const hasSlash = candidate.includes("/") || candidate.includes("\\");
  const hasDot = path.basename(candidate).includes(".");
  if (!hasSlash && !hasDot) {
    return { kind: "non_file" };
  }
  // Reject prose descriptions containing spaces when there's no path separator and no line anchor.
  if (!hasSlash && /\s/.test(candidate) && startLine === undefined) {
    return { kind: "non_file" };
  }

  return {
    kind: "file",
    rawPath: candidate,
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
  };
}

function countFileLines(content: string): number {
  if (content.length === 0) return 0;
  const parts = content.split(/\r?\n/);
  return content.endsWith("\n") ? parts.length - 1 : parts.length;
}

function checkOneFinding(
  realRoot: string,
  finding: ReviewFinding,
  lineCountCache: Map<string, number | "too_large" | "not_a_file">,
): { anchored: AnchorStatus; anchor_note?: string } {
  const parsed = parseFindingLocation(finding.location);
  if (parsed.kind === "non_file" || !parsed.rawPath) {
    return { anchored: "uncheckable", anchor_note: "non_file_location" };
  }

  // Normalize POSIX-style leading "./" and reject absolute paths outside workspace or ".." escapes.
  const normalizedInput = parsed.rawPath.replace(/\\/g, "/");
  const absCandidate = path.isAbsolute(normalizedInput)
    ? path.resolve(normalizedInput)
    : path.resolve(realRoot, normalizedInput);

  if (!isWithinWorkspaceRoot(realRoot, absCandidate)) {
    return { anchored: "uncheckable", anchor_note: "outside_workspace" };
  }

  const lexicalRel = path.relative(realRoot, absCandidate).split(path.sep).join("/");
  if (!lexicalRel || isSensitiveRepoPath(lexicalRel)) {
    return { anchored: "uncheckable", anchor_note: "sensitive_path_withheld" };
  }

  // Verify the path exists without following a symlink outside realRoot or into a sensitive path.
  let realFile: string;
  try {
    realFile = fs.realpathSync(absCandidate);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { anchored: false, anchor_note: "file_not_found" };
    }
    return { anchored: "uncheckable", anchor_note: "unreadable_path" };
  }

  if (!isWithinWorkspaceRoot(realRoot, realFile)) {
    return { anchored: "uncheckable", anchor_note: "outside_workspace" };
  }

  const realRel = path.relative(realRoot, realFile).split(path.sep).join("/");
  if (!realRel || isSensitiveRepoPath(realRel)) {
    return { anchored: "uncheckable", anchor_note: "sensitive_path_withheld" };
  }

  let cached = lineCountCache.get(realFile);
  if (cached === undefined) {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(realFile);
    } catch {
      return { anchored: "uncheckable", anchor_note: "unreadable_path" };
    }
    if (!stat.isFile()) {
      cached = "not_a_file";
    } else if (stat.size > MAX_ANCHOR_FILE_BYTES) {
      cached = "too_large";
    } else {
      try {
        const text = fs.readFileSync(realFile, "utf8");
        cached = countFileLines(text);
      } catch {
        return { anchored: "uncheckable", anchor_note: "unreadable_path" };
      }
    }
    lineCountCache.set(realFile, cached);
  }

  if (cached === "not_a_file") {
    return parsed.startLine === undefined
      ? { anchored: true }
      : { anchored: false, anchor_note: "not_a_file" };
  }
  if (cached === "too_large") {
    return parsed.startLine === undefined
      ? { anchored: true }
      : { anchored: "uncheckable", anchor_note: "file_too_large" };
  }

  const lineCount = cached;
  if (parsed.startLine !== undefined) {
    if (parsed.startLine < 1 || parsed.startLine > lineCount) {
      return {
        anchored: false,
        anchor_note: `line_out_of_range (file has ${lineCount} lines)`,
      };
    }
    if (parsed.endLine !== undefined) {
      if (parsed.endLine < parsed.startLine || parsed.endLine > lineCount) {
        return {
          anchored: false,
          anchor_note: `line_out_of_range (file has ${lineCount} lines)`,
        };
      }
    }
  }

  return { anchored: true };
}

/**
 * Deterministically checks each finding's file/line `location` against the pinned workspace
 * without making any model calls. Respects workspace confinement and the sensitive-file denylist
 * fail-closed so withheld paths and symlink escapes are marked `"uncheckable"`.
 */
export function anchorFindings(
  workspaceRoot: string,
  findings: readonly ReviewFinding[],
): { findings: AnchoredFinding[]; summary: AnchoringSummary } {
  const summary: AnchoringSummary = { anchored: 0, unanchored: 0, uncheckable: 0 };
  if (findings.length === 0) {
    return { findings: [], summary };
  }

  let realRoot: string;
  try {
    realRoot = fs.realpathSync(workspaceRoot);
  } catch {
    return {
      findings: findings.map((f) => ({
        ...f,
        anchored: "uncheckable",
        anchor_note: "workspace_unavailable",
      })),
      summary: { anchored: 0, unanchored: 0, uncheckable: findings.length },
    };
  }

  const lineCountCache = new Map<string, number | "too_large" | "not_a_file">();
  const anchoredFindings: AnchoredFinding[] = findings.map((f) => {
    const res = checkOneFinding(realRoot, f, lineCountCache);
    if (res.anchored === true) summary.anchored++;
    else if (res.anchored === false) summary.unanchored++;
    else summary.uncheckable++;
    return {
      ...f,
      anchored: res.anchored,
      ...(res.anchor_note ? { anchor_note: res.anchor_note } : {}),
    };
  });

  return { findings: anchoredFindings, summary };
}
