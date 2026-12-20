#!/usr/bin/env bun
/**
 * Collect package.json dependency stats across public GitHub repos and write
 * src/data/package-stats.json, which the /stack page renders at build time.
 *
 * Usage (from the repo root):
 *   bun run scripts/collect-package-stats.ts            # write the JSON file
 *   bun run scripts/collect-package-stats.ts --dry-run  # print a summary only
 *   bun run scripts/collect-package-stats.ts --since 2025-06-01
 *
 * Token resolution: $PACKAGE_STATS_TOKEN first (fine-grained PAT with Public
 * Repositories read-only + Contents read, stored as the PACKAGE_STATS_TOKEN
 * Actions secret — secret names may not start with GITHUB_), then
 * `gh auth token` for local runs.
 */

import {
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

const OWNER = process.env.GITHUB_STATS_OWNER ?? "TakashiAihara";
const ACTIVE_DAYS = Number(process.env.GITHUB_STATS_ACTIVE_DAYS ?? "183");
const OUT = "src/data/package-stats.json";
const CONCURRENCY = 8;
const BLOB_CONCURRENCY = 4;
const LOCKFILES = [
  "bun.lock",
  "bun.lockb",
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
] as const;

type Repo = {
  name: string;
  private: boolean;
  fork: boolean;
  archived: boolean;
  pushed_at: string | null;
  default_branch: string;
};

type PackageJson = {
  path: string;
  deps: string[];
  devDeps: string[];
  scripts: string[];
  hasWorkspaces: boolean;
};

type RepoStats = {
  name: string;
  pushedAt: string;
  packageJsonCount: number;
  lockfiles: string[];
  packages: string[];
  packageManagers: string[];
  flags: string[];
  error?: string;
};

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const sinceIdx = args.indexOf("--since");
const sinceOverride = sinceIdx >= 0 ? args[sinceIdx + 1] : undefined;
const today = new Date().toISOString().slice(0, 10);
if (
  sinceIdx >= 0 &&
  (!sinceOverride ||
    !/^\d{4}-\d{2}-\d{2}$/.test(sinceOverride) ||
    Number.isNaN(Date.parse(`${sinceOverride}T00:00:00Z`)) ||
    sinceOverride > today)
) {
  console.error(
    `invalid --since value: ${sinceOverride ?? "(missing)"} — expected YYYY-MM-DD`,
  );
  process.exit(1);
}
const cutoff =
  sinceOverride ??
  new Date(Date.now() - ACTIVE_DAYS * 864e5).toISOString().slice(0, 10);

async function resolveToken(): Promise<string> {
  if (process.env.PACKAGE_STATS_TOKEN) return process.env.PACKAGE_STATS_TOKEN;
  const proc = Bun.spawnSync({
    cmd: ["gh", "auth", "token"],
    stdout: "pipe",
    stderr: "pipe",
  });
  const token = new TextDecoder().decode(proc.stdout).trim();
  if (proc.exitCode !== 0 || !token) {
    throw new Error(
      "no token: set PACKAGE_STATS_TOKEN or run `gh auth login`",
    );
  }
  return token;
}

function apiHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "profile-site-package-stats",
  };
}

async function api<T>(token: string, path: string): Promise<T> {
  const res = await fetch(`https://api.github.com${path}`, {
    headers: apiHeaders(token),
  });
  if (!res.ok) {
    const body = await res.text();
    const hint = res.status === 403 ? " (rate limit or token scope?)" : "";
    throw new Error(
      `GET ${path} -> ${res.status}${hint}: ${body.slice(0, 200)}`,
    );
  }
  return (await res.json()) as T;
}

async function listPublicRepos(token: string): Promise<Repo[]> {
  const repos: Repo[] = [];
  for (let page = 1; ; page++) {
    const batch = await api<Repo[]>(
      token,
      `/users/${OWNER}/repos?type=owner&per_page=100&page=${page}`,
    );
    repos.push(...batch);
    if (batch.length < 100) break;
  }
  return repos;
}

type Tree = {
  truncated: boolean;
  tree: { path: string; type: string; mode: string; sha: string }[];
};

function isPackageJson(path: string): boolean {
  return path === "package.json" || path.endsWith("/package.json");
}

function rootLockfiles(paths: string[]): string[] {
  const roots = new Set(paths.filter((p) => !p.includes("/")));
  return LOCKFILES.filter((f) => roots.has(f));
}

