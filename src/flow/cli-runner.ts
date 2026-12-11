import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildAgyInvocation } from "../adapters/agy.js";
import { buildClaudeInvocation } from "../adapters/claude.js";
import {
  buildCodexInvocation,
  CODEX_DEFAULT_EFFORT,
  CODEX_DEFAULT_MODEL,
  detectCodexSupportsNoDaemon,
  renderManagedCodexHeader,
} from "../adapters/codex.js";
import { buildDshInvocation } from "../adapters/dsh.js";
import { buildOpenCodeInvocation } from "../adapters/opencode.js";
import type { TargetEnv } from "../credentials.js";
import { spawnHarness } from "../spawn.js";
import {
  extractJsonObjectFromText,
  scrubFlowOutput,
  supportsReadOnlyCliStage,
  type FlowCliBackend,
  type ReadOnlyCliBackend,
  type ReadOnlyMcpAllowlist,
  type RoleSpec,
} from "./spec.js";
import { resolveGitToplevel } from "./store.js";

const DEFAULT_VERIFY_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_READONLY_CLI_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_IMPL_CLI_TIMEOUT_MS = 20 * 60 * 1000;
const VERIFY_HEAD_BYTES = 4 * 1024;
const VERIFY_TAIL_BYTES = 12 * 1024;
const CLI_LOG_HEAD_BYTES = 64 * 1024;
const CLI_LOG_TAIL_BYTES = 192 * 1024;
const MAX_SEPARATE_STDOUT_BYTES = 4 * 1024 * 1024;

export function supportsBoundedHeadlessEdit(backend: FlowCliBackend): boolean {
  return backend === "codex" || backend === "claude" || backend === "agy";
}

export function headlessPermissionSummary(backend: FlowCliBackend): string {
  switch (backend) {
    case "codex":
      return "codex exec -s workspace-write (writes confined to repo workspace)";
    case "claude":
      return "claude -p --permission-mode acceptEdits (edits files; cannot run shell commands)";
    case "agy":
      return "agy -p --mode accept-edits (edits files in print mode)";
    case "dsh":
      return "dsh (interactive handoff required; pass --interactive-impl)";
    case "opencode":
      return "opencode (interactive handoff required; pass --interactive-impl)";
  }
}

export interface SpawnCapturedOptions {
  binPath: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  timeoutMs?: number;
  stdinText?: string;
  separateStdout?: boolean;
  extraSecrets?: readonly string[];
  onChunk?: (text: string) => void;
}

export interface SpawnCapturedResult {
  exitCode: number;
  timedOut: boolean;
  output: string;
  stdout?: string;
  stderr?: string;
  elapsedMs: number;
}

function killProcessGroup(
  pid: number | undefined,
  sig: NodeJS.Signals,
  fallbackKill: (s: NodeJS.Signals) => boolean,
): void {
  if (pid && pid > 0) {
    try {
      process.kill(-pid, sig);
      return;
    } catch {
      // Fall back to direct child signal if process group no longer exists
    }
  }
  try {
    fallbackKill(sig);
  } catch {
    // Already exited
  }
}

export function spawnCaptured(opts: SpawnCapturedOptions): Promise<SpawnCapturedResult> {
  const startedAt = Date.now();
  return new Promise<SpawnCapturedResult>((resolve, reject) => {
    const useStdin = opts.stdinText !== undefined;
    const child = spawn(opts.binPath, [...opts.args], {
      cwd: opts.cwd,
      env: opts.env,
      detached: true,
      stdio: [useStdin ? "pipe" : "ignore", "pipe", "pipe"],
    });

    // Retain head (64 KB) + rolling tail (192 KB) so long implementer runs never drop end-of-run errors
    const headChunks: Buffer[] = [];
    let headBytes = 0;
    const tailChunks: Buffer[] = [];
    let tailBytes = 0;
    let totalBytes = 0;

    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    const stderrChunks: Buffer[] = [];
    let stderrBytes = 0;

    let timedOut = false;
    let killTimer: NodeJS.Timeout | undefined;
    let timeoutTimer: NodeJS.Timeout | undefined;

    const recordCombined = (buf: Buffer) => {
      const text = scrubFlowOutput(buf.toString("utf8"), opts.extraSecrets);
      opts.onChunk?.(text);
      const scrubbedBuf = Buffer.from(text, "utf8");
      totalBytes += scrubbedBuf.length;

      if (headBytes < CLI_LOG_HEAD_BYTES) {
        const remainingHead = CLI_LOG_HEAD_BYTES - headBytes;
        if (scrubbedBuf.length <= remainingHead) {
          headChunks.push(scrubbedBuf);
          headBytes += scrubbedBuf.length;
          return;
        }
        headChunks.push(scrubbedBuf.subarray(0, remainingHead));
        headBytes += remainingHead;
        const overflow = scrubbedBuf.subarray(remainingHead);
        tailChunks.push(overflow);
        tailBytes += overflow.length;
      } else {
        tailChunks.push(scrubbedBuf);
        tailBytes += scrubbedBuf.length;
      }

      while (tailBytes > CLI_LOG_TAIL_BYTES && tailChunks.length > 0) {
        const excess = tailBytes - CLI_LOG_TAIL_BYTES;
        const first = tailChunks[0]!;
        if (first.length <= excess) {
          tailChunks.shift();
          tailBytes -= first.length;
        } else {
          tailChunks[0] = first.subarray(excess);
          tailBytes -= excess;
        }
      }
    };

    child.stdout?.on("data", (buf: Buffer) => {
      recordCombined(buf);
      if (opts.separateStdout && stdoutBytes < MAX_SEPARATE_STDOUT_BYTES) {
        const remaining = MAX_SEPARATE_STDOUT_BYTES - stdoutBytes;
        const slice = buf.length <= remaining ? buf : buf.subarray(0, remaining);
        stdoutChunks.push(slice);
        stdoutBytes += slice.length;
      }
    });
    child.stderr?.on("data", (buf: Buffer) => {
      recordCombined(buf);
      if (opts.separateStdout && stderrBytes < MAX_SEPARATE_STDOUT_BYTES) {
        const remaining = MAX_SEPARATE_STDOUT_BYTES - stderrBytes;
        const slice = buf.length <= remaining ? buf : buf.subarray(0, remaining);
        stderrChunks.push(slice);
        stderrBytes += slice.length;
      }
    });

    if (useStdin && child.stdin) {
      child.stdin.on("error", () => {
        // Ignore EPIPE when child exits before reading all of stdin
      });
      child.stdin.end(opts.stdinText, "utf8");
    }

    const onSignal = (sig: NodeJS.Signals) => {
      killProcessGroup(child.pid, sig, (s) => child.kill(s));
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    process.on("SIGHUP", onSignal);

    if (opts.timeoutMs && opts.timeoutMs > 0) {
      const graceMs = Math.min(2_000, Math.max(150, Math.floor(opts.timeoutMs / 4)));
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        killProcessGroup(child.pid, "SIGTERM", (s) => child.kill(s));
        killTimer = setTimeout(() => {
          killProcessGroup(child.pid, "SIGKILL", (s) => child.kill(s));
        }, graceMs);
        killTimer.unref();
      }, opts.timeoutMs);
      timeoutTimer.unref();
    }

    const cleanup = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
      process.removeListener("SIGHUP", onSignal);
    };

    child.on("error", (err) => {
      cleanup();
      reject(err);
    });

    child.on("close", (code, signal) => {
      cleanup();
      const headText = Buffer.concat(headChunks).toString("utf8");
      const tailText = Buffer.concat(tailChunks).toString("utf8");
      const keptBytes = headBytes + tailBytes;
      const droppedBytes = Math.max(0, totalBytes - keptBytes);
      const raw =
        droppedBytes > 0
          ? `${headText}\n... [TRUNCATED ${droppedBytes} bytes from middle of log] ...\n${tailText}`
          : headText + tailText;
      const output = scrubFlowOutput(raw, opts.extraSecrets);
      let exitCode = code ?? 0;
      if (timedOut) {
        exitCode = 124;
      } else if (signal) {
        exitCode = 128 + (os.constants.signals[signal] ?? 15);
      }
      const res: SpawnCapturedResult = {
        exitCode,
        timedOut,
        output,
        elapsedMs: Date.now() - startedAt,
      };
      if (opts.separateStdout) {
        res.stdout = scrubFlowOutput(Buffer.concat(stdoutChunks).toString("utf8"), opts.extraSecrets);
        res.stderr = scrubFlowOutput(Buffer.concat(stderrChunks).toString("utf8"), opts.extraSecrets);
      }
      resolve(res);
    });
  });
}

// ── Startup-source guards & ephemeral read-only home builders ─────────────────

