import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { runFlowCommand } from "../src/commands/flow.js";
import type { CatalogueModelInfo } from "../src/flow/api-runner.js";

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
      supportsTools: false,
      retiringOn: null,
      pricing: { promptPerToken: 0.0000015, completionPerToken: 0.0000075 },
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
    expect(presetsOut).toContain("google/gemini-4-argon");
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
    expect(out.join("")).toContain("workspace-write");
    // Dry run must not create ~/.aihub/runs
    expect(fs.existsSync(path.join(aihubHome, "runs"))).toBe(false);

    // Reject tools=False model (google/gemini-4-hydrogen)
    await expect(
      runFlowCommand(["Add feature", "--verifier", "api:google/gemini-4-hydrogen", "--dry-run"], {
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
});
