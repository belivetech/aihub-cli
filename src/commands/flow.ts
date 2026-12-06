import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import {
  resolveApiKey,
  resolveTargetEnv,
  type TargetEnv,
} from "../credentials.js";
import { resolveBinaryOnPath } from "./doctor.js";
import { fetchCatalogueModels, type CatalogueModelInfo } from "../flow/api-runner.js";
import {
  headlessPermissionSummary,
  supportsBoundedHeadlessEdit,
} from "../flow/cli-runner.js";
import { runFlowEngine } from "../flow/engine.js";
import {
  BUILTIN_PRESETS,
  formatRoleSpec,
  getPreset,
  parseRoleSpec,
  resolveAutoImplementer,
  type AutoRoleSpec,
  type FlowCliBackend,
  type RoleSpec,
} from "../flow/spec.js";
import {
  captureGitBaseline,
  createFlowRun,
  pruneOldRuns,
  resolveRunForResume,
  writeRunState,
  type FlowRunRoles,
  type FlowState,
} from "../flow/store.js";

const FLOW_HELP_TEXT = `aihub flow — Multi-model Plan -> Review -> Implement -> Verify workflow over BeLive AI Hub

Usage:
  aihub flow "<task>" [options]
  aihub flow --task-file <path> [options]
  aihub flow resume [<run-id> | --last] [options]
  aihub flow presets

Options:
  --preset <name>              balanced (default) | thorough
  --planner <spec>             Override planner (api:<model>[@<effort>])
  --reviewer <spec>            Override plan reviewer (api:<model>[@<effort>])
  --implementer <spec>         Override implementer (codex|claude|agy|dsh|opencode:<model>[@<effort>] or auto)
  --verifier <spec>            Override verifier (api:<model>[@<effort>])
  --auto                       Run without interactive plan gate (does NOT execute plan shell commands unless --run-verify is set)
  --run-verify                 Opt in to executing plan ## Verification Commands in --auto mode
  --interactive-impl           Launch Implementer CLI interactively (TTY) with approved plan.md
  --allow-dirty                Allow starting in a dirty git repo when using --auto
  --max-plan-rounds <n>        Max plan <-> review rounds (default: 3)
  --max-verify-rounds <n>      Max implement <-> verify rounds (default: 2)
  --max-usd <amount>           Estimated API spend cap in USD (default: 2.00; 0 disables)
  --verify-timeout-s <sec>     Per verification command timeout in seconds (default: 600)
  --base-url <origin>          Custom AI Hub gateway origin
  --dry-run                    Run preflight checks (key, models/tools, CLIs, git) without API calls

Examples:
  aihub flow "Add rate limiting to POST /v1/export"
  aihub flow "Refactor auth middleware" --preset thorough --max-usd 5
  aihub flow "Fix pagination" --planner api:deepseek/deepseek-v4-pro --reviewer api:qwen/qwen3.8-max --verifier api:z-ai/glm-5.4
  aihub flow resume --last
`;

export interface ParsedFlowArgs {
  mode: "help" | "presets" | "new" | "resume";
  task?: string;
  taskFile?: string;
  resumeTarget?: string;
  preset: string;
  planner?: string;
  reviewer?: string;
  implementer?: string;
  verifier?: string;
  auto: boolean;
  runVerify: boolean;
  interactiveImpl: boolean;
  allowDirty: boolean;
  dryRun: boolean;
  maxPlanRounds: number;
  maxVerifyRounds: number;
  maxUsd?: number;
  verifyTimeoutSec: number;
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
  if (args.length === 0) {
    return {
      mode: "help",
      preset: "balanced",
      auto: false,
      runVerify: false,
      interactiveImpl: false,
      allowDirty: false,
      dryRun: false,
      maxPlanRounds: 3,
      maxVerifyRounds: 2,
      verifyTimeoutSec: 600,
    };
  }

