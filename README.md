# `aihub` — BeLive AI Hub CLI

Unified zero-proxy launcher and setup CLI for running **Claude Code** (`claude`), **Codex CLI** (`codex`), **DeepSeek Harness** (`dsh`), **OpenCode** (`opencode`), and **Google Antigravity CLI** (`agy`, experimental) directly against BeLive AI Hub on **macOS and Linux**.

Documentation: <https://aihub.belive.sg/docs/cli>

## Requirements

- macOS or Linux
- Node.js `>= 22.0.0` (DeepSeek Harness `dsh` itself requires Node.js `>= 24.9.0`)
- One or more supported coding-agent CLIs installed on `PATH`:
  - `claude` (recommended `>= 2.1.290`)
  - `codex` (`>= 0.144.0`)
  - `dsh` (`npm install -g @deepseek-ai/dsh`)
  - `opencode` (`npm install -g opencode-ai`)
  - `agy` (`>= 1.5.0` required for `aihub agy`, experimental)

## Install & update

```bash
npm install -g belive-aihub
```

This installs both `aihub` and its alias `belive-aihub`. To check for or install updates later:

```bash
aihub update          # or: belive-aihub update
aihub update --check  # check npm without installing
```

## Quickstart

1. Create a dedicated workspace inference key (`sk-tokenhub-…`) with a spend cap at <https://aihub.belive.sg/dashboard/keys> and save it locally (`0600` `~/.aihub/credentials.json`):

   ```bash
   aihub setup --open
   ```

   Or pass the key via environment variable (recommended in CI/scripts; uses `BELIVE_TOKENHUB_API_KEY` so it never collides with Tencent TokenHub's `TOKENHUB_API_KEY`):

   ```bash
   export BELIVE_TOKENHUB_API_KEY="sk-tokenhub-…"
   ```

2. Verify local configuration, installed CLIs, public gateway routes, and model retirement notices:

   ```bash
   aihub doctor
   # Optional live authenticated check across Messages, Responses, and Gemini v1beta (< USD 0.01):
   aihub doctor --smoke
   ```

3. Launch any agent against BeLive AI Hub (plain `claude`, `codex`, `dsh`, `opencode`, and `agy` keep your normal vendor logins):

   ```bash
   aihub claude
   aihub codex
   aihub dsh
   aihub opencode
   aihub agy
   ```

## Commands

```text
aihub setup    [--open] [--clear]
aihub doctor   [--base-url <origin>] [--smoke]
aihub models   [<search>] [--family <author>] [--tools] [--active] [--base-url <origin>] [--json]
aihub config   [show | init [--force] | set <key> <val> | unset <key>]
aihub flow     ["<task>" | models | resume [--last|<id>] | presets] [--preset balanced|thorough] [--planner/--reviewer/--implementer/--verifier <spec>] [--ro-mcp <srv:tools>] [--verify-cmd "<cmd>"] [--pick] [--auto] [--run-verify] [--max-usd <n>]
aihub claude   [--base-url <origin>] [--model <id>] [--effort low|medium|high|max] [<claude args...>]
aihub codex    [--base-url <origin>] [--model <id>] [--effort low|medium|high|xhigh] [<codex args...>]
aihub dsh      [--base-url <origin>] [--model <id>] [--effort <level>] [<dsh args...>]
aihub opencode [--base-url <origin>] [--model <id>] [<opencode args...>]
aihub agy      [--base-url <origin>] [--model <id>] [--effort low|medium|high|xhigh] [<agy args...>]   (experimental, requires agy >= 1.5)
```

You can also set `AIHUB_BASE_URL` in the environment to override the gateway origin (overridden by `--base-url`).

## Multi-model workflow (`aihub flow`)

Run a deterministic **Plan → Plan Review ↔ Revise → Implement → Independent Verify** pipeline mixing Claude, GPT/Codex, Gemini, DeepSeek, Qwen, and GLM through your single BeLive AI Hub key:

```bash
aihub flow presets                                   # inspect built-in presets and effort levels
aihub flow models                                    # interactive picker for saved defaults
aihub flow "Add rate limiting to POST /v1/export"
aihub flow "Refactor auth middleware" --preset thorough --max-usd 5
aihub flow "Fix pagination" --pick                   # pick models for this run (optional save)
aihub flow "Test preflight" --dry-run                # check resolved models, tools, CLIs ($0 spend)
aihub flow resume --last
```

### Built-in presets (`--preset balanced` | `--preset thorough`)

| Preset | Planner (`api:`) | Reviewer (`api:`) | Implementer (`auto` via `aihub` adapter) | Verifier (`api:`) |
| --- | --- | --- | --- | --- |
| `balanced` *(default)* | `anthropic/claude-opus-5-6@medium` | `openai/gpt-6.3-astra@medium` | `auto` (`medium` default; inherits `config.jsonc`) | `google/gemini-helium@medium` |
| `thorough` | `anthropic/claude-opus-5-6@high` | `openai/gpt-6.3-astra@high` | `auto@high` (`high` forced) | `anthropic/claude-fable-5-2@high` |

- **How `auto` works:** `auto` scans `PATH` in priority order (`codex` → `claude` → `opencode` → `dsh` → `agy`), picks the first installed CLI, and launches it **through `aihub`'s own adapter** (for example `aihub codex` with isolated `CODEX_HOME=~/.aihub/codex/prod`, or `aihub claude` / `aihub agy`) routed to BeLive AI Hub using your AI Hub key — never your personal vendor login. On `balanced` (`auto`), it inherits your saved `defaults.<cli>.model` and `defaults.<cli>.effort` from `~/.aihub/config.jsonc` (falling back to `medium` on `codex`/`claude`/`agy`). On `thorough` (`auto@high`), `high` effort is forced while still inheriting any saved model for that CLI.

### Changing models for `planner`, `reviewer`, `implementer`, and `verifier`

You can change any role in three ways (precedence per role: **CLI flag > saved `flow.<role>` > `--preset` / saved `flow.preset` > built-in `balanced`**, printed in preflight as `(flag)`, `(config)`, or `(preset)`):

1. **Interactive picker** (browse live tool-capable models with per-1M pricing, substring filter, and optional save):
   ```bash
   aihub flow models                 # update saved defaults in ~/.aihub/config.jsonc
   aihub flow "<task>" --pick        # pick for this run (asks whether to save)
   ```
2. **Saved defaults in `~/.aihub/config.jsonc`:**
   ```bash
   aihub config set flow.preset thorough
   aihub config set flow.planner api:anthropic/claude-opus-5-6@high
   aihub config set flow.reviewer api:deepseek/deepseek-v4-pro-0813
   aihub config set flow.implementer codex:openai/gpt-6.3-astra@high
   aihub config set flow.verifier api:google/gemini-helium@medium
   aihub config show                 # inspect active defaults
   aihub config unset flow.verifier  # revert one role back to preset
   ```
3. **One-off CLI flags per run:**
   ```bash
   aihub flow "Add CSV export" \
     --planner api:anthropic/claude-opus-5-6@medium \
     --reviewer api:deepseek/deepseek-v4-pro-0813 \
     --implementer claude:anthropic/claude-sonnet-5-6@high \
     --verifier api:qwen/qwen3.8-max
   ```

- **Role spec syntax & mixed CLI/API roles (`v0.7.0`):** `planner`, `reviewer`, and `verifier` each accept either `api:<author/slug>[@<effort>]` (built-in read-only AI Hub Chat Completions loop) or a read-only CLI backend (`codex:<model>[@<effort>]`, `claude:<model>[@<effort>]`, `agy:<model>[@<effort>]`) so a stage can use repository `.agents/skills/` and allowlisted read-only MCP servers (such as Jira) while keeping other stages on `api:` models. `dsh`, `opencode`, and `auto` are implementer-only. `implementer` uses `auto`, `auto@<effort>`, or `<cli>:<model>[@<effort>]` (`claude` accepts `low|medium|high|max`; `api:` also accepts `minimal`, for models that support it such as `google/gemini-helium`; `opencode` does not take `@<effort>`).
- **Read-only CLI isolation & default-off MCP (`--ro-mcp` / `flow.readOnlyMcp`):** Read-only CLI stages disable MCP by default. To expose specific read-only MCP tools (for example `--ro-mcp atlassian:getJiraIssue,searchJiraIssuesUsingJql` or `"flow": { "readOnlyMcp": { "atlassian": ["getJiraIssue"] } }` in `~/.aihub/config.jsonc`; CLI `--ro-mcp` overrides config for that run):
  - **`codex`:** runs in an ephemeral private `0700` `CODEX_HOME` (`0600` `config.toml`) with `sandbox_mode = "read-only"`, `trust_level = "untrusted"` for the repo (ignoring `.codex/config.toml` and `.codex/hooks.json`), `hooks`/`plugins`/`apps`/`skill_mcp_dependency_install` disabled, and complete trusted `[mcp_servers.<name>]` blocks copied verbatim from `~/.aihub/codex/prod/config.toml` (with `enabled_tools` set inside the `0600` file; zero credentials in process arguments).
  - **`claude`:** runs `-p --permission-mode dontAsk --permission-prompts none --setting-sources "" --tools "Read,Glob,Grep" --disallowedTools "Edit,Write,NotebookEdit,Bash,Agent" --strict-mcp-config`, copying only allowlisted user servers from `~/.claude.json` (or `$CLAUDE_CONFIG_DIR/.claude.json`; never repo `.mcp.json`) into a `0600` temp file and explicitly allowlisting only `mcp__<server>__<tool>` in `--allowedTools`.
  - **`agy`:** runs `--sandbox --input-format stream-json --output-format stream-json` in an ephemeral `0700` `HOME` (isolating user `settings.json`, global hooks, global plugins, and non-allowlisted user MCP servers) with `toolPermission: "request-review"` and explicit `deny` rules for `write_file(*)`, `command(*)`, and web tools (plus `mcp(*)` when default-off). Before launch, `aihub flow` fails closed if any workspace `.agents/`, `.agent/`, `_agents/`, `_agent/`, or `.gemini/config.json` `personal_customization_dir` contains active `mcp_config.json`, `hooks.json`, `plugins/`, or `plugins.json` startup sources.
- **Post-exit semantic workspace detector:** Before launching any read-only CLI stage, `aihub flow` persists a worktree-safe semantic fingerprint (`HEAD`, `git --git-path config`, `git ls-files --stage`, tracked/untracked/ignored file hashes without `mtimeMs`) into `state.json`. If a read-only stage mutates the repo (or crashes before verification), the run pauses with `readonly_stage_mutated_repo` (exit `2`) until semantic equality is restored (restoring exact file bytes unlocks `resume` cleanly). Large excluded ignored build/package directories (`node_modules`, `.venv`, `venv`, `target`, `.next`, `dist`, `build`, or ignored dirs past the 2,000-file walk cap) rely on the harness sandbox rather than the post-exit detector.
- **Verification commands safety & `--verify-cmd`:**
  - Passing repeatable `--verify-cmd "<cmd>"` sets the authoritative verification command list for **both** `api:` and CLI planners: those commands run (including in `--auto`, without needing `--run-verify`), and planner-written `## Verification Commands` are skipped as `SKIPPED (overridden by --verify-cmd)`.
  - Without `--verify-cmd`: `api:` planners prompt interactively (or execute with `--auto --run-verify`); **CLI planners** display a warning banner and disable `[a]ll` interactively, and **refuse `--auto --run-verify` at preflight** so untrusted external text (Jira, PRs, docs) can never become unattended shell commands.
  - Executed commands run in a detached process group with `CI=true`, a 10-minute timeout (`--verify-timeout-s`, process-group kill on timeout), and a 16 KB output cap; any non-zero exit or timeout forces verification to `fail`. `BELIVE_TOKENHUB_API_KEY` and `TOKENHUB_API_KEY` are stripped from verification command environments, while other ambient shell credentials (such as AWS or GitHub env vars) remain inherited.
- **Strict verdicts, `unverified` pause, timeouts & `--max-usd`:** Verifier verdicts must cover every `AC1..ACn` item in `## Acceptance Criteria`; if any required criterion remains `unverified`, the run pauses with `verify_criteria_unverified` (exit `2`) rather than reporting `PASS`. Default timeouts: `--readonly-timeout-s 600` (shared across read-only CLI call + 1 repair attempt), `--impl-timeout-s 1200`, `--verify-timeout-s 600` (all persisted in `state.json` across `resume`). `--max-usd` caps estimated spend across `api:` stages only; CLI-backed stages bill directly through your AI Hub key (see Console Activity).
- **Headless implementer permissions:** `codex` runs `exec -s workspace-write`; `claude` runs `-p --permission-mode acceptEdits` (edits files only; does not run shell commands — verification covers test runs); `agy` runs `-p --mode accept-edits`. Use `--interactive-impl` (or `[i]` at the plan checkpoint) to steer the Implementer interactively in your terminal (required for `dsh` and `opencode`).
- **Secret boundary & artifacts:** Run state and diffs are stored in `~/.aihub/runs/<repo-hash>/<run-id>/` (`0600`) and automatically pruned after 14 days (keeping up to 20 runs per repo). Sensitive data files (`.env*`, `*.pem`, `*.key`, data `*credentials*`/`*secret*`, `.git/config`) are withheld with explicit `[WITHHELD]` markers while source files like `src/credentials.ts` remain readable. Pattern redaction in flow outputs is best-effort defense in depth alongside the filename denylist — not a full DLP guarantee.
- **Dirty working trees:** Passing `--allow-dirty` permits starting with uncommitted tracked edits; pre-existing edits on already-modified files will appear in `git diff` during verification.

## Second-model MCP server (`aihub mcp`)

Stay inside your native coding CLI (`aihub codex`, `aihub claude`, or `aihub agy`) with all of your existing skills and MCP servers (Jira, Slack, GitHub), and call a second model through BeLive AI Hub for independent plan review and diff verification:

```bash
aihub mcp [--cwd /path/to/worktree | --root /path/to/workspace] [--base-ref origin/main] [--max-usd 3.00] [--max-turns 12] [--timeout-s 300] [--max-concurrent 1]
```

### Exposed tools (strictly read-only)

| Tool | Billable? | Purpose |
| --- | --- | --- |
| `aihub_diff_snapshot` | No (local only) | Computes canonical `diff_sha256` over committed-since-base + staged + unstaged + contained untracked files so test runs can be tied to the exact reviewed code. |
| `aihub_review_plan` | Yes (AI Hub API) | Reviews `plan_md` against the pinned worktree using an explicit AI Hub model (`<model>[@effort]`, or saved `mcp.reviewer`) and read-only repo tools; supports optional `prior_plan_md` and `prior_findings` for focused round 2+ delta reviews, deterministically line-anchors every returned finding (`anchored: true \| false \| "uncheckable"`), and returns `{ verdict, summary, findings, anchoring, model, usage, turns, elapsed_ms }`. |
| `aihub_verify_diff` | Yes (AI Hub API) | Verifies the filtered comparison diff and fresh `command_results` against `plan_md`'s `## Acceptance Criteria` and `## Verification Commands` using an explicit AI Hub model (`<model>[@effort]`, or saved `mcp.verifier`); deterministically line-anchors returned findings (`anchoring`) and returns `pass`, `fail`, or `unverified` with `unverified_reasons` and `forced_fail_reasons`. |

Optional MCP defaults can be saved in `~/.aihub/config.jsonc` (`aihub config set mcp.reviewer openai/gpt-6.3-astra@medium` and `aihub config set mcp.verifier google/gemini-helium@medium`); per-call `model` always overrides.

### Manual registration (pilot)

Register `aihub mcp` manually in your native CLI's MCP config without storing any API key in config or argv (it inherits `BELIVE_TOKENHUB_API_KEY` or `~/.aihub/credentials.json` via `resolveApiKey`, and enforces the env-only guard on custom `--base-url`). All three tools declare standard MCP `annotations` (`readOnlyHint: true`, `destructiveHint: false`).

- **Codex (`aihub codex`):** Add a `[mcp_servers.belive_aihub]` block to `~/.aihub/codex/prod/config.toml` (`aihub codex` preserves user `[mcp_servers.*]` tables across launches; inline `-c` overrides are ephemeral and dropped on `codex resume`). Include `env_vars` so Codex's stdio launcher forwards `BELIVE_TOKENHUB_API_KEY` / `AIHUB_HOME`, and set `tool_timeout_sec = 330` (30 s buffer over `aihub mcp`'s 300 s deadline):

