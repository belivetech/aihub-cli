import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isSensitiveRepoPath, scrubFlowOutput, withheldPathNotice } from "./spec.js";
import { buildFilteredTrackedDiffAsync, buildFilteredTrackedDiffSync } from "./store.js";

export interface OpenAiToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface RepoToolset {
  definitions: readonly OpenAiToolDefinition[];
  execute(name: string, args: Record<string, unknown>): string;
  executeAsync?(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<string>;
}

export type AsyncGitResult =
  | { ok: true; stdout: string }
  | { ok: false; error: string; aborted?: boolean };

/**
 * Runs a git subprocess asynchronously in its own process group so `signal` aborts
 * immediately kill the entire group without blocking the event loop.
 */
export function runGitAsync(
  cwd: string,
  args: readonly string[],
  options: {
    signal?: AbortSignal;
    maxBuffer?: number;
    extraSecrets?: readonly string[];
  } = {},
): Promise<AsyncGitResult> {
  const { signal, maxBuffer = 8 * 1024 * 1024, extraSecrets = [] } = options;
  if (signal?.aborted) {
    return Promise.resolve({ ok: false, error: "git command aborted", aborted: true });
  }
  return new Promise<AsyncGitResult>((resolve) => {
    let settled = false;
    let totalBytes = 0;
    let overflowed = false;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    const child = spawn("git", [...args], {
      cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const killGroup = () => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        try {
          child.kill("SIGTERM");
        } catch {
          // already exited
        }
      }
      const hardKill = setTimeout(() => {
        if (child.pid === undefined) return;
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // already exited
        }
      }, 250);
      hardKill.unref();
    };

    const finish = (res: AsyncGitResult) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve(res);
    };

    const onAbort = () => {
      killGroup();
      finish({ ok: false, error: "git command aborted", aborted: true });
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > maxBuffer) {
        overflowed = true;
        killGroup();
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrChunks.length < 16) stderrChunks.push(chunk);
    });

    child.on("error", (err) => {
      finish({
        ok: false,
        error: `git command failed: ${scrubFlowOutput(err.message, extraSecrets)}`,
      });
    });

    child.on("close", (code) => {
      if (overflowed) {
        finish({ ok: false, error: "git command exceeded maxBuffer limit" });
        return;
      }
      if (code === 0) {
        finish({ ok: true, stdout: Buffer.concat(stdoutChunks).toString("utf8") });
        return;
      }
      const errText = Buffer.concat(stderrChunks).toString("utf8").trim() || `exit code ${code ?? "unknown"}`;
      finish({
        ok: false,
        error: `git command failed: ${scrubFlowOutput(errText, extraSecrets)}`,
      });
    });
  });
}

const SKIPPED_DIRS = new Set([".git", "node_modules", "dist", ".next", "build", "coverage", ".turbo"]);
const MAX_READ_LINES = 400;
const MAX_READ_BYTES = 32 * 1024;
const MAX_SEARCH_FILE_BYTES = 512 * 1024;
const MAX_SEARCH_HITS = 60;
const MAX_LIST_ENTRIES = 200;
const DEFAULT_MAX_SEARCH_FILES = 5_000;

export interface RepoToolsetOptions {
  maxSearchFiles?: number;
}