function packageManagerOf(lockfiles: string[]): string {
  if (lockfiles.includes("bun.lock") || lockfiles.includes("bun.lockb"))
    return "bun";
  if (lockfiles.includes("pnpm-lock.yaml")) return "pnpm";
  if (lockfiles.includes("package-lock.json")) return "npm";
  if (lockfiles.includes("yarn.lock")) return "yarn";
  return "none";
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const recordKeys = (v: unknown): string[] =>
  isRecord(v) ? Object.keys(v) : [];

function parsePackageJson(raw: string, path: string): PackageJson {
  const pkg: unknown = JSON.parse(raw);
  if (!isRecord(pkg)) throw new Error("package.json is not an object");
  const deps = recordKeys(pkg.dependencies);
  const optDeps = recordKeys(pkg.optionalDependencies);
  const devDeps = recordKeys(pkg.devDependencies);
  const scripts = Object.values(isRecord(pkg.scripts) ? pkg.scripts : {})
    .filter((v): v is string => typeof v === "string");
  return {
    path,
    deps: [...new Set([...deps, ...optDeps])].sort(),
    devDeps: devDeps.sort(),
    scripts,
    hasWorkspaces: Boolean(pkg.workspaces),
  };
}

async function blobText(
  token: string,
  repo: string,
  sha: string,
): Promise<string> {
  const blob = await api<{ content: string; encoding: string }>(
    token,
    `/repos/${OWNER}/${repo}/git/blobs/${sha}`,
  );
  return Buffer.from(blob.content, "base64").toString("utf8");
}

/**
 * Resolve the default branch to a commit SHA. Branch names may contain `/`
 * (e.g. release/1.0) or `#`, which break naive URL interpolation, so go
 * through the matching-refs endpoint and match the exact ref.
 */
async function resolveCommitSha(
  token: string,
  repo: Repo,
): Promise<string> {
  const branch = repo.default_branch;
  // git allows % and # in ref names; escape them for the URL path. `/` is
  // left intact because the ref path is hierarchical.
  const enc = branch.replace(/%/g, "%25").replace(/#/g, "%23");
  const refs = await api<{ ref: string; object: { sha: string } }[]>(
    token,
    `/repos/${OWNER}/${repo.name}/git/matching-refs/heads/${enc}`,
  );
  const exact = refs.find((r) => r.ref === `refs/heads/${branch}`);
  if (!exact) throw new Error(`default branch ${branch} not found`);
  return exact.object.sha;
}

async function fetchPackageJson(
  token: string,
  repoName: string,
  sha: string,
  path: string,
): Promise<PackageJson | null> {
  // API errors propagate so the repo is recorded as errored and counted by
  // the fatal check; only a malformed manifest is skipped.
  const raw = await blobText(token, repoName, sha);
  try {
    return parsePackageJson(raw, path);
  } catch (e) {
    console.error(
      `skip ${repoName}:${path}: ${e instanceof Error ? e.message : String(e)}`,
    );
    return null;
  }
}

/**
 * Fallback for repos whose git tree is too large for the recursive trees API:
 * download the tarball and extract only package.json / lockfile paths.
 */
async function tarballPackageJsons(
  token: string,
  repoName: string,
  ref: string,
): Promise<{ pkgJsons: PackageJson[]; lockfiles: string[] }> {
  const res = await fetch(
    `https://api.github.com/repos/${OWNER}/${repoName}/tarball/${ref}`,
    { headers: apiHeaders(token) },
  );
  if (!res.ok) throw new Error(`tarball -> ${res.status}`);
  const dir = mkdtempSync(join(tmpdir(), "pkgstats-"));
  try {
    const tgz = join(dir, "repo.tar.gz");
    await Bun.write(tgz, res);
    // List members first, then extract only the package.json files and root
    // lockfiles by exact name: wildcard patterns that match nothing make GNU
    // tar exit non-zero, and these repos are large enough that a full extract
    // is wasteful.
    const list = Bun.spawnSync({
      cmd: ["tar", "-tzf", tgz],
      stdout: "pipe",
      stderr: "pipe",
    });
    if (list.exitCode !== 0) {
      throw new Error(
        `tar list failed: ${new TextDecoder().decode(list.stderr).slice(0, 200)}`,
      );
    }
    const wanted = new TextDecoder()
      .decode(list.stdout)
      .split("\n")
      .filter((m) => {
        const rel = m.slice(m.indexOf("/") + 1);
        return (
          rel === "package.json" ||
          rel.endsWith("/package.json") ||
          (!rel.includes("/") &&
            (LOCKFILES as readonly string[]).includes(rel))
        );
      });
    if (wanted.length > 0) {
      const listFile = join(dir, "members.txt");
      await Bun.write(listFile, `${wanted.join("\n")}\n`);
      const proc = Bun.spawnSync({
        cmd: [
          "tar",
          "-xzf",
          tgz,
          "-C",
          dir,
          "-T",
          listFile,
          "--verbatim-files-from",
        ],
        stderr: "pipe",
      });
      if (proc.exitCode !== 0) {
        throw new Error(
          `tar extract failed: ${new TextDecoder().decode(proc.stderr).slice(0, 200)}`,
        );
      }
    }
    const topDir = readdirSync(dir).find((e) =>
      statSync(join(dir, e)).isDirectory(),
    );
    const pkgJsons: PackageJson[] = [];
    const lockfiles = new Set<string>();
    if (topDir) {
      const root = join(dir, topDir);
      const walk = (d: string) => {
        for (const entry of readdirSync(d)) {
          const p = join(d, entry);
          // lstat so committed symlinks are skipped instead of followed
          const st = lstatSync(p);
          if (st.isDirectory()) {
            walk(p);
          } else if (st.isFile()) {
            const rel = relative(root, p);
            if (entry === "package.json") {
              try {
                pkgJsons.push(
                  parsePackageJson(readFileSync(p, "utf8"), rel),
                );
              } catch (e) {
                console.error(
                  `skip ${repoName}:${rel}: ${e instanceof Error ? e.message : String(e)}`,
                );
              }
            } else if (
              !rel.includes("/") &&
              (LOCKFILES as readonly string[]).includes(entry)
            ) {
              lockfiles.add(entry);
            }
          }
        }
      };
      walk(root);
    }
    return {
      pkgJsons,
      lockfiles: LOCKFILES.filter((f) => lockfiles.has(f)),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function repoFlags(pkgJsons: PackageJson[]): string[] {
  const flags = new Set<string>();
  const allScripts = pkgJsons.flatMap((p) => p.scripts);
  if (allScripts.some((s) => s.includes("bun test"))) flags.add("bun-test");
  if (
    allScripts.some(
      (s) => s.includes("bun build") || s.includes("--compile"),
    )
  ) {
    flags.add("bun-build");
  }
  if (pkgJsons.some((p) => p.hasWorkspaces)) flags.add("workspaces");
  return [...flags].sort();
}

async function collectRepo(
  token: string,
  repo: Repo & { pushed_at: string },
): Promise<RepoStats> {
  const base: RepoStats = {
    name: repo.name,
    pushedAt: repo.pushed_at,
    packageJsonCount: 0,
    lockfiles: [],
    packages: [],
    packageManagers: [],
    flags: [],
  };
  try {
    const commitSha = await resolveCommitSha(token, repo);
    const tree = await api<Tree>(
      token,
      `/repos/${OWNER}/${repo.name}/git/trees/${commitSha}?recursive=1`,
    );
    const paths = tree.tree.map((t) => t.path);
    base.lockfiles = rootLockfiles(paths);

    let pkgJsons: PackageJson[];
    if (!tree.truncated) {
      const blobs = tree.tree.filter(
        (t) =>
          t.type === "blob" &&
          t.mode !== "120000" &&
          isPackageJson(t.path),
      );
      pkgJsons = (
        await pool(blobs, BLOB_CONCURRENCY, (b) =>
          fetchPackageJson(token, repo.name, b.sha, b.path),
        )
      ).filter((p): p is PackageJson => p !== null);
    } else {
      const fb = await tarballPackageJsons(token, repo.name, commitSha);
      pkgJsons = fb.pkgJsons;
      base.lockfiles = fb.lockfiles;
    }

    const all = new Set<string>();
    for (const p of pkgJsons) {
      for (const d of [...p.deps, ...p.devDeps]) all.add(d);
    }
    base.packageJsonCount = pkgJsons.length;
    base.packages = [...all].sort();
    base.packageManagers = [packageManagerOf(base.lockfiles)];
    base.flags = repoFlags(pkgJsons);
    return base;
  } catch (e) {
    return { ...base, error: e instanceof Error ? e.message : String(e) };
  }
}

async function pool<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) {
        const idx = i++;
        out[idx] = await fn(items[idx]);
      }
    }),
  );
  return out;
}

