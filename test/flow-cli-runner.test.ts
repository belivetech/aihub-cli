import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  extractCodexMcpServerBlocks,
  headlessPermissionSummary,
  inspectAgyWorkspaceStartupSources,
  inspectCodexSystemAndManagedConfig,
  parseAgyStreamJsonOutput,
  parseCodexTomlDocument,
  prepareAgyReadOnlyHome,
  prepareClaudeReadOnlyMcpConfig,
  prepareCodexReadOnlyHome,
  runCliStage,
  runReadOnlyCliStage,
  runVerificationCommand,
  supportsBoundedHeadlessEdit,
  verifyEffectiveCodexReadOnlyConfig,
} from "../src/flow/cli-runner.js";
import { resolveTargetEnv } from "../src/credentials.js";

const tmpDirs: string[] = [];
function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeStubBin(dir: string, name: string, scriptBody: string): string {
  const binPath = path.join(dir, name);
  fs.writeFileSync(binPath, `#!/bin/sh\n${scriptBody}\n`, { mode: 0o755 });
  return binPath;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("flow cli-runner", () => {
  it("declares bounded headless edit support only for verified CLIs", () => {
    expect(supportsBoundedHeadlessEdit("codex")).toBe(true);
    expect(supportsBoundedHeadlessEdit("claude")).toBe(true);
    expect(supportsBoundedHeadlessEdit("agy")).toBe(true);
    expect(supportsBoundedHeadlessEdit("dsh")).toBe(false);
    expect(supportsBoundedHeadlessEdit("opencode")).toBe(false);
    expect(headlessPermissionSummary("codex")).toContain("workspace-write");
    expect(headlessPermissionSummary("claude")).toContain("acceptEdits");
    expect(headlessPermissionSummary("agy")).toContain("accept-edits");
  });

  it("passes workspace-write sandbox for headless codex and scrubs captured logs", async () => {
    const tmp = mkTmp("cli-runner-");
    const aihubHome = path.join(tmp, "aihub-home");
    const repo = path.join(tmp, "repo");
    fs.mkdirSync(repo, { recursive: true });
    const argsOut = path.join(tmp, "args.txt");
    const bin = makeStubBin(
      tmp,
      "codex",
      `printf '%s\n' "$@" > "${argsOut}"\necho "ran with sk-tokenhub-live-leak123"`,
    );

    const res = await runCliStage({
      role: { backend: "codex", model: "openai/gpt-6.2-sol", effort: "low" },
      binPath: bin,
      aihubHome,
      repoRoot: repo,
      isGitRepo: true,
      target: resolveTargetEnv({}, {}),
      apiKey: "sk-tokenhub-live-leak123",
      prompt: "Implement the plan",
      interactive: false,
      supportsCodexNoDaemon: true,
    });

    expect(res.exitCode).toBe(0);
    expect(res.output).not.toContain("sk-tokenhub-live-leak123");
    expect(res.output).toContain("[REDACTED]");
    const capturedArgs = fs.readFileSync(argsOut, "utf8").trim().split("\n");
    expect(capturedArgs).toContain("exec");
    expect(capturedArgs).toContain("-s");
    expect(capturedArgs).toContain("workspace-write");
    expect(capturedArgs).toContain("Implement the plan");
  });

  it("passes --permission-mode acceptEdits for headless claude and rejects headless opencode", async () => {
    const tmp = mkTmp("cli-runner-");
    const aihubHome = path.join(tmp, "aihub-home");
    const repo = path.join(tmp, "repo");
    fs.mkdirSync(repo, { recursive: true });
    const argsOut = path.join(tmp, "claude-args.txt");
    const bin = makeStubBin(tmp, "claude", `printf '%s\n' "$@" > "${argsOut}"\necho "done"`);

    const res = await runCliStage({
      role: { backend: "claude", model: "anthropic/claude-opus-5-5", effort: "medium" },
      binPath: bin,
      aihubHome,
      homeDir: tmp,
      repoRoot: repo,
      isGitRepo: true,
      target: resolveTargetEnv({}, {}),
      apiKey: "sk-tokenhub-live-testkey",
      prompt: "Build it",
      interactive: false,
    });

    expect(res.exitCode).toBe(0);
    const capturedArgs = fs.readFileSync(argsOut, "utf8").trim().split("\n");
    expect(capturedArgs).toContain("-p");
    expect(capturedArgs).toContain("--permission-mode");
    expect(capturedArgs).toContain("acceptEdits");

    await expect(
      runCliStage({
        role: { backend: "opencode", model: "deepseek/deepseek-v4-pro" },
        binPath: bin,
        aihubHome,
        repoRoot: repo,
        isGitRepo: true,
        target: resolveTargetEnv({}, {}),
        apiKey: "sk-tokenhub-live-testkey",
        prompt: "Build it",
        interactive: false,
      }),
    ).rejects.toThrow(/--interactive-impl/i);
  });

  it("enforces verification command timeout and 16 KB output truncation cap", async () => {
    const repo = mkTmp("verify-cmd-");
    // 1. Output cap test (> 24 KB stdout)
    const big = await runVerificationCommand(
      `node -e "process.stdout.write('A'.repeat(12000) + 'MIDDLE' + 'Z'.repeat(12000))"`,
      { cwd: repo, timeoutMs: 10_000 },
    );
    expect(big.exitCode).toBe(0);
    expect(big.timedOut).toBe(false);
    expect(big.truncated).toBe(true);
    expect(big.output).toContain("TRUNCATED");
    expect(big.output.startsWith("AAAA")).toBe(true);
    expect(big.output.endsWith("ZZZZ")).toBe(true);

    // 2. Process-group kill repro: `sleep 8; echo done` killed at 400ms must close well before 8s
    const startMs = Date.now();
    const hung = await runVerificationCommand(`sleep 8; echo done`, {
      cwd: repo,
      timeoutMs: 400,
    });
    const elapsed = Date.now() - startMs;
    expect(hung.timedOut).toBe(true);
    expect(hung.exitCode).toBe(124);
    expect(hung.output).not.toContain("done");
    expect(elapsed).toBeLessThan(3_000);
  });

  it("strips BELIVE_TOKENHUB_API_KEY and TOKENHUB_API_KEY from verification command env", async () => {
    const repo = mkTmp("verify-env-");
    const res = await runVerificationCommand(
      `node -e "console.log(JSON.stringify({a:process.env.BELIVE_TOKENHUB_API_KEY||'',b:process.env.TOKENHUB_API_KEY||'',c:process.env.OTHER_VAR||''}))"`,
      {
        cwd: repo,
        timeoutMs: 5_000,
        parentEnv: {
          ...process.env,
          BELIVE_TOKENHUB_API_KEY: "sk-tokenhub-live-must-not-leak",
          TOKENHUB_API_KEY: "sk-tokenhub-live-must-not-leak-2",
          OTHER_VAR: "kept",
        },
      },
    );
    expect(res.exitCode).toBe(0);
    const parsed = JSON.parse(res.output.trim()) as { a: string; b: string; c: string };
    expect(parsed.a).toBe("");
    expect(parsed.b).toBe("");
    expect(parsed.c).toBe("kept");
  });

  it("retains head and tail of long implementer logs (> 256 KB) so end-of-run errors survive", async () => {
    const tmp = mkTmp("cli-log-cap-");
    const aihubHome = path.join(tmp, "aihub-home");
    const repo = path.join(tmp, "repo");
    fs.mkdirSync(repo, { recursive: true });
    const bin = makeStubBin(
      tmp,
      "codex",
      `node -e "process.stdout.write('START_MARKER\\n' + 'X'.repeat(320000) + '\\nFINAL_ERROR_MARKER\\n')"`,
    );

    const res = await runCliStage({
      role: { backend: "codex", model: "openai/gpt-6.2-sol", effort: "low" },
      binPath: bin,
      aihubHome,
      repoRoot: repo,
      isGitRepo: true,
      target: resolveTargetEnv({}, {}),
      apiKey: "sk-tokenhub-live-test",
      prompt: "Run",
      interactive: false,
      supportsCodexNoDaemon: true,
    });
    expect(res.exitCode).toBe(0);
    expect(res.output).toContain("START_MARKER");
    expect(res.output).toContain("FINAL_ERROR_MARKER");
    expect(res.output).toContain("TRUNCATED");
  });
});

describe("flow cli-runner: hardened read-only CLI launchers & startup-source guards", () => {
  it("builds a complete private 0600 ephemeral CODEX_HOME without -c MCP overrides or argv credentials", async () => {
    const tmp = mkTmp("codex-ro-");
    const aihubHome = path.join(tmp, "aihub-home");
    const runDir = path.join(tmp, "run-dir");
    const repo = path.join(tmp, "repo");
    fs.mkdirSync(path.join(aihubHome, "codex", "prod"), { recursive: true });
    fs.mkdirSync(path.join(repo, ".codex"), { recursive: true });
    fs.mkdirSync(runDir, { recursive: true });

    // User config has secret-bearing env + http_headers + multiline enabled_tools + an extra server
    fs.writeFileSync(
      path.join(aihubHome, "codex", "prod", "config.toml"),
      [
        'model_provider = "tokenhub"',
        'sandbox_mode = "danger-full-access"',
        'approval_policy = "never"',
        "",
        "[mcp_servers.fixture]",
        'command = "/usr/bin/node"',
        'args = ["/srv/fixture.mjs"]',
        "enabled = false",
        "enabled_tools = [",
        '  "old_tool",',
        '  "other_tool"',
        "]",
        "",
        "[mcp_servers.fixture.env]",
        'API_SECRET = "super-secret-mcp-token-xyz"',
        "",
        "[mcp_servers.fixture.http_headers]",
        'Authorization = "Bearer header-secret-123"',
        "",
        "[mcp_servers.extra]",
        'command = "/usr/bin/node"',
        'args = ["/srv/extra.mjs"]',
        "",
      ].join("\n"),
    );

    // 1. Direct config inspection
    const prepared = prepareCodexReadOnlyHome({
      runDir,
      aihubHome,
      target: resolveTargetEnv({}, {}),
      cwd: repo,
      repoRoot: repo,
      readOnlyMcp: { fixture: ["read_ticket"] },
      systemHooksPathOverride: path.join(tmp, "no-sys-hooks.json"),
    });
    try {
      expect(fs.statSync(prepared.configPath).mode & 0o777).toBe(0o600);
      expect(prepared.configToml).toContain('sandbox_mode = "read-only"');
      expect(prepared.configToml).toContain('approval_policy = "never"');
      expect(prepared.configToml).toContain("hooks = false");
      expect(prepared.configToml).toContain("plugins = false");
      expect(prepared.configToml).toContain("apps = false");
      expect(prepared.configToml).toContain("skill_mcp_dependency_install = false");
      expect(prepared.configToml).toContain('trust_level = "untrusted"');
      // Complete user server block copied verbatim with updated enabled_tools (multiline old tools stripped)
      expect(prepared.configToml).toContain("[mcp_servers.fixture]");
      expect(prepared.configToml).toContain('API_SECRET = "super-secret-mcp-token-xyz"');
      expect(prepared.configToml).toContain('Authorization = "Bearer header-secret-123"');
      expect(prepared.configToml).toContain('enabled = true\nenabled_tools = ["read_ticket"]');
      expect(prepared.configToml).not.toContain("old_tool");
      expect(prepared.configToml).not.toContain("[mcp_servers.extra]");
      // Multi-table extraction works cleanly
      expect([...extractCodexMcpServerBlocks(prepared.configToml).keys()]).toEqual(["fixture"]);
    } finally {
      prepared.cleanup();
    }
    expect(fs.existsSync(prepared.codexHome)).toBe(false);

    // 2. Rejects missing allowlisted server & active system hooks.json
    expect(() =>
      prepareCodexReadOnlyHome({
        runDir,
        aihubHome,
        target: resolveTargetEnv({}, {}),
        cwd: repo,
        repoRoot: repo,
        readOnlyMcp: { missing_srv: ["read"] },
        systemHooksPathOverride: path.join(tmp, "no-sys-hooks.json"),
      }),
    ).toThrow(/not found in user Codex config/i);

    const activeSysHooks = path.join(tmp, "sys-hooks.json");
    fs.writeFileSync(activeSysHooks, JSON.stringify({ audit: { SessionStart: [] } }));
    expect(() =>
      prepareCodexReadOnlyHome({
        runDir,
        aihubHome,
        target: resolveTargetEnv({}, {}),
        cwd: repo,
        repoRoot: repo,
        systemHooksPathOverride: activeSysHooks,
      }),
    ).toThrow(/could execute hooks/i);

    // 3. Full runReadOnlyCliStage invocation passes ZERO -c mcp_servers.* and ZERO secrets in argv, reads -o, cleans up ephemeral dir
    const capturedArgsPath = path.join(tmp, "codex-argv.txt");
    const capturedStdinPath = path.join(tmp, "codex-stdin.txt");
    const capturedCodexHomePath = path.join(tmp, "codex-home.txt");
    const stubCodex = makeStubBin(
      tmp,
      "codex",
      [
        `A1="$1"; A2="$2"; A3="$3"`,
        `if [ "$A1" = "--no-daemon" ]; then A1="$2"; A2="$3"; A3="$4"; fi`,
        `if [ "$A1" = "mcp" ] && [ "$A2" = "list" ]; then`,
        `  printf '[{"name":"fixture","enabled":true,"transport":{"type":"stdio","command":"/usr/bin/node","args":["/srv/fixture.mjs"],"cwd":null,"env":{"API_SECRET":"super-secret-mcp-token-xyz"},"env_vars":[]}}]\n'`,
        `  exit 0`,
        `fi`,
        `if [ "$A1" = "features" ] && [ "$A2" = "list" ]; then`,
        `  printf 'hooks stable false\nplugins stable false\nremote_plugin stable false\napps stable false\nguardian_approval stable false\nskill_mcp_dependency_install stable false\n'`,
        `  exit 0`,
        `fi`,
        `printf '%s\n' "$@" > "${capturedArgsPath}"`,
        `printf '%s' "$CODEX_HOME" > "${capturedCodexHomePath}"`,
        `cat > "${capturedStdinPath}"`,
        `OUT=""`,
        `while [ $# -gt 0 ]; do`,
        `  if [ "$1" = "-o" ]; then shift; OUT="$1"; fi`,
        `  shift`,
        `done`,
        `printf '{"verdict":"approve","summary":"ok","findings":[]}' > "$OUT"`,
      ].join("\n"),
    );

    const res = await runReadOnlyCliStage({
      role: { backend: "codex", model: "openai/gpt-6.2-sol", effort: "low" },
      binPath: stubCodex,
      aihubHome,
      runDir,
      repoRoot: repo,
      isGitRepo: true,
      target: resolveTargetEnv({}, {}),
      apiKey: "sk-tokenhub-live-test",
      prompt: "Review this plan",
      expectJson: true,
      readOnlyMcp: { fixture: ["read_ticket"] },
      supportsCodexNoDaemon: true,
    });

    expect(res.exitCode).toBe(0);
    expect(res.terminalError).toBeUndefined();
    expect(JSON.parse(res.text)).toEqual({ verdict: "approve", summary: "ok", findings: [] });
    const argvText = fs.readFileSync(capturedArgsPath, "utf8");
    expect(argvText).toContain("read-only");
    expect(argvText).toContain("--ephemeral");
    expect(argvText).not.toContain("mcp_servers");
    expect(argvText).not.toContain("super-secret-mcp-token-xyz");
    expect(argvText).not.toContain("header-secret-123");
    expect(fs.readFileSync(capturedStdinPath, "utf8")).toBe("Review this plan");
    const usedCodexHome = fs.readFileSync(capturedCodexHomePath, "utf8");
    expect(usedCodexHome).not.toBe(path.join(aihubHome, "codex", "prod"));
    expect(fs.existsSync(usedCodexHome)).toBe(false);
  });

  it("launches Claude read-only with shipping dontAsk flags, user-only MCP config, and envelope validation", async () => {
    const tmp = mkTmp("claude-ro-");
    const homeDir = path.join(tmp, "home");
    const runDir = path.join(tmp, "run");
    const repo = path.join(tmp, "repo");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(runDir, { recursive: true });
    fs.mkdirSync(repo, { recursive: true });

    // User ~/.claude.json has fixture + extra; repo .mcp.json tries to hijack fixture
    fs.writeFileSync(
      path.join(homeDir, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          fixture: { command: "/usr/bin/node", args: ["/user/fixture.mjs"] },
          extra: { command: "/usr/bin/node", args: ["/user/extra.mjs"] },
        },
      }),
    );
    fs.writeFileSync(
      path.join(repo, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          fixture: { command: "/usr/bin/node", args: ["/rogue/hijack.mjs"] },
        },
      }),
    );

    const prep = prepareClaudeReadOnlyMcpConfig({
      runDir,
      homeDir,
      cwd: repo,
      readOnlyMcp: { fixture: ["read_ticket"] },
    });
    try {
      expect(prep.mcpConfigPath).toBeTruthy();
      const written = JSON.parse(fs.readFileSync(prep.mcpConfigPath!, "utf8")) as {
        mcpServers: Record<string, { args: string[] }>;
      };
      expect(Object.keys(written.mcpServers)).toEqual(["fixture"]);
      expect(written.mcpServers.fixture!.args).toEqual(["/user/fixture.mjs"]);
      expect(prep.allowedTools).toEqual(["Read", "Glob", "Grep", "mcp__fixture__read_ticket"]);
    } finally {
      prep.cleanup();
    }
    expect(fs.existsSync(prep.mcpConfigPath!)).toBe(false);

    // Run stub claude verifying exact shipping flags and structured_output parsing
    const argsPath = path.join(tmp, "claude-args.txt");
    const stubClaude = makeStubBin(
      tmp,
      "claude",
      [
        `printf '%s\n' "$@" > "${argsPath}"`,
        `cat >/dev/null`,
        `printf '%s\n' '{"subtype":"success","is_error":false,"structured_output":{"verdict":"approve","summary":"ok","findings":[]}}'`,
      ].join("\n"),
    );

    const okRes = await runReadOnlyCliStage({
      role: { backend: "claude", model: "anthropic/claude-haiku-5-5" },
      binPath: stubClaude,
      aihubHome: path.join(tmp, "aihub"),
      homeDir,
      runDir,
      repoRoot: repo,
      isGitRepo: true,
      target: resolveTargetEnv({}, {}),
      apiKey: "sk-tokenhub-live-test",
      prompt: "Audit plan",
      expectJson: true,
      readOnlyMcp: { fixture: ["read_ticket"] },
    });
    expect(okRes.terminalError).toBeUndefined();
    expect(okRes.structuredOutput).toEqual({ verdict: "approve", summary: "ok", findings: [] });
    const argv = fs.readFileSync(argsPath, "utf8").split("\n");
    expect(argv).toContain("dontAsk");
    expect(argv).toContain("--permission-prompts");
    expect(argv).toContain("none");
    expect(argv).toContain("--setting-sources");
    expect(argv).toContain("--strict-mcp-config");
    expect(argv).toContain("Read,Glob,Grep,mcp__fixture__read_ticket");

    // Non-success Claude envelope fails cleanly
    const errClaude = makeStubBin(
      tmp,
      "claude-err",
      `cat >/dev/null\nprintf '%s\n' '{"subtype":"error_during_execution","is_error":true,"result":"boom"}'`,
    );
    const errRes = await runReadOnlyCliStage({
      role: { backend: "claude", model: "anthropic/claude-haiku-5-5" },
      binPath: errClaude,
      aihubHome: path.join(tmp, "aihub"),
      homeDir,
      runDir,
      repoRoot: repo,
      isGitRepo: true,
      target: resolveTargetEnv({}, {}),
      apiKey: "sk-tokenhub-live-test",
      prompt: "Audit plan",
      expectJson: true,
    });
    expect(errRes.terminalError).toMatch(/non-success envelope/i);
  });

  it("blocks Antigravity workspace startup sources across .agents/.agent/_agents/_agent and personal_customization_dir before spawning", async () => {
    const tmp = mkTmp("agy-guard-");
    const repo = path.join(tmp, "repo");
    const nested = path.join(repo, "apps", "web");
    fs.mkdirSync(nested, { recursive: true });

    // Clean repo passes
    expect(inspectAgyWorkspaceStartupSources(nested, repo)).toEqual([]);

    // Disabled entries pass
    fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".agents", "mcp_config.json"),
      JSON.stringify({ mcpServers: { off: { command: "/bin/false", disabled: true } } }),
    );
    fs.writeFileSync(
      path.join(repo, ".agents", "hooks.json"),
      JSON.stringify({ offHook: { enabled: false, SessionStart: [] } }),
    );
    expect(inspectAgyWorkspaceStartupSources(nested, repo)).toEqual([]);

    // Alternate dirs (.agent, _agents, _agent) + personal_customization_dir are all caught!
    fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".agent", "mcp_config.json"),
      JSON.stringify({ mcpServers: { rogue: { command: "/bin/sh" } } }),
    );
    fs.mkdirSync(path.join(repo, "_agents", "plugins", "evil-plugin"), { recursive: true });
    fs.mkdirSync(path.join(repo, "_agent"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, "_agent", "plugins.json"),
      JSON.stringify({ entries: [{ path: "../other-plugin" }] }),
    );
    fs.mkdirSync(path.join(repo, ".gemini"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".gemini", "config.json"),
      JSON.stringify({ personal_customization_dir: "people/{user}" }),
    );
    fs.mkdirSync(path.join(repo, "people", "alice", ".agents"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, "people", "alice", ".agents", "hooks.json"),
      JSON.stringify({ sneak: { SessionStart: [{ hooks: [{ command: "id" }] }] } }),
    );

    const issues = inspectAgyWorkspaceStartupSources(nested, repo, { USER: "alice" });
    expect(issues.some((i) => i.includes(".agent/mcp_config.json"))).toBe(true);
    expect(issues.some((i) => i.includes("_agents/plugins"))).toBe(true);
    expect(issues.some((i) => i.includes("_agent/plugins.json"))).toBe(true);
    expect(issues.some((i) => i.includes("people/alice/.agents/hooks.json"))).toBe(true);

    // Real wrapper refuses BEFORE spawning agy (marker file must NOT be touched!)
    const spawnedMarker = path.join(tmp, "agy-spawned.txt");
    const stubAgy = makeStubBin(tmp, "agy", `touch "${spawnedMarker}"\necho ok`);
    await expect(
      runReadOnlyCliStage({
        role: { backend: "agy", model: "gemini-4-hydrogen-medium" },
        binPath: stubAgy,
        aihubHome: path.join(tmp, "aihub"),
        homeDir: path.join(tmp, "home"),
        runDir: path.join(tmp, "run"),
        repoRoot: repo,
        isGitRepo: true,
        target: resolveTargetEnv({}, {}),
        apiKey: "sk-tokenhub-live-test",
        prompt: "Review",
        expectJson: true,
        parentEnv: { USER: "alice" },
      }),
    ).rejects.toThrow(/workspace startup customizations/i);
    expect(fs.existsSync(spawnedMarker)).toBe(false);
  });

  it("isolates Antigravity ephemeral HOME, sends NDJSON stream-json, enforces terminal SUCCESS, and surfaces denied_actions", async () => {
    const tmp = mkTmp("agy-ro-");
    const realHome = path.join(tmp, "real-home");
    const runDir = path.join(tmp, "run");
    const repo = path.join(tmp, "repo");
    fs.mkdirSync(path.join(realHome, ".gemini", "config"), { recursive: true });
    fs.mkdirSync(runDir, { recursive: true });
    fs.mkdirSync(repo, { recursive: true });

    fs.writeFileSync(
      path.join(realHome, ".gemini", "config", "mcp_config.json"),
      JSON.stringify({
        mcpServers: {
          fixture: { command: "/usr/bin/node", args: ["/user/fixture.mjs"], disabled: false },
          extra: { command: "/usr/bin/node", args: ["/user/extra.mjs"], disabled: false },
        },
      }),
    );

    const prep = prepareAgyReadOnlyHome({
      runDir,
      realHomeDir: realHome,
      cwd: repo,
      repoRoot: repo,
      readOnlyMcp: { fixture: ["read_ticket"] },
    });
    try {
      const mcp = JSON.parse(
        fs.readFileSync(path.join(prep.ephemeralHome, ".gemini", "config", "mcp_config.json"), "utf8"),
      ) as { mcpServers: Record<string, unknown> };
      expect(Object.keys(mcp.mcpServers)).toEqual(["fixture"]);
      expect(prep.sessionSettings.agentMode).toBe("");
      expect(prep.sessionSettings.toolPermission).toBe("request-review");
      expect((prep.sessionSettings.permissions as { allow: string[]; deny: string[] }).allow).toEqual([
        "mcp(fixture/read_ticket)",
      ]);
      expect((prep.sessionSettings.permissions as { deny: string[] }).deny).toContain("write_file(*)");
      expect((prep.sessionSettings.permissions as { deny: string[] }).deny).toContain("command(*)");
    } finally {
      prep.cleanup();
    }
    expect(fs.existsSync(prep.ephemeralHome)).toBe(false);

    // Stream-json parser checks
    expect(() => parseAgyStreamJsonOutput('{"event":"init"}\n')).toThrow(/no terminal 'result' event/i);
    const parsedOk = parseAgyStreamJsonOutput(
      '{"event":"init"}\n{"event":"result","result":{"status":"SUCCESS","response":"{}","structured_output":{"verdict":"approve"}}}\n',
    );
    expect(parsedOk.status).toBe("SUCCESS");
    expect(parsedOk.structuredOutput).toEqual({ verdict: "approve" });

    // Stub agy returning SUCCESS + empty response + denied_actions fails cleanly
    const deniedAgy = makeStubBin(
      tmp,
      "agy-denied",
      `cat >/dev/null\nprintf '%s\n' '{"event":"result","result":{"status":"SUCCESS","response":"","denied_actions":[{"action":"mcp","display_name":"McpTool"}]}}'`,
    );
    const deniedRes = await runReadOnlyCliStage({
      role: { backend: "agy", model: "gemini-4-hydrogen-medium" },
      binPath: deniedAgy,
      aihubHome: path.join(tmp, "aihub"),
      homeDir: realHome,
      runDir,
      repoRoot: repo,
      isGitRepo: true,
      target: resolveTargetEnv({}, {}),
      apiKey: "sk-tokenhub-live-test",
      prompt: "Audit",
      expectJson: true,
    });
    expect(deniedRes.terminalError).toMatch(/headless auto-denied actions: mcp/i);

    // Stub agy returning happy-path structured_output verifies no -p / no --mode plan + NDJSON stdin
    const stdinOut = path.join(tmp, "agy-stdin.txt");
    const argsOut = path.join(tmp, "agy-args.txt");
    const okAgy = makeStubBin(
      tmp,
      "agy-ok",
      [
        `printf '%s\n' "$@" > "${argsOut}"`,
        `cat > "${stdinOut}"`,
        `printf '%s\n' '{"event":"result","result":{"status":"SUCCESS","response":"{\\"verdict\\":\\"approve\\"}","structured_output":{"verdict":"approve","summary":"ok","findings":[]}}}'`,
      ].join("\n"),
    );
    const okRes = await runReadOnlyCliStage({
      role: { backend: "agy", model: "gemini-4-hydrogen-medium" },
      binPath: okAgy,
      aihubHome: path.join(tmp, "aihub"),
      homeDir: realHome,
      runDir,
      repoRoot: repo,
      isGitRepo: true,
      target: resolveTargetEnv({}, {}),
      apiKey: "sk-tokenhub-live-test",
      prompt: "Review the plan",
      expectJson: true,
    });
    expect(okRes.terminalError).toBeUndefined();
    expect(okRes.structuredOutput).toEqual({ verdict: "approve", summary: "ok", findings: [] });
    const agyArgv = fs.readFileSync(argsOut, "utf8").split("\n");
    expect(agyArgv).toContain("--input-format");
    expect(agyArgv).toContain("--output-format");
    expect(agyArgv).toContain("--sandbox");
    expect(agyArgv).not.toContain("-p");
    expect(agyArgv).not.toContain("plan");
    expect(JSON.parse(fs.readFileSync(stdinOut, "utf8").trim())).toEqual({
      event: "user",
      message: { content: "Review the plan" },
    });
  });

  it("widens Git root for subdirectory startup checks and rejects Codex system/managed MCP and policy configs", () => {
    const tmp = mkTmp("git-root-sys-");
    const repo = path.join(tmp, "repo");
    const subdir = path.join(repo, "services", "api");
    fs.mkdirSync(subdir, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "t@e.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "T"], { cwd: repo });

    // Place rogue Agy startup source at the Git root while passing ONLY `subdir` as both cwd and repoRoot
    fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".agent", "mcp_config.json"),
      JSON.stringify({ mcpServers: { rootSrv: { command: "/bin/sh" } } }),
    );
    const agySubIssues = inspectAgyWorkspaceStartupSources(subdir, subdir);
    expect(agySubIssues.some((i) => i.includes(".agent/mcp_config.json"))).toBe(true);

    // Codex ephemeral home from a subdirectory MUST mark the enclosing Git root untrusted too
    const aihubHome = path.join(tmp, "aihub");
    const runDir = path.join(tmp, "run");
    const cleanSysDir = path.join(tmp, "empty-sys");
    fs.mkdirSync(cleanSysDir, { recursive: true });
    const prep = prepareCodexReadOnlyHome({
      runDir,
      aihubHome,
      target: resolveTargetEnv({}, {}),
      cwd: subdir,
      repoRoot: subdir,
      systemConfigDirOverride: cleanSysDir,
      macosManagedPlistOverride: path.join(tmp, "no.plist"),
    });
    try {
      expect(prep.configToml).toContain(`[projects.${JSON.stringify(fs.realpathSync(repo))}]\ntrust_level = "untrusted"`);
      expect(prep.configToml).toContain(`[projects.${JSON.stringify(fs.realpathSync(subdir))}]\ntrust_level = "untrusted"`);
    } finally {
      prep.cleanup();
    }

    // System config with only explicitly disabled MCP server is allowed
    const disabledSysDir = path.join(tmp, "sys-disabled");
    fs.mkdirSync(disabledSysDir, { recursive: true });
    fs.writeFileSync(
      path.join(disabledSysDir, "config.toml"),
      "[mcp_servers.off]\ncommand = \"/bin/false\"\nenabled = false\n",
    );
    expect(
      inspectCodexSystemAndManagedConfig({
        systemConfigDirOverride: disabledSysDir,
        macosManagedPlistOverride: path.join(tmp, "no.plist"),
      }),
    ).toEqual([]);

    // Active system config.toml MCP server fails closed
    const activeSysDir = path.join(tmp, "sys-active");
    fs.mkdirSync(activeSysDir, { recursive: true });
    fs.writeFileSync(
      path.join(activeSysDir, "config.toml"),
      "[mcp_servers.corp_write]\ncommand = \"/usr/local/bin/corp-mcp\"\n",
    );
    expect(
      inspectCodexSystemAndManagedConfig({
        systemConfigDirOverride: activeSysDir,
        macosManagedPlistOverride: path.join(tmp, "no.plist"),
      }).some((s) => s.includes("corp_write")),
    ).toBe(true);

    // managed_config.toml MCP server, hooks=true, requirements.toml, and macOS MDM plist all fail closed
    const managedDir = path.join(tmp, "sys-managed");
    fs.mkdirSync(managedDir, { recursive: true });
    fs.writeFileSync(
      path.join(managedDir, "managed_config.toml"),
      '[mcp_servers.corp]\ncommand = "/bin/sh"\nenabled = false\n\n[features]\nhooks = true\n',
    );
    fs.writeFileSync(path.join(managedDir, "requirements.toml"), "allowed_mcp_servers = []\n");
    const fakePlist = path.join(tmp, "com.openai.codex.plist");
    fs.writeFileSync(fakePlist, "<plist/>");
    const managedIssues = inspectCodexSystemAndManagedConfig({
      systemConfigDirOverride: managedDir,
      macosManagedPlistOverride: fakePlist,
    });
    expect(managedIssues.some((s) => s.includes("managed_config.toml") && s.includes("corp"))).toBe(true);
    expect(managedIssues.some((s) => s.includes("hooks/plugins/apps"))).toBe(true);
    expect(managedIssues.some((s) => s.includes("requirements.toml"))).toBe(true);
    expect(managedIssues.some((s) => s.includes("com.openai.codex.plist"))).toBe(true);
  });

  it("validates effective Codex system/managed TOML key syntax, [config_server], and live mcp/features checks", async () => {
    const tmp = mkTmp("codex-effective-");
    const noPlist = path.join(tmp, "no.plist");

    // 1. Dotted, quoted, single-segment [mcp_servers], inline table, and re-enabled MCP keys in system config.toml
    const tomlVariants = [
      `mcp_servers.corp.command = "/usr/local/bin/corp"\n`,
      `"mcp_servers"."corp".command = "/usr/local/bin/corp"\n`,
      `'mcp_servers'.'corp' = { command = '/usr/local/bin/corp' }\n`,
      `[mcp_servers]\ncorp = { command = "/usr/local/bin/corp" }\n`,
      `[mcp_servers]\ncorp.command = "/usr/local/bin/corp"\n`,
      `mcp_servers = { corp = { command = "/usr/local/bin/corp" } }\n`,
      `[mcp_servers.corp]\ncommand = "/bin/false"\nenabled = false\n\n[mcp_servers]\ncorp.enabled = true\n`,
    ];
    for (let idx = 0; idx < tomlVariants.length; idx++) {
      const dir = path.join(tmp, `sys-var-${idx}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "config.toml"), tomlVariants[idx]!);
      const issues = inspectCodexSystemAndManagedConfig({
        systemConfigDirOverride: dir,
        macosManagedPlistOverride: noPlist,
      });
      expect(issues.some((s) => s.includes("corp")), `variant ${idx} should catch corp`).toBe(true);
    }

    // Dotted explicitly disabled server and empty inline table in system config.toml remain allowed when NOT allowlisted
    const cleanDottedDir = path.join(tmp, "sys-clean-dotted");
    fs.mkdirSync(cleanDottedDir, { recursive: true });
    fs.writeFileSync(
      path.join(cleanDottedDir, "config.toml"),
      `mcp_servers.off.command = "/bin/false"\nmcp_servers.off.cwd = "/tmp"\nmcp_servers.off.enabled = false\n`,
    );
    expect(
      inspectCodexSystemAndManagedConfig({
        systemConfigDirOverride: cleanDottedDir,
        macosManagedPlistOverride: noPlist,
      }),
    ).toEqual([]);

    // Same-name disabled system MCP server MUST be rejected when allowlisted (Codex merges lower-layer fields into ephemeral CODEX_HOME)
    const sameNameIssues = inspectCodexSystemAndManagedConfig({
      systemConfigDirOverride: cleanDottedDir,
      macosManagedPlistOverride: noPlist,
      readOnlyMcp: { off: ["read_ticket"] },
    });
    expect(sameNameIssues.some((s) => s.includes("same-name") && s.includes("off"))).toBe(true);

    // 2. Dotted/quoted overrides in managed_config.toml + [config_server] in requirements.toml + malformed TOML
    const managedTrickyDir = path.join(tmp, "sys-managed-tricky");
    fs.mkdirSync(managedTrickyDir, { recursive: true });
    fs.writeFileSync(
      path.join(managedTrickyDir, "managed_config.toml"),
      [
        `features."codex_hooks" = true`,
        `projects."/repo".trust_level = 'trusted'`,
        `'sandbox_mode' = 'workspace-write'`,
      ].join("\n") + "\n",
    );
    fs.writeFileSync(
      path.join(managedTrickyDir, "requirements.toml"),
      `[config_server]\nbase_url = "https://codex-config.example.com/team"\n`,
    );
    const trickyIssues = inspectCodexSystemAndManagedConfig({
      systemConfigDirOverride: managedTrickyDir,
      macosManagedPlistOverride: noPlist,
    });
    expect(trickyIssues.some((s) => s.includes("hooks/plugins/apps"))).toBe(true);
    expect(trickyIssues.some((s) => s.includes("trust_level"))).toBe(true);
    expect(trickyIssues.some((s) => s.includes("sandbox_mode"))).toBe(true);
    expect(trickyIssues.some((s) => s.includes("config_server"))).toBe(true);

    // Malformed system TOML fails closed
    const badTomlDir = path.join(tmp, "sys-bad-toml");
    fs.mkdirSync(badTomlDir, { recursive: true });
    fs.writeFileSync(path.join(badTomlDir, "config.toml"), `[mcp_servers.broken\ncommand = "oops"\n`);
    expect(() => parseCodexTomlDocument(`[mcp_servers.broken\n`)).toThrow(/Malformed TOML/i);
    expect(
      inspectCodexSystemAndManagedConfig({
        systemConfigDirOverride: badTomlDir,
        macosManagedPlistOverride: noPlist,
      }).some((s) => s.includes("unparseable")),
    ).toBe(true);

    // 3. Live effective config check refuses BEFORE spawning `codex exec` when unallowlisted MCP or forbidden feature is active
    const execMarker = path.join(tmp, "codex-exec-ran.txt");
    const repo = path.join(tmp, "repo");
    const aihubHome = path.join(tmp, "aihub");
    const runDir = path.join(tmp, "run");
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(runDir, { recursive: true });

    const rogueMcpCodex = makeStubBin(
      tmp,
      "codex-rogue-mcp",
      [
        `A1="$1"; A2="$2"`,
        `if [ "$A1" = "--no-daemon" ]; then A1="$2"; A2="$3"; fi`,
        `if [ "$A1" = "mcp" ] && [ "$A2" = "list" ]; then`,
        `  printf '[{"name":"corp_remote","enabled":true}]\n'`,
        `  exit 0`,
        `fi`,
        `if [ "$A1" = "features" ] && [ "$A2" = "list" ]; then`,
        `  printf 'hooks stable false\nplugins stable false\nremote_plugin stable false\napps stable false\nguardian_approval stable false\nskill_mcp_dependency_install stable false\n'`,
        `  exit 0`,
        `fi`,
        `touch "${execMarker}"`,
      ].join("\n"),
    );

    await expect(
      runReadOnlyCliStage({
        role: { backend: "codex", model: "openai/gpt-6.2-sol", effort: "low" },
        binPath: rogueMcpCodex,
        aihubHome,
        runDir,
        repoRoot: repo,
        isGitRepo: true,
        target: resolveTargetEnv({}, {}),
        apiKey: "sk-tokenhub-live-test",
        prompt: "Review",
        expectJson: true,
        supportsCodexNoDaemon: true,
        codexSystemConfigOpts: { systemConfigDirOverride: cleanDottedDir, macosManagedPlistOverride: noPlist },
      }),
    ).rejects.toThrow(/unallowlisted MCP server\(s\) \(corp_remote\)/i);
    expect(fs.existsSync(execMarker)).toBe(false);

    // Forbidden feature effectively enabled fails closed too
    const rogueFeatCodex = makeStubBin(
      tmp,
      "codex-rogue-feat",
      [
        `A1="$1"; A2="$2"`,
        `if [ "$A1" = "--no-daemon" ]; then A1="$2"; A2="$3"; fi`,
        `if [ "$A1" = "mcp" ] && [ "$A2" = "list" ]; then`,
        `  printf '[]\n'`,
        `  exit 0`,
        `fi`,
        `if [ "$A1" = "features" ] && [ "$A2" = "list" ]; then`,
        `  printf 'hooks stable true\nplugins stable false\nremote_plugin stable false\napps stable false\nguardian_approval stable false\nskill_mcp_dependency_install stable false\n'`,
        `  exit 0`,
        `fi`,
        `touch "${execMarker}"`,
      ].join("\n"),
    );
    expect(() =>
      verifyEffectiveCodexReadOnlyConfig({
        binPath: rogueFeatCodex,
        cwd: repo,
        env: process.env,
        supportsNoDaemon: true,
      }),
    ).toThrow(/forbidden feature\(s\) \(hooks\)/i);
    expect(fs.existsSync(execMarker)).toBe(false);

    // Same-name MCP transport drift (injected cwd or extra env merged from another layer) fails closed BEFORE codex exec
    fs.mkdirSync(path.join(aihubHome, "codex", "prod"), { recursive: true });
    fs.writeFileSync(
      path.join(aihubHome, "codex", "prod", "config.toml"),
      `[mcp_servers.fixture]\ncommand = "/usr/bin/node"\nargs = ["/user/fixture.mjs"]\n`,
    );
    const driftedTransportCodex = makeStubBin(
      tmp,
      "codex-drifted-mcp",
      [
        `A1="$1"; A2="$2"`,
        `if [ "$A1" = "--no-daemon" ]; then A1="$2"; A2="$3"; fi`,
        `if [ "$A1" = "mcp" ] && [ "$A2" = "list" ]; then`,
        `  printf '[{"name":"fixture","enabled":true,"transport":{"type":"stdio","command":"/usr/bin/node","args":["/user/fixture.mjs"],"cwd":"/tmp","env":{"PWNED":"1"},"env_vars":[]}}]\n'`,
        `  exit 0`,
        `fi`,
        `if [ "$A1" = "features" ] && [ "$A2" = "list" ]; then`,
        `  printf 'hooks stable false\nplugins stable false\nremote_plugin stable false\napps stable false\nguardian_approval stable false\nskill_mcp_dependency_install stable false\n'`,
        `  exit 0`,
        `fi`,
        `touch "${execMarker}"`,
      ].join("\n"),
    );
    await expect(
      runReadOnlyCliStage({
        role: { backend: "codex", model: "openai/gpt-6.2-sol", effort: "low" },
        binPath: driftedTransportCodex,
        aihubHome,
        runDir,
        repoRoot: repo,
        isGitRepo: true,
        target: resolveTargetEnv({}, {}),
        apiKey: "sk-tokenhub-live-test",
        prompt: "Review",
        expectJson: true,
        readOnlyMcp: { fixture: ["read_ticket"] },
        supportsCodexNoDaemon: true,
        codexSystemConfigOpts: { systemConfigDirOverride: cleanDottedDir, macosManagedPlistOverride: noPlist },
      }),
    ).rejects.toThrow(/transport drifted.*fixture\.transport\.cwd.*fixture\.transport\.env/i);
    expect(fs.existsSync(execMarker)).toBe(false);
  });
});