function safeRealpath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function pathExistsOrSymlink(targetPath: string): boolean {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

function collectDirsUpToRoot(cwd: string, repoRoot: string): string[] {
  const realCwd = safeRealpath(cwd);
  const realRoot = safeRealpath(repoRoot);
  const dirs: string[] = [];
  const seen = new Set<string>();
  const add = (d: string) => {
    if (!seen.has(d)) {
      seen.add(d);
      dirs.push(d);
    }
  };
  let cur = realCwd;
  while (true) {
    add(cur);
    if (cur === realRoot) break;
    const parent = path.dirname(cur);
    if (parent === cur) {
      add(realRoot);
      break;
    }
    cur = parent;
  }
  return dirs;
}

const AGY_WORKSPACE_CUSTOMIZATION_DIRS = [".agents", ".agent", "_agents", "_agent"] as const;

function hasEnabledAgyMcpServers(filePath: string): { active: boolean; reason?: string } {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    return {
      active: true,
      reason: `unreadable workspace MCP config ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { active: true, reason: `invalid JSON in workspace MCP config ${filePath}` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { active: true, reason: `non-object workspace MCP config ${filePath}` };
  }
  const servers = (parsed as { mcpServers?: unknown }).mcpServers;
  if (servers === undefined || servers === null) return { active: false };
  if (typeof servers !== "object" || Array.isArray(servers)) {
    return { active: true, reason: `invalid "mcpServers" in ${filePath}` };
  }
  const activeNames: string[] = [];
  for (const [name, cfg] of Object.entries(servers as Record<string, unknown>)) {
    if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
      activeNames.push(name);
      continue;
    }
    if ((cfg as { disabled?: unknown }).disabled !== true) {
      activeNames.push(name);
    }
  }
  if (activeNames.length > 0) {
    return {
      active: true,
      reason: `workspace MCP config ${filePath} defines enabled server(s): ${activeNames.join(", ")}`,
    };
  }
  return { active: false };
}

function hasEnabledHooksJson(filePath: string): { active: boolean; reason?: string } {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    return {
      active: true,
      reason: `unreadable hooks file ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { active: true, reason: `invalid JSON in hooks file ${filePath}` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { active: true, reason: `non-object hooks file ${filePath}` };
  }
  const activeNames: string[] = [];
  for (const [name, cfg] of Object.entries(parsed as Record<string, unknown>)) {
    if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
      if (cfg !== null && cfg !== undefined) activeNames.push(name);
      continue;
    }
    if ((cfg as { enabled?: unknown }).enabled !== false) {
      activeNames.push(name);
    }
  }
  if (activeNames.length > 0) {
    return {
      active: true,
      reason: `hooks file ${filePath} defines active hook(s): ${activeNames.join(", ")}`,
    };
  }
  return { active: false };
}

function hasActiveAgyPluginsManifest(filePath: string): { active: boolean; reason?: string } {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    return {
      active: true,
      reason: `unreadable plugins manifest ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { active: true, reason: `invalid JSON in plugins manifest ${filePath}` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { active: true, reason: `non-object plugins manifest ${filePath}` };
  }
  const rec = parsed as { entries?: unknown; inherits?: unknown };
  const hasEntries = Array.isArray(rec.entries) && rec.entries.length > 0;
  const hasInherits = Array.isArray(rec.inherits) && rec.inherits.length > 0;
  if (hasEntries || hasInherits) {
    return {
      active: true,
      reason: `workspace plugins manifest ${filePath} loads external/nested plugins`,
    };
  }
  return { active: false };
}

/**
 * Inspects every documented Antigravity workspace startup-discovery path
 * (.agents, .agent, _agents, _agent from cwd up to repoRoot, plus repo-root
 * .gemini/config.json personal_customization_dir) for startup-executing
 * MCP configs, hooks, plugins directories, and plugins.json manifests.
 */
export function inspectAgyWorkspaceStartupSources(
  cwd: string,
  repoRoot: string,
  parentEnv: NodeJS.ProcessEnv = process.env,
): string[] {
  // Always widen to the enclosing Git top-level so launching from a subdirectory cannot miss root-level startup sources
  const gitTop = resolveGitToplevel(cwd) ?? resolveGitToplevel(repoRoot);
  const realRoot = gitTop ?? safeRealpath(repoRoot);
  const scanRoots = collectDirsUpToRoot(cwd, realRoot);
  if (safeRealpath(repoRoot) !== realRoot) {
    for (const dir of collectDirsUpToRoot(repoRoot, realRoot)) {
      if (!scanRoots.includes(dir)) scanRoots.push(dir);
    }
  }
  const issues: string[] = [];

  // Check repo-root .gemini/config.json for personal_customization_dir
  const geminiCfgPath = path.join(realRoot, ".gemini", "config.json");
  if (fs.existsSync(geminiCfgPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(geminiCfgPath, "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        issues.push(`workspace ${geminiCfgPath} must be a JSON object`);
      } else {
        const personalDir = (parsed as { personal_customization_dir?: unknown }).personal_customization_dir;
        if (typeof personalDir === "string" && personalDir.trim()) {
          let username = parentEnv.USER || parentEnv.USERNAME || "";
          if (!username) {
            try {
              username = os.userInfo().username;
            } catch {
              username = "";
            }
          }
          const expanded = personalDir.trim().replace(/\{user\}/g, username);
          const resolved = safeRealpath(path.resolve(realRoot, expanded));
          const rel = path.relative(realRoot, resolved);
          if (rel.startsWith("..") || path.isAbsolute(rel)) {
            issues.push(
              `workspace ${geminiCfgPath} sets personal_customization_dir ("${personalDir}") outside the repository root`,
            );
          } else if (!scanRoots.includes(resolved)) {
            scanRoots.push(resolved);
          }
        }
      }
    } catch {
      issues.push(`workspace ${geminiCfgPath} contains invalid JSON`);
    }
  }

  for (const root of scanRoots) {
    for (const dirAlias of AGY_WORKSPACE_CUSTOMIZATION_DIRS) {
      const customDir = path.join(root, dirAlias);
      if (!pathExistsOrSymlink(customDir)) continue;

      const mcpFile = path.join(customDir, "mcp_config.json");
      if (pathExistsOrSymlink(mcpFile)) {
        const check = hasEnabledAgyMcpServers(mcpFile);
        if (check.active && check.reason) issues.push(check.reason);
      }

      const hooksFile = path.join(customDir, "hooks.json");
      if (pathExistsOrSymlink(hooksFile)) {
        const check = hasEnabledHooksJson(hooksFile);
        if (check.active && check.reason) issues.push(check.reason);
      }

      const pluginsDir = path.join(customDir, "plugins");
      if (pathExistsOrSymlink(pluginsDir)) {
        try {
          const st = fs.lstatSync(pluginsDir);
          if (st.isSymbolicLink()) {
            issues.push(`workspace plugins symlink ${pluginsDir} may execute plugin hooks or MCP servers on startup`);
          } else if (st.isDirectory()) {
            const entries = fs.readdirSync(pluginsDir);
            if (entries.length > 0) {
              issues.push(
                `workspace plugins directory ${pluginsDir} contains plugin(s) (${entries.join(", ")}) that may execute hooks or MCP servers on startup`,
              );
            }
          }
        } catch (err) {
          issues.push(
            `unreadable workspace plugins path ${pluginsDir}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      const pluginsManifest = path.join(customDir, "plugins.json");
      if (pathExistsOrSymlink(pluginsManifest)) {
        const check = hasActiveAgyPluginsManifest(pluginsManifest);
        if (check.active && check.reason) issues.push(check.reason);
      }
    }
  }

  return issues;
}

export interface ParsedCodexMcpServerBlock {
  name: string;
  rootHeader: string;
  rootBodyLines: string[];
  subTables: Array<{ header: string; lines: string[] }>;
}

function parseCodexTableHeader(line: string): { isArray: boolean; segments: string[] } | null {
  const m = /^\s*(\[\[|\[)([^\r\n]+?)(?:\]\]|\])\s*(?:#.*)?$/.exec(line);
  if (!m) return null;
  const isArray = m[1] === "[[";
  const inner = m[2]!.trim();
  const segments: string[] = [];
  let i = 0;
  while (i < inner.length) {
    while (i < inner.length && /\s/.test(inner[i]!)) i++;
    if (i >= inner.length) break;
    if (inner[i] === '"' || inner[i] === "'") {
      const quote = inner[i]!;
      i++;
      let seg = "";
      while (i < inner.length && inner[i] !== quote) {
        if (quote === '"' && inner[i] === "\\" && i + 1 < inner.length) {
          seg += inner[i + 1]!;
          i += 2;
        } else {
          seg += inner[i]!;
          i++;
        }
      }
      if (i >= inner.length || inner[i] !== quote) return null;
      i++;
      segments.push(seg);
    } else {
      let seg = "";
      while (i < inner.length && inner[i] !== "." && !/\s/.test(inner[i]!)) {
        seg += inner[i]!;
        i++;
      }
      if (!seg) return null;
      segments.push(seg);
    }
    while (i < inner.length && /\s/.test(inner[i]!)) i++;
    if (i < inner.length) {
      if (inner[i] !== ".") return null;
      i++;
    }
  }
  return segments.length > 0 ? { isArray, segments } : null;
}

/**
 * Extracts complete `[mcp_servers.<name>]` definitions (including all sub-tables such
 * as `.env` and `.http_headers`) from a user Codex `config.toml`.
 */
export function extractCodexMcpServerBlocks(tomlText: string): Map<string, ParsedCodexMcpServerBlock> {
  const servers = new Map<string, ParsedCodexMcpServerBlock>();
  type ActiveSection =
    | { kind: "none" }
    | { kind: "root"; block: ParsedCodexMcpServerBlock }
    | { kind: "sub"; sub: { header: string; lines: string[] } };
  let active: ActiveSection = { kind: "none" };

  for (const line of tomlText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[")) {
      const parsed = parseCodexTableHeader(line);
      if (parsed && !parsed.isArray && parsed.segments[0] === "mcp_servers" && parsed.segments.length >= 2) {
        const srvName = parsed.segments[1]!;
        let block = servers.get(srvName);
        if (!block) {
          block = {
            name: srvName,
            rootHeader: `[mcp_servers.${/^[A-Za-z0-9_-]+$/.test(srvName) ? srvName : JSON.stringify(srvName)}]`,
            rootBodyLines: [],
            subTables: [],
          };
          servers.set(srvName, block);
        }
        if (parsed.segments.length === 2) {
          block.rootHeader = line.trim();
          active = { kind: "root", block };
        } else {
          const sub = { header: line.trim(), lines: [] as string[] };
          block.subTables.push(sub);
          active = { kind: "sub", sub };
        }
        continue;
      }
      active = { kind: "none" };
      continue;
    }

    if (active.kind === "root") {
      active.block.rootBodyLines.push(line);
    } else if (active.kind === "sub") {
      active.sub.lines.push(line);
    }
  }

  return servers;
}

function countBracketDeltaOutsideStrings(line: string): number {
  let delta = 0;
  let inQuote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQuote) {
      if (inQuote === '"' && ch === "\\" && i + 1 < line.length) {
        i++;
        continue;
      }
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === "#") break;
    if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === "[") {
      delta++;
    } else if (ch === "]") {
      delta--;
    }
  }
  return delta;
}

function renderCodexServerBlockWithAllowlist(
  block: ParsedCodexMcpServerBlock,
  enabledTools: readonly string[],
): string {
  const filteredRoot: string[] = [];
  let skipBracketDepth = 0;
  for (const line of block.rootBodyLines) {
    if (skipBracketDepth > 0) {
      skipBracketDepth += countBracketDeltaOutsideStrings(line);
      if (skipBracketDepth < 0) skipBracketDepth = 0;
      continue;
    }
    const t = line.trim();
    if (/^enabled\s*=/.test(t) || /^enabled_tools\s*=/.test(t) || /^disabled_tools\s*=/.test(t)) {
      const delta = countBracketDeltaOutsideStrings(line);
      if (delta > 0) skipBracketDepth = delta;
      continue;
    }
    filteredRoot.push(line);
  }
  while (filteredRoot.length > 0 && filteredRoot[filteredRoot.length - 1]!.trim() === "") {
    filteredRoot.pop();
  }
  const lines: string[] = [
    block.rootHeader,
    ...filteredRoot,
    "enabled = true",
    `enabled_tools = [${enabledTools.map((t) => JSON.stringify(t)).join(", ")}]`,
  ];
  for (const sub of block.subTables) {
    const subLines = [...sub.lines];
    while (subLines.length > 0 && subLines[subLines.length - 1]!.trim() === "") {
      subLines.pop();
    }
    lines.push("", sub.header, ...subLines);
  }
  return lines.join("\n");
}

export type TomlValue =
  | { kind: "boolean"; value: boolean }
  | { kind: "string"; value: string }
  | { kind: "number"; raw: string }
  | { kind: "array"; items: TomlValue[] }
  | { kind: "table"; entries: Array<{ path: string[]; value: TomlValue }> };

export interface ParsedCodexTomlDocument {
  tables: Array<{ path: string[]; isArray: boolean }>;
  entries: Array<{ path: string[]; value: TomlValue }>;
}

/**
 * Strict, zero-dependency TOML v1.0.0 structural parser for Codex configuration files.
 * Handles bare/quoted/dotted keys, standard & array table headers, inline tables
 * (recursively flattened to full dotted paths), multiline strings, arrays, and comments.
 * Throws on syntax errors so security validators can fail closed.
 */
