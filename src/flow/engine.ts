import path from "node:path";
import type { TargetEnv } from "../credentials.js";
import {
  BudgetExceededError,
  runApiAgent,
  type CatalogueModelInfo,
} from "./api-runner.js";
import {
  runCliStage,
  runVerificationCommand,
  type VerificationCommandResult,
} from "./cli-runner.js";
import { createRepoToolset } from "./repo-tools.js";
import {
  formatRoleSpec,
  normalizeReviewVerdict,
  normalizeVerifyVerdict,
  type FlowCliBackend,
  type ReviewVerdict,
  type RoleSpec,
  type StageCostRecord,
  type VerifyVerdict,
} from "./spec.js";
import {
  collectPostImplChanges,
  readRunArtifact,
  writeRunArtifact,
  writeRunState,
  type FlowState,
  type PostImplChanges,
} from "./store.js";

export function extractVerificationCommands(planMarkdown: string): string[] {
  const lines = planMarkdown.split(/\r?\n/);
  let inSection = false;
  let inFence = false;
  const commands: string[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (/^##\s+/.test(trimmed)) {
      if (inSection) break;
      if (/^##\s+verification\s+commands\b/i.test(trimmed)) {
        inSection = true;
      }
      continue;
    }
    if (!inSection) continue;

    if (trimmed.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      if (!trimmed || trimmed.startsWith("#")) continue;
      commands.push(trimmed);
      if (commands.length >= 10) break;
      continue;
    }
    const bulletTick = /^[-*]\s+`([^`]+)`/.exec(trimmed);
    if (bulletTick && bulletTick[1]) {
      const cmd = bulletTick[1].trim();
      if (cmd && !cmd.startsWith("#")) {
        commands.push(cmd);
        if (commands.length >= 10) break;
      }
    }
  }
  return commands;
}

function formatReviewMarkdown(round: number, reviewer: RoleSpec, verdict: ReviewVerdict): string {
  const lines: string[] = [
    `# Plan Review — Round ${round}`,
    "",
    `- **Reviewer:** \`${formatRoleSpec(reviewer)}\``,
    `- **Verdict:** \`${verdict.verdict}\`${verdict.normalizedFrom ? ` (normalized from \`${verdict.normalizedFrom}\`: no blocker/major findings)` : ""}`,
    `- **Summary:** ${verdict.summary}`,
    "",
    "## Findings",
    "",
  ];
  if (verdict.findings.length === 0) {
    lines.push("None.");
  } else {
    for (const f of verdict.findings) {
      lines.push(`- **[${f.severity}] ${f.id}** (\`${f.location}\`): ${f.issue}`);
      if (f.suggestion) lines.push(`  - Suggestion: ${f.suggestion}`);
    }
  }
  return lines.join("\n") + "\n";
}

function formatVerifyMarkdown(
  round: number,
  verifier: RoleSpec,
  verdict: VerifyVerdict,
  cmdResults: readonly VerificationCommandResult[],
  skippedCmds: readonly string[],
): string {
  const lines: string[] = [
    `# Verification Report — Round ${round}`,
    "",
    `- **Verifier:** \`${formatRoleSpec(verifier)}\``,
    `- **Verdict:** \`${verdict.verdict}\``,
    `- **Summary:** ${verdict.summary}`,
    "",
    "## Verification Commands",
    "",
  ];
  if (cmdResults.length === 0 && skippedCmds.length === 0) {
    lines.push("None listed in plan.");
  } else {
    for (const r of cmdResults) {
      const icon = r.exitCode === 0 ? "PASS" : r.timedOut ? "TIMEOUT" : "FAIL";
      lines.push(`- [${icon}] \`${r.command}\` (exit=${r.exitCode}, ${(r.elapsedMs / 1000).toFixed(1)}s)`);
    }
    for (const c of skippedCmds) {
      lines.push(`- [SKIPPED] \`${c}\``);
    }
  }
  lines.push("", "## Acceptance Criteria", "");
  if (verdict.criteria.length === 0) {
    lines.push("None reported.");
  } else {
    for (const c of verdict.criteria) {
      lines.push(`- **[${c.status}]** ${c.criterion}${c.evidence ? ` — ${c.evidence}` : ""}`);
    }
  }
  lines.push("", "## Findings", "");
  if (verdict.findings.length === 0) {
    lines.push("None.");
  } else {
    for (const f of verdict.findings) {
      lines.push(`- **[${f.severity}] ${f.id}** (\`${f.location}\`): ${f.issue}`);
      if (f.suggestion) lines.push(`  - Suggestion: ${f.suggestion}`);
    }
  }
  return lines.join("\n") + "\n";
}

