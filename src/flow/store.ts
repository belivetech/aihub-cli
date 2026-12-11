import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  isSensitiveRepoPath,
  scrubFlowOutput,
  withheldPathNotice,
  type ReadOnlyMcpAllowlist,
  type RoleSpec,
  type StageCostRecord,
} from "./spec.js";

export type FlowStatus = "running" | "paused" | "completed" | "failed";
export type FlowStage = "plan" | "review" | "gate" | "implement" | "verify" | "done";

export interface GitBaseline {
  isGitRepo: boolean;
  headSha: string | null;
  branch: string | null;
  dirtyTrackedFiles: string[];
  untrackedFiles: Record<string, string>;
}

export interface SemanticFileEntry {
  status?: string;
  type: "file" | "symlink" | "missing" | "other";
  size: number;
  mode: number;
  sha256?: string;
  symlinkTarget?: string;
}

export interface RepoMutationFingerprint {
  version: 1;
  isGitRepo: boolean;
  headCommit: string | null;
  headFileSha256: string | null;
  gitConfigSha256: string | null;
  stageIndexSha256: string | null;
  worktreeFiles: Record<string, SemanticFileEntry>;
  ignoredFiles: Record<string, SemanticFileEntry>;
  untrackedIgnoredDirs: string[];
}

export interface FlowRunRoles {
  planner: RoleSpec;
  reviewer: RoleSpec;
  implementer: RoleSpec;
  verifier: RoleSpec;
}

export interface FlowState {
  version: 1;
  runId: string;
  repoRoot: string;
  createdAt: string;
  updatedAt: string;
  status: FlowStatus;
  stage: FlowStage;
  pauseReason?: string;
  planRound: number;
  verifyRound: number;
  maxPlanRounds: number;
  maxVerifyRounds: number;
  maxUsd: number;
  task: string;
  preset: string;
  roles: FlowRunRoles;
  baseline: GitBaseline;
  costs: StageCostRecord[];
  totalEstimatedUsd: number;
  userVerifyCmds?: string[];
  readOnlyMcp?: ReadOnlyMcpAllowlist;
  readonlyTimeoutSec?: number;
  implTimeoutSec?: number;
  verifyTimeoutSec?: number;
  pendingReadOnlyBaseline?: RepoMutationFingerprint;
  pendingReadOnlyMutations?: string[];
}

export interface NewUntrackedFileSnapshot {
  path: string;
  withheld: boolean;
  truncated: boolean;
  content: string;
}

export interface PostImplChanges {
  changedFiles: string[];
  trackedDiff: string;
  newUntrackedFiles: NewUntrackedFileSnapshot[];
}

const DEFAULT_MAX_AGE_DAYS = 14;
const DEFAULT_MAX_RUNS = 20;
const MAX_UNTRACKED_FILE_BYTES = 16 * 1024;
const MAX_UNTRACKED_TOTAL_BYTES = 64 * 1024;
const MAX_TRACKED_DIFF_BYTES = 96 * 1024;

function ensureSafeDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dirPath);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Refusing non-directory flow storage path "${dirPath}".`);
  }
  fs.chmodSync(dirPath, 0o700);
}

export function repoHash(repoRoot: string): string {
  const real = fs.realpathSync(repoRoot);
  return crypto.createHash("sha256").update(real).digest("hex").slice(0, 12);
}

export function runsRootForRepo(aihubHome: string, repoRoot: string): string {
  return path.join(aihubHome, "runs", repoHash(repoRoot));
}

function slugifyTask(task: string): string {
  const slug = task
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return slug || "task";
}

function formatRunTimestamp(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-` +
    `${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`
  );
}

