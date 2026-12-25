import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { parseMcpArgs } from "../src/commands/mcp.js";
import { filterGitDiffSectionsFailClosed } from "../src/flow/store.js";
import { AihubMcpServer } from "../src/mcp/server.js";
import {
  buildFilteredComparisonDiff,
  captureDiffSnapshot,
  resolvePinnedWorkspace,
  resolveWorkspaceUnderRoot,
} from "../src/mcp/snapshot.js";
import { executeMcpTool, getMcpToolDefinitions, type McpRuntimeContext } from "../src/mcp/tools.js";

const tmpDirs: string[] = [];
const servers: http.Server[] = [];

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function initRepo(dir: string): void {
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test User");
  fs.writeFileSync(path.join(dir, "app.ts"), "export const x = 1;\n", "utf8");
  git(dir, "add", "app.ts");
  git(dir, "commit", "-q", "-m", "init");
}

async function startStubApiServer(
  handler: (reqBody: Record<string, unknown>, callIndex: number) => Promise<Record<string, unknown>> | Record<string, unknown>,
  options: {
    models?: Array<{ id: string; tools?: boolean; pricing?: { prompt: string; completion: string } | null }>;
  } = {},
): Promise<{ origin: string; capturedBodies: Array<Record<string, unknown>> }> {
  const capturedBodies: Array<Record<string, unknown>> = [];
  let chatCalls = 0;
  const models = options.models ?? [
    {
      id: "openai/gpt-6.2-astra",
      tools: true,
      pricing: { prompt: "0.000002", completion: "0.000006" },
    },
    {
      id: "google/gemini-4-hydrogen",
      tools: true,
      pricing: { prompt: "0.000001", completion: "0.000003" },
    },
    {
      id: "custom/no-price-model",
      tools: true,
      pricing: null,
    },
  ];

  const server = http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/api/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: models.map((m) => ({
            id: m.id,
            supported_parameters: m.tools === false ? [] : ["tools", "reasoning_effort"],
            pricing: m.pricing ?? undefined,
          })),
        }),
      );
      return;
    }

    if (req.method === "POST" && req.url === "/api/v1/chat/completions") {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      capturedBodies.push(body);
      const idx = ++chatCalls;
      try {
        const reply = await handler(body, idx);
        res.writeHead(200, {
          "content-type": "application/json",
          "x-generation-id": `gen_stub_${idx}`,
        });
        res.end(JSON.stringify(reply));
      } catch (err) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: String(err) }));
      }
      return;
    }

    res.writeHead(404);
    res.end("not found");
  });

  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as { port: number };
  return { origin: `http://127.0.0.1:${addr.port}`, capturedBodies };
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("aihub mcp snapshot, confinement & fail-closed diff filtering", () => {
  it("pins git merge-base <base-ref> HEAD so advanced upstream commits never appear in reverse", async () => {
    const repo = mkTmp("mcp-merge-base-");
    initRepo(repo);
    const baseSha = git(repo, "rev-parse", "HEAD");

    // Branch feature off baseSha and add feature commit
    git(repo, "checkout", "-q", "-b", "feature");
    fs.writeFileSync(path.join(repo, "feature.ts"), "export const feat = true;\n", "utf8");
    git(repo, "add", "feature.ts");
    git(repo, "commit", "-q", "-m", "feature commit");

    // Advance main with an upstream commit after divergence
    git(repo, "checkout", "-q", "main");
    fs.writeFileSync(path.join(repo, "upstream-only.ts"), "export const upstream = 1;\n", "utf8");
    git(repo, "add", "upstream-only.ts");
    git(repo, "commit", "-q", "-m", "upstream commit");

    // Switch back to feature (now behind main)
    git(repo, "checkout", "-q", "feature");

    const ws = await resolvePinnedWorkspace(repo, "main");
    expect(ws.baseSha).toBe(baseSha);

    const snap = await captureDiffSnapshot(ws);
    expect(snap.has_changes).toBe(true);
    expect(snap.committed_files).toEqual(["feature.ts"]);
    expect(snap.committed_files).not.toContain("upstream-only.ts");

    const filtered = await buildFilteredComparisonDiff(ws, snap.untracked_files);
    expect(filtered.trackedDiff).toContain("feature.ts");
    expect(filtered.trackedDiff).not.toContain("upstream-only.ts");
  });

  it("hashes untracked symlink metadata without following target outside worktree", async () => {
    const repo = mkTmp("mcp-symlink-repo-");
    const outsideDir = mkTmp("mcp-symlink-outside-");
    initRepo(repo);

    const outsideSecretPath = path.join(outsideDir, "outside-secret.txt");
    const secretMarker = "OUTSIDE_SYMLINK_SECRET_998877";
    fs.writeFileSync(outsideSecretPath, `${secretMarker}\n`, "utf8");
    fs.symlinkSync(outsideSecretPath, path.join(repo, "leak-link.txt"));

    const ws = await resolvePinnedWorkspace(repo);
    const snap1 = await captureDiffSnapshot(ws);
    expect(snap1.untracked_files).toContain("leak-link.txt");

    // Modifying the outside file MUST NOT change diff_sha256 because target is never opened/read
    fs.writeFileSync(outsideSecretPath, `${secretMarker}_CHANGED\n`, "utf8");
    const snap2 = await captureDiffSnapshot(ws);
    expect(snap2.diff_sha256).toBe(snap1.diff_sha256);

    const filtered = await buildFilteredComparisonDiff(ws, snap1.untracked_files);
    const combined = JSON.stringify(filtered);
    expect(combined).not.toContain(secretMarker);
    expect(combined).toContain("[SYMLINK: leak-link.txt ->");
  });

  it("withholds plain .env and Git-quoted .env paths via NUL metadata in BOTH initial verify payload AND follow-up git_diff tool call, while local diff_sha256 tracks edits", async () => {
    const repo = mkTmp("mcp-quoted-secret-");
    initRepo(repo);

    // Create two tracked sensitive files: plain .env and Git-quoted path (non-ASCII dir) ending in /.env
    const plainEnv = ".env";
    const quotedDir = "caf\u00e9";
    const quotedRel = `${quotedDir}/.env`;
    fs.mkdirSync(path.join(repo, quotedDir), { recursive: true });
    fs.writeFileSync(path.join(repo, plainEnv), "API_TOKEN=INITIAL_PLAIN\n", "utf8");
    fs.writeFileSync(path.join(repo, quotedRel), "API_TOKEN=INITIAL_QUOTED\n", "utf8");
    git(repo, "add", plainEnv, quotedRel);
    git(repo, "commit", "-q", "-m", "track sensitive fixtures");

    const ws = await resolvePinnedWorkspace(repo);
    const snapBefore = await captureDiffSnapshot(ws);

    // Modify app.ts plus both tracked secret files
    const plainMarker = "PLAIN_ENV_MARKER_AABBCC11";
    const quotedMarker = "QUOTED_ENV_MARKER_DDEEFF22";
    fs.writeFileSync(path.join(repo, "app.ts"), "export const x = 2;\n", "utf8");
    fs.writeFileSync(path.join(repo, plainEnv), `API_TOKEN=${plainMarker}\n`, "utf8");
    fs.writeFileSync(path.join(repo, quotedRel), `API_TOKEN=${quotedMarker}\n`, "utf8");

    const snapAfter = await captureDiffSnapshot(ws);
    expect(snapAfter.diff_sha256).not.toBe(snapBefore.diff_sha256);

    // Changing only the sensitive tracked file again MUST still change local diff_sha256
    fs.writeFileSync(path.join(repo, plainEnv), `API_TOKEN=${plainMarker}_V2\n`, "utf8");
    const snapAfterV2 = await captureDiffSnapshot(ws);
    expect(snapAfterV2.diff_sha256).not.toBe(snapAfter.diff_sha256);

    // Stub API: Turn 1 invokes git_diff tool; Turn 2 returns verdict marking AC2 unverified due to withheld content
    const { origin, capturedBodies } = await startStubApiServer((_body, idx) => {
      if (idx === 1) {
        return {
          choices: [
            {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call_diff_1",
                    type: "function",
                    function: { name: "git_diff", arguments: JSON.stringify({}) },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 20 },
        };
      }
      return {
        choices: [
          {
            message: {
              role: "assistant",
              content: JSON.stringify({
                verdict: "pass",
                summary: "app.ts updated; secret env config withheld so AC2 is unverified.",
                criteria: [
                  { criterion: "AC1: app.ts exports x = 2", status: "pass", evidence: "app.ts diff" },
                  { criterion: "AC2: env config updated", status: "unverified", evidence: "withheld by secret policy" },
                ],
                findings: [],
              }),
            },
          },
        ],
        usage: { prompt_tokens: 150, completion_tokens: 40 },
      };
    });

    const ctx: McpRuntimeContext = {
      workspace: ws,
      apiOrigin: origin,
      apiKey: "sk-tokenhub-test-key-0123456789abcdef",
      maxUsd: 1.0,
      maxTurns: 6,
      timeoutMs: 30_000,
    };

    const planMd = [
      "## Acceptance Criteria",
      "- AC1: app.ts exports x = 2",
      "- AC2: env config updated",
      "## Verification Commands",
      "```bash",
      "npm test",
      "```",
    ].join("\n");

    const result = await executeMcpTool(ctx, "aihub_verify_diff", {
      model: "google/gemini-4-hydrogen@medium",
      plan_md: planMd,
      command_results: [
        {
          cmd: "npm test",
          exit_code: 0,
          output: "1 passed",
          before_diff_sha256: snapAfterV2.diff_sha256,
          after_diff_sha256: snapAfterV2.diff_sha256,
        },
      ],
    });

    // Both outbound HTTP requests (initial diff + follow-up git_diff tool result) MUST exclude both secret markers!
    expect(capturedBodies).toHaveLength(2);
    const req1Text = JSON.stringify(capturedBodies[0]);
    const req2Text = JSON.stringify(capturedBodies[1]);
    expect(req1Text).not.toContain(plainMarker);
    expect(req1Text).not.toContain(quotedMarker);
    expect(req2Text).not.toContain(plainMarker);
    expect(req2Text).not.toContain(quotedMarker);
    expect(req1Text).toContain("[WITHHELD:");
    expect(req2Text).toContain("[WITHHELD:");

    // Withheld criterion -> unverified (never pass)
    expect(result.verdict).toBe("unverified");
    expect(result.unverified_reasons).toContain("criterion_unverified");

    // Unresolvable diff header is withheld fail-closed
    const malformed = filterGitDiffSectionsFailClosed(
      "diff --git malformed-header-no-ab\n+SECRET_UNRESOLVABLE_999\n",
      new Set(["app.ts"]),
    );
    expect(malformed.diff).not.toContain("SECRET_UNRESOLVABLE_999");
    expect(malformed.diff).toContain("[WITHHELD:");
  });
});

describe("aihub mcp verification rules, redaction, limits & stdio JSON-RPC server", () => {
  it("enforces zero-spend unverified guards, plan-derived checks, stale-fail->unverified, fresh-fail->fail, mid-verify edit->unverified, and redacts caller credentials", async () => {
    const repo = mkTmp("mcp-verify-rules-");
    initRepo(repo);
    const ws = await resolvePinnedWorkspace(repo);

    let onVerifyCall: (() => void) | undefined;
    const { origin, capturedBodies } = await startStubApiServer((_body, _idx) => {
      onVerifyCall?.();
      return {
        choices: [
          {
            message: {
              role: "assistant",
              content: JSON.stringify({
                verdict: "pass",
                summary: "Looks good",
                criteria: [{ criterion: "AC1: Export x = 2", status: "pass", evidence: "app.ts" }],
                findings: [],
              }),
            },
          },
        ],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 50,
          prompt_tokens_details: { cached_tokens: 10, cache_write_tokens: 20 },
        },
      };
    });

    const ctx: McpRuntimeContext = {
      workspace: ws,
      apiOrigin: origin,
      apiKey: "sk-tokenhub-real-key-abcdef1234567890",
      maxUsd: 1.0,
      maxTurns: 4,
      timeoutMs: 30_000,
    };

    // 1. Forbidden cwd / base_ref rejected
    await expect(executeMcpTool(ctx, "aihub_diff_snapshot", { cwd: "/tmp" })).rejects.toThrow(/not allowed/i);
    await expect(
      executeMcpTool(ctx, "aihub_review_plan", {
        model: "openai/gpt-6.2-astra",
        task: "t",
        plan_md: "p",
        base_ref: "HEAD~1",
      }),
    ).rejects.toThrow(/not allowed/i);

    // 2. Empty patch -> unverified with 0 API calls
    const planMd = [
      "## Acceptance Criteria",
      "- AC1: Export x = 2",
      "## Verification Commands",
      "```bash",
      "npm test",
      "```",
    ].join("\n");
    const emptyRes = await executeMcpTool(ctx, "aihub_verify_diff", {
      model: "google/gemini-4-hydrogen",
      plan_md: planMd,
      command_results: [],
    });
    expect(emptyRes.verdict).toBe("unverified");
    expect(emptyRes.unverified_reasons).toContain("no_patch_to_review");
    expect(capturedBodies).toHaveLength(0);

    // Make a real change now
    fs.writeFileSync(path.join(repo, "app.ts"), "export const x = 2;\n", "utf8");
    const snap = await captureDiffSnapshot(ws);

    // 3. Missing/empty AC section -> unverified with 0 API calls
    const noAcRes = await executeMcpTool(ctx, "aihub_verify_diff", {
      model: "google/gemini-4-hydrogen",
      plan_md: "## Scope\nChange x\n",
      command_results: [],
    });
    expect(noAcRes.verdict).toBe("unverified");
    expect(noAcRes.unverified_reasons).toContain("no_evaluable_criteria");
    expect(capturedBodies).toHaveLength(0);

    // 4. Empty required_checks_override [] rejected (cannot erase plan checks)
    await expect(
      executeMcpTool(ctx, "aihub_verify_diff", {
        model: "google/gemini-4-hydrogen",
        plan_md: planMd,
        required_checks_override: [],
        command_results: [],
      }),
    ).rejects.toThrow(/non-empty array/i);

    // 5. Stale failed result -> unverified (NOT fail) + outbound redaction check for caller credentials
    const synthKey = "sk-tokenhub-caller-secret-999999999999";
    const synthAws = "AKIAIOSFODNN7EXAMPLE";
    const synthBearer = "Bearer super_secret_bearer_token_12345";
    const synthPem = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw\n-----END PRIVATE KEY-----";
    const staleRes = await executeMcpTool(ctx, "aihub_verify_diff", {
      model: "google/gemini-4-hydrogen@medium",
      plan_md: `${planMd}\n<!-- ${synthKey} ${synthAws} -->`,
      command_results: [
        {
          cmd: "npm test",
          exit_code: 1,
          output: `Failed with ${synthBearer}\n${synthPem}`,
          before_diff_sha256: "stale_sha_000",
          after_diff_sha256: "stale_sha_000",
        },
      ],
    });
    expect(staleRes.verdict).toBe("unverified");
    expect(staleRes.forced_fail_reasons).toEqual([]);
    expect(staleRes.unverified_reasons).toContain("stale_failed_command_results:1");
    expect(staleRes.required_checks_source).toBe("plan");
    // Verify outbound HTTP body redacted ALL synthetic credentials
    const outboundBody = JSON.stringify(capturedBodies[0]);
    expect(outboundBody).not.toContain(synthKey);
    expect(outboundBody).not.toContain(synthAws);
    expect(outboundBody).not.toContain("super_secret_bearer_token_12345");
    expect(outboundBody).not.toContain("MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw");
    // Verify per-model usage & pricing_known
    const usage = staleRes.usage as Record<string, unknown>;
    expect(usage.prompt_tokens).toBe(100);
    expect(usage.completion_tokens).toBe(50);
    expect(usage.cached_tokens).toBe(10);
    expect(usage.cache_write_tokens).toBe(20);
    expect(usage.pricing_known).toBe(true);
    expect(Number(usage.estimated_usd)).toBeGreaterThan(0);

    // 6. Fresh failed result -> fail
    const freshFail = await executeMcpTool(ctx, "aihub_verify_diff", {
      model: "google/gemini-4-hydrogen",
      plan_md: planMd,
      command_results: [
        {
          cmd: "npm test",
          exit_code: 1,
          output: "FAIL",
          before_diff_sha256: snap.diff_sha256,
          after_diff_sha256: snap.diff_sha256,
        },
      ],
    });
    expect(freshFail.verdict).toBe("fail");
    expect((freshFail.forced_fail_reasons as string[]).length).toBe(1);

    // 7. Mid-verify tree edit -> unverified
    onVerifyCall = () => {
      fs.writeFileSync(path.join(repo, "app.ts"), "export const x = 3;\n", "utf8");
    };
    const midEdit = await executeMcpTool(ctx, "aihub_verify_diff", {
      model: "google/gemini-4-hydrogen",
      plan_md: planMd,
      command_results: [
        {
          cmd: "npm test",
          exit_code: 0,
          output: "PASS",
          before_diff_sha256: snap.diff_sha256,
          after_diff_sha256: snap.diff_sha256,
        },
      ],
    });
    onVerifyCall = undefined;
    expect(midEdit.verdict).toBe("unverified");
    expect(midEdit.unverified_reasons).toContain("worktree_changed_during_verification");

    // 8. Repair counts against maxTurns (maxTurns=1 with non-JSON does NOT make a 2nd HTTP call)
    const { origin: badJsonOrigin, capturedBodies: badJsonBodies } = await startStubApiServer(() => ({
      choices: [{ message: { role: "assistant", content: "not json at all" } }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    }));
    await expect(
      executeMcpTool(
        { ...ctx, apiOrigin: badJsonOrigin, catalogueCache: undefined, maxTurns: 1 },
        "aihub_review_plan",
        { model: "openai/gpt-6.2-astra", task: "Do X", plan_md: "## Scope\nX" },
      ),
    ).rejects.toThrow(/no turns remain within maxTurns/i);
    expect(badJsonBodies).toHaveLength(1);
  });

  it("handles MCP JSON-RPC framing, --max-concurrent limit, and notifications/cancelled", async () => {
    const repo = mkTmp("mcp-stdio-");
    initRepo(repo);
    const ws = await resolvePinnedWorkspace(repo);

    let releaseSlowCall!: () => void;
    const { origin } = await startStubApiServer(async () => {
      await new Promise<void>((resolve) => {
        releaseSlowCall = resolve;
      });
      return {
        choices: [
          {
            message: {
              role: "assistant",
              content: JSON.stringify({ verdict: "approve", summary: "ok", findings: [] }),
            },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 10 },
      };
    });

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const responses: Array<Record<string, unknown>> = [];
    let outBuf = "";
    stdout.on("data", (chunk: Buffer) => {
      outBuf += chunk.toString("utf8");
      let nl = outBuf.indexOf("\n");
      while (nl >= 0) {
        const line = outBuf.slice(0, nl).trim();
        outBuf = outBuf.slice(nl + 1);
        if (line) responses.push(JSON.parse(line) as Record<string, unknown>);
        nl = outBuf.indexOf("\n");
      }
    });

    const server = new AihubMcpServer({
      serverVersion: "0.8.0",
      maxConcurrent: 1,
      ctx: {
        workspace: ws,
        apiOrigin: origin,
        apiKey: "sk-tokenhub-test-key-0123456789abcdef",
        maxUsd: 1.0,
        maxTurns: 4,
        timeoutMs: 30_000,
      },
      stdin,
      stdout,
    });
    const runPromise = server.start();

    const waitForCount = async (n: number) => {
      const start = Date.now();
      while (responses.length < n && Date.now() - start < 3000) {
        await new Promise((r) => setTimeout(r, 20));
      }
    };

    // initialize + tools/list + non-billable aihub_diff_snapshot
    stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } }) + "\n");
    stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
    stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "aihub_diff_snapshot", arguments: {} } }) + "\n");
    await waitForCount(3);

    expect(responses[0]?.id).toBe(1);
    const toolsList = (
      responses[1]?.result as {
        tools: Array<{
          name: string;
          annotations?: {
            readOnlyHint: boolean;
            destructiveHint: boolean;
            idempotentHint: boolean;
            openWorldHint: boolean;
          };
        }>;
      }
    ).tools;
    expect(toolsList.map((t) => t.name)).toEqual([
      "aihub_diff_snapshot",
      "aihub_review_plan",
      "aihub_verify_diff",
    ]);
    expect(toolsList[0]?.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(toolsList[1]?.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    });
    expect(toolsList[2]?.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    });
    expect((responses[2]?.result as { isError: boolean }).isError).toBe(false);

    // Start slow review call (id=4), send concurrent call (id=5) -> must reject with -32001, then cancel id=4
    stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "aihub_review_plan", arguments: { model: "openai/gpt-6.2-astra", task: "t", plan_md: "p" } },
      }) + "\n",
    );
    await new Promise((r) => setTimeout(r, 80));
    stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "aihub_diff_snapshot", arguments: {} },
      }) + "\n",
    );
    await waitForCount(4);
    expect(responses[3]?.id).toBe(5);
    expect((responses[3]?.error as { code: number }).code).toBe(-32001);

    // Cancel id=4 via notifications/cancelled -> no response emitted for id=4, concurrency slot freed
    stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 4 } }) + "\n");
    await new Promise((r) => setTimeout(r, 80));
    releaseSlowCall?.();

    // New snapshot call (id=6) succeeds after cancellation freed the slot
    stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "aihub_diff_snapshot", arguments: {} } }) + "\n");
    await waitForCount(5);
    expect(responses[4]?.id).toBe(6);
    expect((responses[4]?.result as { isError: boolean }).isError).toBe(false);

    stdin.end();
    await runPromise;
  });

  it("parseMcpArgs defaults --max-usd to 3.00 and honors explicit overrides", () => {
    const defaults = parseMcpArgs([]);
    expect(defaults.maxUsd).toBe(3.0);
    expect(defaults.maxTurns).toBe(12);
    expect(defaults.timeoutS).toBe(300);
    expect(defaults.maxConcurrent).toBe(1);

    const custom = parseMcpArgs(["--max-usd", "1.50", "--base-ref", "origin/develop"]);
    expect(custom.maxUsd).toBe(1.5);
    expect(custom.baseRef).toBe("origin/develop");

    const rooted = parseMcpArgs(["--root", "/tmp/ws"]);
    expect(rooted.root).toBe("/tmp/ws");
    expect(() => parseMcpArgs(["--cwd", "/tmp/a", "--root", "/tmp/b"])).toThrow(/Cannot combine --cwd and --root/);
  });

  it("supports --root subtree confinement for nested worktrees while blocking escapes and preserving strict pinned mode", async () => {
    const pinnedDefs = getMcpToolDefinitions(false);
    expect((pinnedDefs[0]?.inputSchema as { properties?: Record<string, unknown> }).properties?.cwd).toBeUndefined();
    const rootedDefs = getMcpToolDefinitions(true);
    expect((rootedDefs[0]?.inputSchema as { properties?: Record<string, unknown> }).properties?.cwd).toBeDefined();
    expect((rootedDefs[0]?.inputSchema as { properties?: Record<string, unknown> }).properties?.base_ref).toBeDefined();

    // Workspace root with a nested Git repo inside it + an external directory outside it
    const workspaceRoot = mkTmp("aihub-mcp-root-");
    const outsideDir = mkTmp("aihub-mcp-outside-");
    const nestedRepo = path.join(workspaceRoot, "sub-repo");
    fs.mkdirSync(nestedRepo, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: nestedRepo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: nestedRepo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: nestedRepo });
    fs.writeFileSync(path.join(nestedRepo, "app.ts"), "export const v = 1;\n");
    execFileSync("git", ["add", "app.ts"], { cwd: nestedRepo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: nestedRepo });
    fs.writeFileSync(path.join(nestedRepo, "app.ts"), "export const v = 2;\n");

    // Symlink inside workspaceRoot pointing outside
    const escapeLink = path.join(workspaceRoot, "escape-link");
    fs.symlinkSync(outsideDir, escapeLink);

    // 1. resolveWorkspaceUnderRoot succeeds for relative & absolute nested repo paths
    const resolvedRel = await resolveWorkspaceUnderRoot(workspaceRoot, "sub-repo");
    expect(resolvedRel.isGitRepo).toBe(true);
    expect(resolvedRel.root).toBe(fs.realpathSync(nestedRepo));

    // 2. Rejects '..' traversal and symlink escapes outside --root
    await expect(resolveWorkspaceUnderRoot(workspaceRoot, "../")).rejects.toThrow(/escapes allowed --root/);
    await expect(resolveWorkspaceUnderRoot(workspaceRoot, outsideDir)).rejects.toThrow(/escapes allowed --root/);
    await expect(resolveWorkspaceUnderRoot(workspaceRoot, "escape-link")).rejects.toThrow(/escapes allowed --root/);

    // 3. Rejects a subdirectory whose enclosing Git repo root escapes above --root
    const innerSubdir = path.join(nestedRepo, "packages", "sub");
    fs.mkdirSync(innerSubdir, { recursive: true });
    await expect(resolveWorkspaceUnderRoot(path.join(nestedRepo, "packages"), "sub")).rejects.toThrow(
      /resolved Git repository root escapes allowed --root/,
    );

    // 4. executeMcpTool honors cwd in --root mode and rejects cwd in default pinned mode
    const rootWorkspace = await resolvePinnedWorkspace(workspaceRoot);
    const rootedCtx: McpRuntimeContext = {
      workspace: rootWorkspace,
      allowedRoot: fs.realpathSync(workspaceRoot),
      apiOrigin: "http://127.0.0.1:1",
      apiKey: "sk-test",
      maxUsd: 3.0,
      maxTurns: 4,
      timeoutMs: 10_000,
    };
    const snap = await executeMcpTool(rootedCtx, "aihub_diff_snapshot", { cwd: "sub-repo" });
    expect(snap.has_changes).toBe(true);
    expect(snap.unstaged_files).toContain("app.ts");

    const pinnedCtx: McpRuntimeContext = { ...rootedCtx, allowedRoot: undefined };
    await expect(executeMcpTool(pinnedCtx, "aihub_diff_snapshot", { cwd: "sub-repo" })).rejects.toThrow(
      /not allowed: workspace and comparison base are pinned/,
    );
  });

  it("omits reasoning_effort when a model declares no reasoning_effort support", async () => {
    const repo = mkTmp("aihub-mcp-noeffort-");
    initRepo(repo);
    fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 2;\n");
    const capturedBodies: Array<Record<string, unknown>> = [];

    const srv = http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/api/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              {
                id: "acme/no-effort-model",
                supported_parameters: ["tools"],
                pricing: { prompt: "0.000001", completion: "0.000002" },
              },
            ],
          }),
        );
        return;
      }
      if (req.method === "POST" && req.url === "/api/v1/chat/completions") {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
          capturedBodies.push(parsed);
          const isVerify = capturedBodies.length === 2;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: "assistant",
                    content: JSON.stringify(
                      isVerify
                        ? {
                            verdict: "pass",
                            summary: "ok",
                            criteria: [{ criterion: "AC1: works", status: "pass", evidence: "app.ts" }],
                            findings: [],
                          }
                        : { verdict: "approve", summary: "ok", findings: [] },
                    ),
                  },
                },
              ],
              usage: { prompt_tokens: 10, completion_tokens: 5 },
            }),
          );
        });
        return;
      }
      res.writeHead(404).end();
    });
    servers.push(srv);
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const addr = srv.address() as { port: number };
    const ws = await resolvePinnedWorkspace(repo);
    const ctx: McpRuntimeContext = {
      workspace: ws,
      apiOrigin: `http://127.0.0.1:${addr.port}`,
      apiKey: "sk-tokenhub-test-key",
      maxUsd: 3.0,
      maxTurns: 4,
      timeoutMs: 10_000,
    };

    const reviewOut = await executeMcpTool(ctx, "aihub_review_plan", {
      model: "acme/no-effort-model@high",
      task: "Check thing",
      plan_md: "## Scope\n- check",
    });
    expect(reviewOut.model).toBe("acme/no-effort-model");
    expect(reviewOut.verdict).toBe("approve");

    const snap = await executeMcpTool(ctx, "aihub_diff_snapshot", {});
    const verifyOut = await executeMcpTool(ctx, "aihub_verify_diff", {
      model: "acme/no-effort-model@high",
      plan_md: "## Acceptance Criteria\n- AC1: works\n## Verification Commands\n- echo ok",
      command_results: [
        {
          cmd: "echo ok",
          exit_code: 0,
          output: "ok",
          before_diff_sha256: snap.diff_sha256,
          after_diff_sha256: snap.diff_sha256,
        },
      ],
    });
    expect(verifyOut.model).toBe("acme/no-effort-model");
    expect(verifyOut.verdict).toBe("pass");
    expect(capturedBodies).toHaveLength(2);
    for (const body of capturedBodies) {
      expect(body).not.toHaveProperty("reasoning_effort");
    }
  });

  it("supports optional mcp.reviewer / mcp.verifier defaults and per-call override", async () => {
    const defsWithDefaults = getMcpToolDefinitions(false, {
      reviewer: "acme/default-reviewer@medium",
      verifier: "acme/default-verifier@low",
    });
    const revDef = defsWithDefaults.find((d) => d.name === "aihub_review_plan")!;
    const verDef = defsWithDefaults.find((d) => d.name === "aihub_verify_diff")!;
    expect((revDef.inputSchema as { required: string[] }).required).not.toContain("model");
    expect((verDef.inputSchema as { required: string[] }).required).not.toContain("model");

    const repo = mkTmp("aihub-mcp-defaults-");
    initRepo(repo);
    const seenModels: string[] = [];
    const srv = http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/api/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              { id: "acme/default-reviewer", supported_parameters: ["tools", "reasoning_effort"] },
              { id: "acme/override-reviewer", supported_parameters: ["tools", "reasoning_effort"] },
            ],
          }),
        );
        return;
      }
      if (req.method === "POST" && req.url === "/api/v1/chat/completions") {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model: string };
          seenModels.push(parsed.model);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: "assistant",
                    content: JSON.stringify({ verdict: "approve", summary: "ok", findings: [] }),
                  },
                },
              ],
              usage: { prompt_tokens: 5, completion_tokens: 5 },
            }),
          );
        });
        return;
      }
      res.writeHead(404).end();
    });
    servers.push(srv);
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const addr = srv.address() as { port: number };
    const ws = await resolvePinnedWorkspace(repo);
    const ctx: McpRuntimeContext = {
      workspace: ws,
      mcpDefaults: { reviewer: "acme/default-reviewer@medium" },
      apiOrigin: `http://127.0.0.1:${addr.port}`,
      apiKey: "sk-tokenhub-test-key",
      maxUsd: 3.0,
      maxTurns: 4,
      timeoutMs: 10_000,
    };

    const usedDefault = await executeMcpTool(ctx, "aihub_review_plan", {
      task: "Check",
      plan_md: "## Scope\n- ok",
    });
    expect(usedDefault.model).toBe("acme/default-reviewer@medium");

    const usedOverride = await executeMcpTool(ctx, "aihub_review_plan", {
      model: "acme/override-reviewer@low",
      task: "Check",
      plan_md: "## Scope\n- ok",
    });
    expect(usedOverride.model).toBe("acme/override-reviewer@low");
    expect(seenModels).toEqual(["acme/default-reviewer", "acme/override-reviewer"]);

    for (const badModel of ["", "   ", null, 123]) {
      await expect(
        executeMcpTool(ctx, "aihub_review_plan", {
          model: badModel,
          task: "Check",
          plan_md: "## Scope\n- ok",
        }),
      ).rejects.toThrow(/must be a non-empty string/);
    }
  });
});
