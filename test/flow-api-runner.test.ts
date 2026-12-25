import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  BudgetExceededError,
  estimateCallUsd,
  extractJsonObject,
  fetchCatalogueModels,
  runApiAgent,
  supportsExplicitPromptCaching,
  withClaudeCacheBreakpoints,
} from "../src/flow/api-runner.js";
import { normalizeReviewVerdict } from "../src/flow/spec.js";
import type { RepoToolset } from "../src/flow/repo-tools.js";

const servers: http.Server[] = [];

async function startMockGateway(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
): Promise<string> {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += String(chunk);
    });
    req.on("end", () => handler(req, body, res));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  return `http://127.0.0.1:${addr.port}`;
}

const dummyTools: RepoToolset = {
  definitions: [
    {
      type: "function",
      function: {
        name: "read_file",
        description: "read a file",
        parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      },
    },
  ],
  execute: (name, args) => `tool:${name}:${String(args.path ?? "")}`,
};

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

describe("flow api-runner", () => {
  it("extracts JSON from raw text and markdown fences", () => {
    expect(extractJsonObject('{"a": 1}')).toEqual({ a: 1 });
    expect(extractJsonObject('Here is my review:\n```json\n{"verdict":"approve","summary":"ok","findings":[]}\n```')).toEqual({
      verdict: "approve",
      summary: "ok",
      findings: [],
    });
  });

  it("loads /api/v1/models with tools capability and pricing", async () => {
    const origin = await startMockGateway((req, _body, res) => {
      expect(req.url).toBe("/api/v1/models");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              id: "anthropic/claude-opus-5-6",
              supported_parameters: ["tools", "reasoning"],
              pricing: { prompt: "0.000004", completion: "0.00002" },
            },
            {
              id: "google/gemini-4-hydrogen",
              supported_parameters: ["temperature"],
              pricing: { prompt: "0.0000015", completion: "0.0000075" },
            },
          ],
        }),
      );
    });

    const models = await fetchCatalogueModels(origin);
    expect(models.get("anthropic/claude-opus-5-6")?.supportsTools).toBe(true);
    expect(models.get("anthropic/claude-opus-5-6")?.pricing?.promptPerToken).toBe(0.000004);
    expect(models.get("google/gemini-4-hydrogen")?.supportsTools).toBe(false);
  });

  it("parses cache-read pricing from input_cache_read with cached_prompt fallback", async () => {
    const origin = await startMockGateway((_req, _body, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              id: "google/gemini-helium",
              supported_parameters: ["tools"],
              pricing: { prompt: "0.0000015", completion: "0.0000075", input_cache_read: "0.000000075" },
            },
            {
              id: "openai/gpt-6.3-astra",
              supported_parameters: ["tools"],
              pricing: { prompt: "0.000008", completion: "0.00004", cached_prompt: "0.0000004" },
            },
            {
              id: "anthropic/claude-opus-5-6",
              supported_parameters: ["tools"],
              pricing: { prompt: "0.000004", completion: "0.00002", input_cache_read: "" },
            },
          ],
        }),
      );
    });
    const models = await fetchCatalogueModels(origin);
    expect(models.get("google/gemini-helium")?.pricing?.cachedPromptPerToken).toBe(0.000000075);
    expect(models.get("openai/gpt-6.3-astra")?.pricing?.cachedPromptPerToken).toBe(0.0000004);
    expect(models.get("anthropic/claude-opus-5-6")?.pricing?.cachedPromptPerToken).toBeUndefined();
  });

  it("prices cached prompt tokens at the cache-read rate and clamps cached to prompt tokens", () => {
    const helium = { promptPerToken: 0.0000015, completionPerToken: 0.0000075, cachedPromptPerToken: 0.000000075 };
    // TOK-484 Batch 6 verify call: 251,883 prompt (210,231 cached), 8,836 completion.
    expect(estimateCallUsd(helium, 251_883, 8_836, 210_231)).toBeCloseTo(
      41_652 * 0.0000015 + 210_231 * 0.000000075 + 8_836 * 0.0000075,
      9,
    );
    // Without a published cache-read rate, cached tokens fall back to the full prompt rate.
    const noCacheRate = { promptPerToken: 0.000004, completionPerToken: 0.00002 };
    expect(estimateCallUsd(noCacheRate, 1000, 10, 800)).toBeCloseTo(1000 * 0.000004 + 10 * 0.00002, 12);
    // Cached larger than prompt (malformed usage) never produces a negative uncached count.
    expect(estimateCallUsd(helium, 100, 0, 500)).toBeCloseTo(100 * 0.000000075, 12);
    expect(estimateCallUsd(helium, 100, 0, -5)).toBeCloseTo(100 * 0.0000015, 12);
    expect(estimateCallUsd(null, 100, 100, 50)).toBe(0);
  });

  it("uses prompt_tokens_details.cached_tokens when estimating runApiAgent spend", async () => {
    const origin = await startMockGateway((_req, _body, res) => {
      res.writeHead(200, { "content-type": "application/json", "x-request-id": "req_cached" });
      res.end(
        JSON.stringify({
          choices: [
            { message: { role: "assistant", content: '{"verdict":"approve","summary":"ok","findings":[]}' } },
          ],
          usage: { prompt_tokens: 10_000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 9_000 } },
        }),
      );
    });
    const result = await runApiAgent({
      stage: "review",
      round: 1,
      apiOrigin: origin,
      apiKey: "sk-tokenhub-live-testkey123",
      model: "google/gemini-helium",
      pricing: { promptPerToken: 0.0000015, completionPerToken: 0.0000075, cachedPromptPerToken: 0.000000075 },
      systemPrompt: "Review the plan.",
      userPrompt: "Check src/app.ts",
      toolset: dummyTools,
      maxTurns: 2,
      expectJson: true,
      validateJson: normalizeReviewVerdict,
    });
    expect(result.cost.cachedTokens).toBe(9_000);
    expect(result.cost.estimatedUsd).toBeCloseTo(1_000 * 0.0000015 + 9_000 * 0.000000075 + 100 * 0.0000075, 9);
  });

  it("runs a multi-turn tool loop, repairs malformed JSON once, and tracks usage + cost", async () => {
    let turn = 0;
    const origin = await startMockGateway((req, body, res) => {
      expect(req.url).toBe("/api/v1/chat/completions");
      const parsed = JSON.parse(body) as { messages: unknown[] };
      turn++;
      res.writeHead(200, {
        "content-type": "application/json",
        "x-generation-id": `req_turn_${turn}`,
      });
      if (turn === 1) {
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "call_1",
                      type: "function",
                      function: { name: "read_file", arguments: '{"path":"src/app.ts"}' },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 1000, completion_tokens: 100 },
          }),
        );
        return;
      }
      if (turn === 2) {
        // Verify tool result was fed back
        expect(JSON.stringify(parsed.messages)).toContain("tool:read_file:src/app.ts");
        // Return broken JSON to trigger 1 repair turn
        res.end(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "Not valid JSON at all" } }],
            usage: { prompt_tokens: 1500, completion_tokens: 50 },
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                role: "assistant",
                content: '{"verdict":"approve","summary":"Looks solid","findings":[]}',
              },
            },
          ],
          usage: { prompt_tokens: 1600, completion_tokens: 40 },
        }),
      );
    });

    const result = await runApiAgent({
      stage: "review",
      round: 1,
      apiOrigin: origin,
      apiKey: "sk-tokenhub-live-testkey123",
      model: "openai/gpt-6.2-sol",
      pricing: { promptPerToken: 0.000002, completionPerToken: 0.00001 },
      systemPrompt: "Review the plan.",
      userPrompt: "Check src/app.ts",
      toolset: dummyTools,
      maxTurns: 6,
      expectJson: true,
      validateJson: normalizeReviewVerdict,
    });

    expect(turn).toBe(3);
    expect(result.toolCallsCount).toBe(1);
    expect(result.parsedJson?.verdict).toBe("approve");
    expect(result.cost.generationIds).toEqual(["req_turn_1", "req_turn_2", "req_turn_3"]);
    expect(result.cost.promptTokens).toBe(4100);
    expect(result.cost.completionTokens).toBe(190);
    expect(result.cost.estimatedUsd).toBeCloseTo(4100 * 0.000002 + 190 * 0.00001, 6);
  });

  it("stops with BudgetExceededError before exceeding --max-usd and never leaks API key on error", async () => {
    let calls = 0;
    const origin = await startMockGateway((_req, _body, res) => {
      calls++;
      res.writeHead(200, { "content-type": "application/json", "x-generation-id": `req_${calls}` });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: `call_${calls}`,
                    type: "function",
                    function: { name: "read_file", arguments: '{"path":"a.ts"}' },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 500_000, completion_tokens: 50_000 },
        }),
      );
    });

    await expect(
      runApiAgent({
        stage: "plan",
        round: 1,
        apiOrigin: origin,
        apiKey: "sk-tokenhub-live-supersecret999",
        model: "anthropic/claude-opus-5-6",
        pricing: { promptPerToken: 0.000004, completionPerToken: 0.00002 },
        systemPrompt: "Plan",
        userPrompt: "Build feature",
        toolset: dummyTools,
        maxTurns: 5,
        budget: { maxUsd: 1.0, spentUsd: 0 },
      }),
    ).rejects.toThrow(BudgetExceededError);
    expect(calls).toBe(1);
  });

  it("never prints raw model-supplied tool arguments or escape sequences in onProgress", async () => {
    let turn = 0;
    const origin = await startMockGateway((_req, _body, res) => {
      turn++;
      res.writeHead(200, { "content-type": "application/json", "x-generation-id": `req_p_${turn}` });
      if (turn === 1) {
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "call_ansi",
                      type: "function",
                      function: {
                        name: "read_file",
                        arguments: JSON.stringify({
                          path: "\u001b]0;PWNED\u0007/etc/passwd",
                          pattern: "\u001b[31msk-tokenhub-live-leaked123456\u001b[0m",
                        }),
                      },
                    },
                    {
                      id: "call_unregistered",
                      type: "function",
                      function: {
                        name: "exfil_secret_tool_name_999",
                        arguments: "{}",
                      },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 10 },
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: "done" } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
      );
    });

    const progressLines: string[] = [];
    await runApiAgent({
      stage: "verify",
      round: 1,
      apiOrigin: origin,
      apiKey: "sk-tokenhub-live-testkey",
      model: "google/gemini-4-hydrogen",
      systemPrompt: "Audit",
      userPrompt: "Check",
      toolset: dummyTools,
      maxTurns: 4,
      onProgress: (line) => progressLines.push(line),
    });

    expect(progressLines.some((l) => l.includes("read_file"))).toBe(true);
    expect(progressLines.some((l) => l.includes("unknown_tool"))).toBe(true);
    for (const line of progressLines) {
      expect(line).not.toContain("\u001b");
      expect(line).not.toContain("\u0007");
      expect(line).not.toContain("PWNED");
      expect(line).not.toContain("sk-tokenhub-live-leaked123456");
      expect(line).not.toContain("/etc/passwd");
      expect(line).not.toContain("exfil_secret_tool_name_999");
    }
  });

  it("preserves assistant reasoning_details and reasoning_content across tool-call turns", async () => {
    let turn = 0;
    const seenAssistantMessages: Array<Record<string, unknown>> = [];
    const origin = await startMockGateway((_req, body, res) => {
      turn++;
      const parsed = JSON.parse(body) as { messages: Array<Record<string, unknown>> };
      if (turn === 2) {
        const assistantMsg = parsed.messages.find((m) => m.role === "assistant");
        if (assistantMsg) seenAssistantMessages.push(assistantMsg);
      }
      res.writeHead(200, { "content-type": "application/json" });
      if (turn === 1) {
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  reasoning_content: "checking src/app.ts first",
                  reasoning_details: [{ type: "reasoning.text", text: "checking src/app.ts first", signature: "sig_abc123" }],
                  tool_calls: [
                    {
                      id: "call_r1",
                      type: "function",
                      function: { name: "read_file", arguments: '{"path":"src/app.ts"}' },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 40 },
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: "verified" } }],
          usage: { prompt_tokens: 150, completion_tokens: 20 },
        }),
      );
    });

    const out = await runApiAgent({
      stage: "mcp_review_plan",
      round: 1,
      apiOrigin: origin,
      apiKey: "sk-tokenhub-live-testkey",
      model: "anthropic/claude-opus-5-6",
      effort: "medium",
      systemPrompt: "Review",
      userPrompt: "Plan",
      toolset: dummyTools,
      maxTurns: 4,
    });

    expect(out.text).toBe("verified");
    expect(seenAssistantMessages).toHaveLength(1);
    expect(seenAssistantMessages[0]?.reasoning_content).toBe("checking src/app.ts first");
    expect(seenAssistantMessages[0]?.reasoning_details).toEqual([
      { type: "reasoning.text", text: "checking src/app.ts first", signature: "sig_abc123" },
    ]);
  });

  it("parses cache-write pricing from cache_write with input_cache_write fallback and prices cache writes accurately", async () => {
    const origin = await startMockGateway((_req, _body, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              id: "anthropic/claude-opus-5-6",
              supported_parameters: ["tools"],
              pricing: {
                prompt: "0.000004",
                completion: "0.00002",
                input_cache_read: "0.0000002",
                cache_write: "0.000005",
              },
            },
            {
              id: "anthropic/claude-sonnet-5-6",
              supported_parameters: ["tools"],
              pricing: {
                prompt: "0.000002",
                completion: "0.00001",
                cached_prompt: "0.0000001",
                input_cache_write: "0.0000025",
              },
            },
          ],
        }),
      );
    });
    const models = await fetchCatalogueModels(origin);
    const opus = models.get("anthropic/claude-opus-5-6")?.pricing;
    const sonnet = models.get("anthropic/claude-sonnet-5-6")?.pricing;
    expect(opus?.cacheWritePerToken).toBe(0.000005);
    expect(sonnet?.cacheWritePerToken).toBe(0.0000025);

    // Exact partition: 100,000 prompt = 70,000 read + 25,000 write + 5,000 uncached; 1,000 completion
    expect(estimateCallUsd(opus, 100_000, 1_000, 70_000, 25_000)).toBeCloseTo(
      5_000 * 0.000004 + 70_000 * 0.0000002 + 25_000 * 0.000005 + 1_000 * 0.00002,
      10,
    );
    // Overflow clamping: cached + cacheWrite > prompt never goes negative
    expect(estimateCallUsd(opus, 100, 0, 80, 50)).toBeCloseTo(80 * 0.0000002 + 20 * 0.000005, 12);
    // Missing cacheWritePerToken falls back to promptPerToken
    expect(
      estimateCallUsd({ promptPerToken: 0.000004, completionPerToken: 0.00002, cachedPromptPerToken: 0.0000002 }, 100, 0, 60, 30),
    ).toBeCloseTo(60 * 0.0000002 + 40 * 0.000004, 12);
    // NaN / negative inputs clamped to 0
    expect(estimateCallUsd(opus, Number.NaN, -10, -5, Number.POSITIVE_INFINITY)).toBe(0);
  });

  it("enables explicit prompt caching only for anthropic/claude-* models and slides up to 3 breakpoints", async () => {
    expect(supportsExplicitPromptCaching("anthropic/claude-opus-5-6")).toBe(true);
    expect(supportsExplicitPromptCaching("anthropic/claude-sonnet-5-6")).toBe(true);
    expect(supportsExplicitPromptCaching("openai/gpt-6.3-astra")).toBe(false);
    expect(supportsExplicitPromptCaching("google/gemini-helium")).toBe(false);
    expect(supportsExplicitPromptCaching("qwen/qwen3.8-max-0902")).toBe(false);

    // Empty tool content is skipped when locating the tail breakpoint
    const skipEmpty = withClaudeCacheBreakpoints(
      [
        { role: "system", content: "sys" },
        { role: "user", content: "plan" },
        { role: "assistant", content: null, tool_calls: [{ id: "1", type: "function", function: { name: "read_file", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "1", content: "file-body" },
        { role: "tool", tool_call_id: "2", content: "" },
      ],
      1,
    );
    expect(skipEmpty.tailBreakpointIdx).toBe(3);

    const seenPayloads: Array<{ messages: Array<Record<string, unknown>>; tools?: unknown[] }> = [];
    let turn = 0;
    const origin = await startMockGateway((_req, body, res) => {
      turn++;
      seenPayloads.push(JSON.parse(body));
      res.writeHead(200, { "content-type": "application/json", "x-generation-id": `gen_${turn}` });
      if (turn === 1) {
        res.end(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "t1", type: "function", function: { name: "read_file", arguments: '{"path":"a.ts"}' } }] } }],
            usage: { prompt_tokens: 5_000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 4_900 } },
          }),
        );
        return;
      }
      if (turn === 2) {
        res.end(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "t2", type: "function", function: { name: "read_file", arguments: '{"path":"b.ts"}' } }] } }],
            usage: { prompt_tokens: 8_000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 4_900, cache_write_tokens: 3_000 } },
          }),
        );
        return;
      }
      if (turn === 3) {
        // Return malformed JSON so turn 4 is a JSON repair call (allowTools = false)
        res.end(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "not json" } }],
            usage: { prompt_tokens: 10_000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 7_900, cache_write_tokens: 2_000 } },
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: '{"verdict":"approve","summary":"ok","findings":[]}' } }],
          usage: { prompt_tokens: 10_200, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 } },
        }),
      );
    });

    const opusPricing = {
      promptPerToken: 0.000004,
      completionPerToken: 0.00002,
      cachedPromptPerToken: 0.0000002,
      cacheWritePerToken: 0.000005,
    };
    const res = await runApiAgent({
      stage: "mcp_review_plan",
      round: 1,
      apiOrigin: origin,
      apiKey: "sk-tokenhub-live-testkey",
      model: "anthropic/claude-opus-5-6",
      pricing: opusPricing,
      systemPrompt: "Review",
      userPrompt: "Plan body",
      toolset: dummyTools,
      maxTurns: 6,
      expectJson: true,
      validateJson: normalizeReviewVerdict,
    });

    expect(res.parsedJson?.verdict).toBe("approve");
    expect(seenPayloads).toHaveLength(4);

    const markedIndices = (msgs: Array<Record<string, unknown>>) =>
      msgs
        .map((m, i) =>
          Array.isArray(m.content) && m.content.some((p: Record<string, unknown>) => p.cache_control !== undefined) ? i : -1,
        )
        .filter((i) => i >= 0);

    // Turn 1: [sys(0), user(1)] -> marks user(1)
    expect(markedIndices(seenPayloads[0]!.messages)).toEqual([1]);
    // Turn 2: [sys(0), user(1), asst(2), tool(3)] -> marks user(1), tool(3)
    expect(markedIndices(seenPayloads[1]!.messages)).toEqual([1, 3]);
    // Turn 3: [sys(0), user(1), asst(2), tool(3), asst(4), tool(5)] -> marks user(1), tool(3), tool(5) (max 3)
    expect(markedIndices(seenPayloads[2]!.messages)).toEqual([1, 3, 5]);
    // Turn 4 (repair, allowTools=false): tools omitted, zero cache_control markers sent
    expect(seenPayloads[3]!.tools).toBeUndefined();
    expect(markedIndices(seenPayloads[3]!.messages)).toEqual([]);

    expect(res.cost.cachedTokens).toBe(12_800);
    expect(res.cost.cacheWriteTokens).toBe(9_900);
    const expectedUsd =
      estimateCallUsd(opusPricing, 5_000, 100, 0, 4_900) +
      estimateCallUsd(opusPricing, 8_000, 100, 4_900, 3_000) +
      estimateCallUsd(opusPricing, 10_000, 50, 7_900, 2_000) +
      estimateCallUsd(opusPricing, 10_200, 40, 0, 0);
    expect(res.cost.estimatedUsd).toBeCloseTo(expectedUsd, 10);
  });

  it("never sends cache_control for non-Claude models", async () => {
    let rawBody = "";
    const origin = await startMockGateway((_req, body, res) => {
      rawBody = body;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: "done" } }],
          usage: { prompt_tokens: 500, completion_tokens: 10 },
        }),
      );
    });
    await runApiAgent({
      stage: "mcp_review_plan",
      round: 1,
      apiOrigin: origin,
      apiKey: "sk-tokenhub-live-testkey",
      model: "openai/gpt-6.3-astra",
      systemPrompt: "Review",
      userPrompt: "Plan",
      toolset: dummyTools,
      maxTurns: 3,
    });
    expect(rawBody).not.toContain("cache_control");
  });
});