function runGitSafe(repoRoot: string, args: readonly string[]): string | null {
  try {
    return execFileSync("git", [...args], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 8 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

function sha256File(absPath: string): string {
  try {
    const st = fs.lstatSync(absPath);
    if (!st.isFile() || st.isSymbolicLink()) return "non-file";
    const buf = fs.readFileSync(absPath);
    return crypto.createHash("sha256").update(buf).digest("hex");
  } catch {
    return "unreadable";
  }
}

function runGitStrict(repoRoot: string, args: readonly string[]): string {
  return execFileSync("git", [...args], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 32 * 1024 * 1024,
  });
}

function sha256FileStreamingStrict(absPath: string): string {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(absPath, "r");
  try {
    const buf = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function captureSemanticEntry(absPath: string, status?: string): SemanticFileEntry {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(absPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return status !== undefined
        ? { status, type: "missing", size: 0, mode: 0 }
        : { type: "missing", size: 0, mode: 0 };
    }
    throw err;
  }
  if (st.isSymbolicLink()) {
    const symlinkTarget = fs.readlinkSync(absPath);
    return status !== undefined
      ? { status, type: "symlink", size: symlinkTarget.length, mode: st.mode & 0o7777, symlinkTarget }
      : { type: "symlink", size: symlinkTarget.length, mode: st.mode & 0o7777, symlinkTarget };
  }
  if (st.isFile()) {
    const sha256 = sha256FileStreamingStrict(absPath);
    return status !== undefined
      ? { status, type: "file", size: st.size, mode: st.mode & 0o7777, sha256 }
      : { type: "file", size: st.size, mode: st.mode & 0o7777, sha256 };
  }
  return status !== undefined
    ? { status, type: "other", size: st.size, mode: st.mode & 0o7777 }
    : { type: "other", size: st.size, mode: st.mode & 0o7777 };
}

const SKIPPED_LARGE_IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  ".venv",
  "venv",
  "target",
  ".next",
  "dist",
  "build",
]);
const MAX_IGNORED_WALK_FILES = 2_000;
const MAX_NONGIT_WALK_FILES = 20_000;

function parseGitPorcelainZ(raw: string): Array<{ status: string; path: string }> {
  const tokens = raw.split("\0");
  const out: Array<{ status: string; path: string }> = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.length < 4) continue;
    const status = tok.slice(0, 2);
    const relPath = tok.slice(3);
    if (!relPath) continue;
    out.push({ status, path: relPath });
    // Rename/copy entries carry an extra NUL-terminated source path immediately following
    if (status[0] === "R" || status[0] === "C" || status[1] === "R" || status[1] === "C") {
      i++;
    }
  }
  return out;
}

function walkDirectorySemantic(
  rootDir: string,
  startRel: string,
  outMap: Record<string, SemanticFileEntry>,
  maxFiles: number,
  state: { count: number; capped: boolean },
  skipDirNames?: Set<string>,
  skippedDirsOut?: Set<string>,
): void {
  const stack: string[] = [startRel];
  while (stack.length > 0) {
    const relDir = stack.pop()!;
    const absDir = relDir ? path.join(rootDir, relDir) : rootDir;
    const entries = fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const childRel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const childAbs = path.join(rootDir, childRel);
      const st = fs.lstatSync(childAbs);
      if (st.isDirectory() && !st.isSymbolicLink()) {
        if (skipDirNames?.has(entry.name)) {
          skippedDirsOut?.add(childRel);
          continue;
        }
        stack.push(childRel);
        continue;
      }
      if (state.count >= maxFiles) {
        state.capped = true;
        skippedDirsOut?.add(relDir || ".");
        return;
      }
      state.count++;
      outMap[childRel] = captureSemanticEntry(childAbs);
    }
  }
}

export function captureRepoMutationFingerprint(repoRoot: string): RepoMutationFingerprint {
  const realRoot = fs.realpathSync(repoRoot);
  const inside = runGitSafe(realRoot, ["rev-parse", "--is-inside-work-tree"]);
  if (inside?.trim() !== "true") {
    const worktreeFiles: Record<string, SemanticFileEntry> = {};
    const state = { count: 0, capped: false };
    walkDirectorySemantic(realRoot, "", worktreeFiles, MAX_NONGIT_WALK_FILES, state);
    if (state.capped) {
      throw new Error(
        `Non-Git workspace exceeded ${MAX_NONGIT_WALK_FILES.toLocaleString()} files; cannot build semantic read-only snapshot safely.`,
      );
    }
    return {
      version: 1,
      isGitRepo: false,
      headCommit: null,
      headFileSha256: null,
      gitConfigSha256: null,
      stageIndexSha256: null,
      worktreeFiles,
      ignoredFiles: {},
      untrackedIgnoredDirs: [],
    };
  }

  // Resolve HEAD and config via --git-path so linked worktrees (whose config lives in common git dir) work identically
  const headPathRel = runGitStrict(realRoot, ["rev-parse", "--git-path", "HEAD"]).trim();
  const configPathRel = runGitStrict(realRoot, ["rev-parse", "--git-path", "config"]).trim();
  const headFileAbs = path.resolve(realRoot, headPathRel);
  const configFileAbs = path.resolve(realRoot, configPathRel);

  const headFileSha256 = sha256FileStreamingStrict(headFileAbs);
  const gitConfigSha256 = sha256FileStreamingStrict(configFileAbs);

  // HEAD commit SHA (null on unborn branch with no commits yet)
  const headCommitRaw = runGitSafe(realRoot, ["rev-parse", "--verify", "HEAD"]);
  const headCommit = headCommitRaw ? headCommitRaw.trim() : null;

  // Semantic index snapshot: mode + blob OID + stage + path (immune to stat-cache refreshes from `git status`)
  const stageRaw = runGitStrict(realRoot, ["ls-files", "--stage", "-z"]);
  const stageIndexSha256 = crypto.createHash("sha256").update(stageRaw, "utf8").digest("hex");

  const porcelain = runGitStrict(realRoot, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--ignored=matching",
  ]);
  const entries = parseGitPorcelainZ(porcelain);

  const worktreeFiles: Record<string, SemanticFileEntry> = {};
  const ignoredFiles: Record<string, SemanticFileEntry> = {};
  const skippedIgnoredDirs = new Set<string>();
  const ignoredWalkState = { count: 0, capped: false };

  for (const item of entries) {
    if (item.status !== "!!") {
      const rel = item.path.replace(/\/+$/, "");
      worktreeFiles[rel] = captureSemanticEntry(path.join(realRoot, rel), item.status);
      continue;
    }

    const rel = item.path.replace(/\/+$/, "");
    const abs = path.join(realRoot, rel);
    const st = fs.lstatSync(abs);
    if (st.isDirectory() && !st.isSymbolicLink()) {
      const base = path.posix.basename(rel);
      if (SKIPPED_LARGE_IGNORED_DIRS.has(base)) {
        skippedIgnoredDirs.add(rel);
        continue;
      }
      if (ignoredWalkState.capped) {
        skippedIgnoredDirs.add(rel);
        continue;
      }
      walkDirectorySemantic(
        realRoot,
        rel,
        ignoredFiles,
        MAX_IGNORED_WALK_FILES,
        ignoredWalkState,
        SKIPPED_LARGE_IGNORED_DIRS,
        skippedIgnoredDirs,
      );
      if (ignoredWalkState.capped) {
        skippedIgnoredDirs.add(rel);
      }
    } else {
      if (ignoredWalkState.count >= MAX_IGNORED_WALK_FILES) {
        ignoredWalkState.capped = true;
        skippedIgnoredDirs.add(path.posix.dirname(rel) || ".");
      } else {
        ignoredWalkState.count++;
        ignoredFiles[rel] = captureSemanticEntry(abs);
      }
    }
  }

  return {
    version: 1,
    isGitRepo: true,
    headCommit,
    headFileSha256,
    gitConfigSha256,
    stageIndexSha256,
    worktreeFiles,
    ignoredFiles,
    untrackedIgnoredDirs: [...skippedIgnoredDirs].sort(),
  };
}

