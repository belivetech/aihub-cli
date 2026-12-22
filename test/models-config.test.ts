import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildAgyInvocation } from "../src/adapters/agy.js";
import { buildClaudeInvocation } from "../src/adapters/claude.js";
import { runCli } from "../src/cli.js";
import {
  configFilePath,
  initUserConfigFile,
  loadUserConfig,
  setUserConfigKey,
  stripJsonc,
  unsetUserConfigKey,
} from "../src/config.js";
import { resolveTargetEnv } from "../src/credentials.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aihub-models-cfg-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("aihub config & JSONC", () => {
  it("strips // and /* */ comments and trailing commas while preserving strings", () => {
    const raw = `
      // top comment
      {
        "url": "https://example.com//keep", /* inline comment */
        "defaults": {
          // "model": "commented/out",
          "opencode": { "model": "qwen/qwen3.8-max", },
        },
      }
    `;
    expect(JSON.parse(stripJsonc(raw))).toEqual({
      url: "https://example.com//keep",
      defaults: { opencode: { model: "qwen/qwen3.8-max" } },
    });
  });

  it("initializes a commented 0600 config.jsonc with tiered claude notes and parses uncommented edits", async () => {
    const aihubHome = path.join(makeTempDir(), ".aihub");
    const out: string[] = [];
    expect(
      await runCli(["config", "init"], {
        env: { AIHUB_HOME: aihubHome },
        writeStdout: (s) => out.push(s),
      }),
    ).toBe(0);

    const cfgPath = configFilePath(aihubHome);
    expect(cfgPath.endsWith("config.jsonc")).toBe(true);
    expect(fs.statSync(cfgPath).mode & 0o777).toBe(0o600);
    const content = fs.readFileSync(cfgPath, "utf8");
    expect(content).toContain("Built-in tiers: opus-5-6 / sonnet-5-6 / haiku-5-5 / fable-5-2.");
    expect(loadUserConfig(aihubHome)).toEqual({ defaults: {} });

    // Second init without --force does not overwrite
    expect(initUserConfigFile(aihubHome, false).created).toBe(false);

    // Uncomment claude.effort and agy.effort directly in the JSONC file
    const edited = content
      .replace('// "effort": "high"', '"effort": "high"')
      .replace('// "effort": "medium"', '"effort": "high"');
    fs.writeFileSync(cfgPath, edited, { mode: 0o600 });
    expect(loadUserConfig(aihubHome)).toEqual({
      defaults: {
        claude: { effort: "high" },
        agy: { effort: "high" },
      },
    });
  });

  it("falls back to legacy config.json when config.jsonc is absent and prefers config.jsonc when both exist", () => {
    const aihubHome = path.join(makeTempDir(), ".aihub");
    fs.mkdirSync(aihubHome, { recursive: true, mode: 0o700 });
    const legacyPath = path.join(aihubHome, "config.json");
    fs.writeFileSync(
      legacyPath,
      '// legacy jsonc\n{ "defaults": { "opencode": { "model": "qwen/qwen3.8-flash" } } }\n',
      { mode: 0o600 },
    );
    expect(configFilePath(aihubHome)).toBe(legacyPath);
    expect(loadUserConfig(aihubHome)).toEqual({
      defaults: { opencode: { model: "qwen/qwen3.8-flash" } },
    });

    const jsoncPath = path.join(aihubHome, "config.jsonc");
    fs.writeFileSync(
      jsoncPath,
      '// preferred jsonc\n{ "defaults": { "opencode": { "model": "qwen/qwen3.8-max" } } }\n',
      { mode: 0o600 },
    );
    expect(configFilePath(aihubHome)).toBe(jsoncPath);
    expect(loadUserConfig(aihubHome)).toEqual({
      defaults: { opencode: { model: "qwen/qwen3.8-max" } },
    });
  });

  it("stores, shows effective table, and unsets per-harness model and effort defaults", async () => {
    const aihubHome = path.join(makeTempDir(), ".aihub");

    const showDefault: string[] = [];
    expect(
      await runCli(["config", "show"], {
        env: { AIHUB_HOME: aihubHome },
        writeStdout: (s) => showDefault.push(s),
      }),
    ).toBe(0);
    const defaultTable = showDefault.join("");
    expect(defaultTable).toContain("tiered (opus-5-6 / sonnet-5-6 / haiku-5-5 / fable-5-2)");
    expect(defaultTable).toContain("built-in");

    expect(
      await runCli(["config", "set", "opencode.model", "qwen/qwen3.8-max"], {
        env: { AIHUB_HOME: aihubHome },
        writeStdout: () => {},
      }),
    ).toBe(0);
    expect(
      await runCli(["config", "set", "claude.effort", "max"], {
        env: { AIHUB_HOME: aihubHome },
        writeStdout: () => {},
      }),
    ).toBe(0);
    expect(
      await runCli(["config", "set", "agy.effort", "high"], {
        env: { AIHUB_HOME: aihubHome },
        writeStdout: () => {},
      }),
    ).toBe(0);

    const showSet: string[] = [];
    expect(
      await runCli(["config"], {
        env: { AIHUB_HOME: aihubHome },
        writeStdout: (s) => showSet.push(s),
      }),
    ).toBe(0);
    const setTable = showSet.join("");
    expect(setTable).toContain("qwen/qwen3.8-max");
    expect(setTable).toContain("config.json");

    expect(unsetUserConfigKey(aihubHome, "claude.effort")).toBe(true);
    expect(unsetUserConfigKey(aihubHome, "claude.effort")).toBe(false);
    expect(loadUserConfig(aihubHome).defaults.claude).toBeUndefined();
  });

  it("rejects invalid config keys and unsupported effort values", () => {
    const aihubHome = path.join(makeTempDir(), ".aihub");
    expect(() => setUserConfigKey(aihubHome, "badkey", "x")).toThrow(/Expected "<harness>\.model"/);
    expect(() => setUserConfigKey(aihubHome, "opencode.effort", "high")).toThrow(/not supported/);
    expect(() => setUserConfigKey(aihubHome, "claude.effort", "xhigh")).toThrow(/low, medium, high, max/);
    expect(() => setUserConfigKey(aihubHome, "codex.effort", "ultra")).toThrow(/low, medium, high, xhigh/);
    expect(() => setUserConfigKey(aihubHome, "agy.effort", "max")).toThrow(/low, medium, high, xhigh/);
  });

  it("wires claude.effort and agy.effort only when explicitly set", () => {
    const dir = makeTempDir();
    const target = resolveTargetEnv({}, {});

    const claudeDefault = buildClaudeInvocation({
      target,
      apiKey: "sk-tokenhub-test-1",
      parentEnv: {},
      cwd: dir,
      homeDir: dir,
      platform: "darwin",
      managedDirOverride: path.join(dir, "managed-empty"),
      forwardedArgs: [],
    });
    expect(claudeDefault.env.CLAUDE_CODE_EFFORT_LEVEL).toBeUndefined();

    const claudeHigh = buildClaudeInvocation({
      target,
      apiKey: "sk-tokenhub-test-1",
      effort: "high",
      parentEnv: {},
      cwd: dir,
      homeDir: dir,
      platform: "darwin",
      managedDirOverride: path.join(dir, "managed-empty"),
      forwardedArgs: [],
    });
    expect(claudeHigh.env.CLAUDE_CODE_EFFORT_LEVEL).toBe("high");

    const agyEffort = buildAgyInvocation({
      aihubHome: path.join(dir, ".aihub"),
      homeDir: dir,
      cwd: dir,
      target,
      apiKey: "sk-tokenhub-test-1",
      effort: "high",
      parentEnv: {},
      forwardedArgs: [],
    });
    expect(agyEffort.args).toContain("--model");
    expect(agyEffort.args).toContain("gemini-4-argon");
    expect(agyEffort.args).toContain("--effort");
    expect(agyEffort.args).toContain("high");
  });

  it("applies saved default model to launcher unless overridden by --model", async () => {
    const dir = makeTempDir();
    const aihubHome = path.join(dir, ".aihub");
    const binDir = path.join(dir, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const dumpPath = path.join(dir, "opencode-env.json");
    const stub = path.join(binDir, "opencode");
    fs.writeFileSync(
      stub,
      `#!/usr/bin/env node\nconst fs = require('fs');\nfs.writeFileSync(${JSON.stringify(dumpPath)}, process.env.OPENCODE_CONFIG_CONTENT || '');\n`,
      { mode: 0o755 },
    );

    setUserConfigKey(aihubHome, "opencode.model", "qwen/qwen3.8-max");
    const env = {
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      AIHUB_HOME: aihubHome,
      BELIVE_TOKENHUB_API_KEY: "sk-tokenhub-cfg-test-123",
    };

    expect(await runCli(["opencode"], { env, cwd: dir })).toBe(0);
    const fromDefault = JSON.parse(fs.readFileSync(dumpPath, "utf8")) as { model: string };
    expect(fromDefault.model).toBe("tokenhub/qwen/qwen3.8-max");

    expect(await runCli(["opencode", "--model", "deepseek/deepseek-v4.1-flash-1017"], { env, cwd: dir })).toBe(0);
    const fromFlag = JSON.parse(fs.readFileSync(dumpPath, "utf8")) as { model: string };
    expect(fromFlag.model).toBe("tokenhub/deepseek/deepseek-v4.1-flash-1017");
  });
});

