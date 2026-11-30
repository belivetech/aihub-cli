import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { buildAgyInvocation } from "../src/adapters/agy.js";
import { buildClaudeInvocation } from "../src/adapters/claude.js";
import { buildCodexInvocation } from "../src/adapters/codex.js";
import { buildDshInvocation } from "../src/adapters/dsh.js";
import { buildOpenCodeInvocation } from "../src/adapters/opencode.js";
import { resolveTargetEnv } from "../src/credentials.js";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const cliDistPath = path.join(repoRoot, "dist", "cli.js");
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aihub-reg-s4-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("QA S4 regressions (AIHUB-CLI-1 & AIHUB-CLI-2)", () => {
  it("AIHUB-CLI-1: exits cleanly without an unhandled EPIPE stack trace when stdout closes early", async () => {
    if (!fs.existsSync(cliDistPath)) {
      execFileSync("npm", ["run", "build"], { cwd: repoRoot, stdio: "ignore" });
    }
    const stderrChunks: string[] = [];
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const child = spawn(process.execPath, [cliDistPath, "--help"], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      child.stdout.once("data", () => {
        child.stdout.destroy();
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderrChunks.push(chunk.toString("utf8"));
      });
      child.on("error", reject);
      child.on("close", (code) => resolve(code));
    });

    const stderr = stderrChunks.join("");
    expect(stderr).not.toMatch(/EPIPE|Unhandled|Error:/i);
    expect(exitCode).toBe(0);
  });

  it("AIHUB-CLI-2: all five adapter builders default omitted forwardedArgs to [] without throwing", () => {
    const dir = makeTempDir();
    const aihubHome = path.join(dir, ".aihub");
    const homeDir = path.join(dir, "home");
    const cwd = path.join(dir, "work");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });

    const target = resolveTargetEnv({}, {});
    const apiKey = "sk-tokenhub-s4-test-key";

    const claude = buildClaudeInvocation({
      target,
      apiKey,
      homeDir,
      cwd,
      parentEnv: {},
      managedDirOverride: path.join(dir, "managed-empty"),
    });
    expect(Array.isArray(claude.args)).toBe(true);

    const codex = buildCodexInvocation({
      aihubHome,
      target,
      apiKey,
      parentEnv: {},
    });
    expect(codex.args).toContain("-m");

    const dsh = buildDshInvocation({
      aihubHome,
      target,
      apiKey,
      parentEnv: {},
    });
    try {
      expect(Array.isArray(dsh.args)).toBe(true);
    } finally {
      dsh.cleanup();
    }

    const opencode = buildOpenCodeInvocation({
      target,
      apiKey,
      parentEnv: {},
    });
    expect(opencode.args).toEqual([]);

    const agy = buildAgyInvocation({
      aihubHome,
      homeDir,
      cwd,
      target,
      apiKey,
      installedVersion: "1.5.0",
      parentEnv: {},
    });
    try {
      expect(agy.args).toContain("--settings");
    } finally {
      agy.cleanup();
    }
  });
});
