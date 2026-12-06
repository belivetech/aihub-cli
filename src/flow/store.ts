import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  isSensitiveRepoPath,
  scrubFlowOutput,
  withheldPathNotice,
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

export function filterGitDiffByDenylist(rawDiff: string, extraSecrets: readonly string[] = []): string {
  if (!rawDiff.trim()) return "";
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

  const out: string[] = [];
  for (const sec of sections) {
    const header = sec[0] ?? "";
    const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(header);
    if (m) {
      const aPath = m[1]!;
      const bPath = m[2]!;
      if (isSensitiveRepoPath(aPath) || isSensitiveRepoPath(bPath)) {
        out.push(withheldPathNotice(bPath));
        continue;
      }
    }
    out.push(scrubFlowOutput(sec.join("\n"), extraSecrets));
  }
  let joined = out.join("\n");
  if (Buffer.byteLength(joined, "utf8") > MAX_TRACKED_DIFF_BYTES) {
    joined =
      joined.slice(0, MAX_TRACKED_DIFF_BYTES) +
      "\n... [TRUNCATED: tracked diff exceeded 96 KB cap; use read_file / git_diff with path to inspect further]";
  }
  return joined;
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
