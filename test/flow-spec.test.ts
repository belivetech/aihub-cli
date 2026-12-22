import { describe, expect, it } from "vitest";
import {
  BUILTIN_PRESETS,
  extractAcceptanceCriteria,
  formatRoleSpec,
  getPreset,
  isSensitiveRepoPath,
  mergeRoMcpFlags,
  normalizeReviewVerdict,
  normalizeVerifyVerdict,
  parseAcceptanceCriteriaSection,
  parseRoMcpFlag,
  parseRoleSpec,
  resolveAutoImplementer,
  scrubFlowOutput,
  supportsReadOnlyCliStage,
  validateReadOnlyMcpAllowlist,
  validateStrictReviewVerdictRaw,
  validateStrictVerifyVerdictRaw,
  withheldPathNotice,
} from "../src/flow/spec.js";
import { scrubSecrets } from "../src/redact.js";

describe("flow spec: role parsing & presets", () => {
  it("parses api, cli, effort, and auto role specs", () => {
    expect(parseRoleSpec("api:anthropic/claude-opus-5-6")).toEqual({
      backend: "api",
      model: "anthropic/claude-opus-5-6",
    });
    expect(parseRoleSpec("codex:openai/gpt-6.2-sol@low")).toEqual({
      backend: "codex",
      model: "openai/gpt-6.2-sol",
      effort: "low",
    });
    expect(parseRoleSpec("claude:anthropic/claude-sonnet-5-6@max")).toEqual({
      backend: "claude",
      model: "anthropic/claude-sonnet-5-6",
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

  it("accepts minimal effort only on api roles", () => {
    expect(parseRoleSpec("api:google/gemini-helium@minimal")).toEqual({
      backend: "api", model: "google/gemini-helium", effort: "minimal",
    });
    expect(() => parseRoleSpec("codex:openai/gpt-6.3-astra@minimal")).toThrow(/effort/i);
    expect(() => parseRoleSpec("claude:anthropic/claude-sonnet-5-6@minimal")).toThrow(/effort/i);
    expect(() => parseRoleSpec("agy:gemini-helium@minimal")).toThrow(/effort/i);
  });

  it("exposes live-verified balanced (medium) and thorough (high) presets using gemini-helium", () => {
    expect(Object.keys(BUILTIN_PRESETS).sort()).toEqual(["balanced", "thorough"]);
    const balanced = getPreset("balanced");
    expect(balanced.planner).toEqual({ backend: "api", model: "anthropic/claude-opus-5-6", effort: "medium" });
    expect(balanced.reviewer).toEqual({ backend: "api", model: "openai/gpt-6.3-astra", effort: "medium" });
    expect(balanced.verifier).toEqual({ backend: "api", model: "google/gemini-helium", effort: "medium" });
    expect(balanced.implementer).toEqual({ backend: "auto" });

    const thorough = getPreset("thorough");
    expect(thorough.planner).toEqual({ backend: "api", model: "anthropic/claude-opus-5-6", effort: "high" });
    expect(thorough.reviewer).toEqual({ backend: "api", model: "openai/gpt-6.3-astra", effort: "high" });
    expect(thorough.verifier).toEqual({ backend: "api", model: "anthropic/claude-fable-5-2", effort: "high" });
    expect(thorough.implementer).toEqual({ backend: "auto", effort: "high" });
    expect(() => getPreset("fast")).toThrow(/unknown preset/i);
  });

  it("resolves auto implementer in priority order and inherits saved config.jsonc harness defaults", () => {
    const resolved = resolveAutoImplementer(
      { backend: "auto", effort: "high" },
      (bin) => (bin === "claude" || bin === "agy" ? `/usr/local/bin/${bin}` : null),
    );
    expect(resolved).toEqual({
      backend: "claude",
      model: "anthropic/claude-opus-5-6",
      effort: "high",
    });

    // Unconfigured balanced auto defaults codex to medium
    const codexResolved = resolveAutoImplementer(
      { backend: "auto" },
      (bin) => (bin === "codex" ? "/opt/homebrew/bin/codex" : null),
    );
    expect(codexResolved).toEqual({
      backend: "codex",
      model: "openai/gpt-6.3-astra",
      effort: "medium",
    });

    // Saved defaults.codex inherited on auto, while auto@high forces effort=high and keeps saved model
    const savedDefaults = { codex: { model: "openai/gpt-6-astra", effort: "xhigh" } };
    expect(
      resolveAutoImplementer(
        { backend: "auto" },
        (bin) => (bin === "codex" ? "/opt/homebrew/bin/codex" : null),
        savedDefaults,
      ),
    ).toEqual({
      backend: "codex",
      model: "openai/gpt-6-astra",
      effort: "xhigh",
    });
    expect(
      resolveAutoImplementer(
        { backend: "auto", effort: "high" },
        (bin) => (bin === "codex" ? "/opt/homebrew/bin/codex" : null),
        savedDefaults,
      ),
    ).toEqual({
      backend: "codex",
      model: "openai/gpt-6-astra",
      effort: "high",
    });

    // claude maps auto@xhigh -> max
    expect(
      resolveAutoImplementer(
        { backend: "auto", effort: "xhigh" },
        (bin) => (bin === "claude" ? "/usr/local/bin/claude" : null),
      ),
    ).toEqual({
      backend: "claude",
      model: "anthropic/claude-opus-5-6",
      effort: "max",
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

  it("enforces strict pre-normalization review verdicts (never flips malformed revise to approve)", () => {
    expect(() => validateStrictReviewVerdictRaw({ verdict: "revise" })).toThrow(/summary/i);
    expect(() =>
      validateStrictReviewVerdictRaw({ verdict: "revise", summary: "Needs work", findings: [] }),
    ).toThrow(/empty "findings"/i);
    expect(() =>
      validateStrictReviewVerdictRaw({
        verdict: "approve",
        summary: "ok",
        findings: [{ id: "F1", severity: "bogus", location: "a.ts", issue: "bad" }],
      }),
    ).toThrow(/severity/i);

    // Valid minor-only revise still normalizes cleanly
    const minorOnly = validateStrictReviewVerdictRaw({
      verdict: "revise",
      summary: "Minor polish only",
      findings: [{ id: "F1", severity: "minor", location: "a.ts", issue: "Nit" }],
    });
    expect(minorOnly.verdict).toBe("approve");
    expect(minorOnly.normalizedFrom).toBe("revise");
  });

  it("extracts AC1..ACn acceptance criteria and enforces complete criterion coverage in strict verify verdicts", () => {
    const plan = [
      "## Scope",
      "Test",
      "## Acceptance Criteria",
      "- AC1: formatTag prefixes 'v-'",
      "- AC2: formatTag rejects empty strings",
      "## Verification Commands",
      "```bash",
      "node --test",
      "```",
    ].join("\n");
    const criteria = extractAcceptanceCriteria(plan);
    expect(criteria).toEqual([
      { id: "AC1", text: "formatTag prefixes 'v-'" },
      { id: "AC2", text: "formatTag rejects empty strings" },
    ]);

    // Missing AC2 throws before normalization
    expect(() =>
      validateStrictVerifyVerdictRaw(
        {
          verdict: "pass",
          summary: "Done",
          criteria: [{ criterion: "AC1: formatTag prefixes 'v-'", status: "pass", evidence: "test passed" }],
          findings: [],
        },
        criteria,
      ),
    ).toThrow(/AC2/);

    // Complete coverage passes strict validation
    const ok = validateStrictVerifyVerdictRaw(
      {
        verdict: "pass",
        summary: "All good",
        criteria: [
          { criterion: "AC1: formatTag prefixes 'v-'", status: "pass", evidence: "ok" },
          { criterion: "AC2: formatTag rejects empty strings", status: "pass", evidence: "ok" },
        ],
        findings: [],
      },
      criteria,
    );
    expect(ok.verdict).toBe("pass");
    expect(ok.criteria).toHaveLength(2);

    // Conflating AC1 and AC2 in one verdict entry is rejected
    expect(() =>
      validateStrictVerifyVerdictRaw(
        {
          verdict: "pass",
          summary: "All good",
          criteria: [{ criterion: "AC1 and AC2 both work", status: "pass", evidence: "ok" }],
          findings: [],
        },
        criteria,
      ),
    ).toThrow(/combines multiple acceptance criteria/i);

    // One vague substring entry cannot satisfy two distinct criteria
    expect(() =>
      validateStrictVerifyVerdictRaw(
        {
          verdict: "pass",
          summary: "All good",
          criteria: [
            {
              criterion: "formatTag prefixes 'v-' and formatTag rejects empty strings",
              status: "pass",
              evidence: "ok",
            },
          ],
          findings: [],
        },
        criteria,
      ),
    ).toThrow(/missing a distinct criterion entry/i);

    // Prose-only entries without exact AC1/AC2 IDs are rejected even when they copy criterion text verbatim
    expect(() =>
      validateStrictVerifyVerdictRaw(
        {
          verdict: "pass",
          summary: "All good",
          criteria: [
            { criterion: "formatTag prefixes 'v-'", status: "pass", evidence: "ok" },
            { criterion: "formatTag rejects empty strings", status: "pass", evidence: "ok" },
          ],
          findings: [],
        },
        criteria,
      ),
    ).toThrow(/AC1.*AC2/);

    // Duplicate overlapping prose entries without IDs cannot bypass AC1/AC2 coverage
    expect(() =>
      validateStrictVerifyVerdictRaw(
        {
          verdict: "pass",
          summary: "All good",
          criteria: [
            { criterion: "Add endpoint returning JSON status", status: "pass", evidence: "ok" },
            { criterion: "endpoint returning JSON status", status: "pass", evidence: "ok" },
          ],
          findings: [],
        },
        [
          { id: "AC1", text: "Add endpoint returning JSON status" },
          { id: "AC2", text: "Add unit tests for endpoint returning JSON status" },
        ],
      ),
    ).toThrow(/AC1.*AC2/);

    // Duplicate AC1 entries are rejected even when total length is 2
    expect(() =>
      validateStrictVerifyVerdictRaw(
        {
          verdict: "pass",
          summary: "All good",
          criteria: [
            { criterion: "AC1: formatTag prefixes 'v-'", status: "pass", evidence: "ok" },
            { criterion: "AC1: formatTag prefixes 'v-' (again)", status: "pass", evidence: "ok" },
          ],
          findings: [],
        },
        criteria,
      ),
    ).toThrow(/duplicates acceptance criterion ID AC1/i);

    // Duplicate AC1 entries are STILL rejected even when AC2 is also present
    expect(() =>
      validateStrictVerifyVerdictRaw(
        {
          verdict: "pass",
          summary: "All good",
          criteria: [
            { criterion: "AC1: formatTag prefixes 'v-'", status: "pass", evidence: "ok" },
            { criterion: "AC1: formatTag prefixes 'v-' duplicate", status: "pass", evidence: "ok" },
            { criterion: "AC2: formatTag rejects empty strings", status: "pass", evidence: "ok" },
          ],
          findings: [],
        },
        criteria,
      ),
    ).toThrow(/duplicates acceptance criterion ID AC1/i);

    // Duplicate AC1 entries are rejected even when expectedCriteria is empty
    expect(() =>
      validateStrictVerifyVerdictRaw(
        {
          verdict: "pass",
          summary: "All good",
          criteria: [
            { criterion: "AC1: first", status: "pass", evidence: "ok" },
            { criterion: "AC1: second", status: "pass", evidence: "ok" },
          ],
          findings: [],
        },
        [],
      ),
    ).toThrow(/duplicates acceptance criterion ID AC1/i);

    // Duplicate IDs passed directly in expectedCriteria are rejected
    expect(() =>
      validateStrictVerifyVerdictRaw(
        {
          verdict: "pass",
          summary: "All good",
          criteria: [
            { criterion: "AC1: first", status: "pass", evidence: "ok" },
            { criterion: "second requirement", status: "pass", evidence: "ok" },
          ],
          findings: [],
        },
        [
          { id: "AC1", text: "first" },
          { id: "AC1", text: "second requirement" },
        ],
      ),
    ).toThrow(/Expected acceptance criteria contain duplicate ID AC1/i);

    // extractAcceptanceCriteria deduplicates colliding ACn IDs in plan.md into globally unique IDs
    const dupPlan = [
      "## Acceptance Criteria",
      "- Unlabeled requirement",
      "- AC1: First explicit AC1",
      "- **AC1:** Second colliding AC1",
    ].join("\n");
    expect(extractAcceptanceCriteria(dupPlan)).toEqual([
      { id: "AC2", text: "Unlabeled requirement" },
      { id: "AC1", text: "First explicit AC1" },
      { id: "AC3", text: "Second colliding AC1" },
    ]);

    // Plain AC1: / **AC2:** / table rows without bullet prefixes are parsed (never yield 0 criteria)
    const plainAcPlan = [
      "## Acceptance Criteria",
      "The implementation must satisfy:",
      "AC1: formatTag prefixes 'v-'",
      "**AC2:** formatTag rejects empty strings",
      "| AC3 | formatTag trims whitespace |",
    ].join("\n");
    const plainCriteria = extractAcceptanceCriteria(plainAcPlan);
    expect(plainCriteria).toEqual([
      { id: "AC1", text: "formatTag prefixes 'v-'" },
      { id: "AC2", text: "formatTag rejects empty strings" },
      { id: "AC3", text: "formatTag trims whitespace" },
    ]);
    expect(() =>
      validateStrictVerifyVerdictRaw(
        {
          verdict: "pass",
          summary: "ok",
          criteria: [{ criterion: "AC1: formatTag prefixes 'v-'", status: "pass", evidence: "ok" }],
          findings: [],
        },
        plainCriteria,
      ),
    ).toThrow(/AC2.*AC3/);

    // Distinguish missing Acceptance Criteria section vs present empty / prose-only section
    expect(parseAcceptanceCriteriaSection("## Scope\nJust scope.\n")).toEqual({
      sectionPresent: false,
      items: [],
    });
    expect(
      parseAcceptanceCriteriaSection("## Scope\nX\n## Acceptance Criteria\n\n## Verification Commands\n"),
    ).toEqual({
      sectionPresent: true,
      items: [],
    });
    expect(
      parseAcceptanceCriteriaSection(
        "## Scope\nX\n## Acceptance Criteria\nThe helper must prefix values and reject blanks cleanly.\n## Verification Commands\n",
      ),
    ).toEqual({
      sectionPresent: true,
      items: [],
    });

    // Empty criteria array cannot produce a passing verdict even if plan has no parsed criteria
    expect(() =>
      validateStrictVerifyVerdictRaw(
        { verdict: "pass", summary: "Looks fine", criteria: [], findings: [] },
        [],
      ),
    ).toThrow(/empty "criteria" array/i);
  });

  it("validates read-only CLI backends and strict --ro-mcp / flow.readOnlyMcp allowlists", () => {
    expect(supportsReadOnlyCliStage("codex")).toBe(true);
    expect(supportsReadOnlyCliStage("claude")).toBe(true);
    expect(supportsReadOnlyCliStage("agy")).toBe(true);
    expect(supportsReadOnlyCliStage("api")).toBe(false);
    expect(supportsReadOnlyCliStage("dsh")).toBe(false);
    expect(supportsReadOnlyCliStage("opencode")).toBe(false);

    expect(parseRoMcpFlag("atlassian:getJiraIssue,searchJiraIssuesUsingJql")).toEqual({
      server: "atlassian",
      tools: ["getJiraIssue", "searchJiraIssuesUsingJql"],
    });
    expect(mergeRoMcpFlags(["fixture:read_ticket", "fixture:read_ticket,list_items"])).toEqual({
      fixture: ["read_ticket", "list_items"],
    });

    expect(() => parseRoMcpFlag("fixture:*")).toThrow(/wildcards/i);
    expect(() => parseRoMcpFlag("fixture:")).toThrow(/invalid --ro-mcp/i);
    expect(() => validateReadOnlyMcpAllowlist({ fixture: [] }, "flow.readOnlyMcp")).toThrow(/non-empty array/i);
    expect(() => validateReadOnlyMcpAllowlist({ "bad server": ["read"] }, "flow.readOnlyMcp")).toThrow(
      /server name/i,
    );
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
