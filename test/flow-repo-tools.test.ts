import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createRepoToolset } from "../src/flow/repo-tools.js";

const tmpDirs: string[] = [];
function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function initRepo(dir: string): void {
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "credentials.ts"), "export const CRED = 'code-not-secret';\n");
  fs.writeFileSync(path.join(dir, ".env"), "TOP_SECRET=never_leak_me\n");
  fs.writeFileSync(path.join(dir, "secrets.json"), '{"api":"hidden_json_secret"}\n');
  execFileSync("git", ["add", "-f", "src/credentials.ts", ".env", "secrets.json"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("flow repo-tools: security & read-only behavior", () => {
  it("allows reading source files like src/credentials.ts while withholding .env and secrets.json", () => {
    const repo = mkTmp("tools-repo-");
    initRepo(repo);
    const tools = createRepoToolset(repo);

    const src = tools.execute("read_file", { path: "src/credentials.ts" });
    expect(src).toContain("code-not-secret");

    const envRes = tools.execute("read_file", { path: ".env" });
    expect(envRes).toContain("WITHHELD");
    expect(envRes).not.toContain("never_leak_me");

    const secRes = tools.execute("read_file", { path: "secrets.json" });
    expect(secRes).toContain("WITHHELD");
    expect(secRes).not.toContain("hidden_json_secret");
  });

  it("blocks path traversal and symlink escapes outside repoRoot", () => {
    const outside = mkTmp("tools-outside-");
    const outsideFile = path.join(outside, "escape.txt");
    fs.writeFileSync(outsideFile, "OUTSIDE_SECRET_DATA\n");

    const repo = mkTmp("tools-repo-");
    initRepo(repo);
    fs.symlinkSync(outsideFile, path.join(repo, "link.txt"));

    const tools = createRepoToolset(repo);
    const trav = tools.execute("read_file", { path: "../escape.txt" });
    expect(trav.toLowerCase()).toContain("refus");
    expect(trav).not.toContain("OUTSIDE_SECRET_DATA");

    const sym = tools.execute("read_file", { path: "link.txt" });
    expect(sym.toLowerCase()).toContain("outside");
    expect(sym).not.toContain("OUTSIDE_SECRET_DATA");
  });

  it("rejects flag-like arguments on git_diff and git_log (blocks --output= write attack)", () => {
    const repo = mkTmp("tools-repo-");
    initRepo(repo);
    const evilTarget = path.join(repo, "pwned.txt");
    const tools = createRepoToolset(repo);

    const diffAttackRef = tools.execute("git_diff", { ref: `--output=${evilTarget}` });
    expect(diffAttackRef.toLowerCase()).toContain("refus");
    expect(fs.existsSync(evilTarget)).toBe(false);

    const diffAttackPath = tools.execute("git_diff", { path: `--output=${evilTarget}` });
    expect(diffAttackPath.toLowerCase()).toContain("refus");
    expect(fs.existsSync(evilTarget)).toBe(false);

    const logAttack = tools.execute("git_log", { path: "-p" });
    expect(logAttack.toLowerCase()).toContain("refus");
  });

  it("applies the sensitive-path denylist to git_diff and search_text even for tracked .env", () => {
    const repo = mkTmp("tools-repo-");
    initRepo(repo);
    fs.writeFileSync(path.join(repo, ".env"), "TOP_SECRET=mutated_secret_value\n");
    fs.writeFileSync(path.join(repo, "src", "credentials.ts"), "export const CRED = 'updated_code';\n");

    const tools = createRepoToolset(repo);

    const diffAll = tools.execute("git_diff", {});
    expect(diffAll).toContain("updated_code");
    expect(diffAll).not.toContain("mutated_secret_value");
    expect(diffAll).toContain("WITHHELD");

    const searchEnv = tools.execute("search_text", { query: "TOP_SECRET" });
    expect(searchEnv).toContain("(no matches");
    expect(searchEnv).not.toContain("mutated_secret_value");
    expect(searchEnv).toContain("WITHHELD");

    const searchCode = tools.execute("search_text", { query: "updated_code" });
    expect(searchCode).toContain("src/credentials.ts");
  });

  it("lists files with explicit WITHHELD markers and runs safe --no-patch git_log", () => {
    const repo = mkTmp("tools-repo-");
    initRepo(repo);
    const tools = createRepoToolset(repo);

    const listed = tools.execute("list_files", {});
    expect(listed).toContain("src/credentials.ts");
    expect(listed).toContain(".env [WITHHELD]");

    const log = tools.execute("git_log", { limit: 5 });
    expect(log).toContain("initial");
    expect(log).not.toContain("never_leak_me");
  });

  it("uses git ls-files (skipping gitignored .venv/vendor) and reports truncation on capped search", () => {
    const repo = mkTmp("tools-trunc-");
    initRepo(repo);
    fs.writeFileSync(path.join(repo, ".gitignore"), ".venv/\nvendor/\n");
    fs.mkdirSync(path.join(repo, ".venv"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".venv", "pkg.py"), "NEEDLE_IN_VENV\n");
    fs.mkdirSync(path.join(repo, "pkg"), { recursive: true });
    for (let i = 1; i <= 5; i++) {
      fs.writeFileSync(path.join(repo, "pkg", `f${i}.ts`), `export const f${i} = ${i};\n`);
    }
    fs.writeFileSync(path.join(repo, "pkg", "z_last.ts"), "export const TARGET_TOKEN = 'found';\n");

    // 1. Gitignored .venv must be skipped cleanly
    const fullTools = createRepoToolset(repo);
    const listed = fullTools.execute("list_files", {});
    expect(listed).not.toContain(".venv/pkg.py");
    expect(listed).toContain("pkg/z_last.ts");

    // 2. When search hits maxSearchFiles cap before reaching z_last.ts, it must report TRUNCATED
    const cappedTools = createRepoToolset(repo, [], { maxSearchFiles: 3 });
    const res = cappedTools.execute("search_text", { query: "TARGET_TOKEN" });
    expect(res).toContain("TRUNCATED");
    expect(res).toContain("within the first 3 files");

    const cappedList = cappedTools.execute("list_files", { max_results: 3 });
    expect(cappedList).toContain("TRUNCATED");
  });
});