async function main() {
  const token = await resolveToken();
  const repos = (await listPublicRepos(token)).filter(
    (r): r is Repo & { pushed_at: string } =>
      !r.private &&
      !r.fork &&
      !r.archived &&
      r.pushed_at !== null &&
      r.pushed_at.slice(0, 10) >= cutoff,
  );
  console.error(
    `collecting stats for ${repos.length} public repos pushed since ${cutoff}`,
  );

  const results = await pool(repos, CONCURRENCY, (r) =>
    collectRepo(token, r),
  );

  const withPkg = results.filter((r) => r.packageJsonCount > 0);
  const errored = results.filter((r) => r.error);
  const noPkg = results.filter((r) => !r.error && r.packageJsonCount === 0);

  let prevData: Record<string, unknown> | null = null;
  try {
    prevData = JSON.parse(readFileSync(OUT, "utf8")) as Record<
      string,
      unknown
    >;
  } catch {
    // first run or unreadable file
  }
  const prevReposListed =
    (prevData?.totals as { reposListed?: number } | undefined)
      ?.reposListed ?? 0;
  // A systemic failure (rate limit, auth, bad filter) must not overwrite
  // good data with an empty or partial snapshot; a few isolated repo
  // errors are still recorded in the output.
  const fatal =
    (repos.length === 0 && prevReposListed > 0) ||
    (repos.length > 0 &&
      (withPkg.length === 0 || errored.length * 5 > repos.length));

  const packageRepos = new Map<string, Set<string>>();
  const pmCounts = new Map<string, number>();
  for (const r of withPkg) {
    for (const p of r.packages) {
      const set = packageRepos.get(p) ?? new Set<string>();
      set.add(r.name);
      packageRepos.set(p, set);
    }
    for (const pm of r.packageManagers) {
      pmCounts.set(pm, (pmCounts.get(pm) ?? 0) + 1);
    }
  }

  const packages = [...packageRepos.entries()]
    .map(([name, rs]) => ({
      name,
      repoCount: rs.size,
      repos: [...rs].sort(),
    }))
    .sort((a, b) => b.repoCount - a.repoCount || a.name.localeCompare(b.name));

  const sinceDays = sinceOverride
    ? Math.max(
        1,
        Math.round(
          (Date.now() - Date.parse(`${cutoff}T00:00:00Z`)) / 864e5,
        ),
      )
    : NaN;
  const activeDays = Number.isFinite(sinceDays)
    ? sinceDays
    : ACTIVE_DAYS;

  const data = {
    generatedAt: new Date().toISOString(),
    owner: OWNER,
    window: { activeDays, since: cutoff },
    totals: {
      reposListed: repos.length,
      reposWithPackageJson: withPkg.length,
      reposWithoutPackageJson: noPkg.length,
      reposWithErrors: errored.length,
    },
    packageManagers: Object.fromEntries(
      ["bun", "pnpm", "npm", "yarn", "none"]
        .map((k) => [k, pmCounts.get(k) ?? 0])
        .filter(([, v]) => (v as number) > 0),
    ),
    repos: results
      .map((r) => ({
        name: r.name,
        pushedAt: r.pushedAt,
        packageJsonCount: r.packageJsonCount,
        lockfiles: r.lockfiles,
        packageManagers: r.packageManagers,
        packages: r.packages,
        flags: r.flags,
        error: r.error,
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    packages,
  };

  // Keep generatedAt and window.since stable when the collected data is
  // unchanged, so the weekly job produces no diff (and skips the deploy)
  // on identical stats. `since` is derived from the run date and would
  // otherwise change the file every day.
  if (prevData) {
    const normalize = (o: Record<string, unknown>) => {
      const { generatedAt: _ts, window, ...rest } = o;
      const { since: _since, ...w } = (window ?? {}) as Record<
        string,
        unknown
      >;
      return JSON.stringify({ ...rest, window: w });
    };
    if (normalize(data) === normalize(prevData)) {
      data.generatedAt = prevData.generatedAt as string;
      const prevSince = (prevData.window as { since?: string } | undefined)
        ?.since;
      if (prevSince) data.window.since = prevSince;
    }
  }

  if (dryRun) {
    console.log(JSON.stringify(data, null, 2));
  } else {
    if (fatal) {
      console.error(
        `aborting: ${errored.length}/${repos.length} repos failed, ` +
          `${withPkg.length} have package.json — keeping previous ${OUT}`,
      );
      process.exit(1);
    }
    await Bun.write(OUT, `${JSON.stringify(data, null, 2)}\n`);
    console.error(`wrote ${OUT}`);
  }

  console.error(
    `repos with package.json: ${withPkg.length}/${repos.length} ` +
      `(no package.json: ${noPkg.length}, errors: ${errored.length})`,
  );
  console.error(
    "top:",
    packages
      .slice(0, 10)
      .map((p) => `${p.name}(${p.repoCount})`)
      .join(" "),
  );
  for (const r of errored) console.error(`error: ${r.name}: ${r.error}`);
}

await main();