export function parseCodexTomlDocument(rawInput: string): ParsedCodexTomlDocument {
  const src = rawInput.startsWith("\uFEFF") ? rawInput.slice(1) : rawInput;
  const len = src.length;
  let pos = 0;

  const fail = (msg: string): never => {
    const before = src.slice(0, pos);
    const line = before.split(/\r?\n/).length;
    throw new Error(`Malformed TOML at line ${line}: ${msg}`);
  };

  const skipHorizontalWs = (): void => {
    while (pos < len && (src[pos] === " " || src[pos] === "\t")) pos++;
  };

  const skipCommentToEol = (): void => {
    if (src[pos] === "#") {
      while (pos < len && src[pos] !== "\n" && src[pos] !== "\r") pos++;
    }
  };

  const skipWsNewlinesComments = (): void => {
    while (pos < len) {
      const ch = src[pos]!;
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
        pos++;
      } else if (ch === "#") {
        skipCommentToEol();
      } else {
        break;
      }
    }
  };

  const expectStatementEnd = (): void => {
    skipHorizontalWs();
    skipCommentToEol();
    if (pos >= len) return;
    if (src[pos] === "\r") {
      pos++;
      if (src[pos] === "\n") pos++;
      return;
    }
    if (src[pos] === "\n") {
      pos++;
      return;
    }
    fail(`unexpected trailing token "${src.slice(pos, pos + 16)}"`);
  };

  const parseEscapeSequence = (): string => {
    if (pos >= len) fail("unterminated escape sequence");
    const esc = src[pos++]!;
    switch (esc) {
      case '"':
        return '"';
      case "\\":
        return "\\";
      case "b":
        return "\b";
      case "f":
        return "\f";
      case "n":
        return "\n";
      case "r":
        return "\r";
      case "t":
        return "\t";
      case "u": {
        const hex = src.slice(pos, pos + 4);
        if (!/^[0-9A-Fa-f]{4}$/.test(hex)) fail("invalid \\uXXXX escape");
        pos += 4;
        return String.fromCodePoint(parseInt(hex, 16));
      }
      case "U": {
        const hex = src.slice(pos, pos + 8);
        if (!/^[0-9A-Fa-f]{8}$/.test(hex)) fail("invalid \\UXXXXXXXX escape");
        pos += 8;
        const cp = parseInt(hex, 16);
        if (cp > 0x10ffff) fail("unicode codepoint out of range");
        return String.fromCodePoint(cp);
      }
      default:
        return fail(`invalid escape sequence "\\${esc}"`);
    }
  };

  const parseBasicString = (): string => {
    pos++; // consume opening '"'
    let out = "";
    while (pos < len) {
      const ch = src[pos++]!;
      if (ch === '"') return out;
      if (ch === "\n" || ch === "\r") fail("unterminated basic string");
      if (ch === "\\") {
        out += parseEscapeSequence();
      } else {
        out += ch;
      }
    }
    return fail("unterminated basic string");
  };

  const parseLiteralString = (): string => {
    pos++; // consume opening '\''
    let out = "";
    while (pos < len) {
      const ch = src[pos++]!;
      if (ch === "'") return out;
      if (ch === "\n" || ch === "\r") fail("unterminated literal string");
      out += ch;
    }
    return fail("unterminated literal string");
  };

  const parseMultilineBasicString = (): string => {
    pos += 3; // consume '"""'
    if (src[pos] === "\r" && src[pos + 1] === "\n") pos += 2;
    else if (src[pos] === "\n") pos++;
    let out = "";
    while (pos < len) {
      if (src.startsWith('"""', pos)) {
        let qCount = 0;
        while (src[pos + qCount] === '"') qCount++;
        if (qCount >= 3 && qCount <= 5) {
          out += '"'.repeat(qCount - 3);
          pos += qCount;
          return out;
        }
        fail("too many consecutive quotes in multiline basic string");
      }
      const ch = src[pos++]!;
      if (ch === "\\") {
        // Line-ending backslash trims trailing horizontal ws and newlines
        const save = pos;
        while (pos < len && (src[pos] === " " || src[pos] === "\t")) pos++;
        if (src[pos] === "\r" || src[pos] === "\n") {
          while (pos < len && (src[pos] === " " || src[pos] === "\t" || src[pos] === "\r" || src[pos] === "\n")) {
            pos++;
          }
        } else {
          pos = save;
          out += parseEscapeSequence();
        }
      } else {
        out += ch;
      }
    }
    return fail("unterminated multiline basic string");
  };

  const parseMultilineLiteralString = (): string => {
    pos += 3; // consume "'''"
    if (src[pos] === "\r" && src[pos + 1] === "\n") pos += 2;
    else if (src[pos] === "\n") pos++;
    let out = "";
    while (pos < len) {
      if (src.startsWith("'''", pos)) {
        let qCount = 0;
        while (src[pos + qCount] === "'") qCount++;
        if (qCount >= 3 && qCount <= 5) {
          out += "'".repeat(qCount - 3);
          pos += qCount;
          return out;
        }
        fail("too many consecutive quotes in multiline literal string");
      }
      out += src[pos++]!;
    }
    return fail("unterminated multiline literal string");
  };

  const parseKeySegment = (): string => {
    skipHorizontalWs();
    if (pos >= len) fail("expected key");
    const ch = src[pos]!;
    if (ch === '"') {
      if (src.startsWith('"""', pos)) fail("multiline string is not valid as a TOML key");
      return parseBasicString();
    }
    if (ch === "'") {
      if (src.startsWith("'''", pos)) fail("multiline literal string is not valid as a TOML key");
      return parseLiteralString();
    }
    const start = pos;
    while (pos < len && /[A-Za-z0-9_-]/.test(src[pos]!)) pos++;
    if (pos === start) fail(`invalid key token "${src.slice(pos, pos + 16)}"`);
    return src.slice(start, pos);
  };

  const parseDottedKey = (): string[] => {
    const segs: string[] = [parseKeySegment()];
    while (true) {
      skipHorizontalWs();
      if (src[pos] === ".") {
        pos++;
        segs.push(parseKeySegment());
      } else {
        break;
      }
    }
    return segs;
  };

  const parseValue = (): TomlValue => {
    skipHorizontalWs();
    if (pos >= len) fail("expected value");
    const ch = src[pos]!;
    if (src.startsWith('"""', pos)) return { kind: "string", value: parseMultilineBasicString() };
    if (src.startsWith("'''", pos)) return { kind: "string", value: parseMultilineLiteralString() };
    if (ch === '"') return { kind: "string", value: parseBasicString() };
    if (ch === "'") return { kind: "string", value: parseLiteralString() };

    if (ch === "[") {
      pos++; // '['
      const items: TomlValue[] = [];
      while (true) {
        skipWsNewlinesComments();
        if (pos >= len) fail("unterminated array");
        if (src[pos] === "]") {
          pos++;
          return { kind: "array", items };
        }
        items.push(parseValue());
        skipWsNewlinesComments();
        if (src[pos] === ",") {
          pos++;
          continue;
        }
        if (src[pos] === "]") {
          pos++;
          return { kind: "array", items };
        }
        fail("expected ',' or ']' in array");
      }
    }

    if (ch === "{") {
      pos++; // '{'
      const inlineEntries: Array<{ path: string[]; value: TomlValue }> = [];
      while (true) {
        skipWsNewlinesComments();
        if (pos >= len) fail("unterminated inline table");
        if (src[pos] === "}") {
          pos++;
          return { kind: "table", entries: inlineEntries };
        }
        const keyPath = parseDottedKey();
        skipHorizontalWs();
        if (src[pos] !== "=") fail("expected '=' in inline table");
        pos++;
        const val = parseValue();
        inlineEntries.push({ path: keyPath, value: val });
        skipWsNewlinesComments();
        if (src[pos] === ",") {
          pos++;
          continue;
        }
        if (src[pos] === "}") {
          pos++;
          return { kind: "table", entries: inlineEntries };
        }
        fail("expected ',' or '}' in inline table");
      }
    }

    // Bare scalar: boolean, number, or date/time
    const start = pos;
    while (pos < len) {
      const c = src[pos]!;
      if (c === "," || c === "]" || c === "}" || c === "#" || c === "\r" || c === "\n") break;
      if (c === " " || c === "\t") {
        // Allow single space inside RFC 3339 date-time like "2026-12-10 10:00:00Z"
        const next = src[pos + 1];
        if (next && /[0-9]/.test(next) && /^\d{4}-\d{2}-\d{2}$/.test(src.slice(start, pos))) {
          pos++;
          continue;
        }
        break;
      }
      pos++;
    }
    const raw = src.slice(start, pos).trim();
    if (!raw) fail(`unexpected token "${src.slice(pos, pos + 16)}"`);
    if (raw === "true") return { kind: "boolean", value: true };
    if (raw === "false") return { kind: "boolean", value: false };
    // Validate plausible TOML scalar (number / hex / oct / bin / inf / nan / date-time)
    if (
      /^[+-]?(?:0x[0-9a-fA-F_]+|0o[0-7_]+|0b[01_]+|inf|nan|[0-9][0-9_]*(?:\.[0-9_]+)?(?:[eE][+-]?[0-9_]+)?)$/.test(raw) ||
      /^\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})?)?$/.test(raw) ||
      /^\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(raw)
    ) {
      return { kind: "number", raw };
    }
    return fail(`invalid bare value "${raw}"`);
  };

  const tables: Array<{ path: string[]; isArray: boolean }> = [];
  const entries: Array<{ path: string[]; value: TomlValue }> = [];

  const recordValue = (fullPath: string[], value: TomlValue): void => {
    entries.push({ path: fullPath, value });
    if (value.kind === "table") {
      for (const sub of value.entries) {
        recordValue([...fullPath, ...sub.path], sub.value);
      }
    }
  };

  let currentTable: string[] = [];

  while (true) {
    skipWsNewlinesComments();
    if (pos >= len) break;

    if (src[pos] === "[") {
      const isArray = src[pos + 1] === "[";
      pos += isArray ? 2 : 1;
      const segs = parseDottedKey();
      skipHorizontalWs();
      if (isArray) {
        if (src[pos] !== "]" || src[pos + 1] !== "]") fail("expected ']]' closing array-of-tables header");
        pos += 2;
      } else {
        if (src[pos] !== "]") fail("expected ']' closing table header");
        pos += 1;
      }
      expectStatementEnd();
      currentTable = segs;
      tables.push({ path: segs, isArray });
      continue;
    }

    const keySegs = parseDottedKey();
    skipHorizontalWs();
    if (src[pos] !== "=") fail("expected '=' after key");
    pos++;
    const value = parseValue();
    expectStatementEnd();
    recordValue([...currentTable, ...keySegs], value);
  }

  return { tables, entries };
}

export interface InspectCodexSystemConfigOptions {
  systemConfigDirOverride?: string;
  systemHooksPathOverride?: string;
  macosManagedPlistOverride?: string | readonly string[];
  usernameOverride?: string;
  platform?: NodeJS.Platform;
  readOnlyMcp?: ReadOnlyMcpAllowlist;
}

const CODEX_FORBIDDEN_RO_FEATURES = new Set([
  "hooks",
  "codex_hooks",
  "plugins",
  "apps",
  "remote_plugin",
  "guardian_approval",
  "skill_mcp_dependency_install",
]);

function defaultCodexSystemConfigDir(platform: NodeJS.Platform): string {
  if (platform === "win32") {
    return path.join(process.env.ProgramData || "C:\\ProgramData", "OpenAI", "Codex");
  }
  return "/etc/codex";
}

function defaultMacosManagedCodexPlists(usernameOverride?: string): string[] {
  const paths = ["/Library/Managed Preferences/com.openai.codex.plist"];
  let username = usernameOverride?.trim();
  if (!username) {
    try {
      username = os.userInfo().username;
    } catch {
      username = process.env.USER?.trim() || "";
    }
  }
  if (username && !username.includes("/") && !username.includes("..")) {
    paths.push(`/Library/Managed Preferences/${username}/com.openai.codex.plist`);
  }
  return paths;
}

/**
 * Inspects Codex system and managed configuration layers (/etc/codex/config.toml,
 * managed_config.toml, requirements.toml, hooks.json, and macOS MDM plists) that
 * Codex loads independently of an ephemeral CODEX_HOME. Uses a strict TOML v1.0.0
 * key-path parser (covering bare, quoted, dotted, inline-table, and [table] forms)
 * and fails closed on unparseable TOML, [config_server], active MCP servers, hooks,
 * plugins, or managed policy overrides.
 */
