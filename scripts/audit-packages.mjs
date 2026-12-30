#!/usr/bin/env node
/**
 * audit-packages.mjs
 *
 * Static audit of every OTA ZIP referenced by dist/manifest.json. Does NOT
 * execute plugin code except for the MCP stdio `tools/list` parity probe
 * (spawned per package, JSON-RPC only).
 *
 * Checks, per component:
 *   1. ZIP entry path safety (no "..", absolute paths, drive letters,
 *      backslashes, NUL bytes, symlink unix modes).
 *   2. Forbidden files/secrets (.env*, *.pem, *.key, id_rsa*, .keys/,
 *      node_modules/, mcp.cjs inside OTA ZIPs, private-key material).
 *   3. Size/count caps matching theziz-startup upload limits:
 *      ZIP <= 25 MB, uncompressed <= 100 MB, <= 500 files; warns > 5 MB.
 *   4. component.json present + schema-valid + `entry` file exists in ZIP.
 *   5. Runtime tool parity: MCP stdio tools/list == component.json
 *      expectedTools/tools names == manifest entry names.
 *   6. SHA-256 + byte size parity with manifest.json.
 *
 * Usage: node scripts/audit-packages.mjs [--components-dir=DIR] [--manifest=FILE]
 * Exit code 1 on any failure; warnings do not fail the run.
 */
import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import JSZip from "jszip";
import { validateComponentJson, validateReleaseManifest } from "../schemas/validate.mjs";
import { zipFileName } from "./package-components.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/* Limits mirrored from theziz-startup frontend/src/lib/admin/zip.ts:46-51. */
export const LIMITS = {
  maxZipBytes: 25 * 1024 * 1024,
  maxUnzippedBytes: 100 * 1024 * 1024,
  maxZipFiles: 500,
  warnZipBytes: 5 * 1024 * 1024,
};

const SYMLINK_MODE_MASK = 0o170000;
const SYMLINK_MODE = 0o120000;

const FORBIDDEN_NAME_RES = [
  /(^|\/)\.env(\.|$)/i,
  /(^|\/)\.keys\//i,
  /(^|\/)node_modules\//i,
  /\.(pem|key|p12|pfx|keystore)$/i,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)/i,
  /(^|\/)mcp\.cjs$/i, // MCP stdio bundle must never ship inside the OTA ZIP
  /(^|\/)package-lock\.json$/i,
];

const SECRET_CONTENT_RES = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bghp_[A-Za-z0-9]{20,}\b/,
  /\bgho_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bsk-[A-Za-z0-9]{20,}\b/,
];

function argValue(argv, name) {
  const arg = argv.find((a) => a.startsWith(`--${name}=`));
  return arg ? arg.slice(name.length + 3) : undefined;
}

/** Returns a list of safety violations for one ZIP entry name. */
export function checkEntryName(name) {
  const errors = [];
  if (name.includes("\0")) errors.push(`NUL byte in entry name: ${JSON.stringify(name)}`);
  const norm = name.replace(/\\/g, "/");
  if (norm !== name) errors.push(`backslash in entry name: ${name}`);
  if (norm.startsWith("/") || /^[a-zA-Z]:/.test(norm) || norm.startsWith("//")) {
    errors.push(`absolute/drive path in entry: ${name}`);
  }
  const parts = norm.split("/").filter((p) => p.length > 0);
  if (parts.some((p) => p === "..")) errors.push(`path traversal in entry: ${name}`);
  for (const re of FORBIDDEN_NAME_RES) {
    if (re.test(norm)) errors.push(`forbidden file in package: ${name}`);
  }
  return errors;
}

/** Scan entry bytes for private-key / token material. */
export function checkEntryContent(name, buf) {
  const errors = [];
  const isTextual = /\.(json|md|txt|yml|yaml|ts|js|cjs|mjs|xml|rels)$/i.test(name) ||
    /(^|\/)(component\.json|skill\.md|manifest\.json|readme\.md|license)$/i.test(name);
  if (!isTextual || buf.length > 2 * 1024 * 1024) return errors;
  const text = buf.toString("utf8");
  for (const re of SECRET_CONTENT_RES) {
    if (re.test(text)) errors.push(`possible secret material in ${name} (${re.source})`);
  }
  return errors;
}

