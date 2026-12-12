import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { runGitAsync } from "../flow/repo-tools.js";
import { isSensitiveRepoPath, scrubFlowOutput, withheldPathNotice } from "../flow/spec.js";
import { buildFilteredTrackedDiffAsync } from "../flow/store.js";

export interface PinnedWorkspace {
  /** Canonical path of the pinned worktree root (Git top-level if inside Git, else realpath(cwd)). */
  root: string;
  isGitRepo: boolean;
  /** Pinned comparison base SHA (`git merge-base <baseRef> HEAD` if `--base-ref` given, else `HEAD`). */
  baseSha: string | null;
  baseRefLabel: string | null;
}

export interface DiffSnapshot {
  diff_sha256: string;
  base_sha: string | null;
  head_sha: string | null;
  has_changes: boolean;
  committed_files: string[];
  staged_files: string[];
  unstaged_files: string[];
  untracked_files: string[];
}

export interface FilteredUntrackedExcerpt {
  path: string;
  withheld: boolean;
  content: string;
}

export interface FilteredComparisonDiff {
  trackedDiff: string;
  withheldPaths: string[];
  untrackedExcerpts: FilteredUntrackedExcerpt[];
}

const MAX_UNTRACKED_HASH_FILE_BYTES = 1024 * 1024; // 1 MiB per file
const MAX_UNTRACKED_HASH_TOTAL_BYTES = 16 * 1024 * 1024; // 16 MiB total
const MAX_UNTRACKED_EXCERPT_BYTES = 16 * 1024;
const MAX_UNTRACKED_EXCERPT_TOTAL_BYTES = 48 * 1024;
const HASH_CHUNK_BYTES = 64 * 1024;

function assertNotAborted(signal?: AbortSignal, deadlineMs?: number): void {
  if (signal?.aborted) {
    throw new Error("Request cancelled.");
  }
  if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
    throw new Error("Request deadline exceeded.");
  }
}

function makeScopedSignal(signal?: AbortSignal, deadlineMs?: number): AbortSignal | undefined {
  if (deadlineMs === undefined) return signal;
  const remainingMs = deadlineMs - Date.now();
  if (remainingMs <= 0) {
    const c = new AbortController();
    c.abort(new Error("Request deadline exceeded."));
    return c.signal;
  }
  const timeoutSig = AbortSignal.timeout(remainingMs);
  return signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig;
}