```toml
[mcp_servers.belive_aihub]
command = "aihub"
args = ["mcp"]
env_vars = ["BELIVE_TOKENHUB_API_KEY", "AIHUB_HOME"]
tool_timeout_sec = 330
```

  - *Worktree & base-ref note:* Omit `--cwd` when launching `aihub codex` from inside the target worktree (`cd <repo>/.wt-<task> && aihub codex`) so `aihub mcp` pins that worktree automatically. If you launch from a parent multi-repo workspace and let Codex create nested worktrees dynamically, pass `args = ["mcp", "--root", "/path/to/workspace"]` so callers can pass per-call `cwd` and `base_ref` strictly confined inside that workspace root (symlinks and `..` escapes are rejected fail-closed).
  - *Persistent permissions & multi-batch cost hygiene:* TUI permission toggles apply only to the current Codex session; to persist defaults across `aihub codex` launches, set `approval_policy` and `sandbox_mode` at the top of `~/.aihub/codex/prod/config.toml`. For multi-batch work, start a fresh session or run `/compact` between batches so cached input prefix reads stay small.
  - Because `aihub codex` isolates `CODEX_HOME` from `~/.codex`, register external MCP servers you want inside Codex sessions (such as Jira/Atlassian or Slack) using `CODEX_HOME=~/.aihub/codex/prod codex mcp add ...`, or copy existing `[mcp_servers.<name>]` blocks from `~/.codex/config.toml` into `~/.aihub/codex/prod/config.toml`. HTTP/OAuth connectors work out of the box once registered; any stdio connector that reads shell tokens (such as `SLACK_BOT_TOKEN`) must list those variable names in `env_vars = [...]` because Codex's stdio launcher strips non-allowlisted environment variables.

