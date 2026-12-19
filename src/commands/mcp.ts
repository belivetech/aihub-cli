import fs from "node:fs";
import type { Readable, Writable } from "node:stream";
import { loadUserConfig } from "../config.js";
import { resolveApiKey, resolveTargetEnv, type TargetEnv } from "../credentials.js";
import { AihubMcpServer } from "../mcp/server.js";
import { resolvePinnedWorkspace } from "../mcp/snapshot.js";

export interface McpCommandDeps {
  aihubHome: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
  homeDir: string;
  cliVersion: string;
  targetOverride?: TargetEnv;
  stdin?: Readable;
  stdout?: Writable;
  stderr?: Writable;
  writeStdout: (s: string) => void;
  writeStderr: (s: string) => void;
}

const MCP_HELP_TEXT = `aihub mcp — Zero-dep read-only MCP stdio server for second-model plan review & diff verification

Usage:
  aihub mcp [--cwd <dir> | --root <dir>] [--base-ref <ref>] [--max-usd <n>] [--max-turns <n>] [--timeout-s <n>] [--max-concurrent <n>] [--base-url <origin>]

Tools exposed (strictly read-only; workspace & comparison base pinned at startup):
  aihub_diff_snapshot   Non-billable local snapshot returning diff_sha256 and changed file lists
  aihub_review_plan     Review a plan with an explicit AI Hub model (e.g. openai/gpt-6.3-astra@medium)
  aihub_verify_diff     Verify the worktree diff + fresh command results with an explicit AI Hub model

Options:
  --cwd <dir>            Worktree directory to pin at startup (default: current directory)
  --root <dir>           Workspace root allowing per-call cwd/base_ref strictly inside <dir> (mutually exclusive with --cwd)
  --base-ref <ref>       Optional Git ref (e.g. origin/main); pins git merge-base <ref> HEAD
  --max-usd <n>          Estimated pre-turn spend cap in USD per call (default: 3.00)
  --max-turns <n>        Maximum API turns per call including repair (default: 12)
  --timeout-s <n>        Whole-request wall-clock deadline in seconds (default: 300)
  --max-concurrent <n>   Maximum concurrent tools/call requests (default: 1)
  --base-url <origin>    Optional BeLive AI Hub origin override (env key required)

Data disclosure:
  Selected repository files, Jira/plan excerpts, and test outputs read by or passed to aihub mcp
  are sent to BeLive AI Hub for inference after secret redaction and denylist filtering.
`;

interface ParsedMcpArgs {
  help: boolean;
  cwd?: string;
  root?: string;
  baseRef?: string;
  maxUsd: number;
  maxTurns: number;
  timeoutS: number;
  maxConcurrent: number;
  baseUrl?: string;
}

function takeFlag(args: readonly string[], idx: number, flag: string): [string, number] {
  const cur = args[idx]!;
  const eq = cur.indexOf("=");
  if (eq >= 0) return [cur.slice(eq + 1), idx];
  const next = args[idx + 1];
  if (next === undefined) throw new Error(`${flag} requires a value.`);
  return [next, idx + 1];
}