/** Minimal MCP stdio client: initialize + tools/list only. */
function mcpListTools(scriptPath, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], { stdio: ["pipe", "pipe", "pipe"] });
    let buf = "";
    let stderr = "";
    const pending = new Map();
    let nextId = 1;
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      reject(new Error(`tools/list timeout for ${scriptPath}`));
    }, timeoutMs);

    const send = (method, params = {}) =>
      new Promise((res, rej) => {
        const id = nextId++;
        pending.set(id, { res, rej });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    child.stdout.on("data", (d) => {
      buf += d.toString("utf8");
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id !== undefined && pending.has(msg.id)) {
          const { res, rej } = pending.get(msg.id);
          pending.delete(msg.id);
          msg.error ? rej(new Error(msg.error.message ?? "JSON-RPC error")) : res(msg.result);
        }
      }
    });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("exit", (code) => {
      if (pending.size > 0) {
        clearTimeout(timer);
        reject(new Error(`mcp server exited early (code ${code}): ${stderr.slice(-400)}`));
      }
    });

    (async () => {
      try {
        await send("initialize", {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "audit-packages", version: "0.0.0" },
        });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
        const list = await send("tools/list", {});
        child.stdin.end();
        clearTimeout(timer);
        resolve((list.tools ?? []).map((t) => t.name).sort());
      } catch (err) {
        clearTimeout(timer);
        try { child.kill("SIGKILL"); } catch {}
        reject(err);
      }
    })();
  });
}

/** Audit one ZIP file. Returns { errors, warnings, info }. */
export async function auditZipFile(zipPath, { componentJson, manifestEntry } = {}) {
  const errors = [];
  const warnings = [];
  const info = { files: 0, uncompressedBytes: 0 };

  const zipBytes = readFileSync(zipPath);
  info.zipBytes = zipBytes.length;
  const sha256 = createHash("sha256").update(zipBytes).digest("hex");
  info.sha256 = sha256;

  if (zipBytes.length > LIMITS.maxZipBytes) {
    errors.push(`ZIP too large: ${zipBytes.length} > ${LIMITS.maxZipBytes} bytes`);
  } else if (zipBytes.length > LIMITS.warnZipBytes) {
    warnings.push(`ZIP is large: ${(zipBytes.length / 1024 / 1024).toFixed(2)} MB (> 5 MB)`);
  }

  const zip = await JSZip.loadAsync(zipBytes);
  const files = Object.values(zip.files).filter((f) => !f.dir);
  info.files = files.length;
  if (files.length === 0) errors.push("ZIP archive is empty");
  if (files.length > LIMITS.maxZipFiles) {
    errors.push(`too many files: ${files.length} > ${LIMITS.maxZipFiles}`);
  }

  let pkgComponent = null;
  let entryNames = new Set();
  for (const f of files) {
    entryNames.add(f.name);
    for (const e of checkEntryName(f.name)) errors.push(e);
    const mode = f.unixPermissions;
    if (typeof mode === "number" && (mode & SYMLINK_MODE_MASK) === SYMLINK_MODE) {
      errors.push(`symlink entry not allowed: ${f.name}`);
    }
    const data = await f.async("nodebuffer");
    info.uncompressedBytes += data.length;
    if (data.length > 128 * 1024 * 1024) errors.push(`single file too large: ${f.name}`);
    for (const e of checkEntryContent(f.name, data)) errors.push(e);
    if (/^component\.json$/i.test(f.name.split("/").pop()) && !pkgComponent) {
      try { pkgComponent = JSON.parse(data.toString("utf8")); }
      catch (err) { errors.push(`component.json is not valid JSON: ${err.message}`); }
    }
  }
  if (info.uncompressedBytes > LIMITS.maxUnzippedBytes) {
    errors.push(`uncompressed size ${info.uncompressedBytes} > ${LIMITS.maxUnzippedBytes}`);
  }

  if (!pkgComponent) {
    errors.push("component.json missing from ZIP");
  } else {
    const check = validateComponentJson(pkgComponent);
    if (!check.ok) errors.push(`component.json invalid: ${check.errors.join("; ")}`);
    if (componentJson) {
      for (const k of ["id", "version", "apiVersion", "platform", "architecture", "entry"]) {
        if (pkgComponent[k] !== componentJson[k]) {
          errors.push(`shipped component.json ${k}=${JSON.stringify(pkgComponent[k])} != source ${JSON.stringify(componentJson[k])}`);
        }
      }
    }
    const entryFile = typeof pkgComponent.entry === "string" ? pkgComponent.entry : null;
    if (entryFile && !entryNames.has(entryFile)) {
      errors.push(`component.json entry "${entryFile}" not found inside ZIP`);
    }
  }

  if (manifestEntry) {
    if (manifestEntry.sha256 !== sha256) {
      errors.push(`sha256 mismatch: manifest=${manifestEntry.sha256} actual=${sha256}`);
    }
    if (manifestEntry.size !== zipBytes.length && manifestEntry.sizeBytes !== zipBytes.length) {
      errors.push(`size mismatch: manifest size=${manifestEntry.size} sizeBytes=${manifestEntry.sizeBytes} actual=${zipBytes.length}`);
    }
    if (pkgComponent && manifestEntry.version && pkgComponent.version !== manifestEntry.version) {
      errors.push(`version mismatch: manifest=${manifestEntry.version} zip=${pkgComponent.version}`);
    }
  }

  return { errors, warnings, info, componentJson: pkgComponent };
}

