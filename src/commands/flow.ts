import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { checkAgySupport, type AgySupportCheck } from "../adapters/agy.js";
import { loadUserConfig, type ConfigHarnessName, type FlowDefaults, type HarnessDefaults } from "../config.js";
import {
  resolveApiKey,
  resolveTargetEnv,
  type TargetEnv,
} from "../credentials.js";
import { resolveBinaryOnPath } from "./doctor.js";
import { fetchCatalogueModels, type CatalogueModelInfo } from "../flow/api-runner.js";
import {
  headlessPermissionSummary,
  inspectAgyWorkspaceStartupSources,
  inspectCodexSystemAndManagedConfig,
  supportsBoundedHeadlessEdit,
  type InspectCodexSystemConfigOptions,
} from "../flow/cli-runner.js";
import { runFlowEngine } from "../flow/engine.js";
import { runFlowModelPicker } from "../flow/picker.js";
import {
  BUILTIN_PRESETS,
  formatReadOnlyMcpSummary,
  formatRoleSpec,
  getPreset,
  mergeRoMcpFlags,
  parseRoleSpec,
  readOnlyPermissionSummary,
  resolveAutoImplementer,
  supportsReadOnlyCliStage,
  type AutoRoleSpec,
  type FlowCliBackend,
  type FlowPreset,
  type ReadOnlyMcpAllowlist,
  type RoleSpec,
} from "../flow/spec.js";
import {
  captureGitBaseline,
  createFlowRun,
  pruneOldRuns,
  resolveGitToplevel,
  resolveRunForResume,
  writeRunState,
  type FlowRunRoles,
  type FlowState,
} from "../flow/store.js";

const FLOW_HELP_TEXT = `aihub flow — Multi-model Plan -> Review -> Implement -> Verify workflow over BeLive AI Hub

Usage:
  aihub flow "<task>" [options]
  aihub flow --task-file <path> [options]
  aihub flow models            Interactive picker for planner / reviewer / implementer / verifier defaults
  aihub flow resume [<run-id> | --last] [options]
  aihub flow presets

Options:
  --preset <name>              balanced (default, medium effort) | thorough (high effort)
  --planner <spec>             Override planner (api|codex|claude|agy:<model>[@<effort>])
  --reviewer <spec>            Override plan reviewer (api|codex|claude|agy:<model>[@<effort>])
  --implementer <spec>         Override implementer (codex|claude|agy|dsh|opencode:<model>[@<effort>] or auto[@<effort>])
  --verifier <spec>            Override verifier (api|codex|claude|agy:<model>[@<effort>])
  --ro-mcp <server:tools>      Allowlist explicit read-only MCP tools for CLI planner/reviewer/verifier (repeatable; MCP is disabled by default)
  --verify-cmd <cmd>           Explicit user-supplied verification command (repeatable; authoritative over plan ## Verification Commands)
  --pick                       Interactively pick models for this run (with option to save as default)
  --auto                       Run without interactive plan gate (runs --verify-cmd if given; never runs plan shell commands unless --run-verify is set on an api: planner)
  --run-verify                 Opt in to executing plan ## Verification Commands in --auto mode (api: planners only; CLI planners require --verify-cmd)
  --interactive-impl           Launch Implementer CLI interactively (TTY) with approved plan.md
  --allow-dirty                Allow starting in a dirty git repo when using --auto
  --max-plan-rounds <n>        Max plan <-> review rounds (default: 3)
  --max-verify-rounds <n>      Max implement <-> verify rounds (default: 2)
  --max-usd <amount>           Estimated spend cap in USD across api: stages only (default: 2.00; 0 disables)
  --readonly-timeout-s <sec>   Shared timeout per read-only CLI stage + repair in seconds (default: 600)
  --impl-timeout-s <sec>       Timeout per headless implementer stage in seconds (default: 1200)
  --verify-timeout-s <sec>     Per verification command timeout in seconds (default: 600)
  --base-url <origin>          Custom AI Hub gateway origin
  --dry-run                    Run preflight checks (key presence, models/tools, CLIs, startup guards, git) without API calls

How models and read-only CLI roles work:
  Precedence per role: CLI flag > saved flow.<role> > --preset / saved flow.preset > balanced
  Read-only CLI roles (codex / claude / agy on planner, reviewer, verifier) run via aihub's adapters
  against your AI Hub key, disable MCP by default (opt in with --ro-mcp or flow.readOnlyMcp), and verify
  no workspace files or Git state changed before continuing.
  auto implementer picks the first installed CLI on PATH (codex -> claude -> opencode -> dsh -> agy),
  inherits saved defaults.<cli> from ~/.aihub/config.jsonc (default effort: medium; thorough forces high).

Examples:
  aihub flow presets
  aihub flow models
  aihub flow "Add rate limiting to POST /v1/export"
  aihub flow "Implement TOK-456" --planner codex:openai/gpt-6.3-astra@medium --ro-mcp atlassian:getJiraIssue --verify-cmd "npm test" --auto
  aihub flow "Refactor auth middleware" --preset thorough --max-usd 5
  aihub flow "Fix pagination" --pick
  aihub config set flow.verifier api:google/gemini-4-hydrogen@medium
  aihub flow resume --last
`;

export type RoleSource = "flag" | "config" | "preset";

export interface ResolvedFlowRoles {
  presetName: string;
  roles: FlowRunRoles;
  sources: {
    planner: RoleSource;
    reviewer: RoleSource;
    implementer: RoleSource;
    verifier: RoleSource;
  };
}