function buildPlannerSystemPrompt(): string {
  return [
    "You are a senior software architect creating a concise, concrete implementation plan.",
    "Always inspect the real repository first using your read-only tools before proposing edits.",
    "Write the plan in Markdown containing these exact top-level sections:",
    "## Scope",
    "## Files",
    "## Steps",
    "## Acceptance Criteria",
    "## Verification Commands",
    "In ## Verification Commands, provide a ```bash code block with exact, non-interactive shell commands (tests, typecheck, build) to verify the implementation.",
    "Do not edit files; output only the Markdown plan.",
  ].join("\n");
}

function buildReviewerSystemPrompt(): string {
  return [
    "You are an independent senior engineer reviewing an implementation plan against the real codebase.",
    "Use your read-only tools to verify file paths, symbol names, edge cases, and security boundaries.",
    "Classify each finding strictly as blocker, major, minor, or followup.",
    "Only use blocker/major for real correctness, security, or contract defects; use minor/followup for style nits.",
    "Return ONLY a single valid JSON object matching this exact schema (no extra prose):",
    '{"verdict":"approve"|"revise"|"escalate","summary":"one sentence","findings":[{"id":"F1","severity":"blocker"|"major"|"minor"|"followup","location":"path:line or section","issue":"what is wrong","suggestion":"how to fix"}]}',
  ].join("\n");
}

function buildVerifierSystemPrompt(): string {
  return [
    "You are an independent verification engineer auditing an implementation against its approved plan.",
    "Inspect the provided tracked diff, newly created untracked files, verification command outputs, and use your read-only tools to inspect surrounding callers if needed.",
    "Check every Acceptance Criterion in the plan and mark each pass, fail, or unverified with concrete evidence.",
    "If any verification commands were skipped, note that honestly as unverified where applicable.",
    "Return ONLY a single valid JSON object matching this exact schema (no extra prose):",
    '{"verdict":"pass"|"fail","summary":"one sentence","criteria":[{"criterion":"...","status":"pass"|"fail"|"unverified","evidence":"..."}],"findings":[{"id":"V1","severity":"blocker"|"major"|"minor"|"followup","location":"path:line","issue":"...","suggestion":"..."}]}',
  ].join("\n");
}

function formatChangesForVerifier(changes: PostImplChanges): string {
  const parts: string[] = [];
  parts.push(`Changed/new files (${changes.changedFiles.length}): ${changes.changedFiles.join(", ") || "(none)"}`);
  parts.push("", "### Tracked git diff", "```diff", changes.trackedDiff || "(no tracked diff)", "```");
  if (changes.newUntrackedFiles.length > 0) {
    parts.push("", "### Newly created untracked files");
    for (const f of changes.newUntrackedFiles) {
      parts.push(`\n#### ${f.path}${f.withheld ? " [WITHHELD]" : f.truncated ? " [TRUNCATED]" : ""}`);
      parts.push("```", f.content, "```");
    }
  }
  return parts.join("\n");
}

export interface FlowEngineDeps {
  runDir: string;
  state: FlowState;
  aihubHome: string;
  homeDir?: string;
  target: TargetEnv;
  apiKey: string;
  catalogueModels: Map<string, CatalogueModelInfo>;
  resolveCliBinary: (backend: FlowCliBackend) => string;
  auto: boolean;
  interactiveImpl: boolean;
  runVerify: boolean;
  verifyTimeoutMs: number;
  parentEnv?: NodeJS.ProcessEnv;
  supportsCodexNoDaemon?: boolean;
  askUser: (prompt: string) => Promise<string>;
  log: (line: string) => void;
  // Optional overrides for unit testing
  runApi?: typeof runApiAgent;
  runCli?: typeof runCliStage;
  execVerifyCmd?: typeof runVerificationCommand;
}

export interface FlowEngineResult {
  exitCode: number;
  state: FlowState;
}