- **Claude Code (`aihub claude`):** Add to `.mcp.json` or `~/.claude.json` (export `MCP_TOOL_TIMEOUT=330000` so long Astra/Gemini reviews do not time out):

```json
{
  "mcpServers": {
    "belive_aihub": {
      "command": "aihub",
      "args": ["mcp"]
    }
  }
}
```

- **Antigravity (`aihub agy` / IDE):** Add the same `mcpServers.belive_aihub` entry to `~/.gemini/antigravity/mcp_config.json` (or `~/.gemini/config/mcp_config.json`). For the Antigravity IDE desktop app (which may not inherit `~/.zshrc`), run `aihub setup` once so `aihub mcp` reads `~/.aihub/credentials.json` without storing keys in JSON.

### Security boundaries & data disclosure

- **Pinned worktree or confined `--root`:** By default, `--cwd` and `--base-ref` (`git merge-base <base-ref> HEAD`, or `HEAD` if omitted) are resolved once at startup and tool schemas forbid `cwd` and `base_ref` arguments. When `--root <dir>` is explicitly enabled, per-call `cwd` and `base_ref` are permitted only for directories and Git repositories whose resolved real paths stay strictly inside `<dir>` (rejecting `..` traversal, symlink escapes, and enclosing Git roots above `<dir>`).
- **Strictly read-only & fail-closed diff filtering:** Exposes only read-only repo tools (zero shell execution, zero file writes). Both the initial comparison diff and follow-up `git_diff` tool results use NUL-delimited Git path metadata (`git diff -z --name-status`) to enforce the sensitive-file denylist on plain, renamed, and Git-quoted paths, withholding any unresolvable section fail-closed. Untracked symlinks hash only their path and `readlink` target without following.
- **Whole-request limits & cancellation:** One deadline (`--timeout-s`, default `300s`) and `AbortSignal` covers snapshot hashing, async Git subprocesses, and HTTP inference; MCP `notifications/cancelled` aborts immediately. `--max-usd` (default `$3.00`) is an **estimated** pre-turn spend cap (models without catalogue pricing report `pricing_known: false` and estimate `$0`); JSON repair counts against `--max-turns` (default `12`).
- **Data disclosure:** Selected repository files, Jira/plan excerpts, and verification command outputs read by or passed to `aihub mcp` are sent to BeLive AI Hub for inference after secret redaction (`scrubFlowOutput`) and sensitive-file denylist filtering.