  let mode: ParsedFlowArgs["mode"] = "new";
  let startIdx = 0;
  const first = args[0]!;
  if (first === "--help" || first === "-h" || first === "help") {
    return {
      mode: "help",
      preset: "balanced",
      auto: false,
      runVerify: false,
      interactiveImpl: false,
      allowDirty: false,
      dryRun: false,
      maxPlanRounds: 3,
      maxVerifyRounds: 2,
      verifyTimeoutSec: 600,
    };
  }
  if (first === "presets") {
    return {
      mode: "presets",
      preset: "balanced",
      auto: false,
      runVerify: false,
      interactiveImpl: false,
      allowDirty: false,
      dryRun: false,
      maxPlanRounds: 3,
      maxVerifyRounds: 2,
      verifyTimeoutSec: 600,
    };
  }
  if (first === "resume") {
    mode = "resume";
    startIdx = 1;
  }

  let preset = "balanced";
  let taskFile: string | undefined;
  let planner: string | undefined;
  let reviewer: string | undefined;
  let implementer: string | undefined;
  let verifier: string | undefined;
  let auto = false;
  let runVerify = false;
  let interactiveImpl = false;
  let allowDirty = false;
  let dryRun = false;
  let maxPlanRounds = 3;
  let maxVerifyRounds = 2;
  let maxUsd: number | undefined;
  let verifyTimeoutSec = 600;
  let env: string | undefined;
  let baseUrl: string | undefined;
  let resumeTarget: string | undefined;
  const positional: string[] = [];