function findPackageDir(componentId) {
  const packagesDir = join(ROOT, "internal_plugins");
  for (const d of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const cjPath = join(packagesDir, d.name, "component.json");
    if (!existsSync(cjPath)) continue;
    const cj = JSON.parse(readFileSync(cjPath, "utf8"));
    if (cj.id === componentId) return { dir: d.name, componentJson: cj, pkgDir: join(packagesDir, d.name) };
  }
  return null;
}

function toolNamesFromDefs(tools) {
  if (!Array.isArray(tools)) return [];
  return tools
    .map((t) => String(t?.function?.name ?? t?.name ?? ""))
    .filter(Boolean)
    .sort();
}

/** Full audit over dist/components + dist/manifest.json. */
export async function auditPackages({ componentsDir, manifestPath } = {}) {
  const cDir = componentsDir ?? join(ROOT, "dist", "components");
  const mPath = manifestPath ?? join(ROOT, "dist", "manifest.json");
  const report = { errors: [], warnings: [], components: [] };

  if (!existsSync(mPath)) {
    report.errors.push(`manifest not found: ${mPath} â€” run npm run manifest first`);
    return report;
  }
  const manifest = JSON.parse(readFileSync(mPath, "utf8"));
  const mCheck = validateReleaseManifest(manifest);
  if (!mCheck.ok) report.errors.push(`manifest.json invalid: ${mCheck.errors.join("; ")}`);

  const zipFiles = existsSync(cDir)
    ? readdirSync(cDir).filter((f) => f.endsWith(".zip"))
    : [];
  const manifestZips = new Set((manifest.components ?? []).map((c) => c.zipFile));

  for (const c of manifest.components ?? []) {
    const zipPath = join(cDir, c.zipFile);
    const comp = report.components.find((x) => x.id === c.id) ?? { id: c.id, version: c.version };
    if (!existsSync(zipPath)) {
      report.errors.push(`${c.id}: missing ZIP ${c.zipFile} in ${cDir}`);
      report.components.push(comp);
      continue;
    }
    const pkg = findPackageDir(c.id);
    const sourceComponentJson = pkg?.componentJson ?? null;

    const res = await auditZipFile(zipPath, { componentJson: sourceComponentJson, manifestEntry: c });
    report.errors.push(...res.errors.map((e) => `${c.id}: ${e}`));
    report.warnings.push(...res.warnings.map((w) => `${c.id}: ${w}`));
    comp.zipBytes = res.info.zipBytes;
    comp.uncompressedBytes = res.info.uncompressedBytes;
    comp.files = res.info.files;
    comp.sha256 = res.info.sha256;

    // Tool parity: runtime tools/list vs component.json vs manifest entry.
    const expectedNames = [
      ...(sourceComponentJson?.expectedTools ?? []),
      ...toolNamesFromDefs(sourceComponentJson?.tools),
      ...(c.expectedTools ?? []),
      ...toolNamesFromDefs(c.tools),
    ];
    const expectedSorted = [...new Set(expectedNames)].sort();
    const mcpPath = pkg ? join(pkg.pkgDir, "dist", "mcp.cjs") : null;
    if (mcpPath && existsSync(mcpPath)) {
      try {
        const runtimeNames = await mcpListTools(mcpPath);
        comp.runtimeTools = runtimeNames;
        if (JSON.stringify(runtimeNames) !== JSON.stringify(expectedSorted)) {
          report.errors.push(
            `${c.id}: tool parity mismatch â€” runtime=[${runtimeNames}] expected=[${expectedSorted}]`
          );
        }
      } catch (err) {
        report.errors.push(`${c.id}: MCP stdio tools/list failed: ${err.message}`);
      }
    } else {
      report.warnings.push(`${c.id}: no dist/mcp.cjs â€” runtime parity skipped`);
    }
    report.components.push(comp);
  }

  // ZIPs on disk not referenced by the manifest.
  for (const z of zipFiles) {
    if (!manifestZips.has(z)) report.warnings.push(`unreferenced ZIP in dist/components: ${z}`);
  }

  return report;
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  auditPackages()
    .then((report) => {
      for (const w of report.warnings) console.warn(`[audit] WARN ${w}`);
      for (const c of report.components) {
        console.log(
          `[audit] ${c.id}@${c.version}: ${c.files ?? "?"} files, ` +
            `${((c.zipBytes ?? 0) / 1024).toFixed(1)} KiB zip, ` +
            `${((c.uncompressedBytes ?? 0) / 1024).toFixed(1)} KiB uncompressed`
        );
      }
      if (report.errors.length > 0) {
        for (const e of report.errors) console.error(`[audit] FAIL ${e}`);
        process.exit(1);
      }
      console.log(`[audit] OK â€” ${report.components.length} component(s) audited`);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