export async function runFlowEngine(deps: FlowEngineDeps): Promise<FlowEngineResult> {
  const { runDir, state } = deps;
  const runApiFn = deps.runApi ?? runApiAgent;
  const runCliFn = deps.runCli ?? runCliStage;
  const execVerifyFn = deps.execVerifyCmd ?? runVerificationCommand;
  const toolset = createRepoToolset(state.repoRoot, [deps.apiKey]);

  let interactiveImpl = deps.interactiveImpl;

  const checkpoint = (patch: Partial<FlowState>) => {
    Object.assign(state, patch, { updatedAt: new Date().toISOString() });
    writeRunState(runDir, state);
  };

  const recordCost = (cost: StageCostRecord) => {
    state.costs.push(cost);
    state.totalEstimatedUsd = state.costs.reduce((sum, c) => sum + c.estimatedUsd, 0);
    checkpoint({});
  };

  const pricingFor = (modelId: string) => deps.catalogueModels.get(modelId)?.pricing ?? null;
  const effectiveApiEffort = (role: { model: string; effort?: string }): string | undefined => {
    if (!role.effort) return undefined;
    const info = deps.catalogueModels.get(role.model);
    if (info && info.supportsReasoningEffort === false) return undefined;
    return role.effort;
  };

  const checkBudgetBeforeStage = (stageLabel: string): boolean => {
    if (state.maxUsd > 0 && state.totalEstimatedUsd >= state.maxUsd) {
      deps.log(
        `[budget] Estimated API spend $${state.totalEstimatedUsd.toFixed(4)} reached --max-usd $${state.maxUsd.toFixed(2)} before ${stageLabel}.`,
      );
      checkpoint({ status: "paused", pauseReason: "budget_exceeded" });
      deps.log(`Paused. Resume with a higher cap: aihub flow resume ${state.runId} --max-usd ${(state.maxUsd * 2).toFixed(2)}`);
      return false;
    }
    return true;
  };

  checkpoint({ status: "running", pauseReason: undefined });

  try {
    while (state.stage !== "done") {
      // ── STAGE 1: PLAN ──────────────────────────────────────────────
      if (state.stage === "plan") {
        if (!checkBudgetBeforeStage(`plan r${state.planRound}`)) {
          return { exitCode: 2, state };
        }
        const role = state.roles.planner;
        if (role.backend !== "api") {
          throw new Error(`v1 planner expects an 'api:' role spec (got ${formatRoleSpec(role)}).`);
        }
        const round = state.planRound;
        deps.log(`[1/4 plan · r${round}] ${role.model} inspecting repo...`);

        let userPrompt: string;
        if (round === 1) {
          userPrompt = `Task:\n${state.task}\n\nInspect the repository using your tools and produce the Markdown implementation plan.`;
        } else {
          const prevPlan = readRunArtifact(runDir, `plan-r${round - 1}.md`) ?? readRunArtifact(runDir, "plan.md") ?? "";
          const prevReview = readRunArtifact(runDir, `plan-review-r${round - 1}.md`) ?? "";
          userPrompt = [
            `Original task:\n${state.task}`,
            `\nPrevious plan (round ${round - 1}):\n${prevPlan}`,
            `\nReviewer feedback (round ${round - 1}):\n${prevReview}`,
            "\nRevise the plan to resolve all blocker and major findings. Output the full updated Markdown plan.",
          ].join("\n");
        }

        const res = await runApiFn({
          stage: "plan",
          round,
          apiOrigin: deps.target.apiOrigin,
          apiKey: deps.apiKey,
          model: role.model,
          effort: effectiveApiEffort(role),
          pricing: pricingFor(role.model),
          systemPrompt: buildPlannerSystemPrompt(),
          userPrompt,
          toolset,
          maxTurns: 20,
          budget: { maxUsd: state.maxUsd, spentUsd: state.totalEstimatedUsd },
        });
        recordCost(res.cost);
        writeRunArtifact(runDir, `plan-r${round}.md`, res.text + "\n", [deps.apiKey]);
        writeRunArtifact(runDir, "plan.md", res.text + "\n", [deps.apiKey]);
        deps.log(
          `[1/4 plan · r${round}] wrote plan-r${round}.md (${res.toolCallsCount} tool calls, ${(res.cost.elapsedMs / 1000).toFixed(1)}s, ~$${res.cost.estimatedUsd.toFixed(4)})`,
        );
        checkpoint({ stage: "review" });
        continue;
      }

      // ── STAGE 2: PLAN REVIEW ───────────────────────────────────────
      if (state.stage === "review") {
        if (!checkBudgetBeforeStage(`review r${state.planRound}`)) {
          return { exitCode: 2, state };
        }
        const role = state.roles.reviewer;
        if (role.backend !== "api") {
          throw new Error(`v1 reviewer expects an 'api:' role spec (got ${formatRoleSpec(role)}).`);
        }
        const round = state.planRound;
        const planText = readRunArtifact(runDir, "plan.md") ?? "";
        deps.log(`[2/4 review · r${round}] ${role.model} reviewing plan...`);

        const res = await runApiFn<ReviewVerdict>({
          stage: "review",
          round,
          apiOrigin: deps.target.apiOrigin,
          apiKey: deps.apiKey,
          model: role.model,
          effort: effectiveApiEffort(role),
          pricing: pricingFor(role.model),
          systemPrompt: buildReviewerSystemPrompt(),
          userPrompt: `Task:\n${state.task}\n\nImplementation Plan (round ${round}):\n${planText}\n\nVerify this plan against the repository and return the JSON verdict.`,
          toolset,
          maxTurns: 12,
          budget: { maxUsd: state.maxUsd, spentUsd: state.totalEstimatedUsd },
          expectJson: true,
          validateJson: normalizeReviewVerdict,
        });
        recordCost(res.cost);
        const verdict = res.parsedJson!;
        writeRunArtifact(runDir, `plan-review-r${round}.json`, JSON.stringify(verdict, null, 2) + "\n", [deps.apiKey]);
        writeRunArtifact(runDir, `plan-review-r${round}.md`, formatReviewMarkdown(round, role, verdict), [deps.apiKey]);

        const blockers = verdict.findings.filter((f) => f.severity === "blocker").length;
        const majors = verdict.findings.filter((f) => f.severity === "major").length;
        const minors = verdict.findings.length - blockers - majors;
        deps.log(
          `[2/4 review · r${round}] ${verdict.verdict.toUpperCase()} (${blockers} blocker, ${majors} major, ${minors} minor/followup; ${(res.cost.elapsedMs / 1000).toFixed(1)}s, ~$${res.cost.estimatedUsd.toFixed(4)})`,
        );
        for (const f of verdict.findings) {
          deps.log(`  • [${f.severity}] ${f.location}: ${f.issue}`);
        }

        if (verdict.verdict === "approve") {
          checkpoint({ stage: "gate" });
          continue;
        }

        if (verdict.verdict === "revise" && round < state.maxPlanRounds) {
          checkpoint({ planRound: round + 1, stage: "plan" });
          continue;
        }

        // Escalated or hit maxPlanRounds
        if (deps.auto) {
          checkpoint({
            status: "paused",
            pauseReason: verdict.verdict === "escalate" ? "plan_escalated" : "max_plan_rounds_reached",
          });
          deps.log(
            `Paused: plan did not reach approval after ${round} round(s). Inspect ${path.join(runDir, "plan.md")} and resume with: aihub flow resume ${state.runId}`,
          );
          return { exitCode: 2, state };
        }

        const choice = (
          await deps.askUser(
            `Plan review returned "${verdict.verdict}" at round ${round}/${state.maxPlanRounds}. [p]roceed anyway / [r]un 1 more round / [q]uit > `,
          )
        )
          .trim()
          .toLowerCase();
        if (choice === "p") {
          checkpoint({ stage: "gate" });
        } else if (choice === "r") {
          checkpoint({ planRound: round + 1, maxPlanRounds: state.maxPlanRounds + 1, stage: "plan" });
        } else {
          checkpoint({ status: "paused", pauseReason: "user_paused_after_review" });
          deps.log(`Saved run ${state.runId}. Edit ${path.join(runDir, "plan.md")} and run: aihub flow resume ${state.runId}`);
          return { exitCode: 2, state };
        }
        continue;
      }

      // ── STAGE 2.5: HUMAN GATE ──────────────────────────────────────
      if (state.stage === "gate") {
        const planPath = path.join(runDir, "plan.md");
        deps.log(`\nPlan approved → ${planPath}`);
        if (deps.auto) {
          checkpoint({ stage: "implement", verifyRound: Math.max(1, state.verifyRound) });
          continue;
        }
        const implBackend = state.roles.implementer.backend;
        const ans = (
          await deps.askUser(
            `Next: [a]uto-implement with ${implBackend}  [i]nteractive ${implBackend}  [q]uit (edit plan & resume) > `,
          )
        )
          .trim()
          .toLowerCase();
        if (ans === "a" || ans === "") {
          interactiveImpl = false;
          checkpoint({ stage: "implement", verifyRound: Math.max(1, state.verifyRound) });
        } else if (ans === "i") {
          interactiveImpl = true;
          checkpoint({ stage: "implement", verifyRound: Math.max(1, state.verifyRound) });
        } else {
          checkpoint({ status: "paused", pauseReason: "user_paused_at_gate" });
          deps.log(`Paused at plan gate. Resume anytime with: aihub flow resume ${state.runId}`);
          return { exitCode: 2, state };
        }
        continue;
      }

      // ── STAGE 3: IMPLEMENT ─────────────────────────────────────────
      if (state.stage === "implement") {
        const round = Math.max(1, state.verifyRound);
        if (state.verifyRound !== round) checkpoint({ verifyRound: round });
        const role = state.roles.implementer;
        if (role.backend === "api") {
          throw new Error("Implementer role requires a CLI backend (codex, claude, agy, dsh, or opencode), not 'api'.");
        }
        const planPath = path.join(runDir, "plan.md");
        const planText = readRunArtifact(runDir, "plan.md") ?? "";
        const prevVerify = round > 1 ? readRunArtifact(runDir, `verify-r${round - 1}.md`) : null;

        const implPrompt =
          round === 1
            ? [
                `Implement the approved plan below in this repository (also saved at ${planPath}).`,
                "Follow the plan closely, keep changes scoped, and avoid unrelated refactors.",
                "",
                planText,
              ].join("\n")
            : [
                `Verification round ${round - 1} failed. Fix the reported issues in this repository while staying within the approved plan (${planPath}).`,
                "",
                prevVerify ?? "",
                "",
                "Approved plan:",
                planText,
              ].join("\n");

        deps.log(
          `[3/4 implement · r${round}] launching ${formatRoleSpec(role)} (${interactiveImpl ? "interactive TTY" : "headless"})...`,
        );
        const binPath = deps.resolveCliBinary(role.backend);
        const cliRes = await runCliFn({
          role,
          binPath,
          aihubHome: deps.aihubHome,
          homeDir: deps.homeDir,
          repoRoot: state.repoRoot,
          isGitRepo: state.baseline.isGitRepo,
          target: deps.target,
          apiKey: deps.apiKey,
          prompt: implPrompt,
          interactive: interactiveImpl,
          parentEnv: deps.parentEnv,
          supportsCodexNoDaemon: deps.supportsCodexNoDaemon,
        });

        writeRunArtifact(runDir, `impl-r${round}.log`, cliRes.output + "\n", [deps.apiKey]);
        recordCost({
          stage: "implement",
          round,
          backend: role.backend,
          model: role.model,
          promptTokens: 0,
          completionTokens: 0,
          cachedTokens: 0,
          estimatedUsd: 0,
          generationIds: [],
          elapsedMs: cliRes.elapsedMs,
        });
        deps.log(
          `[3/4 implement · r${round}] exited ${cliRes.exitCode} in ${(cliRes.elapsedMs / 1000).toFixed(1)}s → impl-r${round}.log`,
        );

        if (cliRes.exitCode !== 0 && !interactiveImpl) {
          checkpoint({ status: "paused", pauseReason: `implement_exit_${cliRes.exitCode}` });
          deps.log(
            `Paused: implementer exited with code ${cliRes.exitCode}. Inspect ${path.join(runDir, `impl-r${round}.log`)} and resume with: aihub flow resume ${state.runId}`,
          );
          return { exitCode: 2, state };
        }

        if (interactiveImpl && !deps.auto) {
          const next = (await deps.askUser("Proceed to verification now? [v]erify / [q]uit > "))
            .trim()
            .toLowerCase();
          if (next === "q") {
            checkpoint({ stage: "verify", status: "paused", pauseReason: "user_paused_before_verify" });
            deps.log(`Saved run ${state.runId}. Run verification later with: aihub flow resume ${state.runId}`);
            return { exitCode: 2, state };
          }
        }
        checkpoint({ stage: "verify" });
        continue;
      }

      // ── STAGE 4: VERIFY ────────────────────────────────────────────
      if (state.stage === "verify") {
        if (!checkBudgetBeforeStage(`verify r${state.verifyRound}`)) {
          return { exitCode: 2, state };
        }
        const round = Math.max(1, state.verifyRound);
        const role = state.roles.verifier;
        if (role.backend !== "api") {
          throw new Error(`v1 verifier expects an 'api:' role spec (got ${formatRoleSpec(role)}).`);
        }

        const planText = readRunArtifact(runDir, "plan.md") ?? "";
        const plannedCmds = extractVerificationCommands(planText);
        const cmdResults: VerificationCommandResult[] = [];
        const skippedCmds: string[] = [];

        if (plannedCmds.length > 0) {
          if (deps.auto) {
            if (!deps.runVerify) {
              skippedCmds.push(...plannedCmds);
              deps.log(
                `[4/4 verify · r${round}] skipped ${plannedCmds.length} plan verification command(s) (pass --run-verify to execute in --auto mode).`,
              );
            } else {
              for (const cmd of plannedCmds) {
                deps.log(`[4/4 verify · r${round}] running: ${cmd}`);
                const r = await execVerifyFn(cmd, {
                  cwd: state.repoRoot,
                  timeoutMs: deps.verifyTimeoutMs,
                  parentEnv: deps.parentEnv,
                  extraSecrets: [deps.apiKey],
                });
                cmdResults.push(r);
                deps.log(
                  `  ${r.exitCode === 0 ? "✓" : "✗"} exit=${r.exitCode}${r.timedOut ? " (TIMED OUT)" : ""} (${(r.elapsedMs / 1000).toFixed(1)}s)`,
                );
              }
            }
          } else {
            let runAll = false;
            let skipRemaining = false;
            for (const cmd of plannedCmds) {
              if (skipRemaining) {
                skippedCmds.push(cmd);
                continue;
              }
              let shouldRun = runAll;
              if (!runAll) {
                const ans = (await deps.askUser(`Run verification command?\n  $ ${cmd}\n[y]es / [N]o / [a]ll / [s]kip remaining > `))
                  .trim()
                  .toLowerCase();
                if (ans === "a") {
                  runAll = true;
                  shouldRun = true;
                } else if (ans === "y") {
                  shouldRun = true;
                } else if (ans === "s") {
                  skipRemaining = true;
                }
              }
              if (!shouldRun) {
                skippedCmds.push(cmd);
                continue;
              }
              const r = await execVerifyFn(cmd, {
                cwd: state.repoRoot,
                timeoutMs: deps.verifyTimeoutMs,
                parentEnv: deps.parentEnv,
                extraSecrets: [deps.apiKey],
              });
              cmdResults.push(r);
              deps.log(
                `  ${r.exitCode === 0 ? "✓" : "✗"} exit=${r.exitCode}${r.timedOut ? " (TIMED OUT)" : ""} (${(r.elapsedMs / 1000).toFixed(1)}s)`,
              );
            }
          }
        }

        const changes = collectPostImplChanges(state.repoRoot, state.baseline, [deps.apiKey]);
        const implLog = (readRunArtifact(runDir, `impl-r${round}.log`) ?? "").slice(-8_192);

        const cmdSummaryBlock =
          cmdResults.length === 0 && skippedCmds.length === 0
            ? "(no verification commands listed in plan)"
            : [
                ...cmdResults.map(
                  (r) =>
                    `Command: ${r.command}\nExit code: ${r.exitCode}${r.timedOut ? " (TIMED OUT)" : ""}\nOutput:\n${r.output}`,
                ),
                ...skippedCmds.map((c) => `Command: ${c}\nStatus: SKIPPED (not executed)`),
              ].join("\n\n---\n\n");

        deps.log(`[4/4 verify · r${round}] ${role.model} auditing diff (${changes.changedFiles.length} file(s)) + results...`);
        const res = await runApiFn<VerifyVerdict>({
          stage: "verify",
          round,
          apiOrigin: deps.target.apiOrigin,
          apiKey: deps.apiKey,
          model: role.model,
          effort: effectiveApiEffort(role),
          pricing: pricingFor(role.model),
          systemPrompt: buildVerifierSystemPrompt(),
          userPrompt: [
            `Original task:\n${state.task}`,
            `\nApproved plan:\n${planText}`,
            `\nChanges in repository:\n${formatChangesForVerifier(changes)}`,
            `\nVerification command results:\n${cmdSummaryBlock}`,
            `\nImplementer log tail:\n${implLog}`,
            "\nAudit the implementation and return the JSON verification verdict.",
          ].join("\n"),
          toolset,
          maxTurns: 16,
          budget: { maxUsd: state.maxUsd, spentUsd: state.totalEstimatedUsd },
          expectJson: true,
          validateJson: normalizeVerifyVerdict,
        });
        recordCost(res.cost);
        const verdict = res.parsedJson!;
        const failedCmds = cmdResults.filter((r) => r.exitCode !== 0 || r.timedOut);
        if (failedCmds.length > 0) {
          verdict.verdict = "fail";
          for (const fc of failedCmds) {
            const label = fc.timedOut ? "timed out" : `exited with code ${fc.exitCode}`;
            const alreadyMentioned = verdict.findings.some(
              (f) => (f.severity === "blocker" || f.severity === "major") && f.issue.includes(fc.command),
            );
            if (!alreadyMentioned) {
              verdict.findings.unshift({
                id: `CMD_${verdict.findings.length + 1}`,
                severity: "blocker",
                location: "Verification Commands",
                issue: `Verification command \`${fc.command}\` ${label}.`,
                suggestion: "Fix the underlying failure so the verification command exits 0.",
              });
            }
          }
          if (!verdict.summary.toLowerCase().includes("fail")) {
            verdict.summary = `${failedCmds.length} verification command(s) failed (${verdict.summary}).`;
          }
        }
        writeRunArtifact(runDir, `verify-r${round}.json`, JSON.stringify(verdict, null, 2) + "\n", [deps.apiKey]);
        writeRunArtifact(
          runDir,
          `verify-r${round}.md`,
          formatVerifyMarkdown(round, role, verdict, cmdResults, skippedCmds),
          [deps.apiKey],
        );

        deps.log(
          `[4/4 verify · r${round}] ${verdict.verdict.toUpperCase()} (${verdict.criteria.filter((c) => c.status === "pass").length}/${verdict.criteria.length} criteria passed; ${(res.cost.elapsedMs / 1000).toFixed(1)}s, ~$${res.cost.estimatedUsd.toFixed(4)})`,
        );
        for (const f of verdict.findings) {
          deps.log(`  • [${f.severity}] ${f.location}: ${f.issue}`);
        }

        if (verdict.verdict === "pass") {
          checkpoint({ stage: "done", status: "completed" });
          return { exitCode: 0, state };
        }

        if (round < state.maxVerifyRounds) {
          deps.log(`[4/4 verify · r${round}] returning to implementer for fix round ${round + 1}...`);
          checkpoint({ verifyRound: round + 1, stage: "implement" });
          continue;
        }

        checkpoint({ status: "paused", pauseReason: "verify_failed" });
        deps.log(
          `Paused: verification failed after ${round} round(s). Inspect ${path.join(runDir, `verify-r${round}.md`)} and resume with: aihub flow resume ${state.runId}`,
        );
        return { exitCode: 2, state };
      }
    }
  } catch (err) {
    if (err instanceof BudgetExceededError) {
      recordCost(err.cost);
      checkpoint({ status: "paused", pauseReason: "budget_exceeded" });
      deps.log(err.message);
      deps.log(`Resume with a higher cap: aihub flow resume ${state.runId} --max-usd ${(state.maxUsd * 2).toFixed(2)}`);
      return { exitCode: 2, state };
    }
    checkpoint({ status: "failed", pauseReason: err instanceof Error ? err.message : String(err) });
    throw err;
  }

  checkpoint({ stage: "done", status: "completed" });
  return { exitCode: 0, state };
}