export function resolveFlowRolesWithSources(opts: {
  cliPreset?: string;
  cliPlanner?: string;
  cliReviewer?: string;
  cliImplementer?: string;
  cliVerifier?: string;
  savedFlow?: FlowDefaults;
  savedDefaults?: Partial<Record<ConfigHarnessName, HarnessDefaults>>;
  findBinary: (bin: FlowCliBackend) => string | null;
}): ResolvedFlowRoles {
  const saved = opts.savedFlow;

  let preset: FlowPreset;
  if (opts.cliPreset) {
    preset = getPreset(opts.cliPreset);
  } else if (saved?.preset) {
    try {
      preset = getPreset(saved.preset);
    } catch (err) {
      throw new Error(
        `Invalid saved config "flow.preset" ("${saved.preset}"): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  } else {
    preset = getPreset("balanced");
  }

  const resolveReadOnlyField = (
    field: "planner" | "reviewer" | "verifier",
    cliRaw: string | undefined,
    savedRaw: string | undefined,
    presetRole: RoleSpec,
  ): { role: RoleSpec; source: RoleSource } => {
    if (cliRaw) {
      const spec = parseRoleSpec(cliRaw);
      if (spec.backend === "auto") {
        throw new Error(`Role spec "${cliRaw}" is only valid for --implementer.`);
      }
      if (spec.backend !== "api" && !supportsReadOnlyCliStage(spec.backend)) {
        throw new Error(
          `Unsupported backend "${spec.backend}" for --${field} ("${cliRaw}"). Supported backends: api, codex, claude, agy.`,
        );
      }
      return { role: spec, source: "flag" };
    }
    if (!opts.cliPreset && savedRaw) {
      let spec: AutoRoleSpec;
      try {
        spec = parseRoleSpec(savedRaw);
      } catch (err) {
        throw new Error(
          `Invalid saved config "flow.${field}" ("${savedRaw}"): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (spec.backend === "auto") {
        throw new Error(
          `Invalid saved config "flow.${field}" ("${savedRaw}"): "auto" is only valid for flow.implementer.`,
        );
      }
      if (spec.backend !== "api" && !supportsReadOnlyCliStage(spec.backend)) {
        throw new Error(
          `Invalid saved config "flow.${field}" ("${savedRaw}"): expected api, codex, claude, or agy.`,
        );
      }
      return { role: spec, source: "config" };
    }
    return { role: presetRole, source: "preset" };
  };

  const resolveImplField = (): { role: RoleSpec; source: RoleSource } => {
    if (opts.cliImplementer) {
      const spec = parseRoleSpec(opts.cliImplementer);
      if (spec.backend === "api") {
        throw new Error("Implementer requires a coding CLI backend or 'auto', not 'api'.");
      }
      return {
        role: resolveAutoImplementer(spec, opts.findBinary, opts.savedDefaults),
        source: "flag",
      };
    }
    if (!opts.cliPreset && saved?.implementer) {
      let spec: AutoRoleSpec;
      try {
        spec = parseRoleSpec(saved.implementer);
      } catch (err) {
        throw new Error(
          `Invalid saved config "flow.implementer" ("${saved.implementer}"): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (spec.backend === "api") {
        throw new Error(
          `Invalid saved config "flow.implementer" ("${saved.implementer}"): requires a CLI backend or 'auto', not 'api'.`,
        );
      }
      return {
        role: resolveAutoImplementer(spec, opts.findBinary, opts.savedDefaults),
        source: "config",
      };
    }
    return {
      role: resolveAutoImplementer(preset.implementer, opts.findBinary, opts.savedDefaults),
      source: "preset",
    };
  };

  const p = resolveReadOnlyField("planner", opts.cliPlanner, saved?.planner, preset.planner);
  const r = resolveReadOnlyField("reviewer", opts.cliReviewer, saved?.reviewer, preset.reviewer);
  const i = resolveImplField();
  const v = resolveReadOnlyField("verifier", opts.cliVerifier, saved?.verifier, preset.verifier);

  return {
    presetName: preset.name,
    roles: {
      planner: p.role,
      reviewer: r.role,
      implementer: i.role,
      verifier: v.role,
    },
    sources: {
      planner: p.source,
      reviewer: r.source,
      implementer: i.source,
      verifier: v.source,
    },
  };
}

export interface ParsedFlowArgs {
  mode: "help" | "presets" | "models" | "new" | "resume";
  task?: string;
  taskFile?: string;
  resumeTarget?: string;
  preset?: string;
  planner?: string;
  reviewer?: string;
  implementer?: string;
  verifier?: string;
  verifyCmds: string[];
  roMcpFlags: string[];
  pick: boolean;
  auto: boolean;
  runVerify: boolean;
  interactiveImpl: boolean;
  allowDirty: boolean;
  dryRun: boolean;
  maxPlanRounds: number;
  maxVerifyRounds: number;
  maxUsd?: number;
  verifyTimeoutSec: number;
  verifyTimeoutExplicit: boolean;
  readonlyTimeoutSec: number;
  readonlyTimeoutExplicit: boolean;
  implTimeoutSec: number;
  implTimeoutExplicit: boolean;
  env?: string;
  baseUrl?: string;
}

function takeVal(args: readonly string[], idx: number, flag: string): [string, number] {
  const cur = args[idx]!;
  if (cur.startsWith(`${flag}=`)) return [cur.slice(flag.length + 1), idx];
  const next = args[idx + 1];
  if (next === undefined) throw new Error(`Flag ${flag} requires a value.`);
  return [next, idx + 1];
}

function parsePositiveInt(raw: string, flag: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 20) {
    throw new Error(`Invalid value "${raw}" for ${flag}: expected an integer from 1 to 20.`);
  }
  return n;
}

function parseNonNegNumber(raw: string, flag: string): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`Invalid value "${raw}" for ${flag}: expected a non-negative number.`);
  }
  return n;
}

export function parseFlowArgs(args: readonly string[]): ParsedFlowArgs {
  const baseDefaults = {
    verifyCmds: [] as string[],
    roMcpFlags: [] as string[],
    pick: false,
    auto: false,
    runVerify: false,
    interactiveImpl: false,
    allowDirty: false,
    dryRun: false,
    maxPlanRounds: 3,
    maxVerifyRounds: 2,
    verifyTimeoutSec: 600,
    verifyTimeoutExplicit: false,
    readonlyTimeoutSec: 600,
    readonlyTimeoutExplicit: false,
    implTimeoutSec: 1200,
    implTimeoutExplicit: false,
  };
  if (args.length === 0) {
    return { mode: "help", ...baseDefaults };
  }

  let mode: ParsedFlowArgs["mode"] = "new";
  let startIdx = 0;
  const first = args[0]!;
  if (first === "--help" || first === "-h" || first === "help") {
    return { mode: "help", ...baseDefaults };
  }
  if (first === "presets") {
    return { mode: "presets", ...baseDefaults };
  }
  if (first === "models") {
    mode = "models";
    startIdx = 1;
  } else if (first === "resume") {
    mode = "resume";
    startIdx = 1;
  }

  let preset: string | undefined;
  let taskFile: string | undefined;
  let planner: string | undefined;
  let reviewer: string | undefined;
  let implementer: string | undefined;
  let verifier: string | undefined;
  const verifyCmds: string[] = [];
  const roMcpFlags: string[] = [];
  let pick = false;
  let auto = false;
  let runVerify = false;
  let interactiveImpl = false;
  let allowDirty = false;
  let dryRun = false;
  let maxPlanRounds = 3;
  let maxVerifyRounds = 2;
  let maxUsd: number | undefined;
  let verifyTimeoutSec = 600;
  let verifyTimeoutExplicit = false;
  let readonlyTimeoutSec = 600;
  let readonlyTimeoutExplicit = false;
  let implTimeoutSec = 1200;
  let implTimeoutExplicit = false;
  let env: string | undefined;
  let baseUrl: string | undefined;
  let resumeTarget: string | undefined;
  const positional: string[] = [];

  for (let i = startIdx; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--help" || a === "-h") {
      return { mode: "help", ...baseDefaults };
    }
    if (a === "--preset" || a.startsWith("--preset=")) {
      [preset, i] = takeVal(args, i, "--preset");
      continue;
    }
    if (a === "--task-file" || a.startsWith("--task-file=")) {
      [taskFile, i] = takeVal(args, i, "--task-file");
      if (taskFile.trim() === "-") {
        throw new Error('`--task-file -` (stdin) is not supported in this release; pass a file path instead.');
      }
      continue;
    }
    if (a === "--planner" || a.startsWith("--planner=")) {
      [planner, i] = takeVal(args, i, "--planner");
      continue;
    }
    if (a === "--reviewer" || a.startsWith("--reviewer=")) {
      [reviewer, i] = takeVal(args, i, "--reviewer");
      continue;
    }
    if (a === "--implementer" || a.startsWith("--implementer=")) {
      [implementer, i] = takeVal(args, i, "--implementer");
      continue;
    }
    if (a === "--verifier" || a.startsWith("--verifier=")) {
      [verifier, i] = takeVal(args, i, "--verifier");
      continue;
    }
    if (a === "--verify-cmd" || a.startsWith("--verify-cmd=")) {
      let cmd: string;
      [cmd, i] = takeVal(args, i, "--verify-cmd");
      if (!cmd.trim()) {
        throw new Error("Flag --verify-cmd requires a non-empty command string.");
      }
      verifyCmds.push(cmd.trim());
      continue;
    }
    if (a === "--ro-mcp" || a.startsWith("--ro-mcp=")) {
      let spec: string;
      [spec, i] = takeVal(args, i, "--ro-mcp");
      roMcpFlags.push(spec);
      continue;
    }
    if (a === "--pick") {
      pick = true;
      continue;
    }
    if (a === "--auto") {
      auto = true;
      continue;
    }
    if (a === "--run-verify") {
      runVerify = true;
      continue;
    }
    if (a === "--interactive-impl") {
      interactiveImpl = true;
      continue;
    }
    if (a === "--allow-dirty") {
      allowDirty = true;
      continue;
    }
    if (a === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (a === "--last" && mode === "resume") {
      resumeTarget = "--last";
      continue;
    }
    if (a === "--max-plan-rounds" || a.startsWith("--max-plan-rounds=")) {
      let raw: string;
      [raw, i] = takeVal(args, i, "--max-plan-rounds");
      maxPlanRounds = parsePositiveInt(raw, "--max-plan-rounds");
      continue;
    }
    if (a === "--max-verify-rounds" || a.startsWith("--max-verify-rounds=")) {
      let raw: string;
      [raw, i] = takeVal(args, i, "--max-verify-rounds");
      maxVerifyRounds = parsePositiveInt(raw, "--max-verify-rounds");
      continue;
    }
    if (a === "--max-usd" || a.startsWith("--max-usd=")) {
      let raw: string;
      [raw, i] = takeVal(args, i, "--max-usd");
      maxUsd = parseNonNegNumber(raw, "--max-usd");
      continue;
    }
    if (a === "--verify-timeout-s" || a.startsWith("--verify-timeout-s=")) {
      let raw: string;
      [raw, i] = takeVal(args, i, "--verify-timeout-s");
      verifyTimeoutSec = Math.max(10, Math.min(3600, Math.floor(parseNonNegNumber(raw, "--verify-timeout-s"))));
      verifyTimeoutExplicit = true;
      continue;
    }
    if (a === "--readonly-timeout-s" || a.startsWith("--readonly-timeout-s=")) {
      let raw: string;
      [raw, i] = takeVal(args, i, "--readonly-timeout-s");
      readonlyTimeoutSec = Math.max(10, Math.min(3600, Math.floor(parseNonNegNumber(raw, "--readonly-timeout-s"))));
      readonlyTimeoutExplicit = true;
      continue;
    }
    if (a === "--impl-timeout-s" || a.startsWith("--impl-timeout-s=")) {
      let raw: string;
      [raw, i] = takeVal(args, i, "--impl-timeout-s");
      implTimeoutSec = Math.max(10, Math.min(7200, Math.floor(parseNonNegNumber(raw, "--impl-timeout-s"))));
      implTimeoutExplicit = true;
      continue;
    }
    if (a === "--env" || a.startsWith("--env=")) {
      [env, i] = takeVal(args, i, "--env");
      continue;
    }
    if (a === "--base-url" || a.startsWith("--base-url=")) {
      [baseUrl, i] = takeVal(args, i, "--base-url");
      continue;
    }
    if (a.startsWith("-")) {
      throw new Error(`Unknown flag "${a}" for 'aihub flow'. Run 'aihub flow --help' for usage.`);
    }
    positional.push(a);
  }

  if (mode === "models") {
    if (positional.length > 0) {
      throw new Error(`Unexpected argument "${positional[0]}" for 'aihub flow models'.`);
    }
    return {
      mode,
      preset,
      verifyCmds,
      roMcpFlags,
      pick: true,
      auto,
      runVerify,
      interactiveImpl,
      allowDirty,
      dryRun,
      maxPlanRounds,
      maxVerifyRounds,
      maxUsd,
      verifyTimeoutSec,
      verifyTimeoutExplicit,
      readonlyTimeoutSec,
      readonlyTimeoutExplicit,
      implTimeoutSec,
      implTimeoutExplicit,
      env,
      baseUrl,
    };
  }

  if (mode === "resume") {
    if (!resumeTarget) {
      resumeTarget = positional[0] ?? "--last";
    }
    return {
      mode,
      resumeTarget,
      preset,
      verifyCmds,
      roMcpFlags,
      pick: false,
      auto,
      runVerify,
      interactiveImpl,
      allowDirty,
      dryRun,
      maxPlanRounds,
      maxVerifyRounds,
      maxUsd,
      verifyTimeoutSec,
      verifyTimeoutExplicit,
      readonlyTimeoutSec,
      readonlyTimeoutExplicit,
      implTimeoutSec,
      implTimeoutExplicit,
      env,
      baseUrl,
    };
  }

  const task = positional.join(" ").trim() || undefined;
  if (!task && !taskFile) {
    throw new Error('Missing task prompt. Pass a task string (`aihub flow "..."`) or `--task-file <path>`.');
  }
  if (task && taskFile) {
    throw new Error("Pass either a positional task string or `--task-file`, not both.");
  }

  return {
    mode,
    task,
    taskFile,
    preset,
    planner,
    reviewer,
    implementer,
    verifier,
    verifyCmds,
    roMcpFlags,
    pick,
    auto,
    runVerify,
    interactiveImpl,
    allowDirty,
    dryRun,
    maxPlanRounds,
    maxVerifyRounds,
    maxUsd,
    verifyTimeoutSec,
    verifyTimeoutExplicit,
    readonlyTimeoutSec,
    readonlyTimeoutExplicit,
    implTimeoutSec,
    implTimeoutExplicit,
    env,
    baseUrl,
  };
}

export interface RunFlowCommandOptions {
  aihubHome: string;
  homeDir: string;
  cwd: string;
  parentEnv: NodeJS.ProcessEnv;
  targetOverride?: TargetEnv;
  isTTY: boolean;
  stdin?: NodeJS.ReadableStream;
  writeOut: (s: string) => void;
  writeErr: (s: string) => void;
  fetchModels?: (apiOrigin: string) => Promise<Map<string, CatalogueModelInfo>>;
  findBinary?: (bin: FlowCliBackend) => string | null;
  checkAgySupportFn?: (binPath: string, env: NodeJS.ProcessEnv) => AgySupportCheck;
  codexSystemConfigOpts?: InspectCodexSystemConfigOptions;
  askUser?: (prompt: string) => Promise<string>;
}

function validateRoleCatalogueModel(
  roleName: "planner" | "reviewer" | "verifier",
  role: RoleSpec,
  catalogue: Map<string, CatalogueModelInfo>,
): void {
  if (role.backend === "api") {
    const info = catalogue.get(role.model);
    if (!info) {
      throw new Error(
        `Preflight failed: ${roleName} model "${role.model}" was not found in the AI Hub catalogue. Run 'aihub models' to list available models.`,
      );
    }
    if (info.retiringOn) {
      throw new Error(
        `Preflight failed: ${roleName} model "${role.model}" is retiring on ${info.retiringOn}. Pick an active model.`,
      );
    }
    if (!info.supportsTools) {
      throw new Error(
        `Preflight failed: ${roleName} model "${role.model}" does not declare tool calling ("tools" in supported_parameters), which the built-in api backend requires. ` +
          "Choose a tool-capable model (for example anthropic/claude-opus-5-5, openai/gpt-6.3-astra, openai/gpt-6.2-sol, google/gemini-4-hydrogen, google/gemini-4-argon, deepseek/deepseek-v4-pro-0813, qwen/qwen3.8-max, or z-ai/glm-5.4).",
      );
    }
    return;
  }

  // For new Codex and Claude read-only roles, reject unknown or retiring canonical IDs (keep agy aliases untouched)
  if (role.backend === "codex" || role.backend === "claude") {
    const info = catalogue.get(role.model);
    if (!info) {
      throw new Error(
        `Preflight failed: ${roleName} (${role.backend}) model "${role.model}" was not found in the AI Hub catalogue. Run 'aihub models' to list valid canonical model IDs.`,
      );
    }
    if (info.retiringOn) {
      throw new Error(
        `Preflight failed: ${roleName} (${role.backend}) model "${role.model}" is retiring on ${info.retiringOn}. Pick an active model.`,
      );
    }
  }
}

function printPresets(writeOut: (s: string) => void): void {
  writeOut("Built-in 'aihub flow' presets (all api models verified tool-capable):\n\n");
  for (const preset of Object.values(BUILTIN_PRESETS)) {
    writeOut(`  ${preset.name}\n`);
    writeOut(`    ${preset.description}\n`);
    writeOut(`    planner:     ${formatRoleSpec(preset.planner)}\n`);
    writeOut(`    reviewer:    ${formatRoleSpec(preset.reviewer)}\n`);
    writeOut(`    implementer: ${formatRoleSpec(preset.implementer)}\n`);
    writeOut(`    verifier:    ${formatRoleSpec(preset.verifier)}\n\n`);
  }
  writeOut(
    "Note: planner, reviewer, and verifier accept api:<model> or read-only CLI backends (codex / claude / agy).\n" +
      "      'auto' implementer picks the first installed CLI on PATH (codex -> claude -> opencode -> dsh -> agy),\n" +
      "      inherits saved defaults.<cli> from ~/.aihub/config.jsonc (default effort: medium; thorough forces high),\n" +
      "      and runs via aihub's own adapter (e.g. aihub codex / aihub claude) against your BeLive AI Hub key.\n" +
      "Change models with 'aihub flow models', '--pick', '--planner/--reviewer/--implementer/--verifier',\n" +
      "or 'aihub config set flow.<preset|planner|reviewer|implementer|verifier> <spec>'.\n",
  );
}

export function createManagedPrompt(
  stdinStream: NodeJS.ReadableStream = process.stdin,
  stdoutStream: NodeJS.WritableStream = process.stdout,
): (prompt: string) => Promise<string> {
  return async (prompt: string) => {
    const rl = readline.createInterface({ input: stdinStream, output: stdoutStream });
    try {
      return await rl.question(prompt);
    } finally {
      rl.close();
      const tty = stdinStream as Partial<NodeJS.ReadStream>;
      if (tty.isTTY && typeof tty.setRawMode === "function") {
        try {
          tty.setRawMode(false);
        } catch {
          // Ignore terminals that reject raw-mode reset
        }
      }
      stdinStream.pause();
    }
  };
}

function formatRunSummary(runDir: string, state: FlowState): string {
  const hasCliStages =
    state.roles.planner.backend !== "api" ||
    state.roles.reviewer.backend !== "api" ||
    state.roles.verifier.backend !== "api" ||
    state.roles.implementer.backend !== "api";
  const capLabel = state.maxUsd > 0 ? `$${state.maxUsd.toFixed(2)}` : "none";
  const lines: string[] = [
    "",
    `Run ${state.runId} — status: ${state.status} (stage: ${state.stage}${state.pauseReason ? `, reason: ${state.pauseReason}` : ""})`,
    `Artifacts: ${runDir}`,
    `Estimated API spend: $${state.totalEstimatedUsd.toFixed(4)} (cap: ${capLabel}${hasCliStages ? ", api: stages only" : ""})`,
  ];
  if (state.costs.length > 0) {
    lines.push("Stage breakdown:");
    for (const c of state.costs) {
      const tok =
        c.backend === "api"
          ? `${c.promptTokens.toLocaleString()} in / ${c.completionTokens.toLocaleString()} out (~$${c.estimatedUsd.toFixed(4)})`
          : `(billed directly via aihub ${c.backend} CLI)`;
      lines.push(
        `  - ${c.stage} r${c.round} [${c.backend}:${c.model}] ${(c.elapsedMs / 1000).toFixed(1)}s ${tok}`,
      );
    }
  }
  return lines.join("\n") + "\n";
}

export async function runFlowCommand(
  args: readonly string[],
  opts: RunFlowCommandOptions,
): Promise<number> {
  const parsed = parseFlowArgs(args);
  if (parsed.mode === "help") {
    opts.writeOut(FLOW_HELP_TEXT);
    return 0;
  }
  if (parsed.mode === "presets") {
    printPresets(opts.writeOut);
    return 0;
  }

  const target =
    parsed.baseUrl || parsed.env
      ? resolveTargetEnv({ env: parsed.env, baseUrl: parsed.baseUrl }, opts.parentEnv)
      : (opts.targetOverride ?? resolveTargetEnv({}, opts.parentEnv));

  const findBinary =
    opts.findBinary ?? ((bin: FlowCliBackend) => resolveBinaryOnPath(bin, opts.parentEnv.PATH));
  const fetchModelsFn = opts.fetchModels ?? fetchCatalogueModels;
  const checkAgyFn = opts.checkAgySupportFn ?? checkAgySupport;

  // Interactive picker mode (`aihub flow models`)
  if (parsed.mode === "models") {
    if (parsed.auto) {
      throw new Error(
        "Cannot use --auto with 'aihub flow models'. Set defaults non-interactively via 'aihub config set flow.<role> <spec>' or pass --planner / --reviewer / --implementer / --verifier.",
      );
    }
    if (!opts.isTTY) {
      throw new Error(
        "'aihub flow models' requires an interactive terminal (TTY). Pass --planner / --reviewer / --implementer / --verifier on 'aihub flow', or run 'aihub config set flow.<role> <spec>'.",
      );
    }
    const userCfg = loadUserConfig(opts.aihubHome);
    const resolved = resolveFlowRolesWithSources({
      cliPreset: parsed.preset,
      savedFlow: userCfg.flow,
      savedDefaults: userCfg.defaults,
      findBinary,
    });
    const catalogue = await fetchModelsFn(target.apiOrigin);

    let rl: readline.Interface | undefined;
    const askUser =
      opts.askUser ??
      (async (prompt: string) => {
        if (!rl) {
          rl = readline.createInterface({ input: opts.stdin ?? process.stdin, output: process.stdout });
        }
        return rl.question(prompt);
      });
    try {
      await runFlowModelPicker({
        aihubHome: opts.aihubHome,
        currentRoles: resolved.roles,
        catalogue,
        findBinary,
        askUser,
        writeOut: opts.writeOut,
      });
      return 0;
    } finally {
      rl?.close();
    }
  }

  if (parsed.pick) {
    if (parsed.auto) {
      throw new Error(
        "Cannot combine --pick with --auto. Pass --planner / --reviewer / --implementer / --verifier explicitly instead.",
      );
    }
    if (!opts.isTTY) {
      throw new Error(
        "--pick requires an interactive terminal (TTY). Pass --planner / --reviewer / --implementer / --verifier explicitly instead.",
      );
    }
  }

  const cliRoMcp = mergeRoMcpFlags(parsed.roMcpFlags);

  const resolvedCred = resolveApiKey(opts.aihubHome, target, opts.parentEnv);
  if (!resolvedCred) {
    if (target.isCustomBaseUrl) {
      throw new Error(
        `Custom --base-url (${target.apiOrigin}) requires BELIVE_TOKENHUB_API_KEY in the environment (stored credentials are not sent to custom origins).`,
      );
    }
    throw new Error(
      `No AI Hub API key found for ${target.apiOrigin}. Run 'aihub setup' or set BELIVE_TOKENHUB_API_KEY.`,
    );
  }
  const apiKey = resolvedCred.key;

  const askUser = opts.askUser ?? createManagedPrompt(opts.stdin ?? process.stdin, process.stdout);

  try {
    let runDir: string;
    let state: FlowState;
    let roleSources: ResolvedFlowRoles["sources"] = {
      planner: "preset",
      reviewer: "preset",
      implementer: "preset",
      verifier: "preset",
    };
    let catalogue: Map<string, CatalogueModelInfo> | undefined;

    // Resolve the enclosing Git top-level so subdirectory invocations check root startup sources, diffs, and run storage consistently
    const workspaceRoot = resolveGitToplevel(opts.cwd) ?? fs.realpathSync(opts.cwd);

    if (parsed.mode === "resume") {
      let loaded: { runDir: string; state: FlowState };
      try {
        loaded = resolveRunForResume(opts.aihubHome, workspaceRoot, parsed.resumeTarget ?? "--last");
      } catch (err) {
        if (workspaceRoot !== fs.realpathSync(opts.cwd)) {
          loaded = resolveRunForResume(opts.aihubHome, opts.cwd, parsed.resumeTarget ?? "--last");
        } else {
          throw err;
        }
      }
      runDir = loaded.runDir;
      state = loaded.state;
      let mutatedState = false;
      if (parsed.maxUsd !== undefined) {
        state.maxUsd = parsed.maxUsd;
        mutatedState = true;
      }
      if (parsed.verifyCmds.length > 0) {
        state.userVerifyCmds = [...parsed.verifyCmds];
        mutatedState = true;
      }
      if (cliRoMcp !== undefined) {
        state.readOnlyMcp = cliRoMcp;
        mutatedState = true;
      }
      if (parsed.readonlyTimeoutExplicit) {
        state.readonlyTimeoutSec = parsed.readonlyTimeoutSec;
        mutatedState = true;
      }
      if (parsed.implTimeoutExplicit) {
        state.implTimeoutSec = parsed.implTimeoutSec;
        mutatedState = true;
      }
      if (parsed.verifyTimeoutExplicit) {
        state.verifyTimeoutSec = parsed.verifyTimeoutSec;
        mutatedState = true;
      }
      if (mutatedState) {
        writeRunState(runDir, state);
      }
    } else {
      const userCfg = loadUserConfig(opts.aihubHome);
      if (cliRoMcp === undefined && userCfg.flow?.readOnlyMcpError) {
        throw new Error(userCfg.flow.readOnlyMcpError);
      }
      const effectiveRoMcp: ReadOnlyMcpAllowlist | undefined = cliRoMcp ?? userCfg.flow?.readOnlyMcp;

      const resolved = resolveFlowRolesWithSources({
        cliPreset: parsed.preset,
        cliPlanner: parsed.planner,
        cliReviewer: parsed.reviewer,
        cliImplementer: parsed.implementer,
        cliVerifier: parsed.verifier,
        savedFlow: userCfg.flow,
        savedDefaults: userCfg.defaults,
        findBinary,
      });
      let roles: FlowRunRoles = resolved.roles;
      roleSources = resolved.sources;

      if (parsed.pick) {
        catalogue = await fetchModelsFn(target.apiOrigin);
        const picked = await runFlowModelPicker({
          aihubHome: opts.aihubHome,
          currentRoles: roles,
          catalogue,
          findBinary,
          askUser,
          writeOut: opts.writeOut,
        });
        roles = picked.roles;
        const src: RoleSource = picked.saved ? "config" : "flag";
        roleSources = { planner: src, reviewer: src, implementer: src, verifier: src };
      }

      const taskText = parsed.taskFile
        ? fs.readFileSync(path.resolve(opts.cwd, parsed.taskFile), "utf8").trim()
        : parsed.task!.trim();
      if (!taskText) {
        throw new Error("Task description is empty.");
      }

      const baseline = captureGitBaseline(workspaceRoot);
      if (baseline.isGitRepo && baseline.dirtyTrackedFiles.length > 0) {
        if (parsed.auto && !parsed.allowDirty) {
          throw new Error(
            `Preflight failed: repository has ${baseline.dirtyTrackedFiles.length} uncommitted tracked change(s). ` +
              "Commit/stash them first or pass --allow-dirty (note: existing edits on modified files will appear in git diff during verification).",
          );
        }
        opts.writeErr(
          `Warning: repository has ${baseline.dirtyTrackedFiles.length} pre-existing modified tracked file(s); their diffs may appear during verification.\n`,
        );
      }

      const persistedReadonlyTimeoutSec = parsed.readonlyTimeoutExplicit ? parsed.readonlyTimeoutSec : 600;
      const persistedImplTimeoutSec = parsed.implTimeoutExplicit ? parsed.implTimeoutSec : 1200;
      const persistedVerifyTimeoutSec = parsed.verifyTimeoutExplicit ? parsed.verifyTimeoutSec : 600;

      if (parsed.dryRun) {
        state = {
          version: 1,
          runId: "(dry-run)",
          repoRoot: workspaceRoot,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          status: "running",
          stage: "plan",
          planRound: 1,
          verifyRound: 0,
          maxPlanRounds: parsed.maxPlanRounds,
          maxVerifyRounds: parsed.maxVerifyRounds,
          maxUsd: parsed.maxUsd ?? 2.0,
          task: taskText,
          preset: resolved.presetName,
          roles,
          baseline,
          costs: [],
          totalEstimatedUsd: 0,
          ...(parsed.verifyCmds.length > 0 ? { userVerifyCmds: [...parsed.verifyCmds] } : {}),
          ...(effectiveRoMcp && Object.keys(effectiveRoMcp).length > 0 ? { readOnlyMcp: effectiveRoMcp } : {}),
          readonlyTimeoutSec: persistedReadonlyTimeoutSec,
          implTimeoutSec: persistedImplTimeoutSec,
          verifyTimeoutSec: persistedVerifyTimeoutSec,
        };
        runDir = "(dry-run)";
      } else {
        pruneOldRuns(opts.aihubHome, workspaceRoot);
        const created = createFlowRun({
          aihubHome: opts.aihubHome,
          repoRoot: workspaceRoot,
          task: taskText,
          preset: resolved.presetName,
          roles,
          baseline,
          maxPlanRounds: parsed.maxPlanRounds,
          maxVerifyRounds: parsed.maxVerifyRounds,
          maxUsd: parsed.maxUsd ?? 2.0,
          userVerifyCmds: parsed.verifyCmds,
          readOnlyMcp: effectiveRoMcp,
          readonlyTimeoutSec: persistedReadonlyTimeoutSec,
          implTimeoutSec: persistedImplTimeoutSec,
          verifyTimeoutSec: persistedVerifyTimeoutSec,
        });
        runDir = created.runDir;
        state = created.state;
      }
    }

    const effectiveUserVerifyCmds = state.userVerifyCmds ?? [];
    const effectiveRoMcp = state.readOnlyMcp;
    const effectiveReadonlyTimeoutSec = state.readonlyTimeoutSec ?? 600;
    const effectiveImplTimeoutSec = state.implTimeoutSec ?? 1200;
    const effectiveVerifyTimeoutSec = state.verifyTimeoutSec ?? 600;

    // Preflight 1: Refuse unattended `--auto --run-verify` on CLI planner without explicit `--verify-cmd`
    if (
      parsed.auto &&
      parsed.runVerify &&
      state.roles.planner.backend !== "api" &&
      effectiveUserVerifyCmds.length === 0
    ) {
      throw new Error(
        `Preflight failed: --auto --run-verify cannot execute CLI-planner-written ## Verification Commands ` +
          `(planner is ${formatRoleSpec(state.roles.planner)}). Pass explicit --verify-cmd "<cmd>" for unattended verification, or run interactively.`,
      );
    }

    // Preflight 2: Verify every CLI binary used across all 4 roles (+ checkAgySupport when agy is used)
    const implBackend = state.roles.implementer.backend;
    if (implBackend === "api") {
      throw new Error("Implementer role cannot use 'api' backend.");
    }
    const checkedAgy = { done: false };
    const verifyCliRoleBinary = (roleName: string, role: RoleSpec): void => {
      if (role.backend === "api") return;
      const bin = findBinary(role.backend);
      if (!bin) {
        throw new Error(
          `Preflight failed: ${roleName} CLI "${role.backend}" was not found on PATH. Install it or pick another --${roleName}.`,
        );
      }
      if (role.backend === "agy" && !checkedAgy.done) {
        checkedAgy.done = true;
        const sup = checkAgyFn(bin, opts.parentEnv);
        if (!sup.supported) {
          throw new Error(`Preflight failed: ${sup.reason}`);
        }
      }
    };
    verifyCliRoleBinary("planner", state.roles.planner);
    verifyCliRoleBinary("reviewer", state.roles.reviewer);
    verifyCliRoleBinary("implementer", state.roles.implementer);
    verifyCliRoleBinary("verifier", state.roles.verifier);

    if (parsed.auto && !parsed.interactiveImpl && !supportsBoundedHeadlessEdit(implBackend)) {
      throw new Error(
        `Preflight failed: "${implBackend}" has no verified bounded headless edit mode for --auto. Pass --interactive-impl or use --implementer codex / claude / agy.`,
      );
    }

    // Preflight 3: Fail closed on workspace / system startup sources before any spend
    const usesReadOnlyAgy =
      state.roles.planner.backend === "agy" ||
      state.roles.reviewer.backend === "agy" ||
      state.roles.verifier.backend === "agy";
    if (usesReadOnlyAgy) {
      const agyStartupIssues = inspectAgyWorkspaceStartupSources(opts.cwd, state.repoRoot, opts.parentEnv);
      if (agyStartupIssues.length > 0) {
        throw new Error(
          `Preflight failed: refusing read-only Antigravity ('agy') launch because workspace startup customizations can execute on startup:\n` +
            agyStartupIssues.map((s) => `  - ${s}`).join("\n") +
            "\nDisable/remove those workspace entries or use api:/codex:/claude: for this read-only role.",
        );
      }
    }
    const usesReadOnlyCodex =
      state.roles.planner.backend === "codex" ||
      state.roles.reviewer.backend === "codex" ||
      state.roles.verifier.backend === "codex";
    if (usesReadOnlyCodex) {
      const codexSysIssues = inspectCodexSystemAndManagedConfig({
        ...opts.codexSystemConfigOpts,
        readOnlyMcp: effectiveRoMcp,
      });
      if (codexSysIssues.length > 0) {
        throw new Error(
          `Preflight failed: refusing read-only Codex launch due to system/managed Codex configuration:\n` +
            codexSysIssues.map((s) => `  - ${s}`).join("\n"),
        );
      }
    }

    // Preflight 4: Verify catalogue models for api: roles and new codex/claude read-only roles
    const needsCatalogue = (["planner", "reviewer", "verifier"] as const).some((k) => {
      const b = state.roles[k].backend;
      return b === "api" || b === "codex" || b === "claude";
    });
    if (needsCatalogue && !catalogue) {
      catalogue = await fetchModelsFn(target.apiOrigin);
    }
    const effectiveCatalogue = catalogue ?? new Map<string, CatalogueModelInfo>();
    validateRoleCatalogueModel("planner", state.roles.planner, effectiveCatalogue);
    validateRoleCatalogueModel("reviewer", state.roles.reviewer, effectiveCatalogue);
    validateRoleCatalogueModel("verifier", state.roles.verifier, effectiveCatalogue);

    const repoLabel = state.baseline.isGitRepo
      ? `${state.repoRoot} (${state.baseline.branch ?? "detached"}@${state.baseline.headSha ?? "no-commits"}, ${state.baseline.dirtyTrackedFiles.length === 0 ? "clean" : `${state.baseline.dirtyTrackedFiles.length} dirty`})`
      : `${state.repoRoot} (not a git repo)`;

    const srcTag = (s: RoleSource) => (parsed.mode === "resume" ? "(resumed)" : `(${s})`);
    const formatRoRoleLine = (label: string, role: RoleSpec, source: RoleSource): string => {
      const base = `            ${label.padEnd(11)} = ${formatRoleSpec(role)} ${srcTag(source)}`;
      if (role.backend !== "api" && supportsReadOnlyCliStage(role.backend)) {
        return `${base} · via aihub ${role.backend} (${readOnlyPermissionSummary(role.backend, effectiveRoMcp)})`;
      }
      return base;
    };

    const verifyCmdsSummary =
      effectiveUserVerifyCmds.length > 0
        ? `user-supplied (--verify-cmd x${effectiveUserVerifyCmds.length})`
        : parsed.auto
          ? parsed.runVerify
            ? "auto (--run-verify)"
            : "skipped (pass --verify-cmd or --run-verify)"
          : state.roles.planner.backend !== "api"
            ? "prompt per command (CLI planner; [a]ll disabled)"
            : "prompt per command";

    const hasReadOnlyCli =
      state.roles.planner.backend !== "api" ||
      state.roles.reviewer.backend !== "api" ||
      state.roles.verifier.backend !== "api";

    opts.writeOut(
      [
        `[preflight] gateway=${target.apiOrigin} · key=present (${resolvedCred.source}) · repo=${repoLabel}`,
        formatRoRoleLine("planner", state.roles.planner, roleSources.planner),
        formatRoRoleLine("reviewer", state.roles.reviewer, roleSources.reviewer),
        `            implementer = ${formatRoleSpec(state.roles.implementer)} ${srcTag(roleSources.implementer)} · via aihub ${implBackend} (${parsed.interactiveImpl ? "interactive TTY" : headlessPermissionSummary(implBackend)})`,
        formatRoRoleLine("verifier", state.roles.verifier, roleSources.verifier),
        `            controls    = maxUsd=$${state.maxUsd.toFixed(2)} (api stages only) · planRounds=${state.maxPlanRounds} · verifyRounds=${state.maxVerifyRounds} · verifyCmds=${verifyCmdsSummary}${hasReadOnlyCli ? ` · roMcp=${formatReadOnlyMcpSummary(effectiveRoMcp)}` : ""} · timeouts=ro:${effectiveReadonlyTimeoutSec}s/impl:${effectiveImplTimeoutSec}s/verify:${effectiveVerifyTimeoutSec}s`,
        "",
      ].join("\n"),
    );

    if (parsed.dryRun) {
      opts.writeOut(
        "Dry run passed — all models, CLI binaries, startup guards, and local key presence verified (key authentication happens on the first API call).\n",
      );
      return 0;
    }

    if (!parsed.auto && !opts.isTTY && !opts.askUser) {
      throw new Error(
        "Non-interactive terminal detected without --auto. Pass --auto to run unattended (add --verify-cmd or --run-verify if you also want verification commands executed).",
      );
    }

    const result = await runFlowEngine({
      runDir,
      state,
      aihubHome: opts.aihubHome,
      homeDir: opts.homeDir,
      target,
      apiKey,
      catalogueModels: effectiveCatalogue,
      resolveCliBinary: (backend) => {
        const found = findBinary(backend);
        if (!found) throw new Error(`CLI "${backend}" not found on PATH.`);
        return found;
      },
      auto: parsed.auto,
      interactiveImpl: parsed.interactiveImpl,
      runVerify: parsed.runVerify,
      verifyTimeoutMs: effectiveVerifyTimeoutSec * 1000,
      readonlyTimeoutMs: effectiveReadonlyTimeoutSec * 1000,
      implTimeoutMs: effectiveImplTimeoutSec * 1000,
      userVerifyCmds: effectiveUserVerifyCmds,
      readOnlyMcp: effectiveRoMcp,
      parentEnv: opts.parentEnv,
      codexSystemConfigOpts: opts.codexSystemConfigOpts,
      askUser,
      log: (line) => opts.writeOut(`${line}\n`),
      progress: (line) => opts.writeErr(`${line}\n`),
    });

    opts.writeOut(formatRunSummary(runDir, result.state));
    return result.exitCode;
  } finally {
    // Per-prompt readline interfaces are closed inside createManagedPrompt before any child CLI spawns.
  }
}