function semanticEntriesEqual(a: SemanticFileEntry, b: SemanticFileEntry): boolean {
  return (
    a.status === b.status &&
    a.type === b.type &&
    a.size === b.size &&
    a.mode === b.mode &&
    a.sha256 === b.sha256 &&
    a.symlinkTarget === b.symlinkTarget
  );
}

export function diffRepoFingerprints(
  before: RepoMutationFingerprint,
  after: RepoMutationFingerprint,
): string[] {
  const diffs: string[] = [];
  if (before.isGitRepo !== after.isGitRepo) {
    diffs.push(`git:repo-state (${before.isGitRepo} -> ${after.isGitRepo})`);
  }
  if (before.headCommit !== after.headCommit || before.headFileSha256 !== after.headFileSha256) {
    diffs.push(`git:HEAD (${before.headCommit ?? "unborn"} -> ${after.headCommit ?? "unborn"})`);
  }
  if (before.gitConfigSha256 !== after.gitConfigSha256) {
    diffs.push("git:config (modified)");
  }
  if (before.stageIndexSha256 !== after.stageIndexSha256) {
    diffs.push("git:stage-index (staged entries or blobs changed)");
  }

  const diffMap = (
    prefix: string,
    aMap: Record<string, SemanticFileEntry>,
    bMap: Record<string, SemanticFileEntry>,
  ) => {
    const keys = new Set([...Object.keys(aMap), ...Object.keys(bMap)]);
    for (const k of [...keys].sort()) {
      const a = aMap[k];
      const b = bMap[k];
      if (!a && b) {
        diffs.push(`${prefix}:${k} (added)`);
      } else if (a && !b) {
        diffs.push(`${prefix}:${k} (removed)`);
      } else if (a && b && !semanticEntriesEqual(a, b)) {
        diffs.push(`${prefix}:${k} (modified)`);
      }
    }
  };

  diffMap("worktree", before.worktreeFiles, after.worktreeFiles);
  diffMap("ignored", before.ignoredFiles, after.ignoredFiles);

  const beforeSkipped = before.untrackedIgnoredDirs.join("\0");
  const afterSkipped = after.untrackedIgnoredDirs.join("\0");
  if (beforeSkipped !== afterSkipped) {
    diffs.push("ignored-dirs (skipped ignored directory set changed)");
  }

  return diffs;
}

export function resolveGitToplevel(dir: string): string | null {
  const top = runGitSafe(dir, ["rev-parse", "--show-toplevel"]);
  if (!top || !top.trim()) return null;
  try {
    return fs.realpathSync(top.trim());
  } catch {
    return path.resolve(top.trim());
  }
}

