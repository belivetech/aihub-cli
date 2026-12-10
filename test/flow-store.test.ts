import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  captureGitBaseline,
  captureRepoMutationFingerprint,
  collectPostImplChanges,
  createFlowRun,
  diffRepoFingerprints,
  filterGitDiffByDenylist,
  pruneOldRuns,
  readRunState,
  resolveRunForResume,
  writeRunArtifact,
  writeRunState,
} from "../src/flow/store.js";
import type { RoleSpec } from "../src/flow/spec.js";

const tmpDirs: string[] = [];
function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): void {
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "README.md"), "# Test Repo\n");
  fs.writeFileSync(path.join(dir, "src.ts"), "export const x = 1;\n");
  execFileSync("git", ["add", "README.md", "src.ts"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });
}

const SAMPLE_ROLES: {
  planner: RoleSpec;
  reviewer: RoleSpec;
  implementer: RoleSpec;
  verifier: RoleSpec;
} = {
  planner: { backend: "api", model: "anthropic/claude-opus-5-5" },
  reviewer: { backend: "api", model: "openai/gpt-6.2-sol" },
  implementer: { backend: "codex", model: "openai/gpt-6.2-sol", effort: "low" },
  verifier: { backend: "api", model: "google/gemini-4-argon" },
};

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("flow store: checkpoints, resume, and pruning", () => {
  it("creates atomic run state, scrubs artifacts, and resolves --last / by ID", () => {
    const aihubHome = mkTmp("aihub-home-");
    const repo = mkTmp("aihub-repo-");
    initGitRepo(repo);

    const baseline = captureGitBaseline(repo);
    expect(baseline.isGitRepo).toBe(true);
    expect(baseline.dirtyTrackedFiles).toEqual([]);
    expect(Object.keys(baseline.untrackedFiles)).toEqual([]);

    const run1 = createFlowRun({
      aihubHome,
      repoRoot: repo,
      task: "Add rate limiting",
      preset: "balanced",
      roles: SAMPLE_ROLES,
      baseline,
      maxPlanRounds: 3,
      maxVerifyRounds: 2,
      maxUsd: 2.0,
    });
    writeRunArtifact(run1.runDir, "plan.md", "Plan with sk-tokenhub-live-secret123", ["my-custom-tok"]);
    const savedPlan = fs.readFileSync(path.join(run1.runDir, "plan.md"), "utf8");
    expect(savedPlan).not.toContain("sk-tokenhub-live-secret123");
    expect(savedPlan).toContain("[REDACTED]");

    const loadedById = resolveRunForResume(aihubHome, repo, run1.state.runId);
    expect(loadedById.state.runId).toBe(run1.state.runId);
    expect(readRunState(run1.runDir).task).toBe("Add rate limiting");

    const loadedLast = resolveRunForResume(aihubHome, repo, "--last");
    expect(loadedLast.state.runId).toBe(run1.state.runId);
  });

  it("prunes completed runs older than 14 days while keeping paused recent runs", () => {
    const aihubHome = mkTmp("aihub-home-");
    const repo = mkTmp("aihub-repo-");
    initGitRepo(repo);
    const baseline = captureGitBaseline(repo);

    const oldDone = createFlowRun({
      aihubHome,
      repoRoot: repo,
      task: "Old finished task",
      preset: "balanced",
      roles: SAMPLE_ROLES,
      baseline,
      maxPlanRounds: 3,
      maxVerifyRounds: 2,
      maxUsd: 2.0,
      now: new Date("2026-11-01T00:00:00Z"),
    });
    oldDone.state.status = "completed";
    oldDone.state.updatedAt = "2026-11-01T00:00:00.000Z";
    writeRunState(oldDone.runDir, oldDone.state);

    const recentPaused = createFlowRun({
      aihubHome,
      repoRoot: repo,
      task: "Recent paused task",
      preset: "balanced",
      roles: SAMPLE_ROLES,
      baseline,
      maxPlanRounds: 3,
      maxVerifyRounds: 2,
      maxUsd: 2.0,
      now: new Date("2026-12-05T00:00:00Z"),
    });
    recentPaused.state.status = "paused";
    recentPaused.state.updatedAt = "2026-12-05T00:00:00.000Z";
    writeRunState(recentPaused.runDir, recentPaused.state);

    const pruned = pruneOldRuns(aihubHome, repo, {
      maxAgeDays: 14,
      maxRuns: 20,
      nowMs: Date.parse("2026-12-06T00:00:00Z"),
    });
    expect(pruned).toBe(1);
    expect(fs.existsSync(oldDone.runDir)).toBe(false);
    expect(fs.existsSync(recentPaused.runDir)).toBe(true);
  });

  it("captures newly created untracked files for verifier and withholds sensitive files from diff & untracked", () => {
    const repo = mkTmp("aihub-repo-");
    initGitRepo(repo);
    // Also commit a tracked .env to prove diff filtering withholds it!
    fs.writeFileSync(path.join(repo, ".env"), "DB_PASS=initial\n");
    execFileSync("git", ["add", "-f", ".env"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "add tracked env"], { cwd: repo });

    const baseline = captureGitBaseline(repo);

    // Implementer edits src.ts, edits tracked .env, creates new helper.ts, and creates untracked secrets.json
    fs.writeFileSync(path.join(repo, "src.ts"), "export const x = 2;\n");
    fs.writeFileSync(path.join(repo, ".env"), "DB_PASS=supersecret\n");
    fs.writeFileSync(path.join(repo, "helper.ts"), "export const y = 42;\n");
    fs.writeFileSync(path.join(repo, "secrets.json"), '{"token":"topsecret"}\n');

    const changes = collectPostImplChanges(repo, baseline);
    expect(changes.changedFiles).toContain("src.ts");
    expect(changes.changedFiles).toContain("helper.ts");
    expect(changes.trackedDiff).toContain("export const x = 2;");
    expect(changes.trackedDiff).not.toContain("supersecret");
    expect(changes.trackedDiff).toContain("WITHHELD");

    const helperEntry = changes.newUntrackedFiles.find((f) => f.path === "helper.ts");
    expect(helperEntry?.content).toContain("export const y = 42;");
    expect(helperEntry?.withheld).toBe(false);

    const secretEntry = changes.newUntrackedFiles.find((f) => f.path === "secrets.json");
    expect(secretEntry?.withheld).toBe(true);
    expect(secretEntry?.content).not.toContain("topsecret");
    expect(secretEntry?.content).toContain("WITHHELD");
  });

  it("filters git diff hunks cleanly per file", () => {
    const rawDiff = [
      "diff --git a/src/credentials.ts b/src/credentials.ts",
      "--- a/src/credentials.ts",
      "+++ b/src/credentials.ts",
      "@@ -1 +1 @@",
      "-const a = 1;",
      "+const a = 2;",
      "diff --git a/.env b/.env",
      "--- a/.env",
      "+++ b/.env",
      "@@ -1 +1 @@",
      "-KEY=old",
      "+KEY=leaked",
    ].join("\n");
    const filtered = filterGitDiffByDenylist(rawDiff);
    expect(filtered).toContain("src/credentials.ts");
    expect(filtered).toContain("+const a = 2;");
    expect(filtered).not.toContain("KEY=leaked");
    expect(filtered).toContain('WITHHELD: sensitive file ".env"');
  });
});