export function parseMcpArgs(args: readonly string[]): ParsedMcpArgs {
  const parsed: ParsedMcpArgs = {
    help: false,
    maxUsd: 3.0,
    maxTurns: 12,
    timeoutS: 300,
    maxConcurrent: 1,
  };

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-h" || a === "--help") {
      parsed.help = true;
      return parsed;
    }
    if (a === "--cwd" || a.startsWith("--cwd=")) {
      [parsed.cwd, i] = takeFlag(args, i, "--cwd");
      continue;
    }
    if (a === "--root" || a.startsWith("--root=")) {
      [parsed.root, i] = takeFlag(args, i, "--root");
      continue;
    }
    if (a === "--base-ref" || a.startsWith("--base-ref=")) {
      [parsed.baseRef, i] = takeFlag(args, i, "--base-ref");
      continue;
    }
    if (a === "--max-usd" || a.startsWith("--max-usd=")) {
      const [val, nextI] = takeFlag(args, i, "--max-usd");
      const n = Number(val);
      if (!Number.isFinite(n) || n <= 0) throw new Error(`Invalid --max-usd "${val}": must be a positive number.`);
      parsed.maxUsd = n;
      i = nextI;
      continue;
    }
    if (a === "--max-turns" || a.startsWith("--max-turns=")) {
      const [val, nextI] = takeFlag(args, i, "--max-turns");
      const n = Number(val);
      if (!Number.isInteger(n) || n < 1) throw new Error(`Invalid --max-turns "${val}": must be an integer >= 1.`);
      parsed.maxTurns = n;
      i = nextI;
      continue;
    }
    if (a === "--timeout-s" || a.startsWith("--timeout-s=")) {
      const [val, nextI] = takeFlag(args, i, "--timeout-s");
      const n = Number(val);
      if (!Number.isFinite(n) || n < 5) throw new Error(`Invalid --timeout-s "${val}": must be >= 5 seconds.`);
      parsed.timeoutS = n;
      i = nextI;
      continue;
    }
    if (a === "--max-concurrent" || a.startsWith("--max-concurrent=")) {
      const [val, nextI] = takeFlag(args, i, "--max-concurrent");
      const n = Number(val);
      if (!Number.isInteger(n) || n < 1) {
        throw new Error(`Invalid --max-concurrent "${val}": must be an integer >= 1.`);
      }
      parsed.maxConcurrent = n;
      i = nextI;
      continue;
    }
    if (a === "--base-url" || a.startsWith("--base-url=")) {
      [parsed.baseUrl, i] = takeFlag(args, i, "--base-url");
      continue;
    }
    throw new Error(`Unknown flag "${a}" for 'aihub mcp'. Run 'aihub mcp --help' for usage.`);
  }

  if (parsed.cwd !== undefined && parsed.root !== undefined) {
    throw new Error(
      "Cannot combine --cwd and --root: use --cwd to pin one worktree or --root to allow nested worktrees under a workspace root.",
    );
  }

  return parsed;
}

export async function runMcpCommand(
  args: readonly string[],
  deps: McpCommandDeps,
): Promise<number> {
  let parsed: ParsedMcpArgs;
  try {
    parsed = parseMcpArgs(args);
  } catch (err) {
    deps.writeStderr(`error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }

  if (parsed.help) {
    deps.writeStdout(MCP_HELP_TEXT);
    return 0;
  }

  let target: TargetEnv;
  try {
    target = parsed.baseUrl
      ? resolveTargetEnv({ baseUrl: parsed.baseUrl }, deps.env)
      : (deps.targetOverride ?? resolveTargetEnv({}, deps.env));
  } catch (err) {
    deps.writeStderr(`error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }

  const resolvedKey = resolveApiKey(deps.aihubHome, target, deps.env);
  if (!resolvedKey) {
    if (target.isCustomBaseUrl) {
      deps.writeStderr(
        "error: custom --base-url / AIHUB_BASE_URL requires BELIVE_TOKENHUB_API_KEY (or TOKENHUB_API_KEY) in the environment; ~/.aihub/credentials.json is never sent to a custom host.\n",
      );
    } else {
      deps.writeStderr(
        "error: no BeLive AI Hub API key found. Set BELIVE_TOKENHUB_API_KEY or run 'aihub setup' first.\n",
      );
    }
    return 1;
  }

  let allowedRoot: string | undefined;
  let workspace;
  try {
    if (parsed.root !== undefined) {
      const realRoot = fs.realpathSync(parsed.root);
      if (!fs.statSync(realRoot).isDirectory()) {
        throw new Error(`Invalid --root "${parsed.root}": path must be a directory.`);
      }
      allowedRoot = realRoot;
      workspace = await resolvePinnedWorkspace(realRoot, parsed.baseRef);
    } else {
      workspace = await resolvePinnedWorkspace(parsed.cwd ?? deps.cwd, parsed.baseRef);
    }
  } catch (err) {
    deps.writeStderr(`error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  const stdin = deps.stdin ?? process.stdin;
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;

  let userConfig;
  try {
    userConfig = loadUserConfig(deps.aihubHome);
  } catch (err) {
    deps.writeStderr(`error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  const server = new AihubMcpServer({
    serverVersion: deps.cliVersion,
    maxConcurrent: parsed.maxConcurrent,
    ctx: {
      workspace,
      ...(allowedRoot ? { allowedRoot, defaultBaseRef: parsed.baseRef } : {}),
      ...(userConfig.mcp ? { mcpDefaults: userConfig.mcp } : {}),
      apiOrigin: target.apiOrigin,
      apiKey: resolvedKey.key,
      maxUsd: parsed.maxUsd,
      maxTurns: parsed.maxTurns,
      timeoutMs: Math.round(parsed.timeoutS * 1000),
    },
    stdin,
    stdout,
    stderr,
  });

  await server.start();
  return 0;
}