export function captureGitBaseline(repoRoot: string): GitBaseline {
  const inside = runGitSafe(repoRoot, ["rev-parse", "--is-inside-work-tree"]);
  if (inside?.trim() !== "true") {
    return {
      isGitRepo: false,
      headSha: null,
      branch: null,
      dirtyTrackedFiles: [],
      untrackedFiles: {},
    };
  }
  const headSha = runGitSafe(repoRoot, ["rev-parse", "--short=12", "HEAD"])?.trim() || null;
  const branch = runGitSafe(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"])?.trim() || null;

  const porcelain = runGitSafe(repoRoot, ["status", "--porcelain", "-uall", "-z"]) ?? "";
  const dirtyTrackedFiles: string[] = [];
  const untrackedFiles: Record<string, string> = {};

  for (const entry of porcelain.split("\0")) {
    if (entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const relPath = entry.slice(3);
    if (!relPath) continue;
    if (status === "??") {
      untrackedFiles[relPath] = sha256File(path.join(repoRoot, relPath));
    } else {
      dirtyTrackedFiles.push(relPath);
    }
  }

  return {
    isGitRepo: true,
    headSha,
    branch,
    dirtyTrackedFiles: dirtyTrackedFiles.sort(),
    untrackedFiles,
  };
}

export interface GitDiffNameStatusEntry {
  status: string;
  paths: string[];
}

export function parseGitDiffNameStatusZ(rawZ: string): GitDiffNameStatusEntry[] {
  if (!rawZ) return [];
  const tokens = rawZ.split("\0");
  // Drop trailing empty token after final NUL
  if (tokens.length > 0 && tokens[tokens.length - 1] === "") {
    tokens.pop();
  }
  const entries: GitDiffNameStatusEntry[] = [];
  let i = 0;
  while (i < tokens.length) {
    const status = tokens[i++] ?? "";
    if (!status) continue;
    if (status.startsWith("R") || status.startsWith("C")) {
      const oldPath = tokens[i++];
      const newPath = tokens[i++];
      if (oldPath !== undefined && newPath !== undefined) {
        entries.push({ status, paths: [oldPath, newPath] });
      }
    } else {
      const p = tokens[i++];
      if (p !== undefined) {
        entries.push({ status, paths: [p] });
      }
    }
  }
  return entries;
}

export function unescapeGitQuotedPath(raw: string): string | null {
  if (!raw.startsWith('"') || !raw.endsWith('"') || raw.length < 2) return null;
  const inner = raw.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch !== "\\") {
      const encoded = Buffer.from(ch, "utf8");
      for (const b of encoded) bytes.push(b);
      continue;
    }
    if (i + 1 >= inner.length) return null;
    const next = inner[++i]!;
    if (next >= "0" && next <= "7") {
      const oct = inner.slice(i, i + 3);
      if (!/^[0-7]{3}$/.test(oct)) return null;
      bytes.push(parseInt(oct, 8));
      i += 2;
      continue;
    }
    switch (next) {
      case "a": bytes.push(0x07); break;
      case "b": bytes.push(0x08); break;
      case "t": bytes.push(0x09); break;
      case "n": bytes.push(0x0a); break;
      case "v": bytes.push(0x0b); break;
      case "f": bytes.push(0x0c); break;
      case "r": bytes.push(0x0d); break;
      case '"': bytes.push(0x22); break;
      case "\\": bytes.push(0x5c); break;
      default:
        return null;
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function stripDiffPrefix(p: string, prefix: "a/" | "b/"): string | null {
  if (!p.startsWith(prefix)) return null;
  return p.slice(prefix.length);
}

/**
 * Parses a `diff --git <a-token> <b-token>` header (supporting both plain and C-quoted tokens).
 * Returns null if the header cannot be unambiguously resolved (callers MUST withhold fail-closed).
 */
export function parseDiffGitHeaderPaths(header: string): [string, string] | null {
  const prefix = "diff --git ";
  if (!header.startsWith(prefix)) return null;
  const rest = header.slice(prefix.length);

  const readToken = (src: string, start: number): { value: string; next: number } | null => {
    if (start >= src.length) return null;
    if (src[start] === '"') {
      let i = start + 1;
      while (i < src.length) {
        if (src[i] === "\\") {
          i += 2;
          continue;
        }
        if (src[i] === '"') {
          const decoded = unescapeGitQuotedPath(src.slice(start, i + 1));
          if (decoded === null) return null;
          return { value: decoded, next: i + 1 };
        }
        i++;
      }
      return null;
    }
    const sp = src.indexOf(" ", start);
    if (sp < 0) return { value: src.slice(start), next: src.length };
    return { value: src.slice(start, sp), next: sp };
  };

  // Fast path: quoted first token
  if (rest.startsWith('"')) {
    const first = readToken(rest, 0);
    if (!first || rest[first.next] !== " ") return null;
    const second = readToken(rest, first.next + 1);
    if (!second || second.next !== rest.length) return null;
    const aPath = stripDiffPrefix(first.value, "a/");
    const bPath = stripDiffPrefix(second.value, "b/");
    if (aPath === null || bPath === null) return null;
    return [aPath, bPath];
  }

  // Mixed: unquoted first token, quoted second token (`diff --git a/foo "b/bar\tbaz"`)
  const quoteIdx = rest.indexOf(' "b/');
  if (quoteIdx > 0) {
    const aRaw = rest.slice(0, quoteIdx);
    const second = readToken(rest, quoteIdx + 1);
    if (!second || second.next !== rest.length) return null;
    const aPath = stripDiffPrefix(aRaw, "a/");
    const bPath = stripDiffPrefix(second.value, "b/");
    if (aPath === null || bPath === null) return null;
    return [aPath, bPath];
  }

  // Plain unquoted tokens: `a/<path> b/<path>` (supports spaces when aPath === bPath, or single ` b/` split)
  const bMatches: number[] = [];
  let idx = rest.indexOf(" b/");
  while (idx >= 0) {
    bMatches.push(idx);
    idx = rest.indexOf(" b/", idx + 1);
  }
  if (bMatches.length === 1) {
    const splitAt = bMatches[0]!;
    const aPath = stripDiffPrefix(rest.slice(0, splitAt), "a/");
    const bPath = stripDiffPrefix(rest.slice(splitAt + 1), "b/");
    if (aPath === null || bPath === null) return null;
    return [aPath, bPath];
  }
  // If multiple ` b/` occurrences exist (e.g. path contains ` b/`), only accept if aPath === bPath
  for (const splitAt of bMatches) {
    const aPath = stripDiffPrefix(rest.slice(0, splitAt), "a/");
    const bPath = stripDiffPrefix(rest.slice(splitAt + 1), "b/");
    if (aPath !== null && bPath !== null && aPath === bPath) {
      return [aPath, bPath];
    }
  }
  return null;
}

export interface FilteredTrackedDiffResult {
  diff: string;
  withheldPaths: string[];
  allowedPaths: string[];
}

export function filterGitDiffSectionsFailClosed(
  rawDiff: string,
  allowedPaths: ReadonlySet<string> | null,
  extraSecrets: readonly string[] = [],
  preWithheldNotices: readonly string[] = [],
): { diff: string; withheldCount: number } {
  const out: string[] = [...preWithheldNotices];
  let withheldCount = preWithheldNotices.length;

  if (rawDiff.trim()) {
    const lines = rawDiff.split("\n");
    const sections: string[][] = [];
    let current: string[] | null = null;

    for (const line of lines) {
      if (line.startsWith("diff --git ")) {
        if (current) sections.push(current);
        current = [line];
      } else if (current) {
        current.push(line);
      } else {
        current = [line];
      }
    }
    if (current) sections.push(current);

    for (const sec of sections) {
      const header = sec[0] ?? "";
      const parsed = parseDiffGitHeaderPaths(header);
      if (!parsed) {
        withheldCount++;
        out.push("[WITHHELD: diff section path could not be unambiguously resolved]");
        continue;
      }
      const [aPath, bPath] = parsed;
      if (
        isSensitiveRepoPath(aPath) ||
        isSensitiveRepoPath(bPath) ||
        (allowedPaths !== null && (!allowedPaths.has(aPath) || !allowedPaths.has(bPath)))
      ) {
        withheldCount++;
        out.push(withheldPathNotice(bPath));
        continue;
      }
      out.push(scrubFlowOutput(sec.join("\n"), extraSecrets));
    }
  }

  let joined = out.join("\n");
  if (Buffer.byteLength(joined, "utf8") > MAX_TRACKED_DIFF_BYTES) {
    joined =
      joined.slice(0, MAX_TRACKED_DIFF_BYTES) +
      "\n... [TRUNCATED: tracked diff exceeded 96 KB cap; use read_file / git_diff with path to inspect further]";
  }
  return { diff: joined, withheldCount };
}

export function filterGitDiffByDenylist(rawDiff: string, extraSecrets: readonly string[] = []): string {
  return filterGitDiffSectionsFailClosed(rawDiff, null, extraSecrets).diff;
}

export function buildFilteredTrackedDiffSync(params: {
  runGit: (args: readonly string[]) => { ok: true; stdout: string } | { ok: false; error: string };
  diffRefArgs: readonly string[];
  pathFilter?: string;
  extraSecrets?: readonly string[];
}): { ok: true; result: FilteredTrackedDiffResult } | { ok: false; error: string } {
  const { runGit, diffRefArgs, pathFilter, extraSecrets = [] } = params;
  const metaArgs = ["diff", "--no-ext-diff", "--no-textconv", "-z", "--name-status", ...diffRefArgs, "--"];
  if (pathFilter) metaArgs.push(pathFilter);
  const metaRes = runGit(metaArgs);
  if (!metaRes.ok) return metaRes;

  const entries = parseGitDiffNameStatusZ(metaRes.stdout);
  const allowedSet = new Set<string>();
  const withheldSet = new Set<string>();
  for (const entry of entries) {
    const anySensitive = entry.paths.some((p) => isSensitiveRepoPath(p));
    if (anySensitive) {
      for (const p of entry.paths) {
        if (isSensitiveRepoPath(p)) withheldSet.add(p);
      }
    } else {
      for (const p of entry.paths) allowedSet.add(p);
    }
  }

  const withheldPaths = [...withheldSet].sort();
  const allowedPaths = [...allowedSet].sort();
  const preNotices = withheldPaths.map((p) => withheldPathNotice(p));

  let rawAllowedDiff = "";
  if (allowedPaths.length > 0) {
    const diffArgs = ["diff", "--no-ext-diff", "--no-textconv", ...diffRefArgs, "--", ...allowedPaths];
    const diffRes = runGit(diffArgs);
    if (!diffRes.ok) return diffRes;
    rawAllowedDiff = diffRes.stdout;
  }

  const filtered = filterGitDiffSectionsFailClosed(rawAllowedDiff, allowedSet, extraSecrets, preNotices);
  return {
    ok: true,
    result: {
      diff: filtered.diff,
      withheldPaths,
      allowedPaths,
    },
  };
}

export async function buildFilteredTrackedDiffAsync(params: {
  runGit: (
    args: readonly string[],
  ) => Promise<{ ok: true; stdout: string } | { ok: false; error: string; aborted?: boolean }>;
  diffRefArgs: readonly string[];
  pathFilter?: string;
  extraSecrets?: readonly string[];
}): Promise<{ ok: true; result: FilteredTrackedDiffResult } | { ok: false; error: string; aborted?: boolean }> {
  const { runGit, diffRefArgs, pathFilter, extraSecrets = [] } = params;
  const metaArgs = ["diff", "--no-ext-diff", "--no-textconv", "-z", "--name-status", ...diffRefArgs, "--"];
  if (pathFilter) metaArgs.push(pathFilter);
  const metaRes = await runGit(metaArgs);
  if (!metaRes.ok) return metaRes;

  const entries = parseGitDiffNameStatusZ(metaRes.stdout);
  const allowedSet = new Set<string>();
  const withheldSet = new Set<string>();
  for (const entry of entries) {
    const anySensitive = entry.paths.some((p) => isSensitiveRepoPath(p));
    if (anySensitive) {
      for (const p of entry.paths) {
        if (isSensitiveRepoPath(p)) withheldSet.add(p);
      }
    } else {
      for (const p of entry.paths) allowedSet.add(p);
    }
  }

  const withheldPaths = [...withheldSet].sort();
  const allowedPaths = [...allowedSet].sort();
  const preNotices = withheldPaths.map((p) => withheldPathNotice(p));

  let rawAllowedDiff = "";
  if (allowedPaths.length > 0) {
    const diffArgs = ["diff", "--no-ext-diff", "--no-textconv", ...diffRefArgs, "--", ...allowedPaths];
    const diffRes = await runGit(diffArgs);
    if (!diffRes.ok) return diffRes;
    rawAllowedDiff = diffRes.stdout;
  }

  const filtered = filterGitDiffSectionsFailClosed(rawAllowedDiff, allowedSet, extraSecrets, preNotices);
  return {
    ok: true,
    result: {
      diff: filtered.diff,
      withheldPaths,
      allowedPaths,
    },
  };
}

export function collectPostImplChanges(
  repoRoot: string,
  baseline: GitBaseline,
  extraSecrets: readonly string[] = [],
): PostImplChanges {
  if (!baseline.isGitRepo) {
    return { changedFiles: [], trackedDiff: "", newUntrackedFiles: [] };
  }

  // Tracked diffs (both unstaged and staged vs HEAD if HEAD exists)
  const diffRef = baseline.headSha ? [baseline.headSha] : [];
  const rawDiff =
    runGitSafe(repoRoot, ["diff", "--no-ext-diff", "--no-textconv", ...diffRef, "--"]) ?? "";
  const trackedDiff = filterGitDiffByDenylist(rawDiff, extraSecrets);

  const changedSet = new Set<string>();
  const nameOnly =
    runGitSafe(repoRoot, ["diff", "--no-ext-diff", "--no-textconv", "--name-only", ...diffRef, "--"]) ??
    "";
  for (const line of nameOnly.split(/\r?\n/)) {
    const p = line.trim();
    if (p) changedSet.add(p);
  }

  // Untracked files created or modified since baseline (never mutates the git index)
  const rawUntracked = runGitSafe(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z"]) ?? "";
  const newUntrackedFiles: NewUntrackedFileSnapshot[] = [];
  let totalBytes = 0;

  for (const rel of rawUntracked.split("\0").filter(Boolean).sort()) {
    const abs = path.join(repoRoot, rel);
    const currentHash = sha256File(abs);
    if (baseline.untrackedFiles[rel] !== undefined && baseline.untrackedFiles[rel] === currentHash) {
      continue;
    }
    changedSet.add(rel);
    if (isSensitiveRepoPath(rel)) {
      newUntrackedFiles.push({
        path: rel,
        withheld: true,
        truncated: false,
        content: withheldPathNotice(rel),
      });
      continue;
    }
    if (totalBytes >= MAX_UNTRACKED_TOTAL_BYTES) {
      newUntrackedFiles.push({
        path: rel,
        withheld: false,
        truncated: true,
        content: `[TRUNCATED: untracked file bundle cap reached; inspect "${rel}" via read_file]`,
      });
      continue;
    }
    try {
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink() || !st.isFile()) {
        newUntrackedFiles.push({
          path: rel,
          withheld: false,
          truncated: false,
          content: `[NON-REGULAR FILE: "${rel}"]`,
        });
        continue;
      }
      const rawBuf = fs.readFileSync(abs);
      const isBinary = rawBuf.subarray(0, 4096).includes(0);
      if (isBinary) {
        newUntrackedFiles.push({
          path: rel,
          withheld: false,
          truncated: false,
          content: `[BINARY FILE: "${rel}" (${rawBuf.length} bytes)]`,
        });
        continue;
      }
      const remaining = MAX_UNTRACKED_TOTAL_BYTES - totalBytes;
      const sliceLimit = Math.min(MAX_UNTRACKED_FILE_BYTES, remaining);
      const truncated = rawBuf.length > sliceLimit;
      const text = scrubFlowOutput(
        rawBuf.subarray(0, sliceLimit).toString("utf8"),
        extraSecrets,
      );
      totalBytes += Buffer.byteLength(text, "utf8");
      newUntrackedFiles.push({
        path: rel,
        withheld: false,
        truncated,
        content: truncated ? `${text}\n... [TRUNCATED after ${sliceLimit} bytes]` : text,
      });
    } catch (err) {
      newUntrackedFiles.push({
        path: rel,
        withheld: false,
        truncated: false,
        content: `[UNREADABLE: ${err instanceof Error ? err.message : String(err)}]`,
      });
    }
  }

  return {
    changedFiles: [...changedSet].sort(),
    trackedDiff,
    newUntrackedFiles,
  };
}

export interface CreateFlowRunOptions {
  aihubHome: string;
  repoRoot: string;
  task: string;
  preset: string;
  roles: FlowRunRoles;
  baseline: GitBaseline;
  maxPlanRounds: number;
  maxVerifyRounds: number;
  maxUsd: number;
  userVerifyCmds?: string[];
  readOnlyMcp?: ReadOnlyMcpAllowlist;
  readonlyTimeoutSec?: number;
  implTimeoutSec?: number;
  verifyTimeoutSec?: number;
  now?: Date;
}

export function createFlowRun(opts: CreateFlowRunOptions): { runDir: string; state: FlowState } {
  ensureSafeDir(opts.aihubHome);
  ensureSafeDir(path.join(opts.aihubHome, "runs"));
  const repoRunsDir = runsRootForRepo(opts.aihubHome, opts.repoRoot);
  ensureSafeDir(repoRunsDir);

  const now = opts.now ?? new Date();
  const baseId = `${formatRunTimestamp(now)}-${slugifyTask(opts.task)}`;
  let runId = baseId;
  let runDir = path.join(repoRunsDir, runId);
  if (fs.existsSync(runDir)) {
    runId = `${baseId}-${crypto.randomBytes(3).toString("hex")}`;
    runDir = path.join(repoRunsDir, runId);
  }
  ensureSafeDir(runDir);

  const iso = now.toISOString();
  const state: FlowState = {
    version: 1,
    runId,
    repoRoot: fs.realpathSync(opts.repoRoot),
    createdAt: iso,
    updatedAt: iso,
    status: "running",
    stage: "plan",
    planRound: 1,
    verifyRound: 0,
    maxPlanRounds: opts.maxPlanRounds,
    maxVerifyRounds: opts.maxVerifyRounds,
    maxUsd: opts.maxUsd,
    task: opts.task,
    preset: opts.preset,
    roles: opts.roles,
    baseline: opts.baseline,
    costs: [],
    totalEstimatedUsd: 0,
    ...(opts.userVerifyCmds && opts.userVerifyCmds.length > 0 ? { userVerifyCmds: [...opts.userVerifyCmds] } : {}),
    ...(opts.readOnlyMcp && Object.keys(opts.readOnlyMcp).length > 0 ? { readOnlyMcp: opts.readOnlyMcp } : {}),
    ...(opts.readonlyTimeoutSec !== undefined ? { readonlyTimeoutSec: opts.readonlyTimeoutSec } : {}),
    ...(opts.implTimeoutSec !== undefined ? { implTimeoutSec: opts.implTimeoutSec } : {}),
    ...(opts.verifyTimeoutSec !== undefined ? { verifyTimeoutSec: opts.verifyTimeoutSec } : {}),
  };
  writeRunState(runDir, state);
  writeRunArtifact(runDir, "task.md", `# Task\n\n${opts.task.trim()}\n`);
  return { runDir, state };
}

export function writeRunState(runDir: string, state: FlowState): void {
  const target = path.join(runDir, "state.json");
  const tmp = `${target}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, target);
}

export function readRunState(runDir: string): FlowState {
  const target = path.join(runDir, "state.json");
  const st = fs.lstatSync(target);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Refusing non-regular flow state file "${target}".`);
  }
  const parsed = JSON.parse(fs.readFileSync(target, "utf8")) as FlowState;
  if (!parsed || parsed.version !== 1 || typeof parsed.runId !== "string") {
    throw new Error(`Invalid flow state file "${target}".`);
  }
  return parsed;
}

export function writeRunArtifact(
  runDir: string,
  filename: string,
  content: string,
  extraSecrets: readonly string[] = [],
): string {
  if (filename.includes("/") || filename.includes("\\") || filename.includes("..")) {
    throw new Error(`Invalid artifact filename "${filename}".`);
  }
  const target = path.join(runDir, filename);
  const tmp = `${target}.tmp.${process.pid}.${Date.now()}`;
  const scrubbed = scrubFlowOutput(content, extraSecrets);
  fs.writeFileSync(tmp, scrubbed, { encoding: "utf8", mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, target);
  return target;
}

export function readRunArtifact(runDir: string, filename: string): string | null {
  const target = path.join(runDir, filename);
  try {
    const st = fs.lstatSync(target);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    return fs.readFileSync(target, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

export function resolveRunForResume(
  aihubHome: string,
  repoRoot: string,
  runIdOrLast: string,
): { runDir: string; state: FlowState } {
  const repoRunsDir = runsRootForRepo(aihubHome, repoRoot);
  if (!fs.existsSync(repoRunsDir)) {
    throw new Error("No previous 'aihub flow' runs found for this repository.");
  }

  if (runIdOrLast !== "--last") {
    if (runIdOrLast.includes("/") || runIdOrLast.includes("\\") || runIdOrLast.includes("..")) {
      throw new Error(`Invalid run ID "${runIdOrLast}".`);
    }
    const runDir = path.join(repoRunsDir, runIdOrLast);
    if (!fs.existsSync(path.join(runDir, "state.json"))) {
      throw new Error(`Run "${runIdOrLast}" not found for this repository.`);
    }
    return { runDir, state: readRunState(runDir) };
  }

  const entries = fs.readdirSync(repoRunsDir, { withFileTypes: true });
  const candidates: Array<{ runDir: string; state: FlowState; sortMs: number }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const runDir = path.join(repoRunsDir, entry.name);
    try {
      const state = readRunState(runDir);
      const sortMs = Date.parse(state.updatedAt) || Date.parse(state.createdAt) || 0;
      candidates.push({ runDir, state, sortMs });
    } catch {
      // Ignore corrupt/incomplete run dirs when picking --last
    }
  }
  if (candidates.length === 0) {
    throw new Error("No resumable 'aihub flow' runs found for this repository.");
  }
  candidates.sort((a, b) => b.sortMs - a.sortMs || b.state.runId.localeCompare(a.state.runId));
  return { runDir: candidates[0]!.runDir, state: candidates[0]!.state };
}

export function pruneOldRuns(
  aihubHome: string,
  repoRoot: string,
  opts: { maxAgeDays?: number; maxRuns?: number; keepRunId?: string; nowMs?: number } = {},
): number {
  const repoRunsDir = runsRootForRepo(aihubHome, repoRoot);
  if (!fs.existsSync(repoRunsDir)) return 0;

  const maxAgeMs = (opts.maxAgeDays ?? DEFAULT_MAX_AGE_DAYS) * 24 * 60 * 60 * 1000;
  const maxRuns = opts.maxRuns ?? DEFAULT_MAX_RUNS;
  const nowMs = opts.nowMs ?? Date.now();

  const entries = fs.readdirSync(repoRunsDir, { withFileTypes: true });
  const records: Array<{ name: string; dir: string; status: FlowStatus; updatedMs: number }> = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(repoRunsDir, entry.name);
    try {
      const state = readRunState(dir);
      records.push({
        name: entry.name,
        dir,
        status: state.status,
        updatedMs: Date.parse(state.updatedAt) || Date.parse(state.createdAt) || 0,
      });
    } catch {
      const st = fs.lstatSync(dir);
      records.push({ name: entry.name, dir, status: "failed", updatedMs: st.mtimeMs });
    }
  }

  records.sort((a, b) => b.updatedMs - a.updatedMs || b.name.localeCompare(a.name));
  let removed = 0;

  for (let i = 0; i < records.length; i++) {
    const rec = records[i]!;
    if (opts.keepRunId && rec.name === opts.keepRunId) continue;
    const isOld = nowMs - rec.updatedMs > maxAgeMs;
    const overLimit = i >= maxRuns;
    const isProtectedPaused = rec.status === "paused" && !isOld;
    const isRunningRecent = rec.status === "running" && !isOld;
    if ((isOld || overLimit) && !isProtectedPaused && !isRunningRecent) {
      fs.rmSync(rec.dir, { recursive: true, force: true });
      removed++;
    }
  }
  return removed;
}