describe("aihub models", () => {
  it("lists, filters (--tools, --active, --family), displays CAPS, and outputs JSON from GET /api/v1/models without needing an API key", async () => {
    const server = http.createServer((req, res) => {
      if (req.url === "/api/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              {
                id: "qwen/qwen3.8-flash",
                name: "Qwen3.8 Flash",
                context_length: 1000000,
                pricing: { prompt: "0.0000002", completion: "0.0000008" },
                supported_parameters: ["tools", "reasoning_effort"],
                architecture: { input_modalities: ["text", "image"] },
              },
              {
                id: "deepseek/deepseek-v4-pro",
                name: "DeepSeek V4 Pro",
                context_length: 128000,
                pricing: { prompt: "0.000001", completion: "0.000002" },
                supported_parameters: ["tools"],
                retiring_on: "2026-12-31",
              },
              {
                id: "kling/video-gen",
                name: "Kling Video",
                pricing: { prompt: "   ", completion: false },
                supported_parameters: [],
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const origin = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

    try {
      const tableOut: string[] = [];
      expect(
        await runCli(["models", "--base-url", origin], {
          env: {},
          writeStdout: (s) => tableOut.push(s),
        }),
      ).toBe(0);
      const table = tableOut.join("");
      expect(table).toContain("CAPS");
      expect(table).toContain("tools,effort,vision");
      expect(table).toContain("deepseek/deepseek-v4-pro");
      expect(table).toContain("qwen/qwen3.8-flash");
      expect(table).toContain("kling/video-gen");
      expect(table).toContain("1M");
      expect(table).toContain("128K");
      expect(table).toContain("$0.20 / $0.80");
      expect(table).toContain("retiring 2026-12-31");

      const filteredOut: string[] = [];
      expect(
        await runCli(["models", "--tools", "--active", "--family", "qwen", "--base-url", origin, "--json"], {
          env: {},
          writeStdout: (s) => filteredOut.push(s),
        }),
      ).toBe(0);
      const parsed = JSON.parse(filteredOut.join("")) as Array<{
        id: string;
        capabilities: { tools: boolean; reasoning_effort: boolean; vision: boolean };
      }>;
      expect(parsed.map((m) => m.id)).toEqual(["qwen/qwen3.8-flash"]);
      expect(parsed[0]?.capabilities).toEqual({ tools: true, reasoning_effort: true, vision: true });

      const activeToolsOut: string[] = [];
      expect(
        await runCli(["models", "--tools", "--active", "--base-url", origin, "--json"], {
          env: {},
          writeStdout: (s) => activeToolsOut.push(s),
        }),
      ).toBe(0);
      const activeTools = JSON.parse(activeToolsOut.join("")) as Array<{ id: string }>;
      expect(activeTools.map((m) => m.id)).toEqual(["qwen/qwen3.8-flash"]);

      const klingOut: string[] = [];
      expect(
        await runCli(["models", "--family", "kling", "--base-url", origin, "--json"], {
          env: {},
          writeStdout: (s) => klingOut.push(s),
        }),
      ).toBe(0);
      const klingParsed = JSON.parse(klingOut.join("")) as Array<{ id: string; pricing?: unknown }>;
      expect(klingParsed[0]?.pricing).toBeUndefined();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("supports setting, showing, and unsetting mcp.reviewer and mcp.verifier defaults", async () => {
    const dir = makeTempDir();
    const aihubHome = path.join(dir, ".aihub");
    const env = { AIHUB_HOME: aihubHome };

    expect(await runCli(["config", "set", "mcp.reviewer", "openai/gpt-6.3-astra@medium"], { env, writeStdout: () => {} })).toBe(0);
    expect(await runCli(["config", "set", "mcp.verifier", "google/gemini-4-hydrogen@medium"], { env, writeStdout: () => {} })).toBe(0);

    const showOut: string[] = [];
    expect(await runCli(["config", "show"], { env, writeStdout: (s) => showOut.push(s) })).toBe(0);
    const shown = showOut.join("");
    expect(shown).toContain("MCP defaults");
    expect(shown).toContain("mcp.reviewer      openai/gpt-6.3-astra@medium");
    expect(shown).toContain("mcp.verifier      google/gemini-4-hydrogen@medium");

    expect(await runCli(["config", "unset", "mcp.reviewer"], { env, writeStdout: () => {} })).toBe(0);
    const showAfter: string[] = [];
    expect(await runCli(["config", "show"], { env, writeStdout: (s) => showAfter.push(s) })).toBe(0);
    expect(showAfter.join("")).not.toContain("mcp.reviewer");
    expect(showAfter.join("")).toContain("mcp.verifier");
  });
});