### Prompting your native CLI to use the reviewer and verifier

Once `belive_aihub` is registered, launch the harness from inside the target worktree (`cd <repo>/.wt-<task> && aihub codex`, `aihub claude`, or `aihub agy`) and paste a prompt like the one below. The plan must contain `## Acceptance Criteria` and `## Verification Commands`: the verifier reads its required checks from the plan. Use a different model family for the reviewer than for the verifier (see `aihub models`), or save defaults with `aihub config set mcp.reviewer <model>@<effort>` and `aihub config set mcp.verifier <model>@<effort>` and omit `model` in the prompt.

```text
Task: <ticket or one-line goal>. Work only in this worktree.

1. PLAN: Write a Markdown plan with ## Scope, ## Acceptance Criteria (- AC1: ..., - AC2: ...)
   and ## Verification Commands (one command per line).
2. REVIEW: Call belive_aihub aihub_review_plan with task and plan_md
   (model: <reviewer-model>@medium, or omit to use mcp.reviewer).
   Fix every blocker and major finding and call it again with round 2, 3 ... until verdict is "approve".
   STOP and show me the approved plan. Do not implement before I approve.
3. IMPLEMENT the approved plan only.
4. VERIFY:
   a. Call aihub_diff_snapshot. Save diff_sha256 as before_diff_sha256.
   b. Run every command under ## Verification Commands. Record exit code and output for each.
   c. Call aihub_diff_snapshot again. Save diff_sha256 as after_diff_sha256.
   d. Call belive_aihub aihub_verify_diff with plan_md and command_results
      (cmd, exit_code, output, before_diff_sha256, after_diff_sha256 per command;
      model: <verifier-model>@medium, or omit to use mcp.verifier).
   - fail: fix the defect, rerun the checks, verify again.
   - unverified: read unverified_reasons; rerun missing or stale checks (take a new snapshot if code changed).
   - pass: continue to the pull request. Do not report the work as done before pass.
Rules: never skip a check, never edit code between the two snapshots and the verify call,
never send empty command_results, never print credentials.
```

