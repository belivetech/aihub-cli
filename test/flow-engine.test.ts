import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveTargetEnv } from "../src/credentials.js";
import { BudgetExceededError, type RunApiAgentOptions, type RunApiAgentResult } from "../src/flow/api-runner.js";
import type { RunCliStageOptions, VerificationCommandResult } from "../src/flow/cli-runner.js";
import {
  extractVerificationCommands,
  isEvidenceOnlyUnverifiedVerdict,
  runFlowEngine,
  summarizeVerificationOutput,
} from "../src/flow/engine.js";
import { captureGitBaseline, createFlowRun, readRunArtifact, readRunState, writeRunState } from "../src/flow/store.js";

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
  fs.writeFileSync(path.join(dir, "index.ts"), "export const v = 1;\n");
  execFileSync("git", ["add", "index.ts"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
}

const ROLES = {
  planner: { backend: "api" as const, model: "anthropic/claude-opus-5-5" },
  reviewer: { backend: "api" as const, model: "openai/gpt-6.2-sol" },
  implementer: { backend: "codex" as const, model: "openai/gpt-6.2-sol", effort: "low" },
  verifier: { backend: "api" as const, model: "google/gemini-4-argon" },
};

const SAMPLE_PLAN = [
  "## Scope",
  "Add helper.ts",
  "## Files",
  "- helper.ts",
  "## Steps",
  "1. Create helper.ts",
  "## Acceptance Criteria",
  "- helper.ts exports double(n)",
  "## Verification Commands",
  "```bash",
  "# run check",
  "npm run typecheck",
  "```",
].join("\n");

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("flow engine", () => {
  it("extracts verification commands from fenced code blocks and bullets", () => {
    expect(extractVerificationCommands(SAMPLE_PLAN)).toEqual(["npm run typecheck"]);
  });

  it("runs plan -> revise -> approve -> implement -> verify pass and feeds untracked files to verifier", async () => {
    const aihubHome = mkTmp("eng-home-");
    const repo = mkTmp("eng-repo-");
    initGitRepo(repo);

    const { runDir, state } = createFlowRun({
      aihubHome,
      repoRoot: repo,
      task: "Add double helper",
      preset: "balanced",
      roles: ROLES,
      baseline: captureGitBaseline(repo),
      maxPlanRounds: 3,
      maxVerifyRounds: 2,
      maxUsd: 2.0,
    });

    const stageCalls: string[] = [];
    let verifierUserPrompt = "";
    const verifyCmdsExecuted: string[] = [];

    const mockApi = async <T = unknown>(opts: RunApiAgentOptions<T>): Promise<RunApiAgentResult<T>> => {
      stageCalls.push(`${opts.stage}:r${opts.round}`);
      const cost = {
        stage: opts.stage,
        round: opts.round,
        backend: "api" as const,
        model: opts.model,
        promptTokens: 100,
        completionTokens: 50,
        cachedTokens: 0,
        estimatedUsd: 0.01,
        generationIds: [`gen_${opts.stage}_${opts.round}`],
        elapsedMs: 10,
      };
      if (opts.stage === "plan") {
        return { text: SAMPLE_PLAN, toolCallsCount: 1, cost };
      }
      if (opts.stage === "review") {
        const raw =
          opts.round === 1
            ? {
                verdict: "revise",
                summary: "Add edge case",
                findings: [{ id: "F1", severity: "major", location: "Steps", issue: "Handle 0" }],
              }
            : { verdict: "approve", summary: "Clean", findings: [] };
        return { text: JSON.stringify(raw), parsedJson: opts.validateJson!(raw), toolCallsCount: 1, cost };
      }
      // verify
      verifierUserPrompt = opts.userPrompt;
      const raw = {
        verdict: "pass",
        summary: "All good",
        criteria: [{ criterion: "AC1: helper.ts exports double(n)", status: "pass", evidence: "verified" }],
        findings: [],
      };
      return { text: JSON.stringify(raw), parsedJson: opts.validateJson!(raw), toolCallsCount: 1, cost };
    };

    const mockCli = async (_opts: RunCliStageOptions) => {
      stageCalls.push("implement");
      // Create brand-new UNTRACKED file helper.ts!
      fs.writeFileSync(path.join(repo, "helper.ts"), "export const double = (n: number) => n * 2;\n");
      return { exitCode: 0, timedOut: false, output: "created helper.ts", elapsedMs: 50 };
    };

    const mockVerifyCmd = async (cmd: string): Promise<VerificationCommandResult> => {
      verifyCmdsExecuted.push(cmd);
      return { command: cmd, exitCode: 0, timedOut: false, truncated: false, elapsedMs: 10, output: "ok" };
    };

    const result = await runFlowEngine({
      runDir,
      state,
      aihubHome,
      target: resolveTargetEnv({}, {}),
      apiKey: "sk-tokenhub-live-test",
      catalogueModels: new Map(),
      resolveCliBinary: () => "/usr/bin/true",
      auto: true,
      interactiveImpl: false,
      runVerify: false, // Must NOT execute verification commands in --auto without --run-verify!
      verifyTimeoutMs: 5_000,
      askUser: async () => "q",
      log: () => {},
      runApi: mockApi,
      runCli: mockCli,
      execVerifyCmd: mockVerifyCmd,
    });

    expect(result.exitCode).toBe(0);
    expect(result.state.status).toBe("completed");
    expect(stageCalls).toEqual(["plan:r1", "review:r1", "plan:r2", "review:r2", "implement", "verify:r1"]);
    // --auto without --run-verify NEVER executed model-written shell commands
    expect(verifyCmdsExecuted).toEqual([]);
    // Verifier saw the newly created untracked file!
    expect(verifierUserPrompt).toContain("helper.ts");
    expect(verifierUserPrompt).toContain("export const double = (n: number) => n * 2;");
    expect(readRunArtifact(runDir, "verify-r1.md")).toContain("[SKIPPED] `npm run typecheck`");
  });

  it("pauses cleanly on BudgetExceededError and resumes from the paused stage", async () => {
    const aihubHome = mkTmp("eng-home-");
    const repo = mkTmp("eng-repo-");
    initGitRepo(repo);

    const { runDir, state } = createFlowRun({
      aihubHome,
      repoRoot: repo,
      task: "Budget test",
      preset: "balanced",
      roles: ROLES,
      baseline: captureGitBaseline(repo),
      maxPlanRounds: 2,
      maxVerifyRounds: 1,
      maxUsd: 0.05,
    });

    const firstRes = await runFlowEngine({
      runDir,
      state,
      aihubHome,
      target: resolveTargetEnv({}, {}),
      apiKey: "sk-tokenhub-live-test",
      catalogueModels: new Map(),
      resolveCliBinary: () => "/usr/bin/true",
      auto: true,
      interactiveImpl: false,
      runVerify: true,
      verifyTimeoutMs: 5_000,
      askUser: async () => "q",
      log: () => {},
      runApi: async (opts) => {
        throw new BudgetExceededError(0.06, 0.05, {
          stage: opts.stage,
          round: opts.round,
          backend: "api",
          model: opts.model,
          promptTokens: 5000,
          completionTokens: 1000,
          cachedTokens: 0,
          estimatedUsd: 0.06,
          generationIds: ["req_1"],
          elapsedMs: 10,
        });
      },
      runCli: async () => ({ exitCode: 0, timedOut: false, output: "", elapsedMs: 1 }),
    });

    expect(firstRes.exitCode).toBe(2);
    expect(firstRes.state.status).toBe("paused");
    expect(firstRes.state.pauseReason).toBe("budget_exceeded");
    expect(firstRes.state.stage).toBe("plan");
    expect(firstRes.state.totalEstimatedUsd).toBeCloseTo(0.06, 4);
  });

  it("forces verify verdict to fail when any executed verification command exits non-zero even if model says pass", async () => {
    const aihubHome = mkTmp("eng-home-");
    const repo = mkTmp("eng-repo-");
    initGitRepo(repo);

    const { runDir, state } = createFlowRun({
      aihubHome,
      repoRoot: repo,
      task: "Failing command check",
      preset: "balanced",
      roles: ROLES,
      baseline: captureGitBaseline(repo),
      maxPlanRounds: 1,
      maxVerifyRounds: 1,
      maxUsd: 2.0,
    });

    const result = await runFlowEngine({
      runDir,
      state,
      aihubHome,
      target: resolveTargetEnv({}, {}),
      apiKey: "sk-tokenhub-live-test",
      catalogueModels: new Map(),
      resolveCliBinary: () => "/usr/bin/true",
      auto: true,
      interactiveImpl: false,
      runVerify: true,
      verifyTimeoutMs: 5_000,
      askUser: async () => "q",
      log: () => {},
      runApi: async <T = unknown>(opts: RunApiAgentOptions<T>): Promise<RunApiAgentResult<T>> => {
        const cost = {
          stage: opts.stage,
          round: opts.round,
          backend: "api" as const,
          model: opts.model,
          promptTokens: 50,
          completionTokens: 20,
          cachedTokens: 0,
          estimatedUsd: 0.001,
          generationIds: ["req_1"],
          elapsedMs: 5,
        };
        if (opts.stage === "plan") return { text: SAMPLE_PLAN, toolCallsCount: 0, cost };
        if (opts.stage === "review") {
          const raw = { verdict: "approve", summary: "ok", findings: [] };
          return { text: JSON.stringify(raw), parsedJson: opts.validateJson!(raw), toolCallsCount: 0, cost };
        }
        // Verifier model erroneously says PASS despite non-zero verification command!
        const raw = {
          verdict: "pass",
          summary: "Looks fine to me",
          criteria: [{ criterion: "AC1: helper.ts exports double(n)", status: "pass", evidence: "looks ok" }],
          findings: [],
        };
        return { text: JSON.stringify(raw), parsedJson: opts.validateJson!(raw), toolCallsCount: 0, cost };
      },
      runCli: async () => ({ exitCode: 0, timedOut: false, output: "done", elapsedMs: 10 }),
      execVerifyCmd: async (cmd) => ({
        command: cmd,
        exitCode: 1,
        timedOut: false,
        truncated: false,
        elapsedMs: 20,
        output: "TS2322: Type error",
      }),
    });

    expect(result.exitCode).toBe(2);
    expect(result.state.status).toBe("paused");
    expect(result.state.pauseReason).toBe("verify_failed");
    const savedReport = JSON.parse(readRunArtifact(runDir, "verify-r1.json") ?? "{}");
    expect(savedReport.verdict).toBe("fail");
    expect(JSON.stringify(savedReport.findings)).toContain("npm run typecheck");
  });

  it("persists pendingReadOnlyBaseline before CLI launch, pauses on mutation, refuses dirty resume, and recovers when exact bytes are restored", async () => {
    const aihubHome = mkTmp("eng-ro-guard-home-");
    const repo = mkTmp("eng-ro-guard-repo-");
    initGitRepo(repo);

    const cliRoles = {
      planner: { backend: "codex" as const, model: "openai/gpt-6.2-sol", effort: "medium" },
      reviewer: { backend: "api" as const, model: "openai/gpt-6.2-sol" },
      implementer: { backend: "codex" as const, model: "openai/gpt-6.2-sol", effort: "medium" },
      verifier: { backend: "api" as const, model: "google/gemini-4-hydrogen" },
    };

    const { runDir, state } = createFlowRun({
      aihubHome,
      repoRoot: repo,
      task: "Guard test",
      preset: "balanced",
      roles: cliRoles,
      baseline: captureGitBaseline(repo),
      maxPlanRounds: 1,
      maxVerifyRounds: 1,
      maxUsd: 2.0,
    });

    let baselinePersistedBeforeSpawn = false;
    const first = await runFlowEngine({
      runDir,
      state,
      aihubHome,
      target: resolveTargetEnv({}, {}),
      apiKey: "sk-tokenhub-live-test",
      catalogueModels: new Map(),
      resolveCliBinary: () => "/usr/bin/true",
      auto: true,
      interactiveImpl: false,
      runVerify: false,
      verifyTimeoutMs: 5_000,
      askUser: async () => "q",
      log: () => {},
      runReadOnlyCli: async () => {
        // Verify pendingReadOnlyBaseline was already persisted to state.json BEFORE spawn!
        baselinePersistedBeforeSpawn = Boolean(readRunState(runDir).pendingReadOnlyBaseline);
        // Simulate rogue mutation during read-only stage
        fs.writeFileSync(path.join(repo, "index.ts"), "export const v = 999;\n");
        return { exitCode: 0, timedOut: false, text: SAMPLE_PLAN, output: "mutated", elapsedMs: 10 };
      },
    });

    expect(baselinePersistedBeforeSpawn).toBe(true);
    expect(first.exitCode).toBe(2);
    expect(first.state.status).toBe("paused");
    expect(first.state.pauseReason).toBe("readonly_stage_mutated_repo");
    expect(readRunState(runDir).pendingReadOnlyBaseline).toBeDefined();

    // Resume while mutation still exists MUST refuse before calling any model
    let roCallsOnDirtyResume = 0;
    const dirtyResume = await runFlowEngine({
      runDir,
      state: readRunState(runDir),
      aihubHome,
      target: resolveTargetEnv({}, {}),
      apiKey: "sk-tokenhub-live-test",
      catalogueModels: new Map(),
      resolveCliBinary: () => "/usr/bin/true",
      auto: true,
      interactiveImpl: false,
      runVerify: false,
      verifyTimeoutMs: 5_000,
      askUser: async () => "q",
      log: () => {},
      runReadOnlyCli: async () => {
        roCallsOnDirtyResume++;
        return { exitCode: 0, timedOut: false, text: SAMPLE_PLAN, output: "", elapsedMs: 1 };
      },
    });
    expect(dirtyResume.exitCode).toBe(2);
    expect(dirtyResume.state.pauseReason).toBe("readonly_stage_mutated_repo");
    expect(roCallsOnDirtyResume).toBe(0);

    // Restore exact original bytes (with a newer mtime!) -> resume MUST unlock cleanly!
    fs.writeFileSync(path.join(repo, "index.ts"), "export const v = 1;\n");
    const newer = new Date(Date.now() + 120_000);
    fs.utimesSync(path.join(repo, "index.ts"), newer, newer);

    const recovered = await runFlowEngine({
      runDir,
      state: readRunState(runDir),
      aihubHome,
      target: resolveTargetEnv({}, {}),
      apiKey: "sk-tokenhub-live-test",
      catalogueModels: new Map(),
      resolveCliBinary: () => "/usr/bin/true",
      auto: true,
      interactiveImpl: false,
      runVerify: false,
      verifyTimeoutMs: 5_000,
      askUser: async () => "q",
      log: () => {},
      runReadOnlyCli: async () => ({
        exitCode: 0,
        timedOut: false,
        text: SAMPLE_PLAN,
        output: "clean",
        elapsedMs: 10,
      }),
      runApi: async <T = unknown>(opts: RunApiAgentOptions<T>): Promise<RunApiAgentResult<T>> => {
        const cost = {
          stage: opts.stage,
          round: opts.round,
          backend: "api" as const,
          model: opts.model,
          promptTokens: 10,
          completionTokens: 10,
          cachedTokens: 0,
          estimatedUsd: 0.001,
          generationIds: ["req_1"],
          elapsedMs: 5,
        };
        if (opts.stage === "review") {
          const raw = { verdict: "approve", summary: "ok", findings: [] };
          return { text: JSON.stringify(raw), parsedJson: opts.validateJson!(raw), toolCallsCount: 0, cost };
        }
        const raw = {
          verdict: "pass",
          summary: "ok",
          criteria: [{ criterion: "AC1: helper.ts exports double(n)", status: "pass", evidence: "ok" }],
          findings: [],
        };
        return { text: JSON.stringify(raw), parsedJson: opts.validateJson!(raw), toolCallsCount: 0, cost };
      },
      runCli: async () => ({ exitCode: 0, timedOut: false, output: "done", elapsedMs: 5 }),
    });
    expect(recovered.exitCode).toBe(0);
    expect(recovered.state.status).toBe("completed");
    expect(readRunState(runDir).pendingReadOnlyBaseline).toBeUndefined();
  });

  it("handles CLI Verifier repair on missing AC, pauses on unverified criteria, enforces universal --verify-cmd and forced-fail override", async () => {
    const aihubHome = mkTmp("eng-cli-verify-home-");
    const repo = mkTmp("eng-cli-verify-repo-");
    initGitRepo(repo);

    const multiAcPlan = [
      "## Scope",
      "Add formatTag",
      "## Files",
      "- tag.mjs",
      "## Steps",
      "1. Create tag.mjs",
      "## Acceptance Criteria",
      "- AC1: formatTag prefixes v-",
      "- AC2: formatTag rejects empty input",
      "## Verification Commands",
      "```bash",
      "echo SHOULD_NOT_RUN_FROM_PLAN",
      "```",
    ].join("\n");

    const cliVerifyRoles = {
      planner: { backend: "codex" as const, model: "openai/gpt-6.2-sol", effort: "medium" },
      reviewer: { backend: "claude" as const, model: "anthropic/claude-haiku-5-5", effort: "medium" },
      implementer: { backend: "codex" as const, model: "openai/gpt-6.2-sol", effort: "medium" },
      verifier: { backend: "agy" as const, model: "gemini-4-hydrogen-medium" },
    };

    // Case 1: Missing AC2 triggers 1 repair; repaired verdict has AC2 unverified -> pauses with verify_criteria_unverified (never PASS!)
    const run1 = createFlowRun({
      aihubHome,
      repoRoot: repo,
      task: "Add formatTag",
      preset: "balanced",
      roles: cliVerifyRoles,
      baseline: captureGitBaseline(repo),
      maxPlanRounds: 1,
      maxVerifyRounds: 1,
      maxUsd: 2.0,
      userVerifyCmds: ["node -e 'process.exit(0)'"],
      readonlyTimeoutSec: 300,
      implTimeoutSec: 900,
    });

    const executedCmds: string[] = [];
    const run1Logs: string[] = [];
    let verifyAttempts = 0;
    let seenImplTimeoutMs = 0;
    const res1 = await runFlowEngine({
      runDir: run1.runDir,
      state: run1.state,
      aihubHome,
      target: resolveTargetEnv({}, {}),
      apiKey: "sk-tokenhub-live-test",
      catalogueModels: new Map(),
      resolveCliBinary: () => "/usr/bin/true",
      auto: true,
      interactiveImpl: false,
      runVerify: false, // --verify-cmd MUST still execute under --auto even without --run-verify!
      verifyTimeoutMs: 5_000,
      askUser: async () => "q",
      log: (line) => run1Logs.push(line),
      runReadOnlyCli: async (opts) => {
        if (!opts.expectJson) {
          return { exitCode: 0, timedOut: false, text: multiAcPlan, output: "plan", elapsedMs: 10 };
        }
        if (opts.role.backend === "claude") {
          const rev = { verdict: "approve", summary: "Plan looks solid", findings: [] };
          return { exitCode: 0, timedOut: false, text: JSON.stringify(rev), structuredOutput: rev, output: "rev", elapsedMs: 10 };
        }
        verifyAttempts++;
        if (verifyAttempts === 1) {
          // Omit AC2 on attempt 1 -> must fail strict coverage and trigger 1 repair call
          const bad = {
            verdict: "pass",
            summary: "Partial",
            criteria: [{ criterion: "AC1: formatTag prefixes v-", status: "pass", evidence: "ok" }],
            findings: [],
          };
          return { exitCode: 0, timedOut: false, text: JSON.stringify(bad), structuredOutput: bad, output: "v1", elapsedMs: 10 };
        }
        // Repair attempt includes AC1 & AC2, with AC2 unverified
        const repaired = {
          verdict: "pass",
          summary: "AC2 unverified",
          criteria: [
            { criterion: "AC1: formatTag prefixes v-", status: "pass", evidence: "ok" },
            { criterion: "AC2: formatTag rejects empty input", status: "unverified", evidence: "no empty test" },
          ],
          findings: [],
        };
        return { exitCode: 0, timedOut: false, text: JSON.stringify(repaired), structuredOutput: repaired, output: "v2", elapsedMs: 10 };
      },
      runCli: async (opts) => {
        seenImplTimeoutMs = opts.timeoutMs ?? 0;
        return { exitCode: 0, timedOut: false, output: "impl", elapsedMs: 10 };
      },
      execVerifyCmd: async (cmd) => {
        executedCmds.push(cmd);
        return { command: cmd, exitCode: 0, timedOut: false, truncated: false, elapsedMs: 5, output: "ok" };
      },
    });

    expect(verifyAttempts).toBe(2);
    expect(seenImplTimeoutMs).toBe(900_000);
    expect(executedCmds).toEqual(["node -e 'process.exit(0)'"]);
    expect(readRunArtifact(run1.runDir, "verify-r1.md")).toContain("SKIPPED (overridden by --verify-cmd)");
    expect(res1.exitCode).toBe(2);
    expect(res1.state.status).toBe("paused");
    expect(res1.state.pauseReason).toBe("verify_criteria_unverified");
    // Written artifacts and stdout MUST NEVER report PASS when criteria remain unverified
    const savedV1 = JSON.parse(readRunArtifact(run1.runDir, "verify-r1.json") ?? "{}");
    expect(savedV1.verdict).toBe("unverified");
    const savedV1Md = readRunArtifact(run1.runDir, "verify-r1.md") ?? "";
    expect(savedV1Md).toContain("**Verdict:** `unverified`");
    expect(savedV1Md).not.toContain("**Verdict:** `pass`");
    expect(run1Logs.some((l) => /\[4\/4 verify[^\]]*\] PASS\b/.test(l))).toBe(false);
    expect(run1Logs.some((l) => /\[4\/4 verify[^\]]*\] UNVERIFIED\b/.test(l))).toBe(true);

    // Case 1b: CLI terminalError with non-empty error text MUST pause immediately (zero repair calls)
    const runErr = createFlowRun({
      aihubHome,
      repoRoot: repo,
      task: "Terminal error must not repair",
      preset: "balanced",
      roles: cliVerifyRoles,
      baseline: captureGitBaseline(repo),
      maxPlanRounds: 1,
      maxVerifyRounds: 1,
      maxUsd: 2.0,
      userVerifyCmds: ["node -e 'process.exit(0)'"],
    });
    let errVerifyCalls = 0;
    const resErr = await runFlowEngine({
      runDir: runErr.runDir,
      state: runErr.state,
      aihubHome,
      target: resolveTargetEnv({}, {}),
      apiKey: "sk-tokenhub-live-test",
      catalogueModels: new Map(),
      resolveCliBinary: () => "/usr/bin/true",
      auto: true,
      interactiveImpl: false,
      runVerify: false,
      verifyTimeoutMs: 5_000,
      askUser: async () => "q",
      log: () => {},
      runReadOnlyCli: async (opts) => {
        if (!opts.expectJson) {
          return { exitCode: 0, timedOut: false, text: multiAcPlan, output: "plan", elapsedMs: 10 };
        }
        if (opts.role.backend === "claude") {
          const rev = { verdict: "approve", summary: "ok", findings: [] };
          return { exitCode: 0, timedOut: false, text: JSON.stringify(rev), structuredOutput: rev, output: "rev", elapsedMs: 10 };
        }
        errVerifyCalls++;
        return {
          exitCode: 0,
          timedOut: false,
          text: "partial error text",
          output: "err",
          elapsedMs: 10,
          terminalError: "Claude returned non-success envelope (subtype=error_max_turns, is_error=true).",
        };
      },
      runCli: async () => ({ exitCode: 0, timedOut: false, output: "impl", elapsedMs: 10 }),
      execVerifyCmd: async (cmd) => ({
        command: cmd,
        exitCode: 0,
        timedOut: false,
        truncated: false,
        elapsedMs: 5,
        output: "ok",
      }),
    });
    expect(errVerifyCalls).toBe(1);
    expect(resErr.exitCode).toBe(2);
    expect(resErr.state.pauseReason).toBe("cli_stage_failed");

    // Case 2: Stub CLI Verifier returns "pass" while --verify-cmd exits 1 -> engine forces verdict "fail"
    const run2 = createFlowRun({
      aihubHome,
      repoRoot: repo,
      task: "Forced fail on CLI verifier",
      preset: "balanced",
      roles: cliVerifyRoles,
      baseline: captureGitBaseline(repo),
      maxPlanRounds: 1,
      maxVerifyRounds: 1,
      maxUsd: 2.0,
      userVerifyCmds: ["node -e 'process.exit(1)'"],
    });
    const res2 = await runFlowEngine({
      runDir: run2.runDir,
      state: run2.state,
      aihubHome,
      target: resolveTargetEnv({}, {}),
      apiKey: "sk-tokenhub-live-test",
      catalogueModels: new Map(),
      resolveCliBinary: () => "/usr/bin/true",
      auto: true,
      interactiveImpl: false,
      runVerify: false,
      verifyTimeoutMs: 5_000,
      askUser: async () => "q",
      log: () => {},
      runReadOnlyCli: async (opts) => {
        if (!opts.expectJson) {
          return { exitCode: 0, timedOut: false, text: multiAcPlan, output: "plan", elapsedMs: 10 };
        }
        if (opts.role.backend === "claude") {
          const rev = { verdict: "approve", summary: "ok", findings: [] };
          return { exitCode: 0, timedOut: false, text: JSON.stringify(rev), structuredOutput: rev, output: "rev", elapsedMs: 10 };
        }
        const passVerdict = {
          verdict: "pass",
          summary: "Model falsely says pass",
          criteria: [
            { criterion: "AC1: formatTag prefixes v-", status: "pass", evidence: "ok" },
            { criterion: "AC2: formatTag rejects empty input", status: "pass", evidence: "ok" },
          ],
          findings: [],
        };
        return { exitCode: 0, timedOut: false, text: JSON.stringify(passVerdict), structuredOutput: passVerdict, output: "v", elapsedMs: 10 };
      },
      runCli: async () => ({ exitCode: 0, timedOut: false, output: "impl", elapsedMs: 10 }),
      execVerifyCmd: async (cmd) => ({
        command: cmd,
        exitCode: 1,
        timedOut: false,
        truncated: false,
        elapsedMs: 5,
        output: "ALL TESTS OK (but exit 1)",
      }),
    });
    expect(res2.exitCode).toBe(2);
    expect(res2.state.pauseReason).toBe("verify_failed");
    const savedV2 = JSON.parse(readRunArtifact(run2.runDir, "verify-r1.json") ?? "{}");
    expect(savedV2.verdict).toBe("fail");
    expect(JSON.stringify(savedV2.findings)).toContain("exited with code 1");
  });

  it("pauses verification without calling verifier when a present ## Acceptance Criteria section is empty or prose-only, then resumes once fixed", async () => {
    const aihubHome = mkTmp("eng-empty-ac-home-");
    const repo = mkTmp("eng-empty-ac-repo-");
    initGitRepo(repo);

    for (const [label, acBody] of [
      ["empty", ""],
      ["prose-only", "The implementation must format tags cleanly and reject empty strings."],
    ] as const) {
      const badPlan = [
        "## Scope",
        `Case ${label}`,
        "## Acceptance Criteria",
        ...(acBody ? [acBody] : []),
        "## Verification Commands",
        "```bash",
        "npm test",
        "```",
      ].join("\n");

      const run = createFlowRun({
        aihubHome,
        repoRoot: repo,
        task: `Test ${label} acceptance criteria`,
        preset: "balanced",
        roles: ROLES,
        baseline: captureGitBaseline(repo),
        maxPlanRounds: 1,
        maxVerifyRounds: 1,
        maxUsd: 2.0,
      });

      let verifierCalls = 0;
      const res = await runFlowEngine({
        runDir: run.runDir,
        state: run.state,
        aihubHome,
        target: resolveTargetEnv({}, {}),
        apiKey: "sk-tokenhub-live-test",
        catalogueModels: new Map(),
        resolveCliBinary: () => "/usr/bin/true",
        auto: true,
        interactiveImpl: false,
        runVerify: false,
        verifyTimeoutMs: 5_000,
        askUser: async () => "q",
        log: () => {},
        runApi: async <T = unknown>(opts: RunApiAgentOptions<T>): Promise<RunApiAgentResult<T>> => {
          const cost = {
            stage: opts.stage,
            round: opts.round,
            backend: "api" as const,
            model: opts.model,
            promptTokens: 10,
            completionTokens: 10,
            cachedTokens: 0,
            estimatedUsd: 0.001,
            generationIds: ["req_1"],
            elapsedMs: 5,
          };
          if (opts.stage === "plan") return { text: badPlan, toolCallsCount: 0, cost };
          if (opts.stage === "review") {
            const rev = { verdict: "approve", summary: "ok", findings: [] };
            return { text: JSON.stringify(rev), parsedJson: opts.validateJson!(rev), toolCallsCount: 0, cost };
          }
          verifierCalls++;
          const ver = {
            verdict: "pass",
            summary: "Should never be reached",
            criteria: [{ criterion: "Invented criterion", status: "pass", evidence: "ok" }],
            findings: [],
          };
          return { text: JSON.stringify(ver), parsedJson: opts.validateJson!(ver), toolCallsCount: 0, cost };
        },
        runCli: async () => ({ exitCode: 0, timedOut: false, output: "done", elapsedMs: 5 }),
      });

      expect(res.exitCode).toBe(2);
      expect(res.state.status).toBe("paused");
      expect(res.state.stage).toBe("verify");
      expect(res.state.pauseReason).toBe("plan_criteria_unparseable");
      expect(verifierCalls).toBe(0);
      expect(readRunArtifact(run.runDir, "verify-r1.json")).toBeNull();

      // Fix plan.md with explicit AC1 and resume -> now verifies and completes cleanly
      fs.writeFileSync(
        path.join(run.runDir, "plan.md"),
        "## Scope\nFixed\n## Acceptance Criteria\n- AC1: Formats tags\n",
      );
      const resumed = await runFlowEngine({
        runDir: run.runDir,
        state: readRunState(run.runDir),
        aihubHome,
        target: resolveTargetEnv({}, {}),
        apiKey: "sk-tokenhub-live-test",
        catalogueModels: new Map(),
        resolveCliBinary: () => "/usr/bin/true",
        auto: true,
        interactiveImpl: false,
        runVerify: false,
        verifyTimeoutMs: 5_000,
        askUser: async () => "q",
        log: () => {},
        runApi: async <T = unknown>(opts: RunApiAgentOptions<T>): Promise<RunApiAgentResult<T>> => {
          verifierCalls++;
          const cost = {
            stage: opts.stage,
            round: opts.round,
            backend: "api" as const,
            model: opts.model,
            promptTokens: 10,
            completionTokens: 10,
            cachedTokens: 0,
            estimatedUsd: 0.001,
            generationIds: ["req_2"],
            elapsedMs: 5,
          };
          const ver = {
            verdict: "pass",
            summary: "Verified after plan fix",
            criteria: [{ criterion: "AC1: Formats tags", status: "pass", evidence: "checked" }],
            findings: [],
          };
          return { text: JSON.stringify(ver), parsedJson: opts.validateJson!(ver), toolCallsCount: 0, cost };
        },
        runCli: async () => ({ exitCode: 0, timedOut: false, output: "done", elapsedMs: 5 }),
      });
      expect(resumed.exitCode).toBe(0);
      expect(resumed.state.status).toBe("completed");
      expect(verifierCalls).toBe(1);
    }
  });

  it("pauses at verify (verify_unverified) on skipped-check-only fail, keeps mixed-case defect as fail, and preserves --verify-cmd override", async () => {
    const aihubHome = mkTmp("flow-unverified-home-");
    const repo = mkTmp("flow-unverified-repo-");
    initGitRepo(repo);

    const sixAcPlan = [
      "## Scope",
      "Fix 5 tickets",
      "## Acceptance Criteria",
      "- AC1: Voice audio routing",
      "- AC2: Slack rename",
      "- AC3: Minutes email",
      "- AC4: Routine chat",
      "- AC5: Slack blocks",
      "- AC6: Full PR test suite passes and drops worker DBs",
      "## Verification Commands",
      "```bash",
      "pnpm typecheck",
      "pnpm test:pr",
      "```",
    ].join("\n");

    const roles = {
      planner: { backend: "agy" as const, model: "gemini-4-neon", effort: "medium" },
      reviewer: { backend: "codex" as const, model: "openai/gpt-6.2-astra", effort: "medium" },
      implementer: { backend: "codex" as const, model: "openai/gpt-6.2-sol", effort: "medium" },
      verifier: { backend: "api" as const, model: "google/gemini-4-hydrogen", effort: "medium" },
    };

    const makeRun = (task: string, userVerifyCmds?: string[]) => {
      const r = createFlowRun({
        aihubHome,
        repoRoot: repo,
        task,
        preset: "balanced",
        roles,
        baseline: captureGitBaseline(repo),
        maxPlanRounds: 1,
        maxVerifyRounds: 2,
        maxUsd: 2.0,
        userVerifyCmds,
      });
      fs.writeFileSync(path.join(r.runDir, "plan.md"), sixAcPlan);
      r.state.stage = "verify";
      r.state.verifyRound = 1;
      writeRunState(r.runDir, r.state);
      return r;
    };

    // Case 1: Reproduce exact 5-ticket verifier response (5/6 pass, AC6 unverified from skipped pnpm test:pr, model returns "fail")
    const run1 = makeRun("Case 1: skipped-check evidence-only fail");
    const logs1: string[] = [];
    const prompts1: string[] = [];
    let implCalls1 = 0;
    const answers1 = ["y", "s"]; // run pnpm typecheck, skip pnpm test:pr
    let ansIdx1 = 0;
    const res1 = await runFlowEngine({
      runDir: run1.runDir,
      state: run1.state,
      aihubHome,
      target: resolveTargetEnv({}, {}),
      apiKey: "sk-tokenhub-live-test",
      catalogueModels: new Map(),
      resolveCliBinary: () => "/usr/bin/true",
      auto: false,
      interactiveImpl: false,
      runVerify: false,
      verifyTimeoutMs: 5_000,
      askUser: async (p) => {
        prompts1.push(p);
        return answers1[ansIdx1++] ?? "n";
      },
      log: (l) => logs1.push(l),
      execVerifyCmd: async (cmd) => ({
        command: cmd,
        exitCode: 0,
        timedOut: false,
        truncated: false,
        elapsedMs: 1200,
        output: "Tests  42 passed (42)\n",
      }),
      runCli: async () => {
        implCalls1++;
        return { exitCode: 0, timedOut: false, output: "impl", elapsedMs: 5 };
      },
      runApi: async <T = unknown>(opts: RunApiAgentOptions<T>): Promise<RunApiAgentResult<T>> => {
        const ver = {
          verdict: "fail",
          summary: "AC1-AC5 passed, but AC6 is unverified because pnpm test:pr was skipped.",
          criteria: [
            { criterion: "AC1: Voice audio routing", status: "pass", evidence: "ok" },
            { criterion: "AC2: Slack rename", status: "pass", evidence: "ok" },
            { criterion: "AC3: Minutes email", status: "pass", evidence: "ok" },
            { criterion: "AC4: Routine chat", status: "pass", evidence: "ok" },
            { criterion: "AC5: Slack blocks", status: "pass", evidence: "ok" },
            { criterion: "AC6: Full PR test suite passes and drops worker DBs", status: "unverified", evidence: "pnpm test:pr was SKIPPED." },
          ],
          findings: [
            {
              id: "V1",
              severity: "blocker",
              location: "Verification Commands",
              issue: "`pnpm test:pr` was skipped, leaving the full PR suite unexecuted.",
              suggestion: "Run `pnpm test:pr` and confirm all pass.",
            },
          ],
        };
        return {
          text: JSON.stringify(ver),
          parsedJson: opts.validateJson!(ver),
          toolCallsCount: 0,
          cost: {
            stage: opts.stage,
            round: opts.round,
            backend: "api",
            model: opts.model,
            promptTokens: 10,
            completionTokens: 10,
            cachedTokens: 0,
            estimatedUsd: 0.001,
            generationIds: ["req_v1"],
            elapsedMs: 10,
          },
        };
      },
    });

    expect(implCalls1).toBe(0);
    expect(res1.exitCode).toBe(2);
    expect(res1.state.status).toBe("paused");
    expect(res1.state.stage).toBe("verify");
    expect(res1.state.pauseReason).toBe("verify_unverified");
    // Upfront command list + summary output + CLI-planner [a]ll boundary preserved
    expect(logs1.some((l) => l.includes("Verification commands (2 total):"))).toBe(true);
    expect(logs1.some((l) => l.includes("[1/2] pnpm typecheck"))).toBe(true);
    expect(logs1.some((l) => l.includes("Tests  42 passed (42)"))).toBe(true);
    expect(prompts1[0]).toContain("[1/2] (CLI planner — [a]ll disabled)");

    // Case 2 (Mixed case): skipped check + reported code defect MUST stay "fail" and retry implement
    const run2 = makeRun("Case 2: mixed skipped check + code defect");
    let implCalls2 = 0;
    let verifyCalls2 = 0;
    const answers2 = ["y", "s"];
    let ansIdx2 = 0;
    const res2 = await runFlowEngine({
      runDir: run2.runDir,
      state: run2.state,
      aihubHome,
      target: resolveTargetEnv({}, {}),
      apiKey: "sk-tokenhub-live-test",
      catalogueModels: new Map(),
      resolveCliBinary: () => "/usr/bin/true",
      auto: false,
      interactiveImpl: false,
      runVerify: false,
      verifyTimeoutMs: 5_000,
      askUser: async () => answers2[ansIdx2++] ?? "y",
      log: () => {},
      execVerifyCmd: async (cmd) => ({
        command: cmd,
        exitCode: 0,
        timedOut: false,
        truncated: false,
        elapsedMs: 10,
        output: "ok",
      }),
      runCli: async () => {
        implCalls2++;
        return { exitCode: 0, timedOut: false, output: "impl fix", elapsedMs: 5 };
      },
      runApi: async <T = unknown>(opts: RunApiAgentOptions<T>): Promise<RunApiAgentResult<T>> => {
        verifyCalls2++;
        const ver =
          verifyCalls2 === 1
            ? {
                verdict: "fail",
                summary: "AC2 has a real bug and pnpm test:pr was skipped.",
                criteria: [
                  { criterion: "AC1: Voice audio routing", status: "pass", evidence: "ok" },
                  { criterion: "AC2: Slack rename", status: "fail", evidence: "missing manifest export check" },
                  { criterion: "AC3: Minutes email", status: "pass", evidence: "ok" },
                  { criterion: "AC4: Routine chat", status: "pass", evidence: "ok" },
                  { criterion: "AC5: Slack blocks", status: "pass", evidence: "ok" },
                  { criterion: "AC6: Full PR test suite passes and drops worker DBs", status: "unverified", evidence: "skipped" },
                ],
                findings: [
                  {
                    id: "V1",
                    severity: "blocker",
                    location: "packages/channel-slack/src/personal.ts:40",
                    issue: "renamePersonalApp does not verify apps.manifest.export.",
                    suggestion: "Call apps.manifest.export and assert both names match.",
                  },
                ],
              }
            : {
                verdict: "pass",
                summary: "All fixed and verified",
                criteria: [
                  { criterion: "AC1: Voice audio routing", status: "pass", evidence: "ok" },
                  { criterion: "AC2: Slack rename", status: "pass", evidence: "ok" },
                  { criterion: "AC3: Minutes email", status: "pass", evidence: "ok" },
                  { criterion: "AC4: Routine chat", status: "pass", evidence: "ok" },
                  { criterion: "AC5: Slack blocks", status: "pass", evidence: "ok" },
                  { criterion: "AC6: Full PR test suite passes and drops worker DBs", status: "pass", evidence: "ok" },
                ],
                findings: [],
              };
        return {
          text: JSON.stringify(ver),
          parsedJson: opts.validateJson!(ver),
          toolCallsCount: 0,
          cost: {
            stage: opts.stage,
            round: opts.round,
            backend: "api",
            model: opts.model,
            promptTokens: 10,
            completionTokens: 10,
            cachedTokens: 0,
            estimatedUsd: 0.001,
            generationIds: [`req_v2_${verifyCalls2}`],
            elapsedMs: 10,
          },
        };
      },
    });
    expect(implCalls2).toBe(1);
    expect(verifyCalls2).toBe(2);
    expect(res2.exitCode).toBe(0);
    expect(res2.state.status).toBe("completed");

    // Case 3: --verify-cmd override supersedes plan commands and does not trigger verify_unverified
    const run3 = makeRun("Case 3: --verify-cmd override", ["pnpm typecheck"]);
    const res3 = await runFlowEngine({
      runDir: run3.runDir,
      state: run3.state,
      aihubHome,
      target: resolveTargetEnv({}, {}),
      apiKey: "sk-tokenhub-live-test",
      catalogueModels: new Map(),
      resolveCliBinary: () => "/usr/bin/true",
      auto: true,
      interactiveImpl: false,
      runVerify: false,
      verifyTimeoutMs: 5_000,
      userVerifyCmds: ["pnpm typecheck"],
      askUser: async () => "q",
      log: () => {},
      execVerifyCmd: async (cmd) => ({
        command: cmd,
        exitCode: 0,
        timedOut: false,
        truncated: false,
        elapsedMs: 5,
        output: "ok",
      }),
      runCli: async () => ({ exitCode: 0, timedOut: false, output: "impl", elapsedMs: 5 }),
      runApi: async <T = unknown>(opts: RunApiAgentOptions<T>): Promise<RunApiAgentResult<T>> => {
        const ver = {
          verdict: "pass",
          summary: "All verified via --verify-cmd",
          criteria: [
            { criterion: "AC1: Voice audio routing", status: "pass", evidence: "ok" },
            { criterion: "AC2: Slack rename", status: "pass", evidence: "ok" },
            { criterion: "AC3: Minutes email", status: "pass", evidence: "ok" },
            { criterion: "AC4: Routine chat", status: "pass", evidence: "ok" },
            { criterion: "AC5: Slack blocks", status: "pass", evidence: "ok" },
            { criterion: "AC6: Full PR test suite passes and drops worker DBs", status: "pass", evidence: "ok" },
          ],
          findings: [],
        };
        return {
          text: JSON.stringify(ver),
          parsedJson: opts.validateJson!(ver),
          toolCallsCount: 0,
          cost: {
            stage: opts.stage,
            round: opts.round,
            backend: "api",
            model: opts.model,
            promptTokens: 10,
            completionTokens: 10,
            cachedTokens: 0,
            estimatedUsd: 0.001,
            generationIds: ["req_v3"],
            elapsedMs: 10,
          },
        };
      },
    });
    expect(res3.exitCode).toBe(0);
    expect(res3.state.status).toBe("completed");
    expect(
      isEvidenceOnlyUnverifiedVerdict({
        verdict: {
          verdict: "fail",
          summary: "superseded only",
          criteria: [{ criterion: "AC1", status: "unverified", evidence: "ok" }],
          findings: [],
        },
        failedCmdsCount: 0,
        skippedCmds: [{ command: "pnpm test:pr", reason: "overridden by --verify-cmd" }],
      }),
    ).toBe(false);
    // Skip wording inside a real code-defect finding MUST NOT downgrade fail to unverified
    expect(
      isEvidenceOnlyUnverifiedVerdict({
        verdict: {
          verdict: "fail",
          summary: "Auth handler skips tenant check",
          criteria: [
            { criterion: "AC1", status: "pass", evidence: "ok" },
            { criterion: "AC2", status: "unverified", evidence: "skipped" },
          ],
          findings: [
            {
              id: "V1",
              severity: "blocker",
              location: "src/auth.ts:42",
              issue: "Auth handler skips tenant check; pnpm test:pr was skipped.",
              suggestion: "Enforce tenant check.",
            },
          ],
        },
        failedCmdsCount: 0,
        skippedCmds: [{ command: "pnpm test:pr" }],
      }),
    ).toBe(false);
    expect(
      isEvidenceOnlyUnverifiedVerdict({
        verdict: {
          verdict: "fail",
          summary: "Parser skipped validation",
          criteria: [
            { criterion: "AC1", status: "pass", evidence: "ok" },
            { criterion: "AC2", status: "unverified", evidence: "skipped" },
          ],
          findings: [
            {
              id: "V1",
              severity: "major",
              location: "src/parser.ts:12",
              issue: "Parser skipped empty-line validation when reading config.",
              suggestion: "Validate empty lines.",
            },
          ],
        },
        failedCmdsCount: 0,
        skippedCmds: [{ command: "pnpm test:pr" }],
      }),
    ).toBe(false);
    expect(
      isEvidenceOnlyUnverifiedVerdict({
        verdict: {
          verdict: "fail",
          summary: "Mixed blocker with generic location",
          criteria: [
            { criterion: "AC1", status: "pass", evidence: "ok" },
            { criterion: "AC2", status: "unverified", evidence: "skipped" },
          ],
          findings: [
            {
              id: "V1",
              severity: "blocker",
              location: "Verification Commands",
              issue: "Session token rotation needs work; pnpm test:pr was skipped.",
              suggestion: "Rotate session tokens and run pnpm test:pr.",
            },
          ],
        },
        failedCmdsCount: 0,
        skippedCmds: [{ command: "pnpm test:pr" }],
      }),
    ).toBe(false);
    expect(
      isEvidenceOnlyUnverifiedVerdict({
        verdict: {
          verdict: "fail",
          summary: "Single-clause mixed blocker",
          criteria: [
            { criterion: "AC1", status: "pass", evidence: "ok" },
            { criterion: "AC2", status: "unverified", evidence: "skipped" },
          ],
          findings: [
            {
              id: "V1",
              severity: "blocker",
              location: "Verification Commands",
              issue: "Cache invalidation is questionable and `pnpm test:pr` was skipped.",
              suggestion: "Check cache invalidation and run `pnpm test:pr`.",
            },
          ],
        },
        failedCmdsCount: 0,
        skippedCmds: [{ command: "pnpm test:pr" }],
      }),
    ).toBe(false);
    expect(
      isEvidenceOnlyUnverifiedVerdict({
        verdict: {
          verdict: "fail",
          summary: "Single-clause mixed blocker (trailing)",
          criteria: [
            { criterion: "AC1", status: "pass", evidence: "ok" },
            { criterion: "AC2", status: "unverified", evidence: "skipped" },
          ],
          findings: [
            {
              id: "V1",
              severity: "blocker",
              location: "Verification Commands",
              issue: "`pnpm test:pr` was skipped and cache invalidation is questionable.",
              suggestion: "Run `pnpm test:pr`.",
            },
          ],
        },
        failedCmdsCount: 0,
        skippedCmds: [{ command: "pnpm test:pr" }],
      }),
    ).toBe(false);
    expect(
      isEvidenceOnlyUnverifiedVerdict({
        verdict: {
          verdict: "fail",
          summary: "Comma-spliced mixed blocker",
          criteria: [
            { criterion: "AC1", status: "pass", evidence: "ok" },
            { criterion: "AC2", status: "unverified", evidence: "skipped" },
          ],
          findings: [
            {
              id: "V1",
              severity: "blocker",
              location: "Verification Commands",
              issue: "`pnpm test:pr` was skipped, cache invalidation is questionable.",
              suggestion: "Run `pnpm test:pr`.",
            },
          ],
        },
        failedCmdsCount: 0,
        skippedCmds: [{ command: "pnpm test:pr" }],
      }),
    ).toBe(false);
    // Mixed blockers using verification vocabulary MUST still stay "fail"
    expect(
      isEvidenceOnlyUnverifiedVerdict({
        verdict: {
          verdict: "fail",
          summary: "Mixed blocker using verification words",
          criteria: [
            { criterion: "AC1", status: "pass", evidence: "ok" },
            { criterion: "AC2", status: "unverified", evidence: "skipped" },
          ],
          findings: [
            {
              id: "V1",
              severity: "blocker",
              location: "Verification Commands",
              issue: "`pnpm test:pr` was skipped, worker db cleanup is missing.",
              suggestion: "Run `pnpm test:pr`.",
            },
          ],
        },
        failedCmdsCount: 0,
        skippedCmds: [{ command: "pnpm test:pr" }],
      }),
    ).toBe(false);
    expect(
      isEvidenceOnlyUnverifiedVerdict({
        verdict: {
          verdict: "fail",
          summary: "Mixed blocker claiming build did not pass",
          criteria: [
            { criterion: "AC1", status: "pass", evidence: "ok" },
            { criterion: "AC2", status: "unverified", evidence: "skipped" },
          ],
          findings: [
            {
              id: "V1",
              severity: "blocker",
              location: "Verification Commands",
              issue: "`pnpm test:pr` was skipped, build did not pass.",
              suggestion: "Run `pnpm test:pr`.",
            },
          ],
        },
        failedCmdsCount: 0,
        skippedCmds: [{ command: "pnpm test:pr" }],
      }),
    ).toBe(false);
    // Parenthetical code findings MUST NOT be stripped away to downgrade fail to unverified
    expect(
      isEvidenceOnlyUnverifiedVerdict({
        verdict: {
          verdict: "fail",
          summary: "Parenthetical mixed blocker",
          criteria: [
            { criterion: "AC1", status: "pass", evidence: "ok" },
            { criterion: "AC2", status: "unverified", evidence: "skipped" },
          ],
          findings: [
            {
              id: "V1",
              severity: "blocker",
              location: "Verification Commands",
              issue: "`pnpm test:pr` was skipped (cache invalidation is questionable).",
              suggestion: "Run `pnpm test:pr`.",
            },
          ],
        },
        failedCmdsCount: 0,
        skippedCmds: [{ command: "pnpm test:pr" }],
      }),
    ).toBe(false);
    expect(
      isEvidenceOnlyUnverifiedVerdict({
        verdict: {
          verdict: "fail",
          summary: "Parenthetical including-prefixed defect",
          criteria: [
            { criterion: "AC1", status: "pass", evidence: "ok" },
            { criterion: "AC2", status: "unverified", evidence: "skipped" },
          ],
          findings: [
            {
              id: "V1",
              severity: "blocker",
              location: "Verification Commands",
              issue: "`pnpm test:pr` was skipped, leaving AC2 (including cache invalidation is questionable) unverified.",
              suggestion: "Run `pnpm test:pr`.",
            },
          ],
        },
        failedCmdsCount: 0,
        skippedCmds: [{ command: "pnpm test:pr" }],
      }),
    ).toBe(false);
    // Substantive findings phrased purely as noun phrases MUST NOT become unverified
    expect(
      isEvidenceOnlyUnverifiedVerdict({
        verdict: {
          verdict: "fail",
          summary: "Noun-phrase defect inside leaving clause",
          criteria: [
            { criterion: "AC1", status: "pass", evidence: "ok" },
            { criterion: "AC2", status: "unverified", evidence: "skipped" },
          ],
          findings: [
            {
              id: "V1",
              severity: "blocker",
              location: "Verification Commands",
              issue: "`pnpm test:pr` was skipped, leaving cache invalidation risk and AC2 unverified.",
              suggestion: "Run `pnpm test:pr`.",
            },
          ],
        },
        failedCmdsCount: 0,
        skippedCmds: [{ command: "pnpm test:pr" }],
      }),
    ).toBe(false);
    expect(
      isEvidenceOnlyUnverifiedVerdict({
        verdict: {
          verdict: "fail",
          summary: "Noun-phrase defect inside including parenthetical",
          criteria: [
            { criterion: "AC1", status: "pass", evidence: "ok" },
            { criterion: "AC2", status: "unverified", evidence: "skipped" },
          ],
          findings: [
            {
              id: "V1",
              severity: "blocker",
              location: "Verification Commands",
              issue: "`pnpm test:pr` was skipped, leaving AC2 (including tenant isolation gap) unverified.",
              suggestion: "Run `pnpm test:pr`.",
            },
          ],
        },
        failedCmdsCount: 0,
        skippedCmds: [{ command: "pnpm test:pr" }],
      }),
    ).toBe(false);
    // A finding whose suggestion requests a code fix MUST NOT become unverified
    expect(
      isEvidenceOnlyUnverifiedVerdict({
        verdict: {
          verdict: "fail",
          summary: "Code fix requested in suggestion",
          criteria: [
            { criterion: "AC1", status: "pass", evidence: "ok" },
            { criterion: "AC2", status: "unverified", evidence: "skipped" },
          ],
          findings: [
            {
              id: "V1",
              severity: "blocker",
              location: "Verification Commands",
              issue: "`pnpm test:pr` was skipped.",
              suggestion: "Tighten cache invalidation in `src/cache.ts` and run `pnpm test:pr`.",
            },
          ],
        },
        failedCmdsCount: 0,
        skippedCmds: [{ command: "pnpm test:pr" }],
      }),
    ).toBe(false);
    // Verbatim real five-ticket verification report finding MUST pause as verify_unverified
    expect(
      isEvidenceOnlyUnverifiedVerdict({
        verdict: {
          verdict: "fail",
          summary: "All five ticket implementations pass typecheck and build, but AC6 is unverified because commands were skipped.",
          criteria: [
            { criterion: "AC1", status: "pass", evidence: "ok" },
            { criterion: "AC6", status: "unverified", evidence: "skipped" },
          ],
          findings: [
            {
              id: "V1",
              severity: "blocker",
              location: "packages/channel-slack/test/blocks.test.ts:56",
              issue: "`pnpm vitest run packages/channel-slack/test/blocks.test.ts`, `pnpm test:pr`, and `pnpm test:drop-worker-dbs` were skipped, leaving the full PR suite, worker DB cleanup, and `blocks.test.ts` (including `## **Weekly update**` heading stripping and >150-char/link header fallback assertions) unexecuted.",
              suggestion: "Run `pnpm vitest run packages/channel-slack/test/blocks.test.ts`, `pnpm test:pr`, and `pnpm test:drop-worker-dbs` and confirm all pass.",
            },
          ],
        },
        failedCmdsCount: 0,
        skippedCmds: [
          { command: "pnpm vitest run packages/channel-slack/test/blocks.test.ts" },
          { command: "pnpm test:pr" },
          { command: "pnpm test:drop-worker-dbs" },
        ],
      }),
    ).toBe(true);
    expect(summarizeVerificationOutput("line 1\nTest Files  3 passed (3)\n")).toBe("Test Files  3 passed (3)");
  });
});
