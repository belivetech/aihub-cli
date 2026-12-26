import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { anchorFindings, parseFindingLocation } from "../src/mcp/anchor.js";
import { buildPlanDelta, formatPriorFindings, parsePriorFindings } from "../src/mcp/delta.js";
import { resolvePinnedWorkspace } from "../src/mcp/snapshot.js";
import { executeMcpTool, getMcpToolDefinitions, type McpRuntimeContext } from "../src/mcp/tools.js";

const tmpDirs: string[] = [];
const servers: http.Server[] = [];

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function initRepo(dir: string): void {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "app.ts"), "line1\nline2\nline3\nline4\nline5\n");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
}

afterEach(async () => {
  for (const s of servers.splice(0)) {
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  for (const d of tmpDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("finding line-anchoring (zero-cost local verification)", () => {
  it("parses file:line, file:start-end, file#Lstart-Lend, backticks, and non-file sections", () => {
    expect(parseFindingLocation("src/app.ts:3")).toEqual({ kind: "file", rawPath: "src/app.ts", startLine: 3 });
    expect(parseFindingLocation("`src/app.ts:2-4`")).toEqual({
      kind: "file",
      rawPath: "src/app.ts",
      startLine: 2,
      endLine: 4,
    });
    expect(parseFindingLocation("src/app.ts#L1-L5")).toEqual({
      kind: "file",
      rawPath: "src/app.ts",
      startLine: 1,
      endLine: 5,
    });
    expect(parseFindingLocation("src/app.ts")).toEqual({ kind: "file", rawPath: "src/app.ts" });
    expect(parseFindingLocation("## Acceptance Criteria")).toEqual({ kind: "non_file" });
    expect(parseFindingLocation("Verification Commands")).toEqual({ kind: "non_file" });
    expect(parseFindingLocation("Scope")).toEqual({ kind: "non_file" });
  });

  it("anchors valid files/lines, flags missing files and out-of-range lines, and fails closed on sensitive/escaped paths", () => {
    const repo = mkTmp("aihub-anchor-");
    const outside = mkTmp("aihub-outside-");
    initRepo(repo);
    fs.writeFileSync(path.join(repo, ".env"), "SECRET=supersecret\n");
    fs.writeFileSync(path.join(outside, "escape.txt"), "a\nb\nc\n");
    fs.symlinkSync(path.join(outside, "escape.txt"), path.join(repo, "src", "link-outside.ts"));
    fs.symlinkSync(path.join(repo, ".env"), path.join(repo, "src", "link-env.ts"));

    const res = anchorFindings(repo, [
      { id: "R1", severity: "major", location: "src/app.ts:2-5", issue: "valid range" },
      { id: "R2", severity: "minor", location: "src/app.ts:99", issue: "bad line" },
      { id: "R3", severity: "major", location: "src/ghost.ts:10", issue: "missing file" },
      { id: "R4", severity: "minor", location: ".env:1", issue: "sensitive direct" },
      { id: "R5", severity: "minor", location: "src/link-env.ts:1", issue: "sensitive symlink" },
      { id: "R6", severity: "minor", location: "src/link-outside.ts:1", issue: "symlink escape" },
      { id: "R7", severity: "minor", location: "../outside.txt:1", issue: "dotdot escape" },
      { id: "R8", severity: "minor", location: "Verification Commands", issue: "section ref" },
    ]);

    expect(res.summary).toEqual({ anchored: 1, unanchored: 2, uncheckable: 5 });
    expect(res.findings[0]).toMatchObject({ id: "R1", anchored: true });
    expect(res.findings[0]?.anchor_note).toBeUndefined();
    expect(res.findings[1]).toMatchObject({ id: "R2", anchored: false, anchor_note: "line_out_of_range (file has 5 lines)" });
    expect(res.findings[2]).toMatchObject({ id: "R3", anchored: false, anchor_note: "file_not_found" });
    expect(res.findings[3]).toMatchObject({ id: "R4", anchored: "uncheckable", anchor_note: "sensitive_path_withheld" });
    expect(res.findings[4]).toMatchObject({ id: "R5", anchored: "uncheckable", anchor_note: "sensitive_path_withheld" });
    expect(res.findings[5]).toMatchObject({ id: "R6", anchored: "uncheckable", anchor_note: "outside_workspace" });
    expect(res.findings[6]).toMatchObject({ id: "R7", anchored: "uncheckable", anchor_note: "outside_workspace" });
    expect(res.findings[7]).toMatchObject({ id: "R8", anchored: "uncheckable", anchor_note: "non_file_location" });
  });
});

describe("delta Round-2+ plan review helpers", () => {
  it("builds a concise unified line diff between prior and revised plans", () => {
    const prior = ["# Plan", "## Scope", "- Old step", "- Keep step", "## Acceptance Criteria", "- AC1: old"].join("\n");
    const next = ["# Plan", "## Scope", "- New step", "- Keep step", "## Acceptance Criteria", "- AC1: new"].join("\n");
    const delta = buildPlanDelta(prior, next);
    expect(delta).toContain("- - Old step".replace("- - ", "-- "));
    expect(delta).toContain("+- New step");
    expect(delta).toContain("-- AC1: old");
    expect(delta).toContain("+- AC1: new");
    expect(buildPlanDelta(prior, prior)).toBe("(no textual changes since prior round)");
  });

  it("validates prior_findings strictly and scrubs secrets before formatting", () => {
    const parsed = parsePriorFindings([
      {
        id: "R1",
        severity: "major",
        location: "src/app.ts:2",
        issue: "leaks sk-tokenhub-secretvalue1234567890",
        suggestion: "remove key",
      },
    ]);
    const text = formatPriorFindings(parsed, ["sk-tokenhub-secretvalue1234567890"]);
    expect(text).not.toContain("sk-tokenhub-secretvalue1234567890");
    expect(text).toContain("[R1] (major) `src/app.ts:2`");
    expect(() => parsePriorFindings([{ id: "R1", severity: "major", location: "x", issue: "y", extra: 1 }])).toThrow(
      /Unknown key "extra"/,
    );
  });
});

describe("MCP integration for anchoring and delta Round-2+ reviews", () => {
  it("exposes prior_plan_md and prior_findings on aihub_review_plan, scrubs them, and anchors returned findings", async () => {
    const defs = getMcpToolDefinitions(false);
    const revProps = (defs.find((d) => d.name === "aihub_review_plan")!.inputSchema as { properties: Record<string, unknown> })
      .properties;
    expect(revProps).toHaveProperty("prior_plan_md");
    expect(revProps).toHaveProperty("prior_findings");

    const repo = mkTmp("aihub-mcp-delta-");
    initRepo(repo);
    fs.writeFileSync(path.join(repo, "src", "app.ts"), "line1\nline2\nline3\nline4\nline5\nline6\n");

    const capturedPrompts: string[] = [];
    const srv = http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/api/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [{ id: "acme/reviewer", supported_parameters: ["tools", "reasoning_effort"] }],
          }),
        );
        return;
      }
      if (req.method === "POST" && req.url === "/api/v1/chat/completions") {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            messages: Array<{ role: string; content: string }>;
          };
          const userMsg = body.messages.find((m) => m.role === "user")?.content ?? "";
          capturedPrompts.push(userMsg);
          const isVerify = userMsg.includes("## Filtered Tracked Comparison Diff");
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
                            verdict: "fail",
                            summary: "found issue",
                            criteria: [{ criterion: "AC1: works", status: "fail", evidence: "src/app.ts:2" }],
                            findings: [
                              {
                                id: "V1",
                                severity: "major",
                                location: "src/app.ts:2",
                                issue: "bad line 2",
                                suggestion: "fix",
                              },
                              {
                                id: "V2",
                                severity: "minor",
                                location: "src/app.ts:999",
                                issue: "hallucinated line",
                                suggestion: "check",
                              },
                            ],
                          }
                        : {
                            verdict: "approve",
                            summary: "prior findings resolved",
                            findings: [
                              {
                                id: "R2",
                                severity: "minor",
                                location: "src/app.ts:4",
                                issue: "small nit",
                                suggestion: "polish",
                              },
                            ],
                          },
                    ),
                  },
                },
              ],
              usage: { prompt_tokens: 20, completion_tokens: 10 },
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
    const apiKey = "sk-tokenhub-my-live-secret-token-99999";
    const ctx: McpRuntimeContext = {
      workspace: ws,
      apiOrigin: `http://127.0.0.1:${addr.port}`,
      apiKey,
      maxUsd: 3.0,
      maxTurns: 4,
      timeoutMs: 10_000,
    };

    const reviewRes = await executeMcpTool(ctx, "aihub_review_plan", {
      model: "acme/reviewer@medium",
      round: 2,
      task: "Fix auth",
      prior_plan_md: `## Scope\n- Old line with ${apiKey}\n## Acceptance Criteria\n- AC1: works`,
      plan_md: "## Scope\n- Updated safe line\n## Acceptance Criteria\n- AC1: works",
      prior_findings: [
        {
          id: "R1",
          severity: "blocker",
          location: "src/app.ts:1",
          issue: `Do not log ${apiKey}`,
          suggestion: "Redact token",
        },
      ],
    });

    expect(reviewRes.verdict).toBe("approve");
    expect(reviewRes.anchoring).toEqual({ anchored: 1, unanchored: 0, uncheckable: 0 });
    expect((reviewRes.findings as Array<Record<string, unknown>>)[0]).toMatchObject({
      id: "R2",
      anchored: true,
    });
    expect(capturedPrompts[0]).toContain("## Prior Round Findings");
    expect(capturedPrompts[0]).toContain("## Plan Changes Since Prior Round");
    expect(capturedPrompts[0]).toContain("+- Updated safe line");
    expect(capturedPrompts[0]).not.toContain(apiKey);

    const snap = await executeMcpTool(ctx, "aihub_diff_snapshot", {});
    const verifyRes = await executeMcpTool(ctx, "aihub_verify_diff", {
      model: "acme/reviewer@medium",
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
    expect(verifyRes.verdict).toBe("fail");
    expect(verifyRes.anchoring).toEqual({ anchored: 1, unanchored: 1, uncheckable: 0 });
    expect((verifyRes.findings as Array<Record<string, unknown>>)[0]).toMatchObject({ id: "V1", anchored: true });
    expect((verifyRes.findings as Array<Record<string, unknown>>)[1]).toMatchObject({
      id: "V2",
      anchored: false,
      anchor_note: "line_out_of_range (file has 6 lines)",
    });
  });
});