const TOOL_DEFINITIONS: readonly OpenAiToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "list_files",
      description: "List files in the repository (or an optional subdirectory). Sensitive files are marked [WITHHELD].",
      parameters: {
        type: "object",
        properties: {
          subdir: { type: "string", description: "Optional relative subdirectory path (cannot start with '-')." },
          max_results: { type: "integer", description: "Maximum number of file paths to return (default 150, max 200)." },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read lines from a file inside the repository (capped at 400 lines / 32 KB).",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative file path inside the repository." },
          start_line: { type: "integer", description: "1-based start line (default 1)." },
          end_line: { type: "integer", description: "1-based inclusive end line (optional)." },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_text",
      description: "Search for a literal substring across non-sensitive text files in the repository.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Non-empty search string." },
          subdir: { type: "string", description: "Optional relative subdirectory to restrict search." },
          max_results: { type: "integer", description: "Maximum matching lines to return (default 40, max 60)." },
        },
        required: ["query"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "git_status",
      description: "Show working tree status (`git status --porcelain -uall`).",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "git_diff",
      description: "Show filtered git diff (`--no-ext-diff --no-textconv`). Sensitive files are withheld.",
      parameters: {
        type: "object",
        properties: {
          ref: { type: "string", description: "Optional git ref (e.g. HEAD or a SHA; cannot start with '-')." },
          path: { type: "string", description: "Optional relative file/directory path (cannot start with '-')." },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "git_log",
      description: "Show recent commit subjects (`git log --no-patch --oneline`).",
      parameters: {
        type: "object",
        properties: {
          limit: { type: "integer", description: "Number of commits (default 10, max 30)." },
          path: { type: "string", description: "Optional relative path filter (cannot start with '-')." },
        },
        additionalProperties: false,
      },
    },
  },
];

function rejectUnsafeArg(label: string, value: string): string | null {
  if (value.includes("\0")) return `Refused ${label}: NUL byte is not allowed.`;
  if (value.startsWith("-")) return `Refused ${label} "${value}": arguments starting with '-' are not allowed.`;
  return null;
}

function resolveContainedPath(
  realRepoRoot: string,
  relInput: string,
): { ok: true; absPath: string; relPosix: string } | { ok: false; error: string } {
  const err = rejectUnsafeArg("path", relInput);
  if (err) return { ok: false, error: err };
  if (path.isAbsolute(relInput)) {
    return { ok: false, error: `Refused absolute path "${relInput}": expected a path relative to the repository.` };
  }
  const candidate = path.resolve(realRepoRoot, relInput);
  const relFromRoot = path.relative(realRepoRoot, candidate);
  if (relFromRoot.startsWith("..") || path.isAbsolute(relFromRoot)) {
    return { ok: false, error: `Refused path "${relInput}": resolves outside repository root.` };
  }
  let realCandidate: string;
  try {
    realCandidate = fs.realpathSync(candidate);
  } catch (e) {
    return { ok: false, error: `Cannot access "${relInput}": ${e instanceof Error ? e.message : String(e)}` };
  }
  const realRel = path.relative(realRepoRoot, realCandidate);
  if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
    return { ok: false, error: `Refused path "${relInput}": symlink target resolves outside repository root.` };
  }
  return { ok: true, absPath: realCandidate, relPosix: realRel.split(path.sep).join("/") };
}

function walkRepoFiles(
  realRepoRoot: string,
  startAbs: string,
  limit: number,
): { files: string[]; withheldCount: number; truncated: boolean } {
  const files: string[] = [];
  let withheldCount = 0;
  let truncated = false;

  const stack: string[] = [startAbs];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      continue;
    }
    const subdirs: string[] = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIPPED_DIRS.has(entry.name)) continue;
        subdirs.push(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = path.relative(realRepoRoot, full).split(path.sep).join("/");
      if (isSensitiveRepoPath(rel)) {
        withheldCount++;
        files.push(`${rel} [WITHHELD]`);
      } else {
        files.push(rel);
      }
      if (files.length >= limit) {
        truncated = true;
        return { files, withheldCount, truncated };
      }
    }
    for (let i = subdirs.length - 1; i >= 0; i--) {
      stack.push(subdirs[i]!);
    }
  }
  return { files, withheldCount, truncated };
}

function enumerateRepoFiles(
  realRepoRoot: string,
  subdirRel: string,
  limit: number,
  runGit: (args: readonly string[]) => { ok: true; stdout: string } | { ok: false; error: string },
): { files: string[]; withheldCount: number; truncated: boolean } {
  const gitArgs = ["ls-files", "-co", "--exclude-standard", "-z"];
  if (subdirRel) {
    gitArgs.push("--", subdirRel);
  }
  const gitRes = runGit(gitArgs);
  if (gitRes.ok) {
    const rawPaths = gitRes.stdout.split("\0").filter(Boolean).sort();
    const files: string[] = [];
    let withheldCount = 0;
    let truncated = false;
    for (const rel of rawPaths) {
      if (files.length >= limit) {
        truncated = true;
        break;
      }
      if (isSensitiveRepoPath(rel)) {
        withheldCount++;
        files.push(`${rel} [WITHHELD]`);
      } else {
        files.push(rel);
      }
    }
    return { files, withheldCount, truncated };
  }
  const startAbs = subdirRel ? path.join(realRepoRoot, subdirRel) : realRepoRoot;
  return walkRepoFiles(realRepoRoot, startAbs, limit);
}

