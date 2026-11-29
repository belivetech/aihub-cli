import { describe, expect, it } from "vitest";
import { compareSemver, runUpdate } from "../src/commands/update.js";
import { runCli } from "../src/cli.js";

function fakeFetch(status: number, body: unknown): typeof fetch {
  return (async () =>
    ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    }) as Response) as typeof fetch;
}

describe("compareSemver", () => {
  it("orders major, minor, and patch numerically", () => {
    expect(compareSemver("0.5.0", "0.5.1")).toBe(-1);
    expect(compareSemver("0.5.1", "0.5.1")).toBe(0);
    expect(compareSemver("0.5.2", "0.5.1")).toBe(1);
    expect(compareSemver("0.10.0", "0.9.9")).toBe(1);
    expect(compareSemver("1.0.0", "0.99.99")).toBe(1);
  });
});

describe("aihub update", () => {
  it("reports up to date without invoking npm install", async () => {
    const out: string[] = [];
    const err: string[] = [];
    let installed = false;
    const code = await runUpdate({
      currentVersion: "0.5.1",
      fetchImpl: fakeFetch(200, { version: "0.5.1" }),
      installImpl: () => {
        installed = true;
        return 0;
      },
      writeOut: (s) => out.push(s),
      writeErr: (s) => err.push(s),
    });
    expect(code).toBe(0);
    expect(installed).toBe(false);
    expect(out.join("")).toContain("already up to date");
    expect(err.join("")).toBe("");
  });

  it("supports --check without installing when a newer version is available", async () => {
    const out: string[] = [];
    let installed = false;
    const code = await runUpdate({
      currentVersion: "0.5.0",
      checkOnly: true,
      fetchImpl: fakeFetch(200, { version: "0.5.1" }),
      installImpl: () => {
        installed = true;
        return 0;
      },
      writeOut: (s) => out.push(s),
    });
    expect(code).toBe(0);
    expect(installed).toBe(false);
    expect(out.join("")).toContain("v0.5.0 -> v0.5.1");
    expect(out.join("")).toContain("aihub update");
  });

  it("runs npm install -g belive-aihub@latest when a newer version exists", async () => {
    const out: string[] = [];
    let installedSpec = "";
    const code = await runUpdate({
      currentVersion: "0.5.0",
      fetchImpl: fakeFetch(200, { version: "0.5.1" }),
      installImpl: (spec) => {
        installedSpec = spec;
        return 0;
      },
      writeOut: (s) => out.push(s),
    });
    expect(code).toBe(0);
    expect(installedSpec).toBe("belive-aihub@latest");
    expect(out.join("")).toContain("Updating belive-aihub v0.5.0 -> v0.5.1");
    expect(out.join("")).toContain("Updated belive-aihub to v0.5.1");
  });

  it("prints manual fallback instructions when npm install fails", async () => {
    const err: string[] = [];
    const code = await runUpdate({
      currentVersion: "0.5.0",
      fetchImpl: fakeFetch(200, { version: "0.5.1" }),
      installImpl: () => 243,
      writeOut: () => {},
      writeErr: (s) => err.push(s),
    });
    expect(code).toBe(243);
    expect(err.join("")).toContain("npm install -g belive-aihub@latest");
    expect(err.join("")).toContain("sudo");
  });

  it("handles registry HTTP errors cleanly", async () => {
    const err: string[] = [];
    const code = await runUpdate({
      currentVersion: "0.5.0",
      fetchImpl: fakeFetch(503, {}),
      writeOut: () => {},
      writeErr: (s) => err.push(s),
    });
    expect(code).toBe(1);
    expect(err.join("")).toContain("HTTP 503");
    expect(err.join("")).toContain("npm install -g belive-aihub@latest");
  });

  it("lists aihub update in --help and rejects unknown flags", async () => {
    const helpOut: string[] = [];
    expect(await runCli(["--help"], { writeStdout: (s) => helpOut.push(s) })).toBe(0);
    expect(helpOut.join("")).toContain("aihub update");

    const errOut: string[] = [];
    expect(await runCli(["update", "--bogus"], { writeStderr: (s) => errOut.push(s) })).toBe(1);
    expect(errOut.join("")).toContain('Unknown flag "--bogus"');
  });
});