  for (let i = startIdx; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--help" || a === "-h") {
      return {
        mode: "help",
        preset,
        auto,
        runVerify,
        interactiveImpl,
        allowDirty,
        dryRun,
        maxPlanRounds,
        maxVerifyRounds,
        verifyTimeoutSec,
      };
    }
    if (a === "--preset" || a.startsWith("--preset=")) {
      [preset, i] = takeVal(args, i, "--preset");
      continue;
    }
    if (a === "--task-file" || a.startsWith("--task-file=")) {
      [taskFile, i] = takeVal(args, i, "--task-file");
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

  if (mode === "resume") {
    if (!resumeTarget) {
      resumeTarget = positional[0] ?? "--last";
    }
    return {
      mode,
      resumeTarget,
      preset,
      auto,
      runVerify,
      interactiveImpl,
      allowDirty,
      dryRun,
      maxPlanRounds,
      maxVerifyRounds,
      maxUsd,
      verifyTimeoutSec,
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
    auto,
    runVerify,
    interactiveImpl,
    allowDirty,
    dryRun,
    maxPlanRounds,
    maxVerifyRounds,
    maxUsd,
    verifyTimeoutSec,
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
  // Injectable hooks for tests
  fetchModels?: (apiOrigin: string) => Promise<Map<string, CatalogueModelInfo>>;
  findBinary?: (bin: FlowCliBackend) => string | null;
  askUser?: (prompt: string) => Promise<string>;
}

function validateApiRoleModel(
  roleName: string,
  role: RoleSpec,
  catalogue: Map<string, CatalogueModelInfo>,
): void {
  if (role.backend !== "api") return;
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
        "Choose a tool-capable model (for example anthropic/claude-opus-5-5, openai/gpt-6.2-sol, google/gemini-4-argon, deepseek/deepseek-v4-pro, qwen/qwen3.8-max, or z-ai/glm-5.4).",
    );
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
    "Override any role with --planner / --reviewer / --implementer / --verifier (e.g. api:deepseek/deepseek-v4-pro, api:qwen/qwen3.8-max, api:z-ai/glm-5.4).\n",
  );
}

function formatRunSummary(runDir: string, state: FlowState): string {
  const lines: string[] = [
    "",
    `Run ${state.runId} — status: ${state.status} (stage: ${state.stage})`,
    `Artifacts: ${runDir}`,
    `Estimated API spend: $${state.totalEstimatedUsd.toFixed(4)} (cap: ${state.maxUsd > 0 ? `$${state.maxUsd.toFixed(2)}` : "none"})`,
  ];
  if (state.costs.length > 0) {
    lines.push("Stage breakdown:");
    for (const c of state.costs) {
      const tok =
        c.backend === "api"
          ? `${c.promptTokens.toLocaleString()} in / ${c.completionTokens.toLocaleString()} out (~$${c.estimatedUsd.toFixed(4)})`
          : "(billed directly via CLI)";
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

  const findBinary =
    opts.findBinary ?? ((bin: FlowCliBackend) => resolveBinaryOnPath(bin, opts.parentEnv.PATH));
  const fetchModelsFn = opts.fetchModels ?? fetchCatalogueModels;

  // Resolve roles & state (either resuming an existing run or starting a new one)
  let runDir: string;
  let state: FlowState;

  if (parsed.mode === "resume") {
    const loaded = resolveRunForResume(opts.aihubHome, opts.cwd, parsed.resumeTarget ?? "--last");
    runDir = loaded.runDir;
    state = loaded.state;
    if (parsed.maxUsd !== undefined) {
      state.maxUsd = parsed.maxUsd;
      writeRunState(runDir, state);
    }
  } else {
    const preset = getPreset(parsed.preset);
    const parseOrDefault = (override: string | undefined, fallback: RoleSpec): RoleSpec => {
      if (!override) return fallback;
      const spec = parseRoleSpec(override);
      if (spec.backend === "auto") {
        throw new Error(`Role spec "${override}" is only valid for --implementer.`);
      }
      return spec;
    };

    const planner = parseOrDefault(parsed.planner, preset.planner);
    const reviewer = parseOrDefault(parsed.reviewer, preset.reviewer);
    const verifier = parseOrDefault(parsed.verifier, preset.verifier);
    const implSpec: AutoRoleSpec = parsed.implementer
      ? parseRoleSpec(parsed.implementer)
      : preset.implementer;
    const implementer = resolveAutoImplementer(implSpec, findBinary);

    if (planner.backend !== "api" || reviewer.backend !== "api" || verifier.backend !== "api") {
      throw new Error(
        "In v1, planner, reviewer, and verifier must use the built-in 'api:<model>' backend. Only --implementer uses a CLI backend.",
      );
    }
    if (implementer.backend === "api") {
      throw new Error(
        "Implementer requires a coding CLI backend (codex, claude, agy, dsh, opencode, or auto), not 'api'.",
      );
    }

    const taskText = parsed.taskFile
      ? fs.readFileSync(path.resolve(opts.cwd, parsed.taskFile), "utf8").trim()
      : parsed.task!.trim();
    if (!taskText) {
      throw new Error("Task description is empty.");
    }

    const baseline = captureGitBaseline(opts.cwd);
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

    const roles: FlowRunRoles = { planner, reviewer, implementer, verifier };
    if (parsed.dryRun) {
      // Create temporary in-memory state for preflight validation without writing to disk
      state = {
        version: 1,
        runId: "(dry-run)",
        repoRoot: fs.realpathSync(opts.cwd),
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
        preset: preset.name,
        roles,
        baseline,
        costs: [],
        totalEstimatedUsd: 0,
      };
      runDir = "(dry-run)";
    } else {
      pruneOldRuns(opts.aihubHome, opts.cwd);
      const created = createFlowRun({
        aihubHome: opts.aihubHome,
        repoRoot: opts.cwd,
        task: taskText,
        preset: preset.name,
        roles,
        baseline,
        maxPlanRounds: parsed.maxPlanRounds,
        maxVerifyRounds: parsed.maxVerifyRounds,
        maxUsd: parsed.maxUsd ?? 2.0,
      });
      runDir = created.runDir;
      state = created.state;
    }
  }

  // Preflight: verify Implementer CLI binary + bounded headless mode
  const implBackend = state.roles.implementer.backend;
  if (implBackend === "api") {
    throw new Error("Implementer role cannot use 'api' backend.");
  }
  const implBin = findBinary(implBackend);
  if (!implBin) {
    throw new Error(
      `Preflight failed: implementer CLI "${implBackend}" was not found on PATH. Install it or pick another --implementer.`,
    );
  }
  if (parsed.auto && !parsed.interactiveImpl && !supportsBoundedHeadlessEdit(implBackend)) {
    throw new Error(
      `Preflight failed: "${implBackend}" has no verified bounded headless edit mode for --auto. Pass --interactive-impl or use --implementer codex / claude / agy.`,
    );
  }

  // Preflight: verify all api models exist, are active, and support tool calling
  const catalogue = await fetchModelsFn(target.apiOrigin);
  validateApiRoleModel("planner", state.roles.planner, catalogue);
  validateApiRoleModel("reviewer", state.roles.reviewer, catalogue);
  validateApiRoleModel("verifier", state.roles.verifier, catalogue);

  const repoLabel = state.baseline.isGitRepo
    ? `${state.repoRoot} (${state.baseline.branch ?? "detached"}@${state.baseline.headSha ?? "no-commits"}, ${state.baseline.dirtyTrackedFiles.length === 0 ? "clean" : `${state.baseline.dirtyTrackedFiles.length} dirty`})`
    : `${state.repoRoot} (not a git repo)`;

  opts.writeOut(
    [
      `[preflight] gateway=${target.apiOrigin} · key=ok · repo=${repoLabel}`,
      `            planner     = ${formatRoleSpec(state.roles.planner)}`,
      `            reviewer    = ${formatRoleSpec(state.roles.reviewer)}`,
      `            implementer = ${formatRoleSpec(state.roles.implementer)} · ${parsed.interactiveImpl ? "interactive TTY" : headlessPermissionSummary(implBackend)}`,
      `            verifier    = ${formatRoleSpec(state.roles.verifier)}`,
      `            controls    = maxUsd=$${state.maxUsd.toFixed(2)} · planRounds=${state.maxPlanRounds} · verifyRounds=${state.maxVerifyRounds} · verifyCmds=${parsed.auto ? (parsed.runVerify ? "auto (--run-verify)" : "skipped (pass --run-verify)") : "prompt per command"}`,
      "",
    ].join("\n"),
  );

  if (parsed.dryRun) {
    opts.writeOut("Dry run passed — all models (with tool calling), credentials, and CLI binaries verified.\n");
    return 0;
  }

  if (!parsed.auto && !opts.isTTY && !opts.askUser) {
    throw new Error(
      "Non-interactive terminal detected without --auto. Pass --auto to run unattended (add --run-verify if you also want plan verification commands executed).",
    );
  }

  let rl: readline.Interface | undefined;
  const askUser =
    opts.askUser ??
    (async (prompt: string) => {
      if (!rl) {
        rl = readline.createInterface({
          input: opts.stdin ?? process.stdin,
          output: process.stdout,
        });
      }
      return rl.question(prompt);
    });

  try {
    const result = await runFlowEngine({
      runDir,
      state,
      aihubHome: opts.aihubHome,
      homeDir: opts.homeDir,
      target,
      apiKey,
      catalogueModels: catalogue,
      resolveCliBinary: (backend) => {
        const found = findBinary(backend);
        if (!found) throw new Error(`CLI "${backend}" not found on PATH.`);
        return found;
      },
      auto: parsed.auto,
      interactiveImpl: parsed.interactiveImpl,
      runVerify: parsed.runVerify,
      verifyTimeoutMs: parsed.verifyTimeoutSec * 1000,
      parentEnv: opts.parentEnv,
      askUser,
      log: (line) => opts.writeOut(`${line}\n`),
    });

    opts.writeOut(formatRunSummary(runDir, result.state));
    return result.exitCode;
  } finally {
    rl?.close();
  }
}
