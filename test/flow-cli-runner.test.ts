import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  headlessPermissionSummary,
  runCliStage,
  runVerificationCommand,
  supportsBoundedHeadlessEdit,
} from "../src/flow/cli-runner.js";
import { resolveTargetEnv } from "../src/credentials.js";

const tmpDirs: string[] = [];
function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeStubBin(dir: string, name: string, scriptBody: string): string {
  const binPath = path.join(dir, name);
  fs.writeFileSync(binPath, `#!/bin/sh\n${scriptBody}\n`, { mode: 0o755 });
  return binPath;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("flow cli-runner", () => {
  it("declares bounded headless edit support only for verified CLIs", () => {
    expect(supportsBoundedHeadlessEdit("codex")).toBe(true);
    expect(supportsBoundedHeadlessEdit("claude")).toBe(true);
    expect(supportsBoundedHeadlessEdit("agy")).toBe(true);
    expect(supportsBoundedHeadlessEdit("dsh")).toBe(false);
    expect(supportsBoundedHeadlessEdit("opencode")).toBe(false);
    expect(headlessPermissionSummary("codex")).toContain("workspace-write");
    expect(headlessPermissionSummary("claude")).toContain("acceptEdits");
    expect(headlessPermissionSummary("agy")).toContain("accept-edits");
  });

  it("passes workspace-write sandbox for headless codex and scrubs captured logs", async () => {
    const tmp = mkTmp("cli-runner-");
    const aihubHome = path.join(tmp, "aihub-home");
    const repo = path.join(tmp, "repo");
    fs.mkdirSync(repo, { recursive: true });
    const argsOut = path.join(tmp, "args.txt");
    const bin = makeStubBin(
      tmp,
      "codex",
      `printf '%s\n' "$@" > "${argsOut}"\necho "ran with sk-tokenhub-live-leak123"`,
    );

    const res = await runCliStage({
      role: { backend: "codex", model: "openai/gpt-6.2-sol", effort: "low" },
      binPath: bin,
      aihubHome,
      repoRoot: repo,
      isGitRepo: true,
      target: resolveTargetEnv({}, {}),
      apiKey: "sk-tokenhub-live-leak123",
      prompt: "Implement the plan",
      interactive: false,
      supportsCodexNoDaemon: true,
    });

    expect(res.exitCode).toBe(0);
    expect(res.output).not.toContain("sk-tokenhub-live-leak123");
    expect(res.output).toContain("[REDACTED]");
    const capturedArgs = fs.readFileSync(argsOut, "utf8").trim().split("\n");
    expect(capturedArgs).toContain("exec");
    expect(capturedArgs).toContain("-s");
    expect(capturedArgs).toContain("workspace-write");
    expect(capturedArgs).toContain("Implement the plan");
  });

  it("passes --permission-mode acceptEdits for headless claude and rejects headless opencode", async () => {
    const tmp = mkTmp("cli-runner-");
    const aihubHome = path.join(tmp, "aihub-home");
    const repo = path.join(tmp, "repo");
    fs.mkdirSync(repo, { recursive: true });
    const argsOut = path.join(tmp, "claude-args.txt");
    const bin = makeStubBin(tmp, "claude", `printf '%s\n' "$@" > "${argsOut}"\necho "done"`);

    const res = await runCliStage({
      role: { backend: "claude", model: "anthropic/claude-opus-5-5", effort: "medium" },
      binPath: bin,
      aihubHome,
      homeDir: tmp,
      repoRoot: repo,
      isGitRepo: true,
      target: resolveTargetEnv({}, {}),
      apiKey: "sk-tokenhub-live-testkey",
      prompt: "Build it",
      interactive: false,
    });

    expect(res.exitCode).toBe(0);
    const capturedArgs = fs.readFileSync(argsOut, "utf8").trim().split("\n");
    expect(capturedArgs).toContain("-p");
    expect(capturedArgs).toContain("--permission-mode");
    expect(capturedArgs).toContain("acceptEdits");

    await expect(
      runCliStage({
        role: { backend: "opencode", model: "deepseek/deepseek-v4-pro" },
        binPath: bin,
        aihubHome,
        repoRoot: repo,
        isGitRepo: true,
        target: resolveTargetEnv({}, {}),
        apiKey: "sk-tokenhub-live-testkey",
        prompt: "Build it",
        interactive: false,
      }),
    ).rejects.toThrow(/--interactive-impl/i);
  });

  it("enforces verification command timeout and 16 KB output truncation cap", async () => {
    const repo = mkTmp("verify-cmd-");
    // 1. Output cap test (> 24 KB stdout)
    const big = await runVerificationCommand(
      `node -e "process.stdout.write('A'.repeat(12000) + 'MIDDLE' + 'Z'.repeat(12000))"`,
      { cwd: repo, timeoutMs: 10_000 },
    );
    expect(big.exitCode).toBe(0);
    expect(big.timedOut).toBe(false);
    expect(big.truncated).toBe(true);
    expect(big.output).toContain("TRUNCATED");
    expect(big.output.startsWith("AAAA")).toBe(true);
    expect(big.output.endsWith("ZZZZ")).toBe(true);

    // 2. Process-group kill repro: `sleep 8; echo done` killed at 400ms must close well before 8s
    const startMs = Date.now();
    const hung = await runVerificationCommand(`sleep 8; echo done`, {
      cwd: repo,
      timeoutMs: 400,
    });
    const elapsed = Date.now() - startMs;
    expect(hung.timedOut).toBe(true);
    expect(hung.exitCode).toBe(124);
    expect(hung.output).not.toContain("done");
    expect(elapsed).toBeLessThan(3_000);
  });

  it("strips BELIVE_TOKENHUB_API_KEY and TOKENHUB_API_KEY from verification command env", async () => {
    const repo = mkTmp("verify-env-");
    const res = await runVerificationCommand(
      `node -e "console.log(JSON.stringify({a:process.env.BELIVE_TOKENHUB_API_KEY||'',b:process.env.TOKENHUB_API_KEY||'',c:process.env.OTHER_VAR||''}))"`,
      {
        cwd: repo,
        timeoutMs: 5_000,
        parentEnv: {
          ...process.env,
          BELIVE_TOKENHUB_API_KEY: "sk-tokenhub-live-must-not-leak",
          TOKENHUB_API_KEY: "sk-tokenhub-live-must-not-leak-2",
          OTHER_VAR: "kept",
        },
      },
    );
    expect(res.exitCode).toBe(0);
    const parsed = JSON.parse(res.output.trim()) as { a: string; b: string; c: string };
    expect(parsed.a).toBe("");
    expect(parsed.b).toBe("");
    expect(parsed.c).toBe("kept");
  });

  it("retains head and tail of long implementer logs (> 256 KB) so end-of-run errors survive", async () => {
    const tmp = mkTmp("cli-log-cap-");
    const aihubHome = path.join(tmp, "aihub-home");
    const repo = path.join(tmp, "repo");
    fs.mkdirSync(repo, { recursive: true });
    const bin = makeStubBin(
      tmp,
      "codex",
      `node -e "process.stdout.write('START_MARKER\\n' + 'X'.repeat(320000) + '\\nFINAL_ERROR_MARKER\\n')"`,
    );

    const res = await runCliStage({
      role: { backend: "codex", model: "openai/gpt-6.2-sol", effort: "low" },
      binPath: bin,
      aihubHome,
      repoRoot: repo,
      isGitRepo: true,
      target: resolveTargetEnv({}, {}),
      apiKey: "sk-tokenhub-live-test",
      prompt: "Run",
      interactive: false,
      supportsCodexNoDaemon: true,
    });
    expect(res.exitCode).toBe(0);
    expect(res.output).toContain("START_MARKER");
    expect(res.output).toContain("FINAL_ERROR_MARKER");
    expect(res.output).toContain("TRUNCATED");
  });
});
