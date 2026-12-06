import { spawn } from "node:child_process";
import os from "node:os";
import { buildAgyInvocation } from "../adapters/agy.js";
import { buildClaudeInvocation } from "../adapters/claude.js";
import { buildCodexInvocation, detectCodexSupportsNoDaemon } from "../adapters/codex.js";
import { buildDshInvocation } from "../adapters/dsh.js";
import { buildOpenCodeInvocation } from "../adapters/opencode.js";
import type { TargetEnv } from "../credentials.js";
import { spawnHarness } from "../spawn.js";
import { scrubFlowOutput, type FlowCliBackend, type RoleSpec } from "./spec.js";

const DEFAULT_VERIFY_TIMEOUT_MS = 10 * 60 * 1000;
const VERIFY_HEAD_BYTES = 4 * 1024;
const VERIFY_TAIL_BYTES = 12 * 1024;
const MAX_CLI_LOG_BYTES = 128 * 1024;

export function supportsBoundedHeadlessEdit(backend: FlowCliBackend): boolean {
  return backend === "codex" || backend === "claude" || backend === "agy";
}

export function headlessPermissionSummary(backend: FlowCliBackend): string {
  switch (backend) {
    case "codex":
      return "codex exec -s workspace-write (writes confined to repo workspace)";
    case "claude":
      return "claude -p --permission-mode acceptEdits (edits files; cannot run shell commands)";
    case "agy":
      return "agy -p --mode accept-edits (edits files in print mode)";
    case "dsh":
      return "dsh (interactive handoff required; pass --interactive-impl)";
    case "opencode":
      return "opencode (interactive handoff required; pass --interactive-impl)";
  }
}

export interface SpawnCapturedOptions {
  binPath: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  timeoutMs?: number;
  extraSecrets?: readonly string[];
  onChunk?: (text: string) => void;
}

export interface SpawnCapturedResult {
  exitCode: number;
  timedOut: boolean;
  output: string;
  elapsedMs: number;
}

export function spawnCaptured(opts: SpawnCapturedOptions): Promise<SpawnCapturedResult> {
  const startedAt = Date.now();
  return new Promise<SpawnCapturedResult>((resolve, reject) => {
    const child = spawn(opts.binPath, [...opts.args], {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let timedOut = false;
    let killTimer: NodeJS.Timeout | undefined;
    let timeoutTimer: NodeJS.Timeout | undefined;

    const record = (buf: Buffer) => {
      const text = scrubFlowOutput(buf.toString("utf8"), opts.extraSecrets);
      opts.onChunk?.(text);
      const scrubbedBuf = Buffer.from(text, "utf8");
      if (totalBytes < MAX_CLI_LOG_BYTES * 2) {
        chunks.push(scrubbedBuf);
        totalBytes += scrubbedBuf.length;
      }
    };

    child.stdout?.on("data", record);
    child.stderr?.on("data", record);

    const onSignal = (sig: NodeJS.Signals) => {
      child.kill(sig);
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    process.on("SIGHUP", onSignal);

    if (opts.timeoutMs && opts.timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
        killTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // already dead
          }
        }, 5_000);
        killTimer.unref();
      }, opts.timeoutMs);
      timeoutTimer.unref();
    }

    const cleanup = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
      process.removeListener("SIGHUP", onSignal);
    };

    child.on("error", (err) => {
      cleanup();
      reject(err);
    });

    child.on("close", (code, signal) => {
      cleanup();
      const raw = Buffer.concat(chunks).toString("utf8");
      const output = scrubFlowOutput(raw, opts.extraSecrets);
      let exitCode = code ?? 0;
      if (timedOut) {
        exitCode = 124;
      } else if (signal) {
        exitCode = 128 + (os.constants.signals[signal] ?? 15);
      }
      resolve({
        exitCode,
        timedOut,
        output,
        elapsedMs: Date.now() - startedAt,
      });
    });
  });
}

export interface RunCliStageOptions {
  role: RoleSpec;
  binPath: string;
  aihubHome: string;
  homeDir?: string;
  repoRoot: string;
  isGitRepo: boolean;
  target: TargetEnv;
  apiKey: string;
  prompt: string;
  interactive: boolean;
  parentEnv?: NodeJS.ProcessEnv;
  supportsCodexNoDaemon?: boolean;
  timeoutMs?: number;
  onChunk?: (text: string) => void;
}

export interface RunCliStageResult {
  exitCode: number;
  timedOut: boolean;
  output: string;
  elapsedMs: number;
}