describe("flow store: semantic read-only workspace mutation detector", () => {
  it("detects HEAD, linked-worktree git config, staged blob edits, and ignored files while ignoring raw index stat refresh and mtime-only changes", () => {
    const mainRepo = mkTmp("fp-main-");
    initGitRepo(mainRepo);
    fs.writeFileSync(path.join(mainRepo, ".gitignore"), ".cache/\nignored.txt\nnode_modules/\n");
    execFileSync("git", ["add", ".gitignore"], { cwd: mainRepo });
    execFileSync("git", ["commit", "-q", "-m", "add gitignore"], { cwd: mainRepo });

    // Create a linked worktree where git config lives outside --git-dir
    const wtRepo = path.join(mkTmp("fp-wt-parent-"), "linked-wt");
    execFileSync("git", ["worktree", "add", "-q", "-b", "wt-branch", wtRepo], { cwd: mainRepo });

    fs.mkdirSync(path.join(wtRepo, ".cache"), { recursive: true });
    fs.writeFileSync(path.join(wtRepo, ".cache", "state.txt"), "v1\n");
    fs.mkdirSync(path.join(wtRepo, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(wtRepo, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");

    const before = captureRepoMutationFingerprint(wtRepo);
    expect(before.isGitRepo).toBe(true);
    expect(before.untrackedIgnoredDirs).toContain("node_modules");

    // 1. Running `git status` and bumping file mtime without content change must produce ZERO diff
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(path.join(wtRepo, "src.ts"), future, future);
    fs.utimesSync(path.join(wtRepo, ".cache", "state.txt"), future, future);
    execFileSync("git", ["status"], { cwd: wtRepo });
    expect(diffRepoFingerprints(before, captureRepoMutationFingerprint(wtRepo))).toEqual([]);

    // 2. Editing an ignored file in place inside .cache/ IS detected, and restoring exact bytes recovers!
    fs.writeFileSync(path.join(wtRepo, ".cache", "state.txt"), "v2-mutated\n");
    expect(diffRepoFingerprints(before, captureRepoMutationFingerprint(wtRepo))).toContain(
      "ignored:.cache/state.txt (modified)",
    );
    fs.writeFileSync(path.join(wtRepo, ".cache", "state.txt"), "v1\n");
    fs.utimesSync(path.join(wtRepo, ".cache", "state.txt"), new Date(Date.now() + 120_000), new Date(Date.now() + 120_000));
    expect(diffRepoFingerprints(before, captureRepoMutationFingerprint(wtRepo))).toEqual([]);

    // 3. Staged blob edit with identical working-tree bytes IS detected via git ls-files --stage!
    fs.writeFileSync(path.join(wtRepo, "src.ts"), "export const x = 999;\n");
    execFileSync("git", ["add", "src.ts"], { cwd: wtRepo });
    // Restore working tree back to original bytes so only the staged blob differs
    fs.writeFileSync(path.join(wtRepo, "src.ts"), "export const x = 1;\n");
    const stagedDiff = diffRepoFingerprints(before, captureRepoMutationFingerprint(wtRepo));
    expect(stagedDiff.some((d) => d.includes("git:stage-index"))).toBe(true);
    execFileSync("git", ["reset", "-q", "HEAD", "--", "src.ts"], { cwd: wtRepo });
    expect(diffRepoFingerprints(before, captureRepoMutationFingerprint(wtRepo))).toEqual([]);

    // 4. Editing shared git config in a linked worktree IS detected via --git-path config!
    execFileSync("git", ["config", "user.name", "Mutated Name"], { cwd: wtRepo });
    expect(diffRepoFingerprints(before, captureRepoMutationFingerprint(wtRepo))).toContain("git:config (modified)");
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: wtRepo });
    expect(diffRepoFingerprints(before, captureRepoMutationFingerprint(wtRepo))).toEqual([]);

    // 5. HEAD change IS detected
    execFileSync("git", ["commit", "--allow-empty", "-q", "-m", "sneaky commit"], { cwd: wtRepo });
    expect(diffRepoFingerprints(before, captureRepoMutationFingerprint(wtRepo)).some((d) => d.startsWith("git:HEAD"))).toBe(true);
  });

  it("detects edits in non-Git workspaces semantically and recovers on exact byte restore", () => {
    const dir = mkTmp("fp-nongit-");
    fs.writeFileSync(path.join(dir, "app.js"), "console.log(1);\n");
    const before = captureRepoMutationFingerprint(dir);
    expect(before.isGitRepo).toBe(false);

    fs.writeFileSync(path.join(dir, "app.js"), "console.log(2);\n");
    expect(diffRepoFingerprints(before, captureRepoMutationFingerprint(dir))).toContain("worktree:app.js (modified)");

    fs.writeFileSync(path.join(dir, "app.js"), "console.log(1);\n");
    expect(diffRepoFingerprints(before, captureRepoMutationFingerprint(dir))).toEqual([]);
  });
});