export function isWithinWorkspaceRoot(realRoot: string, candidateRealPath: string): boolean {
  const rel = path.relative(realRoot, candidateRealPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Resolves a caller-supplied subdirectory or nested Git worktree strictly confined
 * inside a startup-pinned `--root` directory. Rejects `..` traversal, symlink escapes,
 * and subdirectories whose enclosing Git repository root lies above `allowedRoot`.
 */
export async function resolveWorkspaceUnderRoot(
  allowedRoot: string,
  rawCwd?: string,
  baseRef?: string,
): Promise<PinnedWorkspace> {
  const realAllowedRoot = fs.realpathSync(allowedRoot);
  const candidateInput = rawCwd !== undefined ? rawCwd.trim() : "";
  const candidatePath = candidateInput
    ? path.resolve(realAllowedRoot, candidateInput)
    : realAllowedRoot;

  let realCandidate: string;
  try {
    realCandidate = fs.realpathSync(candidatePath);
  } catch {
    throw new Error(`Invalid cwd "${rawCwd}": directory does not exist inside allowed --root.`);
  }
  if (!fs.statSync(realCandidate).isDirectory()) {
    throw new Error(`Invalid cwd "${rawCwd}": path must be a directory.`);
  }
  if (!isWithinWorkspaceRoot(realAllowedRoot, realCandidate)) {
    throw new Error(`Invalid cwd "${rawCwd}": path escapes allowed --root (${realAllowedRoot}).`);
  }

  const resolved = await resolvePinnedWorkspace(realCandidate, baseRef);
  if (!isWithinWorkspaceRoot(realAllowedRoot, resolved.root)) {
    throw new Error(
      `Invalid cwd "${rawCwd}": resolved Git repository root escapes allowed --root (${realAllowedRoot}).`,
    );
  }
  return resolved;
}

function validateBaseRefArg(baseRef: string): void {
  if (!baseRef || baseRef.startsWith("-") || /[\0\r\n\s]/.test(baseRef)) {
    throw new Error(`Invalid --base-ref "${baseRef}": must be a valid Git ref and cannot start with '-'.`);
  }
}

/**
 * Resolves and pins the workspace root and comparison base ONCE at server startup.
 * When `baseRef` is provided (e.g. `origin/main`), pins `git merge-base <baseRef> HEAD`
 * so commits that land on the integration branch after divergence never appear in reverse.
 */
export async function resolvePinnedWorkspace(
  cwd: string,
  baseRef?: string,
): Promise<PinnedWorkspace> {
  const realCwd = fs.realpathSync(cwd);
  const topRes = await runGitAsync(realCwd, ["rev-parse", "--show-toplevel"]);
  if (!topRes.ok) {
    if (baseRef) {
      throw new Error(`--base-ref "${baseRef}" requires a Git repository (cwd=${realCwd}).`);
    }
    return {
      root: realCwd,
      isGitRepo: false,
      baseSha: null,
      baseRefLabel: null,
    };
  }
  const realRoot = fs.realpathSync(topRes.stdout.trim());
  const headRes = await runGitAsync(realRoot, ["rev-parse", "--verify", "HEAD"]);
  const headSha = headRes.ok ? headRes.stdout.trim() : null;

  if (baseRef) {
    validateBaseRefArg(baseRef);
    if (!headSha) {
      throw new Error(`Cannot resolve --base-ref "${baseRef}": repository has no HEAD commit yet.`);
    }
    const mbRes = await runGitAsync(realRoot, ["merge-base", baseRef, "HEAD"]);
    if (!mbRes.ok) {
      throw new Error(`Failed to resolve merge-base between "${baseRef}" and HEAD: ${mbRes.error}`);
    }
    const baseSha = mbRes.stdout.trim();
    if (!/^[0-9a-f]{40}$/i.test(baseSha)) {
      throw new Error(`Unexpected merge-base SHA "${baseSha}" for --base-ref "${baseRef}".`);
    }
    return {
      root: realRoot,
      isGitRepo: true,
      baseSha,
      baseRefLabel: baseRef,
    };
  }

  return {
    root: realRoot,
    isGitRepo: true,
    baseSha: headSha,
    baseRefLabel: headSha ? "HEAD" : null,
  };
}

function parseNulList(raw: string): string[] {
  return raw.split("\0").filter(Boolean).sort();
}

async function hashFileBoundedAsync(
  absPath: string,
  maxBytes: number,
  signal?: AbortSignal,
  deadlineMs?: number,
): Promise<{ digest: string; bytesRead: number; truncated: boolean }> {
  assertNotAborted(signal, deadlineMs);
  const hash = crypto.createHash("sha256");
  const fh = await fsp.open(absPath, "r");
  let bytesRead = 0;
  let truncated = false;
  try {
    const buf = Buffer.allocUnsafe(Math.min(HASH_CHUNK_BYTES, Math.max(1, maxBytes)));
    while (bytesRead < maxBytes) {
      assertNotAborted(signal, deadlineMs);
      const toRead = Math.min(buf.length, maxBytes - bytesRead);
      const { bytesRead: n } = await fh.read(buf, 0, toRead, bytesRead);
      if (n === 0) break;
      hash.update(buf.subarray(0, n));
      bytesRead += n;
    }
    if (bytesRead >= maxBytes) {
      const probe = Buffer.allocUnsafe(1);
      const { bytesRead: extra } = await fh.read(probe, 0, 1, bytesRead);
      if (extra > 0) truncated = true;
    }
  } finally {
    await fh.close();
  }
  return { digest: hash.digest("hex"), bytesRead, truncated };
}

/**
 * Captures the canonical snapshot digest (`diff_sha256`) covering:
 * - pinned `base_sha` and current `HEAD`
 * - raw `git diff <base_sha> --no-ext-diff --no-textconv` (committed-since-base + staged + unstaged;
 *   kept local for hashing so edits to sensitive tracked files still invalidate freshness)
 * - contained untracked entries via `git ls-files -o --exclude-standard -z` using `lstat`
 *   (symlinks hash only path + target string without following; regular files verify canonical parent
 *   confinement, record only `withheld` for denylisted files, and respect caps + deadline/abort).
 */
export async function captureDiffSnapshot(
  workspace: PinnedWorkspace,
  options: { signal?: AbortSignal; deadlineMs?: number } = {},
): Promise<DiffSnapshot> {
  const { signal, deadlineMs } = options;
  assertNotAborted(signal, deadlineMs);
  const gitSignal = makeScopedSignal(signal, deadlineMs);

  if (!workspace.isGitRepo) {
    const hash = crypto.createHash("sha256");
    hash.update(`non-git:${workspace.root}\n`);
    return {
      diff_sha256: hash.digest("hex"),
      base_sha: null,
      head_sha: null,
      has_changes: false,
      committed_files: [],
      staged_files: [],
      unstaged_files: [],
      untracked_files: [],
    };
  }

  const headRes = await runGitAsync(workspace.root, ["rev-parse", "--verify", "HEAD"], { signal: gitSignal });
  assertNotAborted(signal, deadlineMs);
  const headSha = headRes.ok ? headRes.stdout.trim() : null;
  const baseSha = workspace.baseSha;

  const [committedRes, stagedRes, unstagedRes, untrackedRes, rawDiffRes] = await Promise.all([
    baseSha && headSha && baseSha !== headSha
      ? runGitAsync(
          workspace.root,
          ["diff", "--no-ext-diff", "--no-textconv", "--name-only", "-z", baseSha, headSha, "--"],
          { signal: gitSignal },
        )
      : Promise.resolve({ ok: true as const, stdout: "" }),
    runGitAsync(
      workspace.root,
      ["diff", "--no-ext-diff", "--no-textconv", "--cached", "--name-only", "-z", "--"],
      { signal: gitSignal },
    ),
    runGitAsync(
      workspace.root,
      ["diff", "--no-ext-diff", "--no-textconv", "--name-only", "-z", "--"],
      { signal: gitSignal },
    ),
    runGitAsync(
      workspace.root,
      ["ls-files", "-o", "--exclude-standard", "-z"],
      { signal: gitSignal },
    ),
    baseSha
      ? runGitAsync(
          workspace.root,
          ["diff", "--no-ext-diff", "--no-textconv", baseSha, "--"],
          { signal: gitSignal, maxBuffer: 16 * 1024 * 1024 },
        )
      : runGitAsync(
          workspace.root,
          ["diff", "--no-ext-diff", "--no-textconv", "--"],
          { signal: gitSignal, maxBuffer: 16 * 1024 * 1024 },
        ),
  ]);
  assertNotAborted(signal, deadlineMs);

  const unwrapGit = (r: { ok: true; stdout: string } | { ok: false; error: string; aborted?: boolean }): string => {
    if (!r.ok) {
      throw new Error(r.aborted ? "Request cancelled." : `Failed to capture git snapshot: ${r.error}`);
    }
    return r.stdout;
  };

  const committedFiles = parseNulList(unwrapGit(committedRes));
  const stagedFiles = parseNulList(unwrapGit(stagedRes));
  const unstagedFiles = parseNulList(unwrapGit(unstagedRes));
  const untrackedFiles = parseNulList(unwrapGit(untrackedRes));
  const rawTrackedDiff = unwrapGit(rawDiffRes);

  const digest = crypto.createHash("sha256");
  digest.update(`base:${baseSha ?? "none"}\n`);
  digest.update(`head:${headSha ?? "none"}\n`);
  digest.update(`diff-len:${Buffer.byteLength(rawTrackedDiff, "utf8")}\n`);
  digest.update(rawTrackedDiff);
  digest.update("\n--untracked--\n");

  let totalUntrackedBytes = 0;
  for (const rel of untrackedFiles) {
    assertNotAborted(signal, deadlineMs);
    const abs = path.resolve(workspace.root, rel);
    if (!isWithinWorkspaceRoot(workspace.root, abs)) {
      digest.update(`outside:${rel}\n`);
      continue;
    }

    // Verify canonical parent stays inside pinned worktree root (never follow a symlinked parent out)
    let realParent: string;
    try {
      realParent = await fsp.realpath(path.dirname(abs));
    } catch {
      digest.update(`missing:${rel}\n`);
      continue;
    }
    if (!isWithinWorkspaceRoot(workspace.root, realParent)) {
      digest.update(`outside-parent:${rel}\n`);
      continue;
    }

    let st: fs.Stats;
    try {
      st = await fsp.lstat(abs);
    } catch {
      digest.update(`missing:${rel}\n`);
      continue;
    }

    if (st.isSymbolicLink()) {
      let target = "";
      try {
        target = await fsp.readlink(abs);
      } catch {
        target = "<unreadable>";
      }
      // Hash ONLY the symlink path and target string — NEVER follow or open the target file.
      digest.update(`symlink:${rel}->${target}\n`);
      continue;
    }

    if (!st.isFile()) {
      digest.update(`nonfile:${rel}\n`);
      continue;
    }

    if (isSensitiveRepoPath(rel)) {
      // Skip denylisted/sensitive untracked files: record only path + "withheld" marker in digest.
      digest.update(`withheld:${rel}\n`);
      continue;
    }

    const remainingBudget = MAX_UNTRACKED_HASH_TOTAL_BYTES - totalUntrackedBytes;
    if (remainingBudget <= 0) {
      digest.update(`capped:${rel}:size=${st.size}\n`);
      continue;
    }

    const perFileBudget = Math.min(MAX_UNTRACKED_HASH_FILE_BYTES, remainingBudget);
    const hashed = await hashFileBoundedAsync(abs, perFileBudget, signal, deadlineMs);
    totalUntrackedBytes += hashed.bytesRead;
    digest.update(`file:${rel}:size=${st.size}:trunc=${hashed.truncated ? 1 : 0}:sha=${hashed.digest}\n`);
  }

  const hasChanges =
    rawTrackedDiff.trim().length > 0 ||
    committedFiles.length > 0 ||
    stagedFiles.length > 0 ||
    unstagedFiles.length > 0 ||
    untrackedFiles.length > 0;

  return {
    diff_sha256: digest.digest("hex"),
    base_sha: baseSha,
    head_sha: headSha,
    has_changes: hasChanges,
    committed_files: committedFiles,
    staged_files: stagedFiles,
    unstaged_files: unstagedFiles,
    untracked_files: untrackedFiles,
  };
}

/**
 * Builds the filtered comparison diff sent to `aihub_verify_diff` using the shared NUL-delimited
 * fail-closed tracked-diff filter plus confined, scrubbed untracked file excerpts.
 */
export async function buildFilteredComparisonDiff(
  workspace: PinnedWorkspace,
  untrackedFiles: readonly string[],
  options: { signal?: AbortSignal; deadlineMs?: number; extraSecrets?: readonly string[] } = {},
): Promise<FilteredComparisonDiff> {
  const { signal, deadlineMs, extraSecrets = [] } = options;
  assertNotAborted(signal, deadlineMs);
  const gitSignal = makeScopedSignal(signal, deadlineMs);

  let trackedDiff = "";
  const withheldPaths = new Set<string>();

  if (workspace.isGitRepo) {
    const filteredRes = await buildFilteredTrackedDiffAsync({
      runGit: (args) => runGitAsync(workspace.root, args, { signal: gitSignal, extraSecrets }),
      diffRefArgs: workspace.baseSha ? [workspace.baseSha] : [],
      extraSecrets,
    });
    if (!filteredRes.ok) {
      throw new Error(filteredRes.aborted ? "Request cancelled." : filteredRes.error);
    }
    trackedDiff = filteredRes.result.diff;
    for (const p of filteredRes.result.withheldPaths) {
      withheldPaths.add(p);
    }
  }

  const untrackedExcerpts: FilteredUntrackedExcerpt[] = [];
  let totalExcerptBytes = 0;

  for (const rel of untrackedFiles) {
    assertNotAborted(signal, deadlineMs);
    const abs = path.resolve(workspace.root, rel);
    if (!isWithinWorkspaceRoot(workspace.root, abs)) {
      withheldPaths.add(rel);
      untrackedExcerpts.push({ path: rel, withheld: true, content: withheldPathNotice(rel) });
      continue;
    }
    let realParent: string;
    try {
      realParent = await fsp.realpath(path.dirname(abs));
    } catch {
      continue;
    }
    if (!isWithinWorkspaceRoot(workspace.root, realParent)) {
      withheldPaths.add(rel);
      untrackedExcerpts.push({ path: rel, withheld: true, content: withheldPathNotice(rel) });
      continue;
    }
    let st: fs.Stats;
    try {
      st = await fsp.lstat(abs);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) {
      let target = "";
      try {
        target = await fsp.readlink(abs);
      } catch {
        target = "<unreadable>";
      }
      untrackedExcerpts.push({
        path: rel,
        withheld: false,
        content: `[SYMLINK: ${rel} -> ${scrubFlowOutput(target, extraSecrets)}]`,
      });
      continue;
    }
    if (!st.isFile()) continue;

    if (isSensitiveRepoPath(rel)) {
      withheldPaths.add(rel);
      untrackedExcerpts.push({ path: rel, withheld: true, content: withheldPathNotice(rel) });
      continue;
    }

    if (totalExcerptBytes >= MAX_UNTRACKED_EXCERPT_TOTAL_BYTES) {
      untrackedExcerpts.push({
        path: rel,
        withheld: false,
        content: `[OMITTED: untracked excerpt budget (${MAX_UNTRACKED_EXCERPT_TOTAL_BYTES} B) reached; use read_file]`,
      });
      continue;
    }

    const fh = await fsp.open(abs, "r");
    let rawBuf: Buffer;
    try {
      const cap = Math.min(MAX_UNTRACKED_EXCERPT_BYTES + 1, Math.max(1, st.size));
      const buf = Buffer.allocUnsafe(cap);
      const { bytesRead } = await fh.read(buf, 0, cap, 0);
      rawBuf = buf.subarray(0, bytesRead);
    } finally {
      await fh.close();
    }
    if (rawBuf.subarray(0, 4096).includes(0)) {
      untrackedExcerpts.push({
        path: rel,
        withheld: false,
        content: `[BINARY FILE: "${rel}" (${st.size} bytes)]`,
      });
      continue;
    }
    const truncated = rawBuf.length > MAX_UNTRACKED_EXCERPT_BYTES;
    const text = scrubFlowOutput(
      rawBuf.subarray(0, MAX_UNTRACKED_EXCERPT_BYTES).toString("utf8"),
      extraSecrets,
    );
    totalExcerptBytes += Buffer.byteLength(text, "utf8");
    untrackedExcerpts.push({
      path: rel,
      withheld: false,
      content: truncated ? `${text}\n... [TRUNCATED at 16 KB]` : text,
    });
  }

  return {
    trackedDiff,
    withheldPaths: [...withheldPaths].sort(),
    untrackedExcerpts,
  };
}