**Launching from a multi-repo workspace root.** If you start the harness from a parent workspace that holds several product repos (for example `cd ~/work/workspace && aihub codex`), register the server with `--root` so each call can target the nested worktree, and say so in the prompt:

```toml
[mcp_servers.belive_aihub]
command = "aihub"
args = ["mcp", "--root", "/path/to/workspace"]
env_vars = ["BELIVE_TOKENHUB_API_KEY", "AIHUB_HOME"]
tool_timeout_sec = 330
```

Add this line to the prompt: `Pass cwd: "<repo>/.wt-<task>" and base_ref: "origin/develop" (or origin/main) on every belive_aihub call.` `cwd` may be relative to `--root` or absolute inside it; paths outside `--root`, `..` escapes and symlink escapes are rejected. Without `cwd`, calls snapshot the workspace root itself, which is the wrong repository.

**Short prompt with a ticket key.** Save the loop above once in your harness's instructions (an `AGENTS.md`, `CLAUDE.md` or skill file in the workspace) together with how to read tickets (for example a Jira MCP server) and how to pick the worktree. The per-task prompt can then be only the ticket and the two models:

```text
TOK-123. Reviewer: <reviewer-model>@medium. Verifier: <verifier-model>@medium.
```

The saved instructions should tell the agent to read the ticket, create or reuse the worktree, pass `cwd`/`base_ref` on every `belive_aihub` call when started from a workspace root, and stop for approval after the reviewed plan.

