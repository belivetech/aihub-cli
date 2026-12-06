import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveTargetEnv } from "../src/credentials.js";
import { BudgetExceededError, type RunApiAgentOptions, type RunApiAgentResult } from "../src/flow/api-runner.js";
import type { RunCliStageOptions, VerificationCommandResult } from "../src/flow/cli-runner.js";
import { extractVerificationCommands, runFlowEngine } from "../src/flow/engine.js";
import { captureGitBaseline, createFlowRun, readRunArtifact } from "../src/flow/store.js";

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
        criteria: [{ criterion: "helper.ts exports double(n)", status: "pass", evidence: "verified" }],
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
          criteria: [{ criterion: "helper.ts exports double(n)", status: "pass", evidence: "looks ok" }],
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
});