export async function runCliStage(opts: RunCliStageOptions): Promise<RunCliStageResult> {
  if (opts.role.backend === "api") {
    throw new Error("runCliStage cannot be called with backend 'api'.");
  }
  const backend: FlowCliBackend = opts.role.backend;
  if (!opts.interactive && !supportsBoundedHeadlessEdit(backend)) {
    throw new Error(
      `Backend "${backend}" does not have a verified bounded headless edit mode in v1. ` +
        `Re-run with --interactive-impl, or use --implementer codex:<model> / claude:<model> / agy:<model>.`,
    );
  }

  const parentEnv = opts.parentEnv ?? process.env;
  let args: string[];
  let env: NodeJS.ProcessEnv;
  let cleanup: () => void = () => {};

  const forwardedArgs: string[] = [];
  if (opts.interactive) {
    if (backend === "codex" || backend === "claude") {
      forwardedArgs.push(opts.prompt);
    } else if (backend === "agy") {
      forwardedArgs.push("-i", opts.prompt);
    }
  } else {
    if (backend === "codex") {
      forwardedArgs.push("exec", "-s", "workspace-write");
      if (!opts.isGitRepo) forwardedArgs.push("--skip-git-repo-check");
      forwardedArgs.push(opts.prompt);
    } else if (backend === "claude") {
      forwardedArgs.push("-p", "--permission-mode", "acceptEdits", opts.prompt);
    } else if (backend === "agy") {
      forwardedArgs.push("-p", "--mode", "accept-edits", opts.prompt);
    }
  }

  if (backend === "codex") {
    const supportsNoDaemon =
      opts.supportsCodexNoDaemon ?? detectCodexSupportsNoDaemon(opts.binPath, parentEnv);
    const inv = buildCodexInvocation({
      aihubHome: opts.aihubHome,
      target: opts.target,
      apiKey: opts.apiKey,
      model: opts.role.model,
      effort: opts.role.effort,
      supportsNoDaemon,
      parentEnv,
      forwardedArgs,
    });
    args = inv.args;
    env = inv.env;
  } else if (backend === "claude") {
    const inv = buildClaudeInvocation({
      target: opts.target,
      apiKey: opts.apiKey,
      model: opts.role.model,
      effort: opts.role.effort,
      parentEnv,
      cwd: opts.repoRoot,
      homeDir: opts.homeDir,
      forwardedArgs,
    });
    args = inv.args;
    env = inv.env;
  } else if (backend === "agy") {
    const inv = buildAgyInvocation({
      aihubHome: opts.aihubHome,
      homeDir: opts.homeDir,
      cwd: opts.repoRoot,
      target: opts.target,
      apiKey: opts.apiKey,
      model: opts.role.model,
      effort: opts.role.effort,
      parentEnv,
      forwardedArgs,
    });
    args = inv.args;
    env = inv.env;
    cleanup = inv.cleanup;
  } else if (backend === "dsh") {
    const inv = buildDshInvocation({
      aihubHome: opts.aihubHome,
      target: opts.target,
      apiKey: opts.apiKey,
      model: opts.role.model,
      effort: opts.role.effort,
      parentEnv,
      forwardedArgs,
    });
    args = inv.args;
    env = inv.env;
    cleanup = inv.cleanup;
  } else {
    const inv = buildOpenCodeInvocation({
      target: opts.target,
      apiKey: opts.apiKey,
      model: opts.role.model,
      parentEnv,
      forwardedArgs,
    });
    args = inv.args;
    env = inv.env;
  }

  const startedAt = Date.now();
  try {
    if (opts.interactive) {
      const exitCode = await spawnHarness({
        binPath: opts.binPath,
        args,
        env,
        cwd: opts.repoRoot,
      });
      return {
        exitCode,
        timedOut: false,
        output: "(interactive session completed)",
        elapsedMs: Date.now() - startedAt,
      };
    }

    return await spawnCaptured({
      binPath: opts.binPath,
      args,
      env,
      cwd: opts.repoRoot,
      timeoutMs: opts.timeoutMs ?? 20 * 60 * 1000,
      extraSecrets: [opts.apiKey],
      onChunk: opts.onChunk,
    });
  } finally {
    cleanup();
  }
}

export interface VerificationCommandResult {
  command: string;
  exitCode: number;
  timedOut: boolean;
  truncated: boolean;
  elapsedMs: number;
  output: string;
}

function truncateHeadTail(text: string, headBytes: number, tailBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  const limit = headBytes + tailBytes;
  if (buf.length <= limit) return { text, truncated: false };
  const head = buf.subarray(0, headBytes).toString("utf8");
  const tail = buf.subarray(buf.length - tailBytes).toString("utf8");
  const dropped = buf.length - limit;
  return {
    text: `${head}\n... [TRUNCATED ${dropped} bytes] ...\n${tail}`,
    truncated: true,
  };
}

export async function runVerificationCommand(
  command: string,
  opts: {
    cwd: string;
    timeoutMs?: number;
    parentEnv?: NodeJS.ProcessEnv;
    extraSecrets?: readonly string[];
  },
): Promise<VerificationCommandResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;
  const env: NodeJS.ProcessEnv = {
    ...(opts.parentEnv ?? process.env),
    CI: "true",
  };
  const res = await spawnCaptured({
    binPath: "/bin/sh",
    args: ["-c", command],
    env,
    cwd: opts.cwd,
    timeoutMs,
    extraSecrets: opts.extraSecrets,
  });
  const capped = truncateHeadTail(res.output, VERIFY_HEAD_BYTES, VERIFY_TAIL_BYTES);
  const timeoutNote = res.timedOut ? `\n[TIMED OUT after ${Math.round(timeoutMs / 1000)}s]` : "";
  return {
    command,
    exitCode: res.exitCode,
    timedOut: res.timedOut,
    truncated: capped.truncated,
    elapsedMs: res.elapsedMs,
    output: capped.text + timeoutNote,
  };
}
