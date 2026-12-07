import { describe, expect, it } from "vitest";
import {
  BUILTIN_PRESETS,
  formatRoleSpec,
  getPreset,
  isSensitiveRepoPath,
  normalizeReviewVerdict,
  normalizeVerifyVerdict,
  parseRoleSpec,
  resolveAutoImplementer,
  scrubFlowOutput,
  withheldPathNotice,
} from "../src/flow/spec.js";
import { scrubSecrets } from "../src/redact.js";

describe("flow spec: role parsing & presets", () => {
  it("parses api, cli, effort, and auto role specs", () => {
    expect(parseRoleSpec("api:anthropic/claude-opus-5-5")).toEqual({
      backend: "api",
      model: "anthropic/claude-opus-5-5",
    });
    expect(parseRoleSpec("codex:openai/gpt-6.2-sol@low")).toEqual({
      backend: "codex",
      model: "openai/gpt-6.2-sol",
      effort: "low",
    });
    expect(parseRoleSpec("claude:anthropic/claude-sonnet-5-5@max")).toEqual({
      backend: "claude",
      model: "anthropic/claude-sonnet-5-5",
      effort: "max",
    });
    expect(parseRoleSpec("auto")).toEqual({ backend: "auto" });
    expect(parseRoleSpec("auto@high")).toEqual({ backend: "auto", effort: "high" });
    expect(formatRoleSpec({ backend: "api", model: "openai/gpt-6.2-sol", effort: "medium" })).toBe(
      "api:openai/gpt-6.2-sol@medium",
    );
  });

  it("rejects malformed role specs, unknown backends, and unsupported efforts", () => {
    expect(() => parseRoleSpec("")).toThrow(/invalid role spec/i);
    expect(() => parseRoleSpec("unknown:openai/gpt-6.2-sol")).toThrow(/unknown backend/i);
    expect(() => parseRoleSpec("api:")).toThrow(/missing model/i);
    expect(() => parseRoleSpec("codex:openai/gpt-6.2-sol@max")).toThrow(/effort/i);
    expect(() => parseRoleSpec("opencode:deepseek/deepseek-v4-pro@low")).toThrow(/effort/i);
    expect(() => parseRoleSpec("api:model with spaces")).toThrow(/whitespace/i);
  });

  it("exposes live-verified balanced and thorough presets without gemini-4-carbon or hydrogen", () => {
    expect(Object.keys(BUILTIN_PRESETS).sort()).toEqual(["balanced", "thorough"]);
    const balanced = getPreset("balanced");
    expect(balanced.planner.model).toBe("anthropic/claude-opus-5-5");
    expect(balanced.reviewer.model).toBe("openai/gpt-6.2-sol");
    expect(balanced.verifier.model).toBe("google/gemini-4-argon");
    expect(balanced.implementer.backend).toBe("auto");

    const thorough = getPreset("thorough");
    expect(thorough.planner.model).toBe("anthropic/claude-opus-5-5");
    expect(thorough.reviewer.model).toBe("openai/gpt-6-astra");
    expect(thorough.verifier.model).toBe("anthropic/claude-fable-5-2");
    expect(() => getPreset("fast")).toThrow(/unknown preset/i);
  });

  it("resolves auto implementer in priority order codex -> claude -> opencode -> dsh -> agy", () => {
    const resolved = resolveAutoImplementer(
      { backend: "auto", effort: "high" },
      (bin) => (bin === "claude" || bin === "agy" ? `/usr/local/bin/${bin}` : null),
    );
    expect(resolved).toEqual({
      backend: "claude",
      model: "anthropic/claude-opus-5-5",
      effort: "high",
    });

    const codexResolved = resolveAutoImplementer(
      { backend: "auto" },
      (bin) => (bin === "codex" ? "/opt/homebrew/bin/codex" : null),
    );
    expect(codexResolved).toEqual({
      backend: "codex",
      model: "openai/gpt-6.2-sol",
      effort: "low",
    });

    expect(() => resolveAutoImplementer({ backend: "auto" }, () => null)).toThrow(
      /no supported coding cli/i,
    );
  });
});

