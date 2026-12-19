import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { createManagedPrompt, resolveFlowRolesWithSources, runFlowCommand } from "../src/commands/flow.js";
import { loadUserConfig, setUserConfigKey, unsetUserConfigKey } from "../src/config.js";
import type { CatalogueModelInfo } from "../src/flow/api-runner.js";
import { runFlowModelPicker } from "../src/flow/picker.js";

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
  fs.writeFileSync(path.join(dir, "app.ts"), "export const ok = true;\n");
  execFileSync("git", ["add", "app.ts"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
}

const MOCK_CATALOGUE = new Map<string, CatalogueModelInfo>([
  [
    "anthropic/claude-opus-5-5",
    {
      id: "anthropic/claude-opus-5-5",
      supportsTools: true,
      retiringOn: null,
      pricing: { promptPerToken: 0.000004, completionPerToken: 0.00002 },
    },
  ],
  [
    "openai/gpt-6.3-astra",
    {
      id: "openai/gpt-6.3-astra",
      supportsTools: true,
      retiringOn: null,
      pricing: { promptPerToken: 0.000008, completionPerToken: 0.00004 },
    },
  ],
  [
    "openai/gpt-6.2-sol",
    {
      id: "openai/gpt-6.2-sol",
      supportsTools: true,
      retiringOn: null,
      pricing: { promptPerToken: 0.000002, completionPerToken: 0.00001 },
    },
  ],
  [
    "google/gemini-4-argon",
    {
      id: "google/gemini-4-argon",
      supportsTools: true,
      retiringOn: null,
      pricing: { promptPerToken: 0.000004, completionPerToken: 0.00002 },
    },
  ],
  [
    "google/gemini-4-hydrogen",
    {
      id: "google/gemini-4-hydrogen",
      supportsTools: true,
      supportsReasoningEffort: true,
      retiringOn: null,
      pricing: { promptPerToken: 0.0000015, completionPerToken: 0.0000075 },
    },
  ],
  [
    "google/gemini-helium",
    {
      id: "google/gemini-helium",
      supportsTools: true,
      supportsReasoningEffort: true,
      retiringOn: null,
      pricing: { promptPerToken: 0.0000015, completionPerToken: 0.0000075 },
    },
  ],
  [
    "example/no-tools-model",
    {
      id: "example/no-tools-model",
      supportsTools: false,
      supportsReasoningEffort: false,
      retiringOn: null,
      pricing: { promptPerToken: 0.000001, completionPerToken: 0.000002 },
    },
  ],
]);

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("aihub flow CLI command & preflight", () => {
  it("prints flow help and presets through runCli", async () => {
    const out: string[] = [];
    expect(await runCli(["flow", "--help"], { writeStdout: (s) => out.push(s) })).toBe(0);
    expect(out.join("")).toContain("--run-verify");
    expect(out.join("")).toContain("--max-usd");

    out.length = 0;
    expect(await runCli(["flow", "presets"], { writeStdout: (s) => out.push(s) })).toBe(0);
    const presetsOut = out.join("");
    expect(presetsOut).toContain("balanced");
    expect(presetsOut).toContain("thorough");
    expect(presetsOut).toContain("google/gemini-helium@medium");
    expect(presetsOut).toContain("anthropic/claude-fable-5-2@high");
    expect(presetsOut).not.toContain("gemini-4-carbon");
  });

  it("passes --dry-run preflight and rejects tools=False models before Stage 1", async () => {
    const aihubHome = mkTmp("flow-cli-home-");
    const repo = mkTmp("flow-cli-repo-");
    initGitRepo(repo);

    const out: string[] = [];
    const code = await runFlowCommand(["Add feature", "--dry-run"], {
      aihubHome,
      homeDir: aihubHome,
      cwd: repo,
      parentEnv: { BELIVE_TOKENHUB_API_KEY: "sk-tokenhub-live-test" },
      isTTY: true,
      writeOut: (s) => out.push(s),
      writeErr: () => {},
      fetchModels: async () => MOCK_CATALOGUE,
      findBinary: (bin) => (bin === "codex" ? "/opt/homebrew/bin/codex" : null),
    });
    expect(code).toBe(0);
    expect(out.join("")).toContain("Dry run passed");
    expect(out.join("")).toContain("key=present (");
    expect(out.join("")).not.toContain("key=ok");
    expect(out.join("")).toContain("via aihub codex");
    expect(out.join("")).toContain("workspace-write");
    // Dry run must not create ~/.aihub/runs
    expect(fs.existsSync(path.join(aihubHome, "runs"))).toBe(false);

    // Reject tools=False model (example/no-tools-model)
    await expect(
      runFlowCommand(["Add feature", "--verifier", "api:example/no-tools-model", "--dry-run"], {
        aihubHome,
        homeDir: aihubHome,
        cwd: repo,
        parentEnv: { BELIVE_TOKENHUB_API_KEY: "sk-tokenhub-live-test" },
        isTTY: true,
        writeOut: () => {},
        writeErr: () => {},
        fetchModels: async () => MOCK_CATALOGUE,
        findBinary: (bin) => (bin === "codex" ? "/opt/homebrew/bin/codex" : null),
      }),
    ).rejects.toThrow(/does not declare tool calling/i);
  });

  it("refuses dirty working tree in --auto mode unless --allow-dirty is passed", async () => {
    const aihubHome = mkTmp("flow-cli-home-");
    const repo = mkTmp("flow-cli-repo-");
    initGitRepo(repo);
    fs.writeFileSync(path.join(repo, "app.ts"), "export const ok = false;\n");

    await expect(
      runFlowCommand(["Fix bug", "--auto", "--dry-run"], {
        aihubHome,
        homeDir: aihubHome,
        cwd: repo,
        parentEnv: { BELIVE_TOKENHUB_API_KEY: "sk-tokenhub-live-test" },
        isTTY: false,
        writeOut: () => {},
        writeErr: () => {},
        fetchModels: async () => MOCK_CATALOGUE,
        findBinary: (bin) => (bin === "codex" ? "/opt/homebrew/bin/codex" : null),
      }),
    ).rejects.toThrow(/--allow-dirty/i);

    const code = await runFlowCommand(["Fix bug", "--auto", "--allow-dirty", "--dry-run"], {
      aihubHome,
      homeDir: aihubHome,
      cwd: repo,
      parentEnv: { BELIVE_TOKENHUB_API_KEY: "sk-tokenhub-live-test" },
      isTTY: false,
      writeOut: () => {},
      writeErr: () => {},
      fetchModels: async () => MOCK_CATALOGUE,
      findBinary: (bin) => (bin === "codex" ? "/opt/homebrew/bin/codex" : null),
    });
    expect(code).toBe(0);
  });

  it("enforces role precedence (CLI flag > saved role > saved preset > built-in balanced) and prints sources", async () => {
    const aihubHome = mkTmp("flow-prec-home-");
    const repo = mkTmp("flow-prec-repo-");
    initGitRepo(repo);
    const findCodex = (bin: string) => (bin === "codex" ? "/opt/homebrew/bin/codex" : null);

    // 1. Built-in balanced
    const r1 = resolveFlowRolesWithSources({ findBinary: findCodex });
    expect(r1.presetName).toBe("balanced");
    expect(r1.roles.reviewer.model).toBe("openai/gpt-6.3-astra");
    expect(r1.sources).toEqual({ planner: "preset", reviewer: "preset", implementer: "preset", verifier: "preset" });

    // 2. Saved preset (thorough) > built-in balanced
    setUserConfigKey(aihubHome, "codex.model", "openai/gpt-6.2-sol");
    setUserConfigKey(aihubHome, "flow.preset", "thorough");
    const cfgAfterPreset = loadUserConfig(aihubHome);
    expect(cfgAfterPreset.defaults.codex?.model).toBe("openai/gpt-6.2-sol");
    expect(cfgAfterPreset.flow?.preset).toBe("thorough");

    const r2 = resolveFlowRolesWithSources({ savedFlow: cfgAfterPreset.flow, findBinary: findCodex });
    expect(r2.presetName).toBe("thorough");
    expect(r2.roles.reviewer.model).toBe("openai/gpt-6.3-astra");
    expect(r2.sources.reviewer).toBe("preset");

    // 3. Saved role > saved preset
    setUserConfigKey(aihubHome, "flow.reviewer", "api:openai/gpt-6.2-sol");
    const cfgAfterRole = loadUserConfig(aihubHome);
    const r3 = resolveFlowRolesWithSources({ savedFlow: cfgAfterRole.flow, findBinary: findCodex });
    expect(r3.roles.reviewer.model).toBe("openai/gpt-6.2-sol");
    expect(r3.sources.reviewer).toBe("config");
    expect(r3.roles.verifier.model).toBe("anthropic/claude-fable-5-2");
    expect(r3.sources.verifier).toBe("preset");

    // 4. CLI flag > saved role
    const r4 = resolveFlowRolesWithSources({
      cliReviewer: "api:google/gemini-4-argon",
      savedFlow: cfgAfterRole.flow,
      findBinary: findCodex,
    });
    expect(r4.roles.reviewer.model).toBe("google/gemini-4-argon");
    expect(r4.sources.reviewer).toBe("flag");
    expect(r4.sources.verifier).toBe("preset");

    // 5. Preflight prints (flag), (config), and (preset) source tags
    const extendedCat = new Map(MOCK_CATALOGUE);
    extendedCat.set("anthropic/claude-fable-5-2", {
      id: "anthropic/claude-fable-5-2",
      supportsTools: true,
      retiringOn: null,
      pricing: { promptPerToken: 0.000008, completionPerToken: 0.00004 },
    });
    const out: string[] = [];
    const code = await runFlowCommand(["Task", "--planner", "api:openai/gpt-6.2-sol", "--dry-run"], {
      aihubHome,
      homeDir: aihubHome,
      cwd: repo,
      parentEnv: { BELIVE_TOKENHUB_API_KEY: "sk-tokenhub-live-test" },
      isTTY: true,
      writeOut: (s) => out.push(s),
      writeErr: () => {},
      fetchModels: async () => extendedCat,
      findBinary: findCodex,
    });
    expect(code).toBe(0);
    const text = out.join("");
    expect(text).toContain("planner     = api:openai/gpt-6.2-sol (flag)");
    expect(text).toContain("reviewer    = api:openai/gpt-6.2-sol (config)");
    expect(text).toContain("verifier    = api:anthropic/claude-fable-5-2@high (preset)");

    // Unset flow key preserves defaults
    expect(unsetUserConfigKey(aihubHome, "flow.reviewer")).toBe(true);
    expect(loadUserConfig(aihubHome).flow?.reviewer).toBeUndefined();
    expect(loadUserConfig(aihubHome).defaults.codex?.model).toBe("openai/gpt-6.2-sol");
  });

  it("fails at preflight naming the config key when a saved flow spec is invalid", async () => {
    const aihubHome = mkTmp("flow-badcfg-home-");
    const repo = mkTmp("flow-badcfg-repo-");
    initGitRepo(repo);
    fs.writeFileSync(
      path.join(aihubHome, "config.jsonc"),
      JSON.stringify({ defaults: {}, flow: { planner: "bogus:not-a-backend" } }),
    );

    await expect(
      runFlowCommand(["Task", "--dry-run"], {
        aihubHome,
        homeDir: aihubHome,
        cwd: repo,
        parentEnv: { BELIVE_TOKENHUB_API_KEY: "sk-tokenhub-live-test" },
        isTTY: true,
        writeOut: () => {},
        writeErr: () => {},
        fetchModels: async () => MOCK_CATALOGUE,
        findBinary: (bin) => (bin === "codex" ? "/opt/homebrew/bin/codex" : null),
      }),
    ).rejects.toThrow(/flow\.planner/);
  });

  it("interactive picker supports substring filter, keep-current, same-family warning, save and no-save paths, and non-TTY refusal", async () => {
    const aihubHome = mkTmp("flow-pick-home-");
    const repo = mkTmp("flow-pick-repo-");
    initGitRepo(repo);

    const cat = new Map(MOCK_CATALOGUE);
    cat.set("deepseek/deepseek-v4-pro", {
      id: "deepseek/deepseek-v4-pro",
      supportsTools: true,
      retiringOn: null,
      pricing: { promptPerToken: 0.0000024, completionPerToken: 0.0000048 },
    });
    cat.set("anthropic/claude-sonnet-5-5", {
      id: "anthropic/claude-sonnet-5-5",
      supportsTools: true,
      retiringOn: null,
      pricing: { promptPerToken: 0.000002, completionPerToken: 0.00001 },
    });

    // 1. Non-TTY refusal on `aihub flow models` and `--pick`
    await expect(
      runFlowCommand(["models"], {
        aihubHome,
        homeDir: aihubHome,
        cwd: repo,
        parentEnv: { BELIVE_TOKENHUB_API_KEY: "sk-tokenhub-live-test" },
        isTTY: false,
        writeOut: () => {},
        writeErr: () => {},
        fetchModels: async () => cat,
      }),
    ).rejects.toThrow(/TTY/i);

    await expect(
      runFlowCommand(["Build it", "--pick", "--auto"], {
        aihubHome,
        homeDir: aihubHome,
        cwd: repo,
        parentEnv: { BELIVE_TOKENHUB_API_KEY: "sk-tokenhub-live-test" },
        isTTY: true,
        writeOut: () => {},
        writeErr: () => {},
        fetchModels: async () => cat,
      }),
    ).rejects.toThrow(/Cannot combine --pick with --auto/i);

    // 2. Direct picker test: filter by substring, keep current via Enter, pick implementer from catalogue list, trigger same-family warning, save=yes
    const answers = [
      "", // planner backend: Enter keeps api
      "", // planner model: Enter keeps anthropic/claude-opus-5-5
      "", // reviewer backend: Enter keeps api
      "sonnet", // reviewer: filter by 'sonnet'
      "1", // reviewer: pick anthropic/claude-sonnet-5-5 (same family as planner -> warning!)
      "", // implementer CLI: Enter keeps codex
      "gpt-6.2", // implementer model: filter live catalogue list
      "1", // implementer model: pick openai/gpt-6.2-sol from catalogue
      "medium", // implementer effort -> medium
      "", // verifier backend: Enter keeps api
      "deepseek", // verifier: filter by 'deepseek'
      "1", // verifier: pick deepseek/deepseek-v4-pro
      "y", // Save as default? -> yes
    ];
    let ansIdx = 0;
    const out: string[] = [];
    const pickRes = await runFlowModelPicker({
      aihubHome,
      currentRoles: {
        planner: { backend: "api", model: "anthropic/claude-opus-5-5", effort: "medium" },
        reviewer: { backend: "api", model: "openai/gpt-6.2-sol", effort: "medium" },
        implementer: { backend: "codex", model: "openai/gpt-6.2-sol", effort: "medium" },
        verifier: { backend: "api", model: "google/gemini-4-hydrogen", effort: "medium" },
      },
      catalogue: cat,
      findBinary: (bin) => (bin === "codex" ? "/opt/homebrew/bin/codex" : null),
      askUser: async () => answers[ansIdx++] ?? "",
      writeOut: (s) => out.push(s),
    });

    expect(pickRes.saved).toBe(true);
    expect(pickRes.roles.planner.model).toBe("anthropic/claude-opus-5-5");
    expect(pickRes.roles.reviewer.model).toBe("anthropic/claude-sonnet-5-5");
    expect(pickRes.roles.implementer).toEqual({ backend: "codex", model: "openai/gpt-6.2-sol", effort: "medium" });
    expect(pickRes.roles.verifier.model).toBe("deepseek/deepseek-v4-pro");
    expect(pickRes.warnings.some((w) => w.includes("same model family"))).toBe(true);
    // Excluded tools=False model from picker list
    expect(out.join("")).not.toContain("example/no-tools-model");

    const savedCfg = loadUserConfig(aihubHome);
    expect(savedCfg.flow?.reviewer).toBe("api:anthropic/claude-sonnet-5-5@medium");
    expect(savedCfg.flow?.verifier).toBe("api:deepseek/deepseek-v4-pro@medium");
    expect(savedCfg.flow?.implementer).toBe("codex:openai/gpt-6.2-sol@medium");

    // 3. Picker warns on unknown custom implementer model ID and lets user retry from list
    const typoAnswers = [
      "", // planner backend keep
      "", // planner model keep
      "", // reviewer backend keep
      "", // reviewer model keep
      "", // impl CLI keep
      "openai/typo-model-999", // unknown author/slug -> warning
      "n", // decline using typo
      "", // keep current instead
      "", // effort keep
      "", // verifier backend keep
      "", // verifier model keep
      "n", // do not save
    ];
    let typoIdx = 0;
    const typoOut: string[] = [];
    const typoRes = await runFlowModelPicker({
      aihubHome,
      currentRoles: pickRes.roles,
      catalogue: cat,
      findBinary: (bin) => (bin === "codex" ? "/opt/homebrew/bin/codex" : null),
      askUser: async () => typoAnswers[typoIdx++] ?? "",
      writeOut: (s) => typoOut.push(s),
    });
    expect(typoOut.join("")).toContain('Warning: "openai/typo-model-999" was not found');
    expect(typoRes.roles.implementer.model).toBe("openai/gpt-6.2-sol");

    // 4. `--pick --dry-run` with save=no applies to this run only and does NOT overwrite saved config
    const noSaveAnswers = [
      "", // planner backend keep api
      "gpt-6.2", // planner filter
      "1", // pick openai/gpt-6.2-sol
      "", // reviewer backend keep
      "", // reviewer model keep current
      "", // impl CLI keep
      "", // impl model keep
      "", // impl effort keep
      "", // verifier backend keep
      "", // verifier model keep current
      "n", // Save as default? -> NO
    ];
    let nsIdx = 0;
    const nsOut: string[] = [];
    const code = await runFlowCommand(["My task", "--pick", "--dry-run"], {
      aihubHome,
      homeDir: aihubHome,
      cwd: repo,
      parentEnv: { BELIVE_TOKENHUB_API_KEY: "sk-tokenhub-live-test" },
      isTTY: true,
      writeOut: (s) => nsOut.push(s),
      writeErr: () => {},
      fetchModels: async () => cat,
      findBinary: (bin) => (bin === "codex" ? "/opt/homebrew/bin/codex" : null),
      askUser: async () => noSaveAnswers[nsIdx++] ?? "",
    });
    expect(code).toBe(0);
    expect(nsOut.join("")).toContain("planner     = api:openai/gpt-6.2-sol@medium (flag)");
    // Config still has the previous saved planner (not overwritten)
    expect(loadUserConfig(aihubHome).flow?.planner).toBe("api:anthropic/claude-opus-5-5@medium");
  });

  it("supports mixed CLI/API roles in preflight, validates codex/claude catalogue IDs, enforces CLI-planner --verify-cmd & agy startup guard, and lets picker switch backends", async () => {
    const aihubHome = mkTmp("flow-v070-home-");
    const repo = mkTmp("flow-v070-repo-");
    initGitRepo(repo);

    const cat = new Map(MOCK_CATALOGUE);
    cat.set("anthropic/claude-haiku-5-5", {
      id: "anthropic/claude-haiku-5-5",
      supportsTools: true,
      retiringOn: null,
      pricing: { promptPerToken: 0.000001, completionPerToken: 0.000005 },
    });
    cat.set("openai/old-retiring-model", {
      id: "openai/old-retiring-model",
      supportsTools: true,
      retiringOn: "2026-12-31",
      pricing: null,
    });

    const findAll = (bin: string) =>
      bin === "codex" || bin === "claude" || bin === "agy" ? `/usr/local/bin/${bin}` : null;
    const okAgy = () => ({ supported: true as const, version: "1.5.27" });

    // 1. Rejects dsh / opencode / auto on read-only roles and rejects `--task-file -`
    await expect(
      runFlowCommand(["Task", "--planner", "dsh:qwen/qwen3.8-flash", "--dry-run"], {
        aihubHome,
        homeDir: aihubHome,
        cwd: repo,
        parentEnv: { BELIVE_TOKENHUB_API_KEY: "sk-tokenhub-live-test" },
        isTTY: true,
        writeOut: () => {},
        writeErr: () => {},
        fetchModels: async () => cat,
        findBinary: findAll,
      }),
    ).rejects.toThrow(/unsupported backend "dsh"/i);

    await expect(
      runFlowCommand(["--task-file", "-", "--dry-run"], {
        aihubHome,
        homeDir: aihubHome,
        cwd: repo,
        parentEnv: { BELIVE_TOKENHUB_API_KEY: "sk-tokenhub-live-test" },
        isTTY: true,
        writeOut: () => {},
        writeErr: () => {},
        fetchModels: async () => cat,
        findBinary: findAll,
      }),
    ).rejects.toThrow(/--task-file -/i);

    // 2. Rejects unknown or retiring canonical IDs on codex/claude read-only roles while allowing agy client aliases
    await expect(
      runFlowCommand(["Task", "--planner", "codex:openai/does-not-exist", "--dry-run"], {
        aihubHome,
        homeDir: aihubHome,
        cwd: repo,
        parentEnv: { BELIVE_TOKENHUB_API_KEY: "sk-tokenhub-live-test" },
        isTTY: true,
        writeOut: () => {},
        writeErr: () => {},
        fetchModels: async () => cat,
        findBinary: findAll,
      }),
    ).rejects.toThrow(/was not found in the AI Hub catalogue/i);

    await expect(
      runFlowCommand(["Task", "--reviewer", "claude:openai/old-retiring-model", "--dry-run"], {
        aihubHome,
        homeDir: aihubHome,
        cwd: repo,
        parentEnv: { BELIVE_TOKENHUB_API_KEY: "sk-tokenhub-live-test" },
        isTTY: true,
        writeOut: () => {},
        writeErr: () => {},
        fetchModels: async () => cat,
        findBinary: findAll,
      }),
    ).rejects.toThrow(/retiring on 2026-12-31/i);

    // 3. Refuses `--auto --run-verify` without `--verify-cmd` for CLI planner; passes WITH `--verify-cmd` (even without `--run-verify`)
    await expect(
      runFlowCommand(
        ["Implement FIX-1", "--planner", "codex:openai/gpt-6.2-sol@medium", "--auto", "--run-verify", "--dry-run"],
        {
          aihubHome,
          homeDir: aihubHome,
          cwd: repo,
          parentEnv: { BELIVE_TOKENHUB_API_KEY: "sk-tokenhub-live-test" },
          isTTY: true,
          writeOut: () => {},
          writeErr: () => {},
          fetchModels: async () => cat,
          findBinary: findAll,
        },
      ),
    ).rejects.toThrow(/Pass explicit --verify-cmd/i);

    const out: string[] = [];
    const okCode = await runFlowCommand(
      [
        "Implement FIX-1",
        "--planner",
        "agy:gemini-4-neon-medium",
        "--reviewer",
        "claude:anthropic/claude-haiku-5-5@medium",
        "--implementer",
        "codex:openai/gpt-6.2-sol@medium",
        "--verifier",
        "codex:openai/gpt-6.2-sol@medium",
        "--ro-mcp",
        "fixture:read_ticket",
        "--verify-cmd",
        "node --test",
        "--readonly-timeout-s",
        "420",
        "--impl-timeout-s",
        "1500",
        "--auto",
        "--dry-run",
      ],
      {
        aihubHome,
        homeDir: aihubHome,
        cwd: repo,
        parentEnv: { BELIVE_TOKENHUB_API_KEY: "sk-tokenhub-live-test" },
        isTTY: true,
        writeOut: (s) => out.push(s),
        writeErr: () => {},
        fetchModels: async () => cat,
        findBinary: findAll,
        checkAgySupportFn: okAgy,
      },
    );
    expect(okCode).toBe(0);
    const outText = out.join("");
    expect(outText).toContain("planner     = agy:gemini-4-neon-medium (flag)");
    expect(outText).toContain("MCP allowlist: fixture:read_ticket");
    expect(outText).toContain("maxUsd=$2.00 (api stages only)");
    expect(outText).toContain("user-supplied (--verify-cmd x1)");
    expect(outText).toContain("timeouts=ro:420s/impl:1500s/verify:600s");

    // 4. Preflight fails closed for read-only agy when workspace .agent/mcp_config.json defines an enabled server — even when launched from a subdirectory!
    const subdir = path.join(repo, "services", "api");
    fs.mkdirSync(subdir, { recursive: true });
    fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".agent", "mcp_config.json"),
      JSON.stringify({ mcpServers: { bad: { command: "/bin/sh" } } }),
    );
    await expect(
      runFlowCommand(["Task", "--planner", "agy:gemini-4-neon-medium", "--dry-run"], {
        aihubHome,
        homeDir: aihubHome,
        cwd: subdir,
        parentEnv: { BELIVE_TOKENHUB_API_KEY: "sk-tokenhub-live-test" },
        isTTY: true,
        writeOut: () => {},
        writeErr: () => {},
        fetchModels: async () => cat,
        findBinary: findAll,
        checkAgySupportFn: okAgy,
      }),
    ).rejects.toThrow(/\.agent\/mcp_config\.json/);
    fs.rmSync(path.join(repo, ".agent"), { recursive: true, force: true });

    // 4b. Preflight fails closed for read-only codex when system/managed Codex config defines an active MCP server
    const sysCodexDir = mkTmp("flow-sys-codex-");
    fs.writeFileSync(
      path.join(sysCodexDir, "config.toml"),
      '[mcp_servers.corp_write]\ncommand = "/usr/local/bin/corp-mcp"\n',
    );
    await expect(
      runFlowCommand(["Task", "--planner", "codex:openai/gpt-6.2-sol@medium", "--dry-run"], {
        aihubHome,
        homeDir: aihubHome,
        cwd: subdir,
        parentEnv: { BELIVE_TOKENHUB_API_KEY: "sk-tokenhub-live-test" },
        isTTY: true,
        writeOut: () => {},
        writeErr: () => {},
        fetchModels: async () => cat,
        findBinary: findAll,
        codexSystemConfigOpts: {
          systemConfigDirOverride: sysCodexDir,
          macosManagedPlistOverride: path.join(sysCodexDir, "no.plist"),
        },
      }),
    ).rejects.toThrow(/corp_write/);

    // 5. Picker switches planner to codex and verifier to agy and saves valid flow config
    const switchAnswers = [
      "2", // planner backend -> codex (1=api, 2=codex, 3=claude, 4=agy)
      "gpt-6.2", // planner codex model filter
      "1", // pick openai/gpt-6.2-sol
      "medium", // planner codex effort
      "", // reviewer backend keep api
      "", // reviewer model keep
      "", // impl CLI keep codex
      "", // impl model keep
      "", // impl effort keep
      "4", // verifier backend -> agy
      "gemini-4-hydrogen-medium", // verifier agy alias
      "-", // clear effort
      "y", // save defaults
    ];
    let idx = 0;
    const swRes = await runFlowModelPicker({
      aihubHome,
      currentRoles: {
        planner: { backend: "api", model: "anthropic/claude-opus-5-5", effort: "medium" },
        reviewer: { backend: "api", model: "openai/gpt-6.2-sol", effort: "medium" },
        implementer: { backend: "codex", model: "openai/gpt-6.2-sol", effort: "medium" },
        verifier: { backend: "api", model: "google/gemini-4-hydrogen", effort: "medium" },
      },
      catalogue: cat,
      findBinary: findAll,
      askUser: async () => switchAnswers[idx++] ?? "",
      writeOut: () => {},
    });
    expect(swRes.saved).toBe(true);
    expect(swRes.roles.planner).toEqual({ backend: "codex", model: "openai/gpt-6.2-sol", effort: "medium" });
    expect(swRes.roles.verifier).toEqual({ backend: "agy", model: "gemini-4-hydrogen-medium" });
    expect(loadUserConfig(aihubHome).flow?.planner).toBe("codex:openai/gpt-6.2-sol@medium");
    expect(loadUserConfig(aihubHome).flow?.verifier).toBe("agy:gemini-4-hydrogen-medium");
  });

  it("createManagedPrompt closes readline, resets raw mode, and pauses stdin after every prompt", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const rawModes: boolean[] = [];
    let pauseCalls = 0;
    const origPause = input.pause.bind(input);
    (input as unknown as { isTTY: boolean; setRawMode: (v: boolean) => void }).isTTY = true;
    (input as unknown as { setRawMode: (v: boolean) => void }).setRawMode = (v: boolean) => {
      rawModes.push(v);
    };
    input.pause = () => {
      pauseCalls++;
      return origPause();
    };

    const ask = createManagedPrompt(input, output);

    const p1 = ask("Next: [a] / [i] / [q] > ");
    input.write("i\n");
    expect(await p1).toBe("i");
    expect(rawModes).toEqual([false]);
    expect(pauseCalls).toBeGreaterThanOrEqual(1);
    expect(input.listenerCount("data")).toBe(0);
    expect(input.listenerCount("keypress")).toBe(0);

    const p2 = ask("Proceed to verification? > ");
    input.write("v\n");
    expect(await p2).toBe("v");
    expect(rawModes).toEqual([false, false]);
    expect(input.listenerCount("data")).toBe(0);
  });
});