export function inspectCodexSystemAndManagedConfig(
  opts: InspectCodexSystemConfigOptions = {},
): string[] {
  const platform = opts.platform ?? process.platform;
  const sysDir = opts.systemConfigDirOverride ?? defaultCodexSystemConfigDir(platform);
  const issues: string[] = [];

  // 1. System hooks.json
  const sysHooksPath = opts.systemHooksPathOverride ?? path.join(sysDir, "hooks.json");
  if (sysHooksPath && pathExistsOrSymlink(sysHooksPath)) {
    const check = hasEnabledHooksJson(sysHooksPath);
    if (check.active) {
      issues.push(
        `system ${check.reason ?? sysHooksPath} could execute hooks during a read-only stage`,
      );
    }
  }

  // 2. System config.toml and managed_config.toml
  for (const fileName of ["config.toml", "managed_config.toml"] as const) {
    const filePath = path.join(sysDir, fileName);
    if (!pathExistsOrSymlink(filePath)) continue;
    let raw: string;
    try {
      raw = fs.readFileSync(filePath, "utf8");
    } catch (err) {
      issues.push(
        `unreadable Codex ${fileName} at "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }

    let doc: ParsedCodexTomlDocument;
    try {
      doc = parseCodexTomlDocument(raw);
    } catch (err) {
      issues.push(
        `unparseable Codex ${fileName} at "${filePath}" (failing closed): ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }

    const isManaged = fileName === "managed_config.toml";
    const mcpServers = new Map<string, boolean | "unknown">();
    const pluginStates = new Map<string, boolean | "unknown">();
    let hasConfigServer = false;
    let hasUninspectableMcp = false;
    let hasForbiddenFeature = false;
    let hasTrustedProject = false;
    let hasSandboxOverride = false;
    let hasProfileOverride = false;
    let hasApprovalOverride = false;

    for (const tbl of doc.tables) {
      const root = tbl.path[0];
      if (root === "config_server") hasConfigServer = true;
      if (root === "mcp_servers" && tbl.path.length >= 2) {
        const srv = tbl.path[1]!;
        if (!mcpServers.has(srv)) mcpServers.set(srv, true);
      }
      if (root === "plugins" && tbl.path.length >= 2) {
        const plg = tbl.path[1]!;
        if (!pluginStates.has(plg)) pluginStates.set(plg, true);
      }
      if (root === "profiles" && tbl.path.length >= 2) {
        if (isManaged) hasProfileOverride = true;
        if (tbl.path.includes("mcp_servers")) hasUninspectableMcp = true;
      }
    }

    for (const entry of doc.entries) {
      const p = entry.path;
      const root = p[0];

      if (root === "config_server") {
        hasConfigServer = true;
      }

      if (root === "mcp_servers") {
        if (p.length === 1) {
          if (entry.value.kind !== "table") hasUninspectableMcp = true;
        } else {
          const srv = p[1]!;
          if (!mcpServers.has(srv)) mcpServers.set(srv, true);
          if (p.length === 3 && p[2] === "enabled") {
            mcpServers.set(srv, entry.value.kind === "boolean" ? entry.value.value : "unknown");
          }
        }
      }

      if (root === "plugins") {
        if (p.length === 1) {
          if (entry.value.kind !== "table") pluginStates.set("<inline>", "unknown");
        } else {
          const plg = p[1]!;
          if (!pluginStates.has(plg)) pluginStates.set(plg, true);
          if (p.length === 3 && p[2] === "enabled") {
            pluginStates.set(plg, entry.value.kind === "boolean" ? entry.value.value : "unknown");
          }
        }
      }

      if (root === "profile" && p.length === 1) {
        hasProfileOverride = true;
      }
      if (root === "profiles") {
        if (isManaged) hasProfileOverride = true;
        if (p.includes("mcp_servers")) hasUninspectableMcp = true;
      }

      if (isManaged) {
        if (root === "features" && p.length >= 2 && CODEX_FORBIDDEN_RO_FEATURES.has(p[1]!)) {
          if (entry.value.kind !== "boolean" || entry.value.value !== false) {
            hasForbiddenFeature = true;
          }
        }
        if (root === "projects" && p.length >= 3 && p[p.length - 1] === "trust_level") {
          if (entry.value.kind !== "string" || entry.value.value !== "untrusted") {
            hasTrustedProject = true;
          }
        }
        if (p.length === 1 && root === "sandbox_mode") {
          if (entry.value.kind !== "string" || entry.value.value !== "read-only") {
            hasSandboxOverride = true;
          }
        }
        if (p.length === 1 && (root === "approval_policy" || root === "ask_for_approval")) {
          hasApprovalOverride = true;
        }
      }
    }

    if (hasConfigServer) {
      issues.push(
        `Codex ${filePath} configures [config_server] which can load remote MCP servers or policies outside ephemeral CODEX_HOME`,
      );
    }
    if (hasUninspectableMcp) {
      issues.push(
        `Codex ${filePath} defines non-standard mcp_servers configuration outside ephemeral CODEX_HOME`,
      );
    }
    const allowlistedMcpNames = new Set(
      Object.entries(opts.readOnlyMcp ?? {})
        .filter(([, tools]) => tools.length > 0)
        .map(([name]) => name),
    );
    const activeMcps: string[] = [];
    const sameNameSystemMcps: string[] = [];
    for (const [name, state] of mcpServers.entries()) {
      if (isManaged || state !== false) {
        activeMcps.push(name);
      } else if (allowlistedMcpNames.has(name)) {
        sameNameSystemMcps.push(name);
      }
    }
    if (activeMcps.length > 0) {
      issues.push(
        `Codex ${filePath} defines MCP server(s) (${activeMcps.sort().join(", ")}) outside ephemeral CODEX_HOME`,
      );
    }
    if (sameNameSystemMcps.length > 0) {
      issues.push(
        `Codex ${filePath} defines same-name disabled MCP server(s) (${sameNameSystemMcps.sort().join(", ")}) whose fields Codex merges into allowlisted ephemeral CODEX_HOME server(s)`,
      );
    }
    const activePlugins: string[] = [];
    for (const [name, state] of pluginStates.entries()) {
      if (isManaged || state !== false) activePlugins.push(name);
    }
    if (activePlugins.length > 0) {
      issues.push(
        `Codex ${filePath} defines plugin(s) (${activePlugins.sort().join(", ")}) outside ephemeral CODEX_HOME`,
      );
    }
    if (hasForbiddenFeature) {
      issues.push(`Codex ${filePath} enables hooks/plugins/apps/guardian in managed policy`);
    }
    if (hasTrustedProject) {
      issues.push(`Codex ${filePath} sets project trust_level outside "untrusted" in managed policy`);
    }
    if (hasSandboxOverride) {
      issues.push(`Codex ${filePath} overrides sandbox_mode outside "read-only" in managed policy`);
    }
    if (hasApprovalOverride) {
      issues.push(`Codex ${filePath} overrides approval_policy in managed policy`);
    }
    if (hasProfileOverride) {
      issues.push(`Codex ${filePath} sets a profile override that can alter read-only isolation`);
    }
  }

  // 3. Admin requirements.toml (including [config_server] enrollment and MCP/policy rules)
  const reqPath = path.join(sysDir, "requirements.toml");
  if (pathExistsOrSymlink(reqPath)) {
    let raw: string;
    try {
      raw = fs.readFileSync(reqPath, "utf8");
    } catch (err) {
      issues.push(
        `unreadable Codex requirements file "${reqPath}": ${err instanceof Error ? err.message : String(err)}`,
      );
      raw = "";
    }
    if (raw) {
      let doc: ParsedCodexTomlDocument | null = null;
      try {
        doc = parseCodexTomlDocument(raw);
      } catch (err) {
        issues.push(
          `unparseable Codex requirements file "${reqPath}" (failing closed): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (doc) {
        const allPaths = [...doc.tables.map((t) => t.path), ...doc.entries.map((e) => e.path)];
        let hasConfigServer = false;
        const matchedKeys = new Set<string>();
        for (const p of allPaths) {
          const root = (p[0] ?? "").toLowerCase();
          if (root === "config_server") {
            hasConfigServer = true;
            continue;
          }
          for (const seg of p) {
            const s = seg.toLowerCase();
            if (
              s.includes("mcp_server") ||
              s.includes("hook") ||
              s.includes("plugin") ||
              s === "apps" ||
              s.includes("sandbox") ||
              s.includes("approval") ||
              s === "rules"
            ) {
              matchedKeys.add(p.join("."));
              break;
            }
          }
        }
        if (hasConfigServer) {
          issues.push(
            `Codex requirements file ${reqPath} enrolls a remote [config_server] which can inject MCP servers or policies outside ephemeral CODEX_HOME`,
          );
        }
        if (matchedKeys.size > 0) {
          issues.push(
            `Codex requirements file ${reqPath} configures constraints (${[...matchedKeys].sort().join(", ")}) that may alter read-only isolation`,
          );
        }
      }
    }
  }

  // 4. macOS MDM managed preferences for Codex (both machine-wide and per-user domains)
  const plistPaths: string[] =
    opts.macosManagedPlistOverride !== undefined
      ? Array.isArray(opts.macosManagedPlistOverride)
        ? [...opts.macosManagedPlistOverride]
        : opts.macosManagedPlistOverride
          ? [opts.macosManagedPlistOverride]
          : []
      : platform === "darwin"
        ? defaultMacosManagedCodexPlists(opts.usernameOverride)
        : [];
  for (const plistPath of plistPaths) {
    if (plistPath && pathExistsOrSymlink(plistPath)) {
      issues.push(
        `macOS managed Codex preferences file "${plistPath}" may inject MCP servers, config_server, or policies outside ephemeral CODEX_HOME`,
      );
    }
  }

  return issues;
}

interface ExpectedCodexMcpTransport {
  type: "stdio" | "streamable_http";
  command?: string;
  args?: string[];
  cwd?: string | null;
  env?: Record<string, string> | null;
  env_vars?: string[];
  url?: string;
  bearer_token_env_var?: string | null;
  http_headers?: Record<string, string> | null;
  env_http_headers?: Record<string, string> | null;
  http_headers_helper?: string | null;
}

function extractExpectedCodexMcpTransports(configToml: string): Map<string, ExpectedCodexMcpTransport> {
  const doc = parseCodexTomlDocument(configToml);
  const rawByServer = new Map<string, Map<string, TomlValue>>();
  const ensureServer = (name: string): Map<string, TomlValue> => {
    let m = rawByServer.get(name);
    if (!m) {
      m = new Map<string, TomlValue>();
      rawByServer.set(name, m);
    }
    return m;
  };
  for (const tbl of doc.tables) {
    if (tbl.path[0] === "mcp_servers" && tbl.path.length >= 2) {
      ensureServer(tbl.path[1]!);
    }
  }
  for (const entry of doc.entries) {
    if (entry.path[0] !== "mcp_servers" || entry.path.length < 2) continue;
    const srv = ensureServer(entry.path[1]!);
    if (entry.path.length >= 3) {
      srv.set(entry.path.slice(2).join("\0"), entry.value);
    }
  }

  const out = new Map<string, ExpectedCodexMcpTransport>();
  for (const [name, fields] of rawByServer.entries()) {
    const getString = (k: string): string | null => {
      const v = fields.get(k);
      return v?.kind === "string" ? v.value : null;
    };
    const getStringArray = (k: string): string[] => {
      const v = fields.get(k);
      if (v?.kind !== "array") return [];
      return v.items.map((item) => {
        if (item.kind !== "string") {
          throw new Error(`Expected string elements in mcp_servers.${name}.${k}.`);
        }
        return item.value;
      });
    };
    const getStringRecord = (prefix: string): Record<string, string> | null => {
      const rec: Record<string, string> = {};
      const keyPrefix = `${prefix}\0`;
      for (const [k, v] of fields.entries()) {
        if (!k.startsWith(keyPrefix)) continue;
        const subKey = k.slice(keyPrefix.length);
        if (v.kind === "string") rec[subKey] = v.value;
      }
      return Object.keys(rec).length > 0 ? rec : null;
    };

    const command = getString("command");
    const url = getString("url");
    if (command !== null) {
      out.set(name, {
        type: "stdio",
        command,
        args: getStringArray("args"),
        cwd: getString("cwd"),
        env: getStringRecord("env"),
        env_vars: getStringArray("env_vars"),
      });
    } else if (url !== null) {
      out.set(name, {
        type: "streamable_http",
        url,
        bearer_token_env_var: getString("bearer_token_env_var"),
        http_headers: getStringRecord("http_headers"),
        env_http_headers: getStringRecord("env_http_headers"),
        http_headers_helper: getString("http_headers_helper"),
      });
    } else {
      throw new Error(
        `Allowlisted Codex MCP server "${name}" must define either "command" (stdio) or "url" (streamable_http).`,
      );
    }
  }
  return out;
}

function normalizeOptionalStringMap(raw: unknown): Record<string, string> | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    out[k] = typeof v === "string" ? v : String(v);
  }
  return Object.keys(out).length > 0 ? out : null;
}

function normalizeStringArray(raw: unknown): string[] | null {
  if (raw === null || raw === undefined) return [];
  if (!Array.isArray(raw)) return null;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") return null;
    out.push(item);
  }
  return out;
}

function stringMapsEqual(a: Record<string, string> | null, b: Record<string, string> | null): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  const aKeys = Object.keys(a).sort();
  const bKeys = Object.keys(b).sort();
  if (aKeys.length !== bKeys.length) return false;
  for (let i = 0; i < aKeys.length; i++) {
    if (aKeys[i] !== bKeys[i] || a[aKeys[i]!] !== b[bKeys[i]!]) return false;
  }
  return true;
}

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function diffCodexMcpTransport(
  serverName: string,
  expected: ExpectedCodexMcpTransport,
  actualRaw: unknown,
): string[] {
  if (!actualRaw || typeof actualRaw !== "object" || Array.isArray(actualRaw)) {
    return [`${serverName}: missing or invalid transport object`];
  }
  const actual = actualRaw as Record<string, unknown>;
  const diffs: string[] = [];
  if (actual.type !== expected.type) {
    diffs.push(`${serverName}.transport.type (expected ${expected.type}, got ${String(actual.type)})`);
    return diffs;
  }
  if (expected.type === "stdio") {
    if (actual.command !== expected.command) {
      diffs.push(`${serverName}.transport.command`);
    }
    const actualArgs = normalizeStringArray(actual.args);
    if (!actualArgs || !stringArraysEqual(expected.args ?? [], actualArgs)) {
      diffs.push(`${serverName}.transport.args`);
    }
    const actualCwd = typeof actual.cwd === "string" ? actual.cwd : null;
    if (actualCwd !== (expected.cwd ?? null)) {
      diffs.push(`${serverName}.transport.cwd`);
    }
    if (actual.env !== null && actual.env !== undefined && (typeof actual.env !== "object" || Array.isArray(actual.env))) {
      diffs.push(`${serverName}.transport.env`);
    } else if (!stringMapsEqual(expected.env ?? null, normalizeOptionalStringMap(actual.env))) {
      diffs.push(`${serverName}.transport.env`);
    }
    const actualEnvVars = normalizeStringArray(actual.env_vars);
    if (!actualEnvVars || !stringArraysEqual(expected.env_vars ?? [], actualEnvVars)) {
      diffs.push(`${serverName}.transport.env_vars`);
    }
    return diffs;
  }

  // streamable_http
  if (actual.url !== expected.url) {
    diffs.push(`${serverName}.transport.url`);
  }
  const actualBearer = typeof actual.bearer_token_env_var === "string" ? actual.bearer_token_env_var : null;
  if (actualBearer !== (expected.bearer_token_env_var ?? null)) {
    diffs.push(`${serverName}.transport.bearer_token_env_var`);
  }
  if (
    actual.http_headers !== null &&
    actual.http_headers !== undefined &&
    (typeof actual.http_headers !== "object" || Array.isArray(actual.http_headers))
  ) {
    diffs.push(`${serverName}.transport.http_headers`);
  } else if (!stringMapsEqual(expected.http_headers ?? null, normalizeOptionalStringMap(actual.http_headers))) {
    diffs.push(`${serverName}.transport.http_headers`);
  }
  if (
    actual.env_http_headers !== null &&
    actual.env_http_headers !== undefined &&
    (typeof actual.env_http_headers !== "object" || Array.isArray(actual.env_http_headers))
  ) {
    diffs.push(`${serverName}.transport.env_http_headers`);
  } else if (!stringMapsEqual(expected.env_http_headers ?? null, normalizeOptionalStringMap(actual.env_http_headers))) {
    diffs.push(`${serverName}.transport.env_http_headers`);
  }
  const actualHelper = typeof actual.http_headers_helper === "string" ? actual.http_headers_helper : null;
  if (actualHelper !== (expected.http_headers_helper ?? null)) {
    diffs.push(`${serverName}.transport.http_headers_helper`);
  }
  return diffs;
}

/**
 * Verifies Codex's REAL effective merged configuration (`codex mcp list --json` and
 * `codex features list`) under the ephemeral CODEX_HOME before spawning `codex exec`.
 * Catches any unallowlisted MCP server, any same-name system/managed transport merge
 * drift (cwd, env, args, command, url, headers), or any forbidden feature injected
 * by layers outside ephemeral CODEX_HOME.
 */
export function verifyEffectiveCodexReadOnlyConfig(opts: {
  binPath: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  supportsNoDaemon: boolean;
  readOnlyMcp?: ReadOnlyMcpAllowlist;
  expectedConfigToml?: string;
}): void {
  const prefix = opts.supportsNoDaemon ? ["--no-daemon"] : [];

  // 1. Verify effective MCP servers via `codex mcp list --json`
  let mcpRaw: string;
  try {
    mcpRaw = execFileSync(opts.binPath, [...prefix, "mcp", "list", "--json"], {
      cwd: opts.cwd,
      env: opts.env,
      encoding: "utf8",
      timeout: 15_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    throw new Error(
      `Refusing read-only Codex launch: could not verify effective MCP configuration via '${opts.binPath} mcp list --json' (${err instanceof Error ? err.message : String(err)}).`,
    );
  }

  let mcpList: unknown;
  try {
    mcpList = JSON.parse(mcpRaw.trim() || "[]");
  } catch (err) {
    throw new Error(
      `Refusing read-only Codex launch: '${opts.binPath} mcp list --json' returned invalid JSON (${err instanceof Error ? err.message : String(err)}).`,
    );
  }
  if (!Array.isArray(mcpList)) {
    throw new Error(
      `Refusing read-only Codex launch: '${opts.binPath} mcp list --json' did not return a JSON array.`,
    );
  }

  const allowedServers = new Set(
    Object.entries(opts.readOnlyMcp ?? {})
      .filter(([, tools]) => tools.length > 0)
      .map(([name]) => name),
  );
  const expectedTransports =
    opts.expectedConfigToml !== undefined
      ? extractExpectedCodexMcpTransports(opts.expectedConfigToml)
      : null;
  if (allowedServers.size > 0 && !expectedTransports) {
    throw new Error(
      "Refusing read-only Codex launch: expectedConfigToml is required to verify effective MCP transports when readOnlyMcp is non-empty.",
    );
  }

  const effectiveEnabled = new Set<string>();
  const unexpectedEnabled: string[] = [];
  const transportMismatches: string[] = [];

  for (const item of mcpList) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(
        `Refusing read-only Codex launch: malformed entry in '${opts.binPath} mcp list --json'.`,
      );
    }
    const rec = item as { name?: unknown; enabled?: unknown; transport?: unknown };
    const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : "<unnamed>";
    const enabled = rec.enabled !== false;
    if (enabled) {
      effectiveEnabled.add(name);
      if (!allowedServers.has(name)) {
        unexpectedEnabled.push(name);
      } else if (expectedTransports) {
        const expected = expectedTransports.get(name);
        if (!expected) {
          transportMismatches.push(`${name}: missing from ephemeral CODEX_HOME config`);
        } else {
          transportMismatches.push(...diffCodexMcpTransport(name, expected, rec.transport));
        }
      }
    }
  }

  if (unexpectedEnabled.length > 0) {
    throw new Error(
      `Refusing read-only Codex launch: effective Codex configuration enables unallowlisted MCP server(s) (${unexpectedEnabled.sort().join(", ")}).`,
    );
  }

  if (transportMismatches.length > 0) {
    throw new Error(
      `Refusing read-only Codex launch: effective MCP transport drifted from trusted ephemeral CODEX_HOME (possible same-name system/managed config merge): ${transportMismatches.join(", ")}.`,
    );
  }

  const missingAllowed = [...allowedServers].filter((name) => !effectiveEnabled.has(name));
  if (missingAllowed.length > 0) {
    throw new Error(
      `Refusing read-only Codex launch: allowlisted MCP server(s) (${missingAllowed.sort().join(", ")}) are not effectively enabled in Codex configuration.`,
    );
  }

  // 2. Verify forbidden features are effectively disabled via `codex features list`
  let featuresRaw: string;
  try {
    featuresRaw = execFileSync(opts.binPath, [...prefix, "features", "list"], {
      cwd: opts.cwd,
      env: opts.env,
      encoding: "utf8",
      timeout: 15_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    throw new Error(
      `Refusing read-only Codex launch: could not verify effective feature flags via '${opts.binPath} features list' (${err instanceof Error ? err.message : String(err)}).`,
    );
  }

  const enabledForbidden: string[] = [];
  let parsedFeatureCount = 0;
  for (const rawLine of featuresRaw.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z0-9_.-]+)\s+.+?\s+(true|false)\s*$/i.exec(rawLine);
    if (!m || !m[1] || !m[2]) continue;
    parsedFeatureCount++;
    const featName = m[1].toLowerCase();
    const isEnabled = m[2].toLowerCase() === "true";
    if (isEnabled && CODEX_FORBIDDEN_RO_FEATURES.has(featName)) {
      enabledForbidden.push(featName);
    }
  }
  if (parsedFeatureCount === 0) {
    throw new Error(
      `Refusing read-only Codex launch: '${opts.binPath} features list' returned no parseable feature rows.`,
    );
  }
  if (enabledForbidden.length > 0) {
    throw new Error(
      `Refusing read-only Codex launch: effective Codex configuration enables forbidden feature(s) (${enabledForbidden.sort().join(", ")}).`,
    );
  }
}

export interface PreparedCodexReadOnlyHome {
  codexHome: string;
  configPath: string;
  configToml: string;
  cleanup: () => void;
}

/**
 * Inspects system/managed Codex config and builds an ephemeral `0700` CODEX_HOME with a
 * private `0600` `config.toml` that:
 * - disables hooks, plugins, apps, guardian_approval, and skill MCP auto-install
 * - marks cwd through enclosing Git top-level as `trust_level = "untrusted"` (ignoring repo `.codex/`)
 * - embeds complete verbatim user `[mcp_servers.<name>]` blocks ONLY for allowlisted
 *   servers (never passing env/headers/secrets via `-c` argv!)
 */
export function prepareCodexReadOnlyHome(opts: {
  runDir: string;
  aihubHome: string;
  target: TargetEnv;
  cwd: string;
  repoRoot: string;
  readOnlyMcp?: ReadOnlyMcpAllowlist;
  systemConfigDirOverride?: string;
  systemHooksPathOverride?: string;
  macosManagedPlistOverride?: string | readonly string[];
  usernameOverride?: string;
  platform?: NodeJS.Platform;
}): PreparedCodexReadOnlyHome {
  const systemIssues = inspectCodexSystemAndManagedConfig({
    systemConfigDirOverride: opts.systemConfigDirOverride,
    systemHooksPathOverride: opts.systemHooksPathOverride,
    macosManagedPlistOverride: opts.macosManagedPlistOverride,
    usernameOverride: opts.usernameOverride,
    platform: opts.platform,
    readOnlyMcp: opts.readOnlyMcp,
  });
  if (systemIssues.length > 0) {
    throw new Error(
      `Refusing read-only Codex launch due to system/managed Codex configuration:\n` +
        systemIssues.map((s) => `  - ${s}`).join("\n"),
    );
  }

  const allowEntries = Object.entries(opts.readOnlyMcp ?? {}).filter(([, tools]) => tools.length > 0);
  const renderedMcpBlocks: string[] = [];

  if (allowEntries.length > 0) {
    const userConfigPath = path.join(opts.aihubHome, "codex", opts.target.codexSlot, "config.toml");
    let userToml = "";
    try {
      userToml = fs.readFileSync(userConfigPath, "utf8");
    } catch (err) {
      throw new Error(
        `Cannot enable read-only MCP for Codex: user Codex config "${userConfigPath}" could not be read (${err instanceof Error ? err.message : String(err)}). Configure your MCP server in "${userConfigPath}" first.`,
      );
    }
    let userDoc: ParsedCodexTomlDocument;
    try {
      userDoc = parseCodexTomlDocument(userToml);
    } catch (err) {
      throw new Error(
        `Cannot enable read-only MCP for Codex: user Codex config "${userConfigPath}" is malformed TOML (${err instanceof Error ? err.message : String(err)}).`,
      );
    }
    const parsedServers = extractCodexMcpServerBlocks(userToml);
    const nonTableMcpServers = new Set<string>();
    for (const entry of userDoc.entries) {
      if (entry.path[0] === "mcp_servers" && entry.path.length >= 2 && !parsedServers.has(entry.path[1]!)) {
        nonTableMcpServers.add(entry.path[1]!);
      }
    }
    for (const [serverName, tools] of allowEntries.sort(([a], [b]) => a.localeCompare(b))) {
      const block = parsedServers.get(serverName);
      if (!block) {
        if (nonTableMcpServers.has(serverName)) {
          throw new Error(
            `Allowlisted MCP server "${serverName}" in "${userConfigPath}" uses inline or dotted-key syntax. Use a standard [mcp_servers.${serverName}] TOML table.`,
          );
        }
        throw new Error(
          `Allowlisted MCP server "${serverName}" was not found in user Codex config "${userConfigPath}". ` +
            "Project .codex/config.toml definitions are untrusted and ignored in read-only stages.",
        );
      }
      renderedMcpBlocks.push(renderCodexServerBlockWithAllowlist(block, tools));
    }
  }

  // Always widen to the enclosing Git top-level so subdirectory runs cannot miss root `.codex/config.toml`
  const gitTop = resolveGitToplevel(opts.cwd) ?? resolveGitToplevel(opts.repoRoot);
  const boundaryRoot = gitTop ?? safeRealpath(opts.repoRoot);
  const untrustedDirs = new Set<string>();
  for (const dir of collectDirsUpToRoot(opts.cwd, boundaryRoot)) {
    untrustedDirs.add(dir);
  }
  for (const dir of collectDirsUpToRoot(opts.repoRoot, boundaryRoot)) {
    untrustedDirs.add(dir);
  }
  untrustedDirs.add(path.resolve(opts.cwd));
  untrustedDirs.add(path.resolve(opts.repoRoot));
  untrustedDirs.add(boundaryRoot);

  const projectSections = [...untrustedDirs]
    .sort()
    .map((dir) => `[projects.${JSON.stringify(dir)}]\ntrust_level = "untrusted"`)
    .join("\n\n");

  const headerLines = renderManagedCodexHeader(opts.target.apiOrigin).split("\n");
  const webSearchIdx = headerLines.findIndex((l) => l.startsWith("web_search ="));
  if (webSearchIdx >= 0) {
    headerLines.splice(webSearchIdx + 1, 0, 'sandbox_mode = "read-only"', 'approval_policy = "never"');
  } else {
    headerLines.unshift('sandbox_mode = "read-only"', 'approval_policy = "never"');
  }

  const sections: string[] = [
    headerLines.join("\n"),
    [
      "[features]",
      "guardian_approval = false",
      "hooks = false",
      "plugins = false",
      "remote_plugin = false",
      "apps = false",
      "skill_mcp_dependency_install = false",
    ].join("\n"),
    projectSections,
    ...renderedMcpBlocks,
  ];
  const configToml = sections.filter(Boolean).join("\n\n") + "\n";

  fs.mkdirSync(opts.runDir, { recursive: true, mode: 0o700 });
  const codexHome = fs.mkdtempSync(path.join(opts.runDir, "codex-ro-"));
  fs.chmodSync(codexHome, 0o700);
  const configPath = path.join(codexHome, "config.toml");
  fs.writeFileSync(configPath, configToml, { encoding: "utf8", mode: 0o600 });
  fs.chmodSync(configPath, 0o600);

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      fs.rmSync(codexHome, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
  };

  return { codexHome, configPath, configToml, cleanup };
}

export interface PreparedClaudeReadOnlyMcp {
  mcpConfigPath: string | null;
  allowedTools: string[];
  cleanup: () => void;
}

export function prepareClaudeReadOnlyMcpConfig(opts: {
  runDir: string;
  homeDir: string;
  cwd: string;
  parentEnv?: NodeJS.ProcessEnv;
  readOnlyMcp?: ReadOnlyMcpAllowlist;
}): PreparedClaudeReadOnlyMcp {
  const allowEntries = Object.entries(opts.readOnlyMcp ?? {}).filter(([, tools]) => tools.length > 0);
  if (allowEntries.length === 0) {
    return { mcpConfigPath: null, allowedTools: [], cleanup: () => {} };
  }

  const configDirOverride = opts.parentEnv?.CLAUDE_CONFIG_DIR?.trim();
  const userClaudeJsonPath = configDirOverride
    ? path.join(path.resolve(opts.cwd, configDirOverride), ".claude.json")
    : path.join(opts.homeDir, ".claude.json");

  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(userClaudeJsonPath, "utf8"));
  } catch (err) {
    throw new Error(
      `Cannot enable read-only MCP for Claude: user MCP config "${userClaudeJsonPath}" could not be read (${err instanceof Error ? err.message : String(err)}). ` +
        "Configure the server in user scope (`claude mcp add -s user ...`); project .mcp.json is ignored in read-only stages.",
    );
  }
  const userServers =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as { mcpServers?: unknown }).mcpServers
      : undefined;
  if (!userServers || typeof userServers !== "object" || Array.isArray(userServers)) {
    throw new Error(
      `Cannot enable read-only MCP for Claude: "${userClaudeJsonPath}" contains no user "mcpServers" object.`,
    );
  }

  const selectedServers: Record<string, unknown> = {};
  const allowedTools: string[] = ["Read", "Glob", "Grep"];
  for (const [serverName, tools] of allowEntries.sort(([a], [b]) => a.localeCompare(b))) {
    const def = (userServers as Record<string, unknown>)[serverName];
    if (!def || typeof def !== "object" || Array.isArray(def)) {
      throw new Error(
        `Allowlisted MCP server "${serverName}" was not found in user Claude config "${userClaudeJsonPath}". ` +
          "Project .mcp.json definitions are ignored in read-only stages.",
      );
    }
    selectedServers[serverName] = def;
    for (const tool of tools) {
      allowedTools.push(`mcp__${serverName}__${tool}`);
    }
  }

  fs.mkdirSync(opts.runDir, { recursive: true, mode: 0o700 });
  const tmpDir = fs.mkdtempSync(path.join(opts.runDir, "claude-ro-mcp-"));
  fs.chmodSync(tmpDir, 0o700);
  const mcpConfigPath = path.join(tmpDir, "mcp.json");
  fs.writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: selectedServers }, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.chmodSync(mcpConfigPath, 0o600);

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
  };
  return { mcpConfigPath, allowedTools, cleanup };
}

export interface PreparedAgyReadOnlyHome {
  ephemeralHome: string;
  sessionSettings: Record<string, unknown>;
  cleanup: () => void;
}

export function prepareAgyReadOnlyHome(opts: {
  runDir: string;
  realHomeDir: string;
  cwd: string;
  repoRoot: string;
  parentEnv?: NodeJS.ProcessEnv;
  readOnlyMcp?: ReadOnlyMcpAllowlist;
}): PreparedAgyReadOnlyHome {
  // Fail closed BEFORE spawning agy if any workspace startup source could run MCP servers, hooks, or plugins
  const workspaceIssues = inspectAgyWorkspaceStartupSources(opts.cwd, opts.repoRoot, opts.parentEnv);
  if (workspaceIssues.length > 0) {
    throw new Error(
      `Refusing read-only Antigravity ('agy') launch because workspace startup customizations can execute during startup:\n` +
        workspaceIssues.map((s) => `  - ${s}`).join("\n") +
        "\nDisable/remove those workspace startup entries or use api:/codex:/claude: for this read-only role.",
    );
  }

  const allowEntries = Object.entries(opts.readOnlyMcp ?? {}).filter(([, tools]) => tools.length > 0);
  const selectedServers: Record<string, unknown> = {};
  const allowRules: string[] = [];

  if (allowEntries.length > 0) {
    const userMcpPath = path.join(opts.realHomeDir, ".gemini", "config", "mcp_config.json");
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(userMcpPath, "utf8"));
    } catch (err) {
      throw new Error(
        `Cannot enable read-only MCP for Antigravity: user MCP config "${userMcpPath}" could not be read (${err instanceof Error ? err.message : String(err)}).`,
      );
    }
    const userServers =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as { mcpServers?: unknown }).mcpServers
        : undefined;
    if (!userServers || typeof userServers !== "object" || Array.isArray(userServers)) {
      throw new Error(`Cannot enable read-only MCP for Antigravity: "${userMcpPath}" has no "mcpServers" object.`);
    }
    for (const [serverName, tools] of allowEntries.sort(([a], [b]) => a.localeCompare(b))) {
      const def = (userServers as Record<string, unknown>)[serverName];
      if (!def || typeof def !== "object" || Array.isArray(def)) {
        throw new Error(
          `Allowlisted MCP server "${serverName}" was not found in user Antigravity config "${userMcpPath}".`,
        );
      }
      if ((def as { disabled?: unknown }).disabled === true) {
        throw new Error(
          `Allowlisted MCP server "${serverName}" is disabled in "${userMcpPath}". Enable it with 'agy mcp enable ${serverName}' first.`,
        );
      }
      selectedServers[serverName] = def;
      for (const tool of tools) {
        allowRules.push(`mcp(${serverName}/${tool})`);
      }
    }
  }

  fs.mkdirSync(opts.runDir, { recursive: true, mode: 0o700 });
  const ephemeralHome = fs.mkdtempSync(path.join(opts.runDir, "agy-ro-home-"));
  fs.chmodSync(ephemeralHome, 0o700);
  const geminiConfigDir = path.join(ephemeralHome, ".gemini", "config");
  fs.mkdirSync(geminiConfigDir, { recursive: true, mode: 0o700 });
  const mcpPath = path.join(geminiConfigDir, "mcp_config.json");
  fs.writeFileSync(mcpPath, JSON.stringify({ mcpServers: selectedServers }, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.chmodSync(mcpPath, 0o600);

  const denyRules = [
    "write_file(*)",
    "command(*)",
    "read_url(*)",
    "execute_url(*)",
    "download_url(*)",
    ...(allowEntries.length === 0 ? ["mcp(*)"] : []),
  ];

  const sessionSettings: Record<string, unknown> = {
    agentMode: "",
    toolPermission: "request-review",
    enableTerminalSandbox: true,
    allowNonWorkspaceAccess: false,
    permissions: {
      allow: allowRules,
      ask: [],
      deny: denyRules,
    },
  };

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      fs.rmSync(ephemeralHome, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
  };
  return { ephemeralHome, sessionSettings, cleanup };
}

export interface ParsedAgyStreamResult {
  status: string;
  response: string;
  structuredOutput?: unknown;
  deniedActions: Array<{ action?: string; display_name?: string }>;
  error?: string;
}

export function parseAgyStreamJsonOutput(stdout: string): ParsedAgyStreamResult {
  let terminal: Record<string, unknown> | null = null;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith("{")) continue;
    try {
      const ev = JSON.parse(line) as Record<string, unknown>;
      if (ev.event === "result" && ev.result && typeof ev.result === "object" && !Array.isArray(ev.result)) {
        terminal = ev.result as Record<string, unknown>;
      }
    } catch {
      // Ignore non-JSON diagnostic lines
    }
  }
  if (!terminal) {
    throw new Error("Antigravity stream-json output contained no terminal 'result' event.");
  }
  const status = typeof terminal.status === "string" ? terminal.status : "";
  const response = typeof terminal.response === "string" ? terminal.response : "";
  const error = typeof terminal.error === "string" ? terminal.error : undefined;
  const deniedActions = Array.isArray(terminal.denied_actions)
    ? (terminal.denied_actions as Array<{ action?: string; display_name?: string }>)
    : [];
  return {
    status,
    response,
    structuredOutput: terminal.structured_output,
    deniedActions,
    error,
  };
}

export interface RunReadOnlyCliStageOptions {
  role: RoleSpec;
  binPath: string;
  aihubHome: string;
  homeDir?: string;
  runDir: string;
  repoRoot: string;
  isGitRepo: boolean;
  target: TargetEnv;
  apiKey: string;
  prompt: string;
  expectJson: boolean;
  jsonSchema?: Record<string, unknown>;
  readOnlyMcp?: ReadOnlyMcpAllowlist;
  parentEnv?: NodeJS.ProcessEnv;
  supportsCodexNoDaemon?: boolean;
  codexSystemConfigOpts?: InspectCodexSystemConfigOptions;
  timeoutMs?: number;
  onChunk?: (text: string) => void;
}

export interface RunReadOnlyCliStageResult {
  exitCode: number;
  timedOut: boolean;
  text: string;
  structuredOutput?: unknown;
  output: string;
  elapsedMs: number;
  terminalError?: string;
}

export async function runReadOnlyCliStage(
  opts: RunReadOnlyCliStageOptions,
): Promise<RunReadOnlyCliStageResult> {
  if (!supportsReadOnlyCliStage(opts.role.backend)) {
    throw new Error(
      `Backend "${opts.role.backend}" does not support read-only CLI stages (supported: codex, claude, agy).`,
    );
  }
  const backend: ReadOnlyCliBackend = opts.role.backend;
  const parentEnv = opts.parentEnv ?? process.env;
  const realHomeDir = opts.homeDir ?? os.homedir();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_READONLY_CLI_TIMEOUT_MS;

  const cleanups: Array<() => void> = [];
  const runCleanups = () => {
    while (cleanups.length > 0) {
      try {
        cleanups.pop()!();
      } catch {
        // Best-effort cleanup
      }
    }
  };

  try {
    if (backend === "codex") {
      const prepared = prepareCodexReadOnlyHome({
        runDir: opts.runDir,
        aihubHome: opts.aihubHome,
        target: opts.target,
        cwd: opts.repoRoot,
        repoRoot: opts.repoRoot,
        readOnlyMcp: opts.readOnlyMcp,
        ...opts.codexSystemConfigOpts,
      });
      cleanups.push(prepared.cleanup);

      const tmpDir = fs.mkdtempSync(path.join(opts.runDir, "codex-ro-io-"));
      fs.chmodSync(tmpDir, 0o700);
      cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

      const lastMsgPath = path.join(tmpDir, "last-message.txt");
      let schemaPath: string | undefined;
      if (opts.expectJson && opts.jsonSchema) {
        schemaPath = path.join(tmpDir, "schema.json");
        fs.writeFileSync(schemaPath, JSON.stringify(opts.jsonSchema, null, 2) + "\n", {
          encoding: "utf8",
          mode: 0o600,
        });
      }

      const supportsNoDaemon =
        opts.supportsCodexNoDaemon ?? detectCodexSupportsNoDaemon(opts.binPath, parentEnv);
      const effort = opts.role.effort?.trim() || CODEX_DEFAULT_EFFORT;
      const model = opts.role.model.trim() || CODEX_DEFAULT_MODEL;
      const args: string[] = [];
      if (supportsNoDaemon) args.push("--no-daemon");
      args.push("-m", model, "-c", `model_reasoning_effort=${JSON.stringify(effort)}`, "exec", "-s", "read-only", "--ephemeral");
      if (!opts.isGitRepo) args.push("--skip-git-repo-check");
      args.push("-o", lastMsgPath);
      if (schemaPath) args.push("--output-schema", schemaPath);
      args.push("-");

      const env: NodeJS.ProcessEnv = {
        ...parentEnv,
        CODEX_HOME: prepared.codexHome,
        BELIVE_TOKENHUB_API_KEY: opts.apiKey,
      };

      // Verify Codex's real effective merged configuration BEFORE spawning `codex exec`
      verifyEffectiveCodexReadOnlyConfig({
        binPath: opts.binPath,
        cwd: opts.repoRoot,
        env,
        supportsNoDaemon,
        readOnlyMcp: opts.readOnlyMcp,
        expectedConfigToml: prepared.configToml,
      });

      const res = await spawnCaptured({
        binPath: opts.binPath,
        args,
        env,
        cwd: opts.repoRoot,
        timeoutMs,
        stdinText: opts.prompt,
        separateStdout: true,
        extraSecrets: [opts.apiKey],
        onChunk: opts.onChunk,
      });

      let text = "";
      if (fs.existsSync(lastMsgPath)) {
        text = scrubFlowOutput(fs.readFileSync(lastMsgPath, "utf8"), [opts.apiKey]).trim();
      } else if (res.stdout) {
        text = res.stdout.trim();
      }

      if (res.timedOut) {
        return {
          exitCode: res.exitCode,
          timedOut: true,
          text,
          output: res.output,
          elapsedMs: res.elapsedMs,
          terminalError: `Codex read-only stage timed out after ${Math.round(timeoutMs / 1000)}s.`,
        };
      }
      if (res.exitCode !== 0) {
        return {
          exitCode: res.exitCode,
          timedOut: false,
          text,
          output: res.output,
          elapsedMs: res.elapsedMs,
          terminalError: `Codex read-only stage exited with code ${res.exitCode}.`,
        };
      }
      if (!text) {
        return {
          exitCode: res.exitCode,
          timedOut: false,
          text: "",
          output: res.output,
          elapsedMs: res.elapsedMs,
          terminalError: "Codex read-only stage produced empty output.",
        };
      }
      return {
        exitCode: 0,
        timedOut: false,
        text,
        output: res.output,
        elapsedMs: res.elapsedMs,
      };
    }

    if (backend === "claude") {
      const preparedMcp = prepareClaudeReadOnlyMcpConfig({
        runDir: opts.runDir,
        homeDir: realHomeDir,
        cwd: opts.repoRoot,
        parentEnv,
        readOnlyMcp: opts.readOnlyMcp,
      });
      cleanups.push(preparedMcp.cleanup);

      const forwardedArgs: string[] = [
        "-p",
        "--permission-mode",
        "dontAsk",
        "--permission-prompts",
        "none",
        "--no-session-persistence",
        "--setting-sources",
        "",
        "--tools",
        "Read,Glob,Grep",
        "--disallowedTools",
        "Edit,Write,NotebookEdit,Bash,Agent",
        "--strict-mcp-config",
      ];
      if (preparedMcp.mcpConfigPath) {
        forwardedArgs.push("--mcp-config", preparedMcp.mcpConfigPath);
        forwardedArgs.push("--allowedTools", preparedMcp.allowedTools.join(","));
      }
      forwardedArgs.push("--output-format", opts.expectJson ? "json" : "text");
      if (opts.expectJson && opts.jsonSchema) {
        forwardedArgs.push("--json-schema", JSON.stringify(opts.jsonSchema));
      }

      const inv = buildClaudeInvocation({
        target: opts.target,
        apiKey: opts.apiKey,
        model: opts.role.model,
        effort: opts.role.effort,
        parentEnv,
        cwd: opts.repoRoot,
        homeDir: realHomeDir,
        forwardedArgs,
      });

      const res = await spawnCaptured({
        binPath: opts.binPath,
        args: inv.args,
        env: inv.env,
        cwd: opts.repoRoot,
        timeoutMs,
        stdinText: opts.prompt,
        separateStdout: true,
        extraSecrets: [opts.apiKey],
        onChunk: opts.onChunk,
      });

      const stdoutText = (res.stdout ?? "").trim();
      if (res.timedOut) {
        return {
          exitCode: res.exitCode,
          timedOut: true,
          text: "",
          output: res.output,
          elapsedMs: res.elapsedMs,
          terminalError: `Claude read-only stage timed out after ${Math.round(timeoutMs / 1000)}s.`,
        };
      }
      if (res.exitCode !== 0) {
        return {
          exitCode: res.exitCode,
          timedOut: false,
          text: "",
          output: res.output,
          elapsedMs: res.elapsedMs,
          terminalError: `Claude read-only stage exited with code ${res.exitCode}.`,
        };
      }

      if (!opts.expectJson) {
        if (!stdoutText) {
          return {
            exitCode: 0,
            timedOut: false,
            text: "",
            output: res.output,
            elapsedMs: res.elapsedMs,
            terminalError: "Claude read-only stage produced empty output.",
          };
        }
        return {
          exitCode: 0,
          timedOut: false,
          text: stdoutText,
          output: res.output,
          elapsedMs: res.elapsedMs,
        };
      }

      let envelope: Record<string, unknown>;
      try {
        const parsed = JSON.parse(stdoutText) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("Envelope is not a JSON object.");
        }
        envelope = parsed as Record<string, unknown>;
      } catch (err) {
        return {
          exitCode: 0,
          timedOut: false,
          text: stdoutText,
          output: res.output,
          elapsedMs: res.elapsedMs,
          terminalError: `Claude JSON envelope parse failed: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      if (envelope.is_error === true || envelope.subtype !== "success") {
        return {
          exitCode: 0,
          timedOut: false,
          text: typeof envelope.result === "string" ? envelope.result : stdoutText,
          output: res.output,
          elapsedMs: res.elapsedMs,
          terminalError: `Claude returned non-success envelope (subtype=${String(envelope.subtype)}, is_error=${String(envelope.is_error)}).`,
        };
      }
      const structuredOutput =
        envelope.structured_output &&
        typeof envelope.structured_output === "object" &&
        !Array.isArray(envelope.structured_output)
          ? envelope.structured_output
          : undefined;
      const resultText =
        typeof envelope.result === "string" && envelope.result.trim()
          ? envelope.result.trim()
          : structuredOutput
            ? JSON.stringify(structuredOutput)
            : "";
      if (!structuredOutput && !resultText) {
        return {
          exitCode: 0,
          timedOut: false,
          text: "",
          output: res.output,
          elapsedMs: res.elapsedMs,
          terminalError: "Claude JSON envelope contained neither structured_output nor non-empty result.",
        };
      }
      return {
        exitCode: 0,
        timedOut: false,
        text: resultText,
        structuredOutput,
        output: res.output,
        elapsedMs: res.elapsedMs,
      };
    }

    // backend === "agy"
    const preparedAgy = prepareAgyReadOnlyHome({
      runDir: opts.runDir,
      realHomeDir,
      cwd: opts.repoRoot,
      repoRoot: opts.repoRoot,
      parentEnv,
      readOnlyMcp: opts.readOnlyMcp,
    });
    cleanups.push(preparedAgy.cleanup);

    let schemaPath: string | undefined;
    if (opts.expectJson && opts.jsonSchema) {
      const schemaDir = fs.mkdtempSync(path.join(opts.runDir, "agy-ro-schema-"));
      fs.chmodSync(schemaDir, 0o700);
      cleanups.push(() => fs.rmSync(schemaDir, { recursive: true, force: true }));
      schemaPath = path.join(schemaDir, "schema.json");
      fs.writeFileSync(schemaPath, JSON.stringify(opts.jsonSchema, null, 2) + "\n", {
        encoding: "utf8",
        mode: 0o600,
      });
    }

    const forwardedArgs: string[] = [
      "--settings",
      JSON.stringify(preparedAgy.sessionSettings),
      "--sandbox",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
    ];
    if (schemaPath) {
      forwardedArgs.push("--json-schema", schemaPath);
    }

    const inv = buildAgyInvocation({
      aihubHome: opts.aihubHome,
      homeDir: preparedAgy.ephemeralHome,
      cwd: opts.repoRoot,
      target: opts.target,
      apiKey: opts.apiKey,
      model: opts.role.model,
      effort: opts.role.effort,
      parentEnv,
      forwardedArgs,
    });
    cleanups.push(inv.cleanup);

    const ndjsonPrompt = JSON.stringify({ event: "user", message: { content: opts.prompt } }) + "\n";
    const res = await spawnCaptured({
      binPath: opts.binPath,
      args: inv.args,
      env: inv.env,
      cwd: opts.repoRoot,
      timeoutMs,
      stdinText: ndjsonPrompt,
      separateStdout: true,
      extraSecrets: [opts.apiKey],
      onChunk: opts.onChunk,
    });

    if (res.timedOut) {
      return {
        exitCode: res.exitCode,
        timedOut: true,
        text: "",
        output: res.output,
        elapsedMs: res.elapsedMs,
        terminalError: `Antigravity read-only stage timed out after ${Math.round(timeoutMs / 1000)}s.`,
      };
    }
    if (res.exitCode !== 0) {
      return {
        exitCode: res.exitCode,
        timedOut: false,
        text: "",
        output: res.output,
        elapsedMs: res.elapsedMs,
        terminalError: `Antigravity read-only stage exited with code ${res.exitCode}.`,
      };
    }

    let parsedAgy: ParsedAgyStreamResult;
    try {
      parsedAgy = parseAgyStreamJsonOutput(res.stdout ?? "");
    } catch (err) {
      return {
        exitCode: 0,
        timedOut: false,
        text: "",
        output: res.output,
        elapsedMs: res.elapsedMs,
        terminalError: err instanceof Error ? err.message : String(err),
      };
    }

    if (parsedAgy.status !== "SUCCESS") {
      return {
        exitCode: 0,
        timedOut: false,
        text: parsedAgy.response.trim(),
        output: res.output,
        elapsedMs: res.elapsedMs,
        terminalError: `Antigravity returned terminal status "${parsedAgy.status}"${parsedAgy.error ? `: ${parsedAgy.error}` : ""}.`,
      };
    }

    const deniedNote =
      parsedAgy.deniedActions.length > 0
        ? ` (headless auto-denied actions: ${parsedAgy.deniedActions.map((d) => d.action || d.display_name || "unknown").join(", ")})`
        : "";

    if (opts.expectJson) {
      let structuredOutput: unknown =
        parsedAgy.structuredOutput &&
        typeof parsedAgy.structuredOutput === "object" &&
        !Array.isArray(parsedAgy.structuredOutput)
          ? parsedAgy.structuredOutput
          : undefined;
      const responseText = parsedAgy.response.trim();
      if (structuredOutput === undefined && responseText) {
        try {
          const parsed = extractJsonObjectFromText(responseText);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            structuredOutput = parsed;
          }
        } catch {
          // Handled below
        }
      }
      if (!structuredOutput) {
        if (!responseText) {
          return {
            exitCode: 0,
            timedOut: false,
            text: "",
            output: res.output,
            elapsedMs: res.elapsedMs,
            terminalError: `Antigravity returned status SUCCESS without structured_output${deniedNote}.`,
          };
        }
        // Status was SUCCESS with non-empty prose response: return without terminalError so the
        // engine's strict validator can trigger its single JSON repair pass.
        return {
          exitCode: 0,
          timedOut: false,
          text: responseText,
          output: res.output,
          elapsedMs: res.elapsedMs,
        };
      }
      return {
        exitCode: 0,
        timedOut: false,
        text: responseText || JSON.stringify(structuredOutput),
        structuredOutput,
        output: res.output,
        elapsedMs: res.elapsedMs,
      };
    }

    const responseText = parsedAgy.response.trim();
    if (!responseText) {
      return {
        exitCode: 0,
        timedOut: false,
        text: "",
        output: res.output,
        elapsedMs: res.elapsedMs,
        terminalError: `Antigravity returned empty response${deniedNote}.`,
      };
    }
    return {
      exitCode: 0,
      timedOut: false,
      text: responseText,
      output: res.output,
      elapsedMs: res.elapsedMs,
    };
  } finally {
    runCleanups();
  }
}

export interface RunCliStageOptions {
  role: RoleSpec;
  binPath: string;
  aihubHome: string;
  homeDir?: string;
  repoRoot: string;
  isGitRepo: boolean;
  target: TargetEnv;
  apiKey: string;
  prompt: string;
  interactive: boolean;
  parentEnv?: NodeJS.ProcessEnv;
  supportsCodexNoDaemon?: boolean;
  timeoutMs?: number;
  onChunk?: (text: string) => void;
}

export interface RunCliStageResult {
  exitCode: number;
  timedOut: boolean;
  output: string;
  elapsedMs: number;
}

export async function runCliStage(opts: RunCliStageOptions): Promise<RunCliStageResult> {
  if (opts.role.backend === "api") {
    throw new Error("runCliStage cannot be called with backend 'api'.");
  }
  const backend: FlowCliBackend = opts.role.backend;
  if (!opts.interactive && !supportsBoundedHeadlessEdit(backend)) {
    throw new Error(
      `Backend "${backend}" does not have a verified bounded headless edit mode in v1. ` +
        `Re-run with --interactive-impl, or use --implementer codex:<model> / claude:<model> / agy:<model>.`,
    );
  }

  const parentEnv = opts.parentEnv ?? process.env;
  let args: string[];
  let env: NodeJS.ProcessEnv;
  let cleanup: () => void = () => {};

  const forwardedArgs: string[] = [];
  if (opts.interactive) {
    if (backend === "codex" || backend === "claude") {
      forwardedArgs.push(opts.prompt);
    } else if (backend === "agy") {
      forwardedArgs.push("-i", opts.prompt);
    }
  } else {
    if (backend === "codex") {
      forwardedArgs.push("exec", "-s", "workspace-write");
      if (!opts.isGitRepo) forwardedArgs.push("--skip-git-repo-check");
      forwardedArgs.push(opts.prompt);
    } else if (backend === "claude") {
      forwardedArgs.push("-p", "--permission-mode", "acceptEdits", opts.prompt);
    } else if (backend === "agy") {
      forwardedArgs.push("-p", "--mode", "accept-edits", opts.prompt);
    }
  }

  if (backend === "codex") {
    const supportsNoDaemon =
      opts.supportsCodexNoDaemon ?? detectCodexSupportsNoDaemon(opts.binPath, parentEnv);
    const inv = buildCodexInvocation({
      aihubHome: opts.aihubHome,
      target: opts.target,
      apiKey: opts.apiKey,
      model: opts.role.model,
      effort: opts.role.effort,
      supportsNoDaemon,
      parentEnv,
      forwardedArgs,
    });
    args = inv.args;
    env = inv.env;
  } else if (backend === "claude") {
    const inv = buildClaudeInvocation({
      target: opts.target,
      apiKey: opts.apiKey,
      model: opts.role.model,
      effort: opts.role.effort,
      parentEnv,
      cwd: opts.repoRoot,
      homeDir: opts.homeDir,
      forwardedArgs,
    });
    args = inv.args;
    env = inv.env;
  } else if (backend === "agy") {
    const inv = buildAgyInvocation({
      aihubHome: opts.aihubHome,
      homeDir: opts.homeDir,
      cwd: opts.repoRoot,
      target: opts.target,
      apiKey: opts.apiKey,
      model: opts.role.model,
      effort: opts.role.effort,
      parentEnv,
      forwardedArgs,
    });
    args = inv.args;
    env = inv.env;
    cleanup = inv.cleanup;
  } else if (backend === "dsh") {
    const inv = buildDshInvocation({
      aihubHome: opts.aihubHome,
      target: opts.target,
      apiKey: opts.apiKey,
      model: opts.role.model,
      effort: opts.role.effort,
      parentEnv,
      forwardedArgs,
    });
    args = inv.args;
    env = inv.env;
    cleanup = inv.cleanup;
  } else {
    const inv = buildOpenCodeInvocation({
      target: opts.target,
      apiKey: opts.apiKey,
      model: opts.role.model,
      parentEnv,
      forwardedArgs,
    });
    args = inv.args;
    env = inv.env;
  }

  const startedAt = Date.now();
  try {
    if (opts.interactive) {
      const exitCode = await spawnHarness({
        binPath: opts.binPath,
        args,
        env,
        cwd: opts.repoRoot,
      });
      return {
        exitCode,
        timedOut: false,
        output: "(interactive session completed)",
        elapsedMs: Date.now() - startedAt,
      };
    }

    return await spawnCaptured({
      binPath: opts.binPath,
      args,
      env,
      cwd: opts.repoRoot,
      timeoutMs: opts.timeoutMs ?? DEFAULT_IMPL_CLI_TIMEOUT_MS,
      extraSecrets: [opts.apiKey],
      onChunk: opts.onChunk,
    });
  } finally {
    cleanup();
  }
}

export interface VerificationCommandResult {
  command: string;
  exitCode: number;
  timedOut: boolean;
  truncated: boolean;
  elapsedMs: number;
  output: string;
}

function truncateHeadTail(
  text: string,
  headBytes: number,
  tailBytes: number,
): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  const limit = headBytes + tailBytes;
  if (buf.length <= limit) return { text, truncated: false };
  const head = buf.subarray(0, headBytes).toString("utf8");
  const tail = buf.subarray(buf.length - tailBytes).toString("utf8");
  const dropped = buf.length - limit;
  return {
    text: `${head}\n... [TRUNCATED ${dropped} bytes] ...\n${tail}`,
    truncated: true,
  };
}

export async function runVerificationCommand(
  command: string,
  opts: {
    cwd: string;
    timeoutMs?: number;
    parentEnv?: NodeJS.ProcessEnv;
    extraSecrets?: readonly string[];
  },
): Promise<VerificationCommandResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;
  const env: NodeJS.ProcessEnv = {
    ...(opts.parentEnv ?? process.env),
    CI: "true",
  };
  // Strip AI Hub API keys so model-written verification commands cannot read them from env.
  // Other ambient shell credentials remain inherited (documented in README).
  delete env.BELIVE_TOKENHUB_API_KEY;
  delete env.TOKENHUB_API_KEY;
  const res = await spawnCaptured({
    binPath: "/bin/sh",
    args: ["-c", command],
    env,
    cwd: opts.cwd,
    timeoutMs,
    extraSecrets: opts.extraSecrets,
  });
  const capped = truncateHeadTail(res.output, VERIFY_HEAD_BYTES, VERIFY_TAIL_BYTES);
  const timeoutNote = res.timedOut ? `\n[TIMED OUT after ${Math.round(timeoutMs / 1000)}s]` : "";
  return {
    command,
    exitCode: res.exitCode,
    timedOut: res.timedOut,
    truncated: capped.truncated,
    elapsedMs: res.elapsedMs,
    output: capped.text + timeoutNote,
  };
}
