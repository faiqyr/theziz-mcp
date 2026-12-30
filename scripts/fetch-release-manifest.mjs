#!/usr/bin/env node
/**
 * fetch-release-manifest.mjs
 *
 * Downloads manifest.json from the most recent GitHub Release that ships one,
 * so generate-manifest.mjs can preserve unchanged components (immutable
 * assetUrl/sha256/size) across releases â€” mirroring theziz-startup's
 * cumulative catalog sync.
 *
 * Usage:
 *   node scripts/fetch-release-manifest.mjs --out=dist/manifest.json [--repo=owner/name]
 *
 * Requires `gh` CLI authenticated (GH_TOKEN env in CI). Exits 0 with
 * "no previous manifest" when no release carries the asset â€” a fresh
 * catalog is a valid state, not an error.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_REPO = "faiqyr/theziz-mcp";

function argValue(argv, name) {
  const eq = argv.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}

function gh(args, { json = false } = {}) {
  const out = execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  return json ? JSON.parse(out) : out;
}

/** Returns the tag of the newest non-draft release containing manifest.json, or null. */
export function findLatestManifestRelease(repo = DEFAULT_REPO) {
  const releases = gh(["release", "list", "--repo", repo, "--limit", "50", "--json", "tagName,isDraft"], { json: true });
  for (const r of releases) {
    if (r.isDraft) continue;
    const view = gh(["release", "view", r.tagName, "--repo", repo, "--json", "assets"], { json: true });
    if ((view.assets ?? []).some((a) => a.name === "manifest.json")) {
      return r.tagName;
    }
  }
  return null;
}

export function fetchPreviousManifest({ outPath, repo = DEFAULT_REPO } = {}) {
  const tag = findLatestManifestRelease(repo);
  if (!tag) {
    console.log("[fetch-manifest] no previous release with manifest.json â€” starting fresh catalog");
    return null;
  }
  mkdirSync(dirname(outPath), { recursive: true });
  gh(["release", "download", tag, "--repo", repo, "--pattern", "manifest.json", "--dir", dirname(outPath), "--clobber"]);
  const downloaded = join(dirname(outPath), "manifest.json");
  // gh downloads into --dir with the asset's own name; move if --out differs.
  if (downloaded !== outPath) {
    writeFileSync(outPath, readFileSync(downloaded));
  }
  console.log(`[fetch-manifest] previous manifest from release ${tag} -> ${outPath}`);
  return tag;
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  try {
    const out = argValue(process.argv, "out") ?? join(ROOT, "dist", "manifest.json");
    const repo = argValue(process.argv, "repo") ?? DEFAULT_REPO;
    fetchPreviousManifest({ outPath: out, repo });
  } catch (err) {
    console.error(err.message ?? err);
    process.exit(1);
  }
}