export function createRepoToolset(
  repoRoot: string,
  extraSecrets: readonly string[] = [],
  options: RepoToolsetOptions = {},
): RepoToolset {
  const realRepoRoot = fs.realpathSync(repoRoot);
  const maxSearchFiles = Math.max(1, options.maxSearchFiles ?? DEFAULT_MAX_SEARCH_FILES);

  const runGit = (args: readonly string[]): { ok: true; stdout: string } | { ok: false; error: string } => {
    try {
      const stdout = execFileSync("git", [...args], {
        cwd: realRepoRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 4 * 1024 * 1024,
      });
      return { ok: true, stdout };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: `git command failed: ${scrubFlowOutput(msg, extraSecrets)}` };
    }
  };

  return {
    definitions: TOOL_DEFINITIONS,
    execute(name: string, args: Record<string, unknown>): string {
      switch (name) {
        case "list_files": {
          const subdir = typeof args.subdir === "string" && args.subdir.trim() ? args.subdir.trim() : "";
          const maxResults = Math.max(
            1,
            Math.min(MAX_LIST_ENTRIES, typeof args.max_results === "number" ? Math.floor(args.max_results) : 150),
          );
          let subdirRel = "";
          if (subdir) {
            const resolved = resolveContainedPath(realRepoRoot, subdir);
            if (!resolved.ok) return resolved.error;
            subdirRel = resolved.relPosix;
          }
          const walked = enumerateRepoFiles(realRepoRoot, subdirRel, maxResults, runGit);
          const lines = [...walked.files];
          if (walked.truncated) {
            lines.push(`... [TRUNCATED: file list capped at ${maxResults} files; pass subdir to narrow]`);
          }
          return lines.length > 0 ? lines.join("\n") : "(no files found)";
        }

        case "read_file": {
          const rawPath = typeof args.path === "string" ? args.path.trim() : "";
          if (!rawPath) return "Error: read_file requires a non-empty 'path'.";
          const resolved = resolveContainedPath(realRepoRoot, rawPath);
          if (!resolved.ok) return resolved.error;
          if (isSensitiveRepoPath(resolved.relPosix)) {
            return withheldPathNotice(resolved.relPosix);
          }
          const st = fs.lstatSync(resolved.absPath);
          if (!st.isFile()) return `Error: "${resolved.relPosix}" is not a regular file.`;
          const rawBuf = fs.readFileSync(resolved.absPath);
          if (rawBuf.subarray(0, 4096).includes(0)) {
            return `[BINARY FILE: "${resolved.relPosix}" (${rawBuf.length} bytes)]`;
          }
          const allLines = rawBuf.toString("utf8").split(/\r?\n/);
          const start = Math.max(1, typeof args.start_line === "number" ? Math.floor(args.start_line) : 1);
          const requestedEnd =
            typeof args.end_line === "number" ? Math.floor(args.end_line) : start + MAX_READ_LINES - 1;
          const end = Math.min(allLines.length, start + MAX_READ_LINES - 1, Math.max(start, requestedEnd));
          const slice = allLines
            .slice(start - 1, end)
            .map((line, idx) => `${start + idx}: ${line}`)
            .join("\n");
          let text = scrubFlowOutput(slice, extraSecrets);
          if (Buffer.byteLength(text, "utf8") > MAX_READ_BYTES) {
            text = text.slice(0, MAX_READ_BYTES) + "\n... [TRUNCATED at 32 KB]";
          }
          return `File: ${resolved.relPosix} (lines ${start}-${end} of ${allLines.length})\n${text}`;
        }

        case "search_text": {
          const query = typeof args.query === "string" ? args.query : "";
          if (!query || query.includes("\0")) return "Error: search_text requires a non-empty 'query' without NUL bytes.";
          const subdir = typeof args.subdir === "string" && args.subdir.trim() ? args.subdir.trim() : "";
          const maxHits = Math.max(
            1,
            Math.min(MAX_SEARCH_HITS, typeof args.max_results === "number" ? Math.floor(args.max_results) : 40),
          );
          let subdirRel = "";
          if (subdir) {
            const resolved = resolveContainedPath(realRepoRoot, subdir);
            if (!resolved.ok) return resolved.error;
            subdirRel = resolved.relPosix;
          }
          const walked = enumerateRepoFiles(realRepoRoot, subdirRel, maxSearchFiles, runGit);
          const hits: string[] = [];
          let withheldSkipped = 0;

          for (const entry of walked.files) {
            if (entry.endsWith(" [WITHHELD]")) {
              withheldSkipped++;
              continue;
            }
            const abs = path.join(realRepoRoot, entry);
            try {
              const st = fs.lstatSync(abs);
              if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_SEARCH_FILE_BYTES) continue;
              const buf = fs.readFileSync(abs);
              if (buf.subarray(0, 4096).includes(0)) continue;
              const lines = buf.toString("utf8").split(/\r?\n/);
              for (let i = 0; i < lines.length; i++) {
                if (lines[i]!.includes(query)) {
                  hits.push(`${entry}:${i + 1}: ${scrubFlowOutput(lines[i]!.slice(0, 300), extraSecrets)}`);
                  if (hits.length >= maxHits) break;
                }
              }
            } catch {
              // Skip unreadable files
            }
            if (hits.length >= maxHits) break;
          }
          const notices: string[] = [];
          if (walked.truncated) {
            notices.push(
              `[TRUNCATED: search stopped after inspecting ${maxSearchFiles} files; pass subdir to search remaining files]`,
            );
          }
          if (withheldSkipped > 0) {
            notices.push(`[WITHHELD: ${withheldSkipped} sensitive file(s) skipped by secret policy]`);
          }
          const footer = notices.length > 0 ? `\n${notices.join("\n")}` : "";
          if (hits.length === 0) {
            if (walked.truncated) {
              return `(no matches for "${query}" within the first ${maxSearchFiles} files)${footer}`;
            }
            return `(no matches for "${query}")${footer}`;
          }
          return hits.join("\n") + footer;
        }

        case "git_status": {
          const res = runGit(["status", "--porcelain", "-uall"]);
          if (!res.ok) return res.error;
          if (!res.stdout.trim()) return "(working tree clean)";
          const lines = res.stdout
            .split(/\r?\n/)
            .filter(Boolean)
            .map((line) => {
              const rel = line.slice(3).trim();
              return isSensitiveRepoPath(rel) ? `${line} [WITHHELD]` : line;
            });
          return scrubFlowOutput(lines.join("\n"), extraSecrets);
        }

        case "git_diff": {
          const ref = typeof args.ref === "string" ? args.ref.trim() : "";
          const rawPath = typeof args.path === "string" ? args.path.trim() : "";
          if (ref) {
            const refErr = rejectUnsafeArg("ref", ref);
            if (refErr) return refErr;
          }
          let safePath: string | undefined;
          if (rawPath) {
            const pathErr = rejectUnsafeArg("path", rawPath);
            if (pathErr) return pathErr;
            if (isSensitiveRepoPath(rawPath)) return withheldPathNotice(rawPath);
            if (path.isAbsolute(rawPath) || rawPath.split(/[\\/]/).includes("..")) {
              return `Refused path "${rawPath}": must be a clean relative path inside the repository.`;
            }
            safePath = rawPath;
          }
          const filtered = buildFilteredTrackedDiffSync({
            runGit,
            diffRefArgs: ref ? [ref] : [],
            pathFilter: safePath,
            extraSecrets,
          });
          if (!filtered.ok) return filtered.error;
          return filtered.result.diff || "(no diff)";
        }

        case "git_log": {
          const limit = Math.max(
            1,
            Math.min(30, typeof args.limit === "number" ? Math.floor(args.limit) : 10),
          );
          const rawPath = typeof args.path === "string" ? args.path.trim() : "";
          const gitArgs = ["log", "--no-patch", "--oneline", "-n", String(limit), "--"];
          if (rawPath) {
            const pathErr = rejectUnsafeArg("path", rawPath);
            if (pathErr) return pathErr;
            if (path.isAbsolute(rawPath) || rawPath.split(/[\\/]/).includes("..")) {
              return `Refused path "${rawPath}": must be a clean relative path inside the repository.`;
            }
            gitArgs.push(rawPath);
          }
          const res = runGit(gitArgs);
          if (!res.ok) return res.error;
          return scrubFlowOutput(res.stdout.trim() || "(no commits)", extraSecrets);
        }

        default:
          return `Error: unknown tool "${name}".`;
      }
    },
    async executeAsync(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
      if (signal?.aborted) {
        throw new Error("Request cancelled.");
      }
      const runGitWithSignal = (gitArgs: readonly string[]) =>
        runGitAsync(realRepoRoot, gitArgs, { signal, maxBuffer: 4 * 1024 * 1024, extraSecrets });

      if (name === "git_status") {
        const res = await runGitWithSignal(["status", "--porcelain", "-uall"]);
        if (!res.ok) {
          if (res.aborted) throw new Error("Request cancelled.");
          return res.error;
        }
        if (!res.stdout.trim()) return "(working tree clean)";
        const lines = res.stdout
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => {
            const rel = line.slice(3).trim();
            return isSensitiveRepoPath(rel) ? `${line} [WITHHELD]` : line;
          });
        return scrubFlowOutput(lines.join("\n"), extraSecrets);
      }

      if (name === "git_diff") {
        const ref = typeof args.ref === "string" ? args.ref.trim() : "";
        const rawPath = typeof args.path === "string" ? args.path.trim() : "";
        if (ref) {
          const refErr = rejectUnsafeArg("ref", ref);
          if (refErr) return refErr;
        }
        let safePath: string | undefined;
        if (rawPath) {
          const pathErr = rejectUnsafeArg("path", rawPath);
          if (pathErr) return pathErr;
          if (isSensitiveRepoPath(rawPath)) return withheldPathNotice(rawPath);
          if (path.isAbsolute(rawPath) || rawPath.split(/[\\/]/).includes("..")) {
            return `Refused path "${rawPath}": must be a clean relative path inside the repository.`;
          }
          safePath = rawPath;
        }
        const filtered = await buildFilteredTrackedDiffAsync({
          runGit: runGitWithSignal,
          diffRefArgs: ref ? [ref] : [],
          pathFilter: safePath,
          extraSecrets,
        });
        if (!filtered.ok) {
          if (filtered.aborted) throw new Error("Request cancelled.");
          return filtered.error;
        }
        return filtered.result.diff || "(no diff)";
      }

      if (name === "git_log") {
        const limit = Math.max(
          1,
          Math.min(30, typeof args.limit === "number" ? Math.floor(args.limit) : 10),
        );
        const rawPath = typeof args.path === "string" ? args.path.trim() : "";
        const gitArgs = ["log", "--no-patch", "--oneline", "-n", String(limit), "--"];
        if (rawPath) {
          const pathErr = rejectUnsafeArg("path", rawPath);
          if (pathErr) return pathErr;
          if (path.isAbsolute(rawPath) || rawPath.split(/[\\/]/).includes("..")) {
            return `Refused path "${rawPath}": must be a clean relative path inside the repository.`;
          }
          gitArgs.push(rawPath);
        }
        const res = await runGitWithSignal(gitArgs);
        if (!res.ok) {
          if (res.aborted) throw new Error("Request cancelled.");
          return res.error;
        }
        return scrubFlowOutput(res.stdout.trim() || "(no commits)", extraSecrets);
      }

      // list_files / read_file / search_text: check cancellation before delegating
      if (signal?.aborted) throw new Error("Request cancelled.");
      return this.execute(name, args);
    },
  };
}