Tips:

- **Name the tools.** Write `belive_aihub aihub_review_plan` in the prompt. If the harness does not list them as native tools, the server is not registered; fix the registration rather than wrapping `aihub mcp` in a script.
- **Tiny fix:** drop step 2. Steps 3 and 4 still give you an independent verification.
- **Superseded command:** pass `required_checks_override` (a non-empty list) to `aihub_verify_diff` instead of silently dropping the command.
- **Not a pass:** `unverified` means evidence is missing, stale, or there is no patch to review. Rerun the checks; do not proceed.
- **Cost:** `--max-usd` is an estimated cap (default `3.00`). A heavy review can need a higher `max_usd` on that call. Each result's `usage` reports tokens (`prompt_tokens`, `cached_tokens`, `cache_write_tokens`, `completion_tokens`), `estimated_usd` (cached reads and cache writes priced at the catalogue rates; Claude models automatically send sliding ephemeral `cache_control` breakpoints across multi-turn tool loops) and `generation_ids` for exact charges on the Activity page. Native harness token counters do not include these calls.
- **Whole loop run for you:** use `aihub flow` for plan, review, implement, verify with approval pauses.

## Isolation and security boundaries

| Launcher | Isolation mechanism | Shares existing harness state? | Notes |
| --- | --- | --- | --- |
| `aihub claude` | Child `env` + non-secret `--settings <json>` override | **Yes** — shares `~/.claude` | Tiered role defaults (`opus-5-6`, `sonnet-5-6`, `haiku-5-5`, `fable-5-2`), or pass `--model <id>` to pin all roles to one model. Sets `CLAUDE_CODE_ATTRIBUTION_HEADER=0` and `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1`. Refuses on managed/project auth overrides or user secret helpers. MDM/server-delivered Claude policy is not locally inspectable. |
| `aihub codex` | Static per-env `CODEX_HOME=~/.aihub/codex/<env>` + `-m` / `-c` launch flags | **No** — does not read `~/.codex` | Concurrent-safe across sessions with different `--model` / `--effort` flags. Pass ad-hoc Codex config via `-c key=value`. |
| `aihub dsh` | Static per-env `DSH_HOME=~/.aihub/dsh/<env>` (`cordis.patch.yml`) + per-launch `0600` `--patch` override for `--model`/`--effort` | **No** — does not read `~/.deepseek-harness` | Defaults to `dsh tui` (pass `headless`, `web`, or `--profile <name>` to pick another profile). Unsets `DEEPSEEK_API_KEY` so `dsh-web-search-deepseek` never leaks keys to `api.deepseek.com`. |
| `aihub opencode` | Runtime `OPENCODE_CONFIG_CONTENT` JSON override referencing `{env:BELIVE_TOKENHUB_API_KEY}` | **Yes** — preserves `~/.config/opencode` and project `opencode.json` without editing them | Routes `tokenhub/<author/slug>` through `@ai-sdk/openai-compatible` over `/api/v1/chat/completions`; never writes raw keys to disk or config JSON. |
| `aihub agy` *(experimental)* | Session `--settings '{"modelProvider":"gemini","customModelsConfig":{}}'` on real `HOME` (requires `agy >= 1.5`, merged with any caller `--settings`) | **Yes** — shares `~/.gemini/antigravity-cli` (settings, key bindings, history) | Experimental; requires `agy >= 1.5.0`. Session `--settings` is never persisted; file-sourced `--settings` uses a private per-launch `0600` file removed at child exit. AI Hub serves Gemini Helium, Gemini 4 Argon, Hydrogen, Neon, 3.8/3.7/3.5 Flash, and 3.1 Pro (check `aihub models gemini` for the live list). |

- **Child environment boundary:** Wrapped harnesses inherit the resolved key in their process environment (`ANTHROPIC_AUTH_TOKEN`, `BELIVE_TOKENHUB_API_KEY`, `GEMINI_API_KEY`), so shell commands or local MCP servers run by the agent can read it. Always use a dedicated workspace key with a spend cap.
- **Custom `--base-url` / `AIHUB_BASE_URL`:** Stored keys in `~/.aihub/credentials.json` are never sent to a custom gateway origin; export `BELIVE_TOKENHUB_API_KEY` when targeting a non-default origin.
- **Billing source of truth:** Console Activity (<https://aihub.belive.sg/dashboard/activity>) is the source of truth for billed cost across all CLIs.

## Development

```bash
npm ci
npm run typecheck
npm test
npm run build
```
