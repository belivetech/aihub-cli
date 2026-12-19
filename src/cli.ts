#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildAgyInvocation, checkAgySupport } from "./adapters/agy.js";
import { buildClaudeInvocation } from "./adapters/claude.js";
import { buildCodexInvocation, detectCodexSupportsNoDaemon } from "./adapters/codex.js";
import { buildDshInvocation } from "./adapters/dsh.js";
import { buildOpenCodeInvocation } from "./adapters/opencode.js";
import { resolveBinaryOnPath, runDoctor } from "./commands/doctor.js";
import { runFlowCommand } from "./commands/flow.js";
import { runMcpCommand } from "./commands/mcp.js";
import { runModels } from "./commands/models.js";
import { runSetup } from "./commands/setup.js";
import { runUpdate } from "./commands/update.js";
import { loadUserConfig, runConfigCommand } from "./config.js";
import {
  assertSupportedPlatform,
  hasIgnoredNonAihubFallbackKey,
  KEY_SECRET_PREFIX,
  resolveAihubHome,
  resolveApiKey,
  resolveTargetEnv,
} from "./credentials.js";
import { scrubSecrets } from "./redact.js";
import { spawnHarness } from "./spawn.js";

function readCliVersion(): string {
  try {
    const pkgUrl = new URL("../package.json", import.meta.url);
    const parsed = JSON.parse(fs.readFileSync(pkgUrl, "utf8")) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export const CLI_VERSION = readCliVersion();

const INSTALL_HINTS: Record<"claude" | "codex" | "agy" | "dsh" | "opencode", string> = {
  claude: "https://code.claude.com/docs/en/quickstart",
  codex: "npm install -g @openai/codex",
  agy: "Install Google Antigravity CLI ('agy') and ensure it is on your PATH",
  dsh: "npm install -g @deepseek-ai/dsh (requires Node.js >= 24.9.0)",
  opencode: "npm install -g opencode-ai (or https://opencode.ai/docs/)",
};

const HELP_TEXT = `aihub v${CLI_VERSION} — BeLive AI Hub launcher for Claude Code, Codex CLI, DeepSeek Harness, OpenCode, and Antigravity CLI

Usage:
  aihub setup    [--open] [--clear]
  aihub doctor   [--base-url <origin>] [--smoke]
  aihub models   [<search>] [--family <author>] [--tools] [--active] [--base-url <origin>] [--json]
  aihub config   [show | init [--force] | set <key> <val> | unset <key>]
  aihub flow     ["<task>" | models | resume [--last|<id>] | presets] [--preset balanced|thorough] [--pick] [--auto] [--run-verify] [--max-usd <n>]
  aihub mcp      [--cwd <dir>] [--base-ref <ref>] [--max-usd <n>] [--max-turns <n>] [--timeout-s <n>] [--max-concurrent <n>] [--base-url <origin>]
  aihub update   [--check]
  aihub claude   [--base-url <origin>] [--model <id>] [--effort low|medium|high|max] [<claude args...>]
  aihub codex    [--base-url <origin>] [--model <id>] [--effort low|medium|high|xhigh] [<codex args...>]
  aihub dsh      [--base-url <origin>] [--model <id>] [--effort <level>] [<dsh args...>]
  aihub opencode [--base-url <origin>] [--model <id>] [<opencode args...>]
  aihub agy      [--base-url <origin>] [--model <id>] [--effort low|medium|high|xhigh] [<agy args...>]   (experimental, requires agy >= 1.5)

Credentials & environment:
  1. BELIVE_TOKENHUB_API_KEY   Primary env var (recommended for CI/scripts; avoids clashing with Tencent TokenHub's TOKENHUB_API_KEY)
  2. ~/.aihub/credentials.json Mode 0600 file saved by 'aihub setup' (skipped on custom --base-url / AIHUB_BASE_URL)
  3. TOKENHUB_API_KEY          Fallback env var when neither of the above is set
  AIHUB_BASE_URL               Optional gateway origin override (overridden by --base-url)

Notes & boundaries:
  - Zero local proxy: each CLI connects directly to BeLive AI Hub's native gateway routes.
  - Child processes inherit the resolved key in their environment; use a dedicated workspace key with a spend cap.
  - 'aihub claude' shares ~/.claude (note: MDM or server-delivered Claude managed policy is not locally inspectable).
  - 'aihub codex' uses an isolated static CODEX_HOME (~/.aihub/codex/<env>) and does not read ~/.codex.
  - 'aihub dsh' uses an isolated DSH_HOME (~/.aihub/dsh/<env>) with cordis.patch.yml and unsets DEEPSEEK_API_KEY so web-search plugins never leak keys.
  - 'aihub opencode' injects runtime OPENCODE_CONFIG_CONTENT without modifying opencode.json or ~/.config/opencode.
  - 'aihub agy' (experimental, requires agy >= 1.5) shares ~/.gemini/antigravity-cli using session-only 'agy --settings'. AI Hub serves Gemini Helium, Gemini 4 Argon, Hydrogen, Neon, 3.8/3.7/3.5 Flash, and 3.1 Pro (check 'aihub models gemini' for the live list).
`;

export interface RunCliDeps {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  managedDirOverride?: string;
  isTTY?: boolean;
  stdin?: NodeJS.ReadableStream;
  writeStdout?: (s: string) => void;
  writeStderr?: (s: string) => void;
}

interface ParsedCommandLine {
  command:
    | "help"
    | "version"
    | "setup"
    | "doctor"
    | "models"
    | "config"
    | "flow"
    | "mcp"
    | "update"
    | "claude"
    | "codex"
    | "agy"
    | "dsh"
    | "opencode";
  env?: string;
  baseUrl?: string;
  model?: string;
  effort?: string;
  query?: string;
  family?: string;
  toolsOnly: boolean;
  activeOnly: boolean;
  json: boolean;
  openBrowser: boolean;
  clear: boolean;
  smoke: boolean;
  checkOnly: boolean;
  forwardedArgs: string[];
}

function takeFlagValue(argv: readonly string[], idx: number, flag: string): [string, number] {
  const cur = argv[idx]!;
  if (cur.startsWith(`${flag}=`)) {
    return [cur.slice(flag.length + 1), idx];
  }
  const next = argv[idx + 1];
  if (next === undefined) {
    throw new Error(`Flag ${flag} requires a value.`);
  }
  return [next, idx + 1];
}

function parseCommandLine(argv: readonly string[]): ParsedCommandLine {
  let env: string | undefined;
  let baseUrl: string | undefined;
  let model: string | undefined;
  let effort: string | undefined;
  let query: string | undefined;
  let family: string | undefined;
  let toolsOnly = false;
  let activeOnly = false;
  let json = false;
  let openBrowser = false;
  let clear = false;
  let smoke = false;
  let checkOnly = false;
  let command: ParsedCommandLine["command"] | undefined;
  const forwardedArgs: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;

    if (!command) {
      if (arg === "--help" || arg === "-h" || arg === "help") {
        return { command: "help", toolsOnly, activeOnly, json, openBrowser, clear, smoke, checkOnly, forwardedArgs: [] };
      }
      if (arg === "--version" || arg === "-v" || arg === "version") {
        return { command: "version", toolsOnly, activeOnly, json, openBrowser, clear, smoke, checkOnly, forwardedArgs: [] };
      }
      if (arg === "--env" || arg.startsWith("--env=")) {
        [env, i] = takeFlagValue(argv, i, "--env");
        continue;
      }
      if (arg === "--base-url" || arg.startsWith("--base-url=")) {
        [baseUrl, i] = takeFlagValue(argv, i, "--base-url");
        continue;
      }
      if (
        arg === "setup" ||
        arg === "doctor" ||
        arg === "models" ||
        arg === "config" ||
        arg === "flow" ||
        arg === "mcp" ||
        arg === "update" ||
        arg === "claude" ||
        arg === "codex" ||
        arg === "agy" ||
        arg === "dsh" ||
        arg === "opencode"
      ) {
        command = arg;
        continue;
      }
      throw new Error(`Unknown command or flag "${arg}". Run 'aihub --help' for usage.`);
    }

    if (arg === "--") {
      forwardedArgs.push(...argv.slice(i + 1));
      break;
    }

    if (command === "setup") {
      if (arg === "--env" || arg.startsWith("--env=")) {
        [env, i] = takeFlagValue(argv, i, "--env");
        continue;
      }
      if (arg === "--base-url" || arg.startsWith("--base-url=")) {
        [baseUrl, i] = takeFlagValue(argv, i, "--base-url");
        continue;
      }
      if (arg === "--open") {
        openBrowser = true;
        continue;
      }
      if (arg === "--clear") {
        clear = true;
        continue;
      }
      if (arg === "--help" || arg === "-h") {
        return { command: "help", toolsOnly, activeOnly, json, openBrowser, clear, smoke, checkOnly, forwardedArgs: [] };
      }
      throw new Error(`Unknown flag "${arg}" for 'aihub setup'.`);
    }

    if (command === "doctor") {
      if (arg === "--env" || arg.startsWith("--env=")) {
        [env, i] = takeFlagValue(argv, i, "--env");
        continue;
      }
      if (arg === "--base-url" || arg.startsWith("--base-url=")) {
        [baseUrl, i] = takeFlagValue(argv, i, "--base-url");
        continue;
      }
      if (arg === "--smoke") {
        smoke = true;
        continue;
      }
      if (arg === "--help" || arg === "-h") {
        return { command: "help", toolsOnly, activeOnly, json, openBrowser, clear, smoke, checkOnly, forwardedArgs: [] };
      }
      throw new Error(`Unknown flag "${arg}" for 'aihub doctor'.`);
    }

    if (command === "models") {
      if (arg === "--env" || arg.startsWith("--env=")) {
        [env, i] = takeFlagValue(argv, i, "--env");
        continue;
      }
      if (arg === "--base-url" || arg.startsWith("--base-url=")) {
        [baseUrl, i] = takeFlagValue(argv, i, "--base-url");
        continue;
      }
      if (arg === "--family" || arg.startsWith("--family=")) {
        [family, i] = takeFlagValue(argv, i, "--family");
        continue;
      }
      if (arg === "--tools") {
        toolsOnly = true;
        continue;
      }
      if (arg === "--active") {
        activeOnly = true;
        continue;
      }
      if (arg === "--json") {
        json = true;
        continue;
      }
      if (arg === "--help" || arg === "-h") {
        return { command: "help", toolsOnly, activeOnly, json, openBrowser, clear, smoke, checkOnly, forwardedArgs: [] };
      }
      if (arg.startsWith("-")) {
        throw new Error(`Unknown flag "${arg}" for 'aihub models'.`);
      }
      if (query !== undefined) {
        throw new Error(`Unexpected extra argument "${arg}" for 'aihub models'.`);
      }
      query = arg;
      continue;
    }

    if (command === "config") {
      if (arg === "--help" || arg === "-h") {
        return { command: "help", toolsOnly, activeOnly, json, openBrowser, clear, smoke, checkOnly, forwardedArgs: [] };
      }
      forwardedArgs.push(...argv.slice(i));
      break;
    }

    if (command === "flow" || command === "mcp") {
      forwardedArgs.push(...argv.slice(i));
      break;
    }

    if (command === "update") {
      if (arg === "--check") {
        checkOnly = true;
        continue;
      }
      if (arg === "--help" || arg === "-h") {
        return { command: "help", toolsOnly, activeOnly, json, openBrowser, clear, smoke, checkOnly, forwardedArgs: [] };
      }
      throw new Error(`Unknown flag "${arg}" for 'aihub update'.`);
    }

    // Launcher commands (claude, codex, dsh, opencode, agy): consume wrapper flags only before forwarded args start
    if (arg === "--help" || arg === "-h") {
      return { command: "help", toolsOnly, activeOnly, json, openBrowser, clear, smoke, checkOnly, forwardedArgs: [] };
    }
    if (arg === "--env" || arg.startsWith("--env=")) {
      [env, i] = takeFlagValue(argv, i, "--env");
      continue;
    }
    if (arg === "--base-url" || arg.startsWith("--base-url=")) {
      [baseUrl, i] = takeFlagValue(argv, i, "--base-url");
      continue;
    }
    if (arg === "--model" || arg.startsWith("--model=")) {
      [model, i] = takeFlagValue(argv, i, "--model");
      continue;
    }
    if (
      (command === "claude" || command === "codex" || command === "dsh" || command === "agy") &&
      (arg === "--effort" || arg.startsWith("--effort="))
    ) {
      [effort, i] = takeFlagValue(argv, i, "--effort");
      continue;
    }

    // First non-wrapper arg begins verbatim forwarding for the rest of argv
    forwardedArgs.push(...argv.slice(i));
    break;
  }

  return {
    command: command ?? "help",
    env,
    baseUrl,
    model,
    effort,
    query,
    family,
    toolsOnly,
    activeOnly,
    json,
    openBrowser,
    clear,
    smoke,
    checkOnly,
    forwardedArgs,
  };
}

function isQuietNonInteractiveArgs(args: readonly string[]): boolean {
  return args.some(
    (a) => a === "-p" || a === "--print" || a === "--prompt" || a === "exec" || a === "--quiet",
  );
}

export async function runCli(argv: readonly string[], deps: RunCliDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const cwd = deps.cwd ?? process.cwd();
  const homeDir = deps.homeDir ?? os.homedir();
  const platform = deps.platform ?? process.platform;
  const writeStdout = deps.writeStdout ?? ((s: string) => process.stdout.write(s));
  const writeStderr = deps.writeStderr ?? ((s: string) => process.stderr.write(s));
  const isTTY = deps.isTTY ?? Boolean(process.stderr.isTTY);

  const knownSecrets = [
    env.BELIVE_TOKENHUB_API_KEY ?? "",
    env.TOKENHUB_API_KEY ?? "",
  ].filter(Boolean);

  try {
    const parsed = parseCommandLine(argv);
    if (parsed.command === "help") {
      writeStdout(HELP_TEXT);
      return 0;
    }
    if (parsed.command === "version") {
      writeStdout(`${CLI_VERSION}\n`);
      return 0;
    }

    if (parsed.command === "update") {
      return await runUpdate({
        currentVersion: CLI_VERSION,
        checkOnly: parsed.checkOnly,
        env,
        writeOut: writeStdout,
        writeErr: writeStderr,
      });
    }

    assertSupportedPlatform(platform);
    const aihubHome = resolveAihubHome(env, homeDir);
    const target = resolveTargetEnv({ env: parsed.env, baseUrl: parsed.baseUrl }, env);

    if (parsed.command === "setup") {
      return await runSetup({
        aihubHome,
        target,
        openBrowser: parsed.openBrowser,
        clear: parsed.clear,
        stdin: deps.stdin,
        isTTY: deps.isTTY,
        platform,
        writeOut: writeStdout,
      });
    }

    if (parsed.command === "doctor") {
      return await runDoctor({
        aihubHome,
        homeDir,
        cwd,
        platform,
        managedDirOverride: deps.managedDirOverride,
        target,
        env,
        smoke: parsed.smoke,
        writeOut: writeStdout,
      });
    }

    if (parsed.command === "models") {
      return await runModels({
        target,
        query: parsed.query,
        family: parsed.family,
        toolsOnly: parsed.toolsOnly,
        activeOnly: parsed.activeOnly,
        json: parsed.json,
        writeOut: writeStdout,
      });
    }

    if (parsed.command === "config") {
      return runConfigCommand({
        aihubHome,
        args: parsed.forwardedArgs,
        writeOut: writeStdout,
      });
    }

    if (parsed.command === "flow") {
      return await runFlowCommand(parsed.forwardedArgs, {
        aihubHome,
        homeDir,
        cwd,
        parentEnv: env,
        targetOverride: parsed.baseUrl || parsed.env ? target : undefined,
        isTTY,
        stdin: deps.stdin,
        writeOut: writeStdout,
        writeErr: writeStderr,
      });
    }

    if (parsed.command === "mcp") {
      return await runMcpCommand(parsed.forwardedArgs, {
        aihubHome,
        env,
        cwd,
        homeDir,
        cliVersion: CLI_VERSION,
        targetOverride: parsed.baseUrl || parsed.env ? target : undefined,
        writeStdout,
        writeStderr,
      });
    }

    // Launcher command: claude, codex, dsh, opencode, or agy
    const userConfig = loadUserConfig(aihubHome);
    const savedDefaults = userConfig.defaults[parsed.command];
    const effectiveModel = parsed.model ?? savedDefaults?.model;
    const effectiveEffort = parsed.effort ?? savedDefaults?.effort;
    const resolvedCred = resolveApiKey(aihubHome, target, env);
    if (!resolvedCred) {
      const ignoredNote = hasIgnoredNonAihubFallbackKey(env)
        ? ` (ignored TOKENHUB_API_KEY because it does not start with '${KEY_SECRET_PREFIX}')`
        : "";
      if (target.isCustomBaseUrl) {
        throw new Error(
          `Custom --base-url (${target.apiOrigin}) requires BELIVE_TOKENHUB_API_KEY in the environment${ignoredNote} (stored credentials are not sent to custom origins).`,
        );
      }
      throw new Error(
        `No BeLive AI Hub API key configured for '${target.envName}'${ignoredNote}. Run 'aihub setup${target.envName === "staging" ? " --env staging" : ""}' or export BELIVE_TOKENHUB_API_KEY.`,
      );
    }
    knownSecrets.push(resolvedCred.key);

    const binPath = resolveBinaryOnPath(parsed.command, env.PATH);
    if (!binPath) {
      throw new Error(
        `'${parsed.command}' binary not found on PATH. Install hint: ${INSTALL_HINTS[parsed.command]}`,
      );
    }

    if (
      (target.envName === "staging" || target.isCustomBaseUrl) &&
      isTTY &&
      !isQuietNonInteractiveArgs(parsed.forwardedArgs)
    ) {
      const label = target.isCustomBaseUrl ? "custom" : target.envName;
      writeStderr(`[aihub] env=${label} (${target.apiOrigin})\n`);
    }

    if (parsed.command === "claude") {
      const inv = buildClaudeInvocation({
        target,
        apiKey: resolvedCred.key,
        model: effectiveModel,
        effort: effectiveEffort,
        parentEnv: env,
        cwd,
        homeDir,
        platform,
        managedDirOverride: deps.managedDirOverride,
        forwardedArgs: parsed.forwardedArgs,
      });
      return await spawnHarness({ binPath, args: inv.args, env: inv.env, cwd });
    }

    if (parsed.command === "codex") {
      const supportsNoDaemon = detectCodexSupportsNoDaemon(binPath, env);
      const inv = buildCodexInvocation({
        aihubHome,
        target,
        apiKey: resolvedCred.key,
        model: effectiveModel,
        effort: effectiveEffort,
        supportsNoDaemon,
        parentEnv: env,
        forwardedArgs: parsed.forwardedArgs,
      });
      return await spawnHarness({ binPath, args: inv.args, env: inv.env, cwd });
    }

    if (parsed.command === "opencode") {
      const inv = buildOpenCodeInvocation({
        target,
        apiKey: resolvedCred.key,
        model: effectiveModel,
        parentEnv: env,
        forwardedArgs: parsed.forwardedArgs,
      });
      return await spawnHarness({ binPath, args: inv.args, env: inv.env, cwd });
    }

    if (parsed.command === "dsh") {
      const inv = buildDshInvocation({
        aihubHome,
        target,
        apiKey: resolvedCred.key,
        model: effectiveModel,
        effort: effectiveEffort,
        parentEnv: env,
        forwardedArgs: parsed.forwardedArgs,
      });
      const onProcessExit = () => {
        try {
          inv.cleanup();
        } catch (err) {
          const raw = err instanceof Error ? err.message : String(err);
          writeStderr(`aihub: ${scrubSecrets(raw, knownSecrets)}\n`);
          process.exitCode = process.exitCode || 1;
        }
      };
      process.once("exit", onProcessExit);
      let childCode = 0;
      let spawnErr: unknown = null;
      try {
        childCode = await spawnHarness({ binPath, args: inv.args, env: inv.env, cwd });
      } catch (err) {
        spawnErr = err;
      } finally {
        process.removeListener("exit", onProcessExit);
      }
      try {
        inv.cleanup();
      } catch (cleanupErr) {
        const raw = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
        writeStderr(`aihub: ${scrubSecrets(raw, knownSecrets)}\n`);
        if (!spawnErr && childCode === 0) {
          return 1;
        }
      }
      if (spawnErr) throw spawnErr;
      return childCode;
    }

    const agySupport = checkAgySupport(binPath, env);
    if (!agySupport.supported) {
      throw new Error(agySupport.reason);
    }
    const inv = buildAgyInvocation({
      aihubHome,
      homeDir,
      cwd,
      target,
      apiKey: resolvedCred.key,
      model: effectiveModel,
      effort: effectiveEffort,
      installedVersion: agySupport.version,
      parentEnv: env,
      forwardedArgs: parsed.forwardedArgs,
    });
    const onProcessExit = () => {
      try {
        inv.cleanup();
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err);
        writeStderr(`aihub: ${scrubSecrets(raw, knownSecrets)}\n`);
        process.exitCode = process.exitCode || 1;
      }
    };
    process.once("exit", onProcessExit);
    let childCode = 0;
    let spawnErr: unknown = null;
    try {
      childCode = await spawnHarness({ binPath, args: inv.args, env: inv.env, cwd });
    } catch (err) {
      spawnErr = err;
    } finally {
      process.removeListener("exit", onProcessExit);
    }
    try {
      inv.cleanup();
    } catch (cleanupErr) {
      const raw = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
      writeStderr(`aihub: ${scrubSecrets(raw, knownSecrets)}\n`);
      if (!spawnErr && childCode === 0) {
        return 1;
      }
    }
    if (spawnErr) throw spawnErr;
    return childCode;
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    writeStderr(`aihub: ${scrubSecrets(raw, knownSecrets)}\n`);
    return 1;
  }
}

function isExecutedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
  }
}

function handleBrokenPipe(err: NodeJS.ErrnoException): void {
  if (err.code === "EPIPE") {
    process.exit(0);
  }
  throw err;
}

if (isExecutedDirectly()) {
  process.stdout.on("error", handleBrokenPipe);
  process.stderr.on("error", handleBrokenPipe);
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      const raw = err instanceof Error ? err.message : String(err);
      process.stderr.write(`aihub: ${scrubSecrets(raw)}\n`);
      process.exitCode = 1;
    },
  );
}