describe("flow spec: verdict normalization", () => {
  it("auto-approves a revise verdict when only minor or followup findings exist", () => {
    const v = normalizeReviewVerdict({
      verdict: "revise",
      summary: "Small style nits only",
      findings: [
        { id: "F1", severity: "minor", location: "plan.md", issue: "Rename helper" },
        { id: "F2", severity: "followup", location: "src/a.ts", issue: "Consider refactor later" },
      ],
    });
    expect(v.verdict).toBe("approve");
    expect(v.normalizedFrom).toBe("revise");
    expect(v.findings).toHaveLength(2);
  });

  it("keeps revise when a blocker or major finding is present", () => {
    const v = normalizeReviewVerdict({
      verdict: "revise",
      summary: "Missing error handling",
      findings: [{ id: "F1", severity: "major", location: "src/a.ts:12", issue: "Unhandled 429" }],
    });
    expect(v.verdict).toBe("revise");
    expect(v.normalizedFrom).toBeUndefined();
  });

  it("forces verify verdict to fail if any criterion failed or any blocker/major finding exists", () => {
    const v = normalizeVerifyVerdict({
      verdict: "pass",
      summary: "Looks ok",
      criteria: [{ criterion: "typecheck passes", status: "fail", evidence: "exit code 1" }],
      findings: [],
    });
    expect(v.verdict).toBe("fail");
  });
});

describe("flow spec: sensitive path denylist & flow-only redaction", () => {
  it("allows real source files like src/credentials.ts while blocking data/secret files", () => {
    expect(isSensitiveRepoPath("src/credentials.ts")).toBe(false);
    expect(isSensitiveRepoPath("test/credentials.test.ts")).toBe(false);
    expect(isSensitiveRepoPath("src/secret-manager.js")).toBe(false);
    expect(isSensitiveRepoPath("docs/secrets-guide.md")).toBe(false);

    expect(isSensitiveRepoPath(".env")).toBe(true);
    expect(isSensitiveRepoPath("apps/api/.env.production")).toBe(true);
    expect(isSensitiveRepoPath("certs/server.pem")).toBe(true);
    expect(isSensitiveRepoPath("keys/deploy.key")).toBe(true);
    expect(isSensitiveRepoPath(".git/config")).toBe(true);
    expect(isSensitiveRepoPath("config/credentials.json")).toBe(true);
    expect(isSensitiveRepoPath("deploy/secrets.yaml")).toBe(true);
    expect(isSensitiveRepoPath("ops/db-secret")).toBe(true);
    expect(isSensitiveRepoPath(".ssh/id_ed25519")).toBe(true);
    expect(withheldPathNotice(".env")).toContain("WITHHELD");
  });

  it("widens flow-only redaction without altering src/redact.ts scrubSecrets", () => {
    const awsKey = "AKIAIOSFODNN7EXAMPLE";
    const ghToken = "ghp_1234567890abcdef1234567890abcdef1234";
    const bearer = "Authorization: Bearer super_secret_token_value_12345";
    const pem = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw\n-----END PRIVATE KEY-----";
    const sample = `${awsKey}\n${ghToken}\n${bearer}\n${pem}\nsk-tokenhub-live-abc123`;

    // Original scrubSecrets must remain scoped strictly to TokenHub keys (+ explicit extraSecrets)
    expect(scrubSecrets(sample)).toContain(awsKey);
    expect(scrubSecrets(sample)).not.toContain("sk-tokenhub-live-abc123");

    const scrubbed = scrubFlowOutput(sample);
    expect(scrubbed).not.toContain(awsKey);
    expect(scrubbed).not.toContain(ghToken);
    expect(scrubbed).not.toContain("super_secret_token_value_12345");
    expect(scrubbed).not.toContain("MIIEvQIBADAN");
    expect(scrubbed).not.toContain("sk-tokenhub-live-abc123");
  });
});
