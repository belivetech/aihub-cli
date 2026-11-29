import { spawnSync } from "node:child_process";

export const PACKAGE_NAME = "belive-aihub";
export const DEFAULT_REGISTRY_LATEST_URL = `https://registry.npmjs.org/${PACKAGE_NAME}/latest`;

export interface UpdateDeps {
  currentVersion: string;
  checkOnly?: boolean;
  env?: NodeJS.ProcessEnv;
  registryUrl?: string;
  fetchImpl?: typeof fetch;
  installImpl?: (pkgSpec: string, env: NodeJS.ProcessEnv) => number;
  writeOut?: (s: string) => void;
  writeErr?: (s: string) => void;
}

function parseSemver(v: string): [number, number, number] | null {
  const m = v.trim().replace(/^v/, "").match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/**
 * Compare two semver strings (major.minor.patch).
 * Returns -1 if a < b, 0 if equal, 1 if a > b.
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    return a.trim() === b.trim() ? 0 : -1;
  }
  for (let i = 0; i < 3; i++) {
    if (pa[i]! < pb[i]!) return -1;
    if (pa[i]! > pb[i]!) return 1;
  }
  return 0;
}

function defaultInstall(pkgSpec: string, env: NodeJS.ProcessEnv): number {
  const res = spawnSync("npm", ["install", "-g", pkgSpec], {
    stdio: "inherit",
    env,
  });
  if (res.error) {
    return 1;
  }
  return res.status ?? 1;
}

export async function runUpdate(deps: UpdateDeps): Promise<number> {
  const writeOut = deps.writeOut ?? ((s: string) => process.stdout.write(s));
  const writeErr = deps.writeErr ?? ((s: string) => process.stderr.write(s));
  const fetchImpl = deps.fetchImpl ?? fetch;
  const installImpl = deps.installImpl ?? defaultInstall;
  const env = deps.env ?? process.env;
  const registryUrl = deps.registryUrl ?? DEFAULT_REGISTRY_LATEST_URL;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  let latestVersion: string;
  try {
    const res = await fetchImpl(registryUrl, {
      headers: { accept: "application/json" },
      signal: controller.signal,
    });
    if (!res.ok) {
      writeErr(
        `aihub: Failed to check npm registry (HTTP ${res.status}). Upgrade manually with: npm install -g ${PACKAGE_NAME}@latest\n`,
      );
      return 1;
    }
    const body = (await res.json()) as { version?: unknown };
    if (typeof body.version !== "string" || !body.version.trim()) {
      writeErr(
        `aihub: Unexpected npm registry response. Upgrade manually with: npm install -g ${PACKAGE_NAME}@latest\n`,
      );
      return 1;
    }
    latestVersion = body.version.trim();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    writeErr(
      `aihub: Could not reach npm registry (${msg}). Upgrade manually with: npm install -g ${PACKAGE_NAME}@latest\n`,
    );
    return 1;
  } finally {
    clearTimeout(timer);
  }

  if (compareSemver(deps.currentVersion, latestVersion) >= 0) {
    writeOut(`${PACKAGE_NAME} v${deps.currentVersion} is already up to date.\n`);
    return 0;
  }

  if (deps.checkOnly) {
    writeOut(
      `Update available: ${PACKAGE_NAME} v${deps.currentVersion} -> v${latestVersion}\n` +
        `Run 'aihub update' (or 'npm install -g ${PACKAGE_NAME}@latest') to upgrade.\n`,
    );
    return 0;
  }

  writeOut(`Updating ${PACKAGE_NAME} v${deps.currentVersion} -> v${latestVersion}...\n`);
  const code = installImpl(`${PACKAGE_NAME}@latest`, env);
  if (code !== 0) {
    writeErr(
      `aihub: Upgrade failed (exit ${code}). Retry manually with:\n` +
        `  npm install -g ${PACKAGE_NAME}@latest\n` +
        `(or prefix with 'sudo' if your global npm prefix requires root permissions).\n`,
    );
    return code;
  }

  writeOut(`Updated ${PACKAGE_NAME} to v${latestVersion}.\n`);
  return 0;
}
