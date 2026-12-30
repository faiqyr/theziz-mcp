import { test, before } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import JSZip from "jszip";
import { buildComponents } from "../scripts/build-components.mjs";
import { packageComponents } from "../scripts/package-components.mjs";
import { packMcp, npmCliPath, listMcpPackages } from "../scripts/pack-mcp.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);

const PACKAGES = [
  {
    dir: "office-word",
    componentId: "office.word",
    factory: "createWordComponent",
    callTool: { name: "word_com_status", arguments: {} },
  },
  {
    dir: "office-excel",
    componentId: "office.excel",
    factory: "createExcelComponent",
    callTool: { name: "create_xlsx", arguments: { sheets: [{ name: "S", rows: [["h"], [1]] }] } },
  },
  {
    dir: "office-powerpoint",
    componentId: "office.powerpoint",
    factory: "createPowerPointComponent",
    callTool: { name: "create_pptx", arguments: { slides: [{ layout: "title", title: "T" }] } },
  },
];

function componentJson(pkgDir) {
  return JSON.parse(
    readFileSync(join(ROOT, "internal_plugins", pkgDir, "component.json"), "utf8")
  );
}

/**
 * Minimal MCP stdio client: sends JSON-RPC over the child's stdin and
 * resolves responses by id. Every stdout line MUST be valid JSON-RPC â€”
 * anything else is recorded as a protocol violation.
 */
function startMcp(scriptPath) {
  const child = spawn(process.execPath, [scriptPath], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const state = {
    child,
    waiters: [],
    stdoutLines: [],
    nonJsonLines: [],
    stderr: "",
    exited: null,
    exitCode: null,
  };
  let buf = "";
  child.stdout.on("data", (d) => {
    buf += d.toString("utf8");
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      state.stdoutLines.push(line);
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        state.nonJsonLines.push(line);
        continue;
      }
      if (msg.id !== undefined) {
        const i = state.waiters.findIndex((w) => w.id === msg.id);
        if (i >= 0) {
          const [w] = state.waiters.splice(i, 1);
          clearTimeout(w.timer);
          w.resolve(msg);
        }
      }
    }
  });
  child.stderr.on("data", (d) => {
    state.stderr += d.toString("utf8");
  });
  child.on("exit", (code) => {
    state.exited = true;
    state.exitCode = code;
  });

  let nextId = 1;
  state.request = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(
        () => reject(new Error(`timeout waiting for response to ${method}`)),
        20000
      );
      state.waiters.push({ id, resolve, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  state.notify = (method) => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n");
  };
  state.waitExit = (ms = 10000) =>
    new Promise((resolve) => {
      if (state.exited) return resolve(state.exitCode);
      const t = setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {}
        resolve(null);
      }, ms);
      child.on("exit", () => {
        clearTimeout(t);
        resolve(state.exitCode);
      });
    });
  state.close = async () => {
    try {
      child.stdin.end();
    } catch {}
    return state.waitExit();
  };
  return state;
}

async function handshake(mcp, { doCall = true } = {}) {
  const init = await mcp.request("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "theziz-mcp-test", version: "0.0.0" },
  });
  assert.equal(init.jsonrpc, "2.0");
  assert.ok(init.result?.serverInfo?.name, "initialize must return serverInfo");
  assert.ok(init.result?.capabilities?.tools !== undefined);

  mcp.notify("notifications/initialized");

  const list = await mcp.request("tools/list", {});
  assert.ok(Array.isArray(list.result?.tools), "tools/list must return tools array");
  return { init, list };
}

before(async () => {
  await buildComponents();
  await packageComponents();
  await packMcp();
});

for (const pkg of PACKAGES) {
  test(`mcp stdio: ${pkg.dir} initialize + tools/list + tools/call`, async () => {
    const manifest = componentJson(pkg.dir);
    const mcp = startMcp(join(ROOT, "internal_plugins", pkg.dir, "dist", "mcp.cjs"));
    try {
      const { init, list } = await handshake(mcp);
      assert.equal(init.result.serverInfo.name, manifest.id);
      assert.equal(init.result.serverInfo.version, manifest.version);

      const names = list.result.tools.map((t) => t.name).sort();
      assert.deepEqual(names, [...manifest.expectedTools].sort());
      for (const t of list.result.tools) {
        assert.equal(typeof t.description, "string");
        assert.equal(typeof t.inputSchema, "object");
      }

      const call = await mcp.request("tools/call", {
        name: pkg.callTool.name,
        arguments: pkg.callTool.arguments,
      });
      assert.ok(Array.isArray(call.result?.content), "tools/call must return content");
      assert.equal(call.result.content[0].type, "text");
      assert.ok(!call.result.isError, `tool call failed: ${call.result.content[0].text}`);
      const parsed = JSON.parse(call.result.content[0].text);
      assert.ok(parsed && typeof parsed === "object");

      // stdout must be pure JSON-RPC â€” zero stray text.
      assert.equal(mcp.nonJsonLines.length, 0, `non-JSON stdout: ${mcp.nonJsonLines}`);

      const code = await mcp.close();
      assert.equal(code, 0, `expected clean exit 0, got ${code}; stderr: ${mcp.stderr}`);
    } finally {
      if (mcp.exited !== true) {
        try {
          mcp.child.kill("SIGKILL");
        } catch {}
      }
    }
  });

  test(`mcp standalone tgz: ${pkg.dir} installs and handshakes outside repo`, async () => {
    const manifest = componentJson(pkg.dir);
    const pkgJson = JSON.parse(
      readFileSync(join(ROOT, "internal_plugins", pkg.dir, "package.json"), "utf8")
    );
    const tgzName = `${pkgJson.name}-${pkgJson.version}.tgz`;
    const tgzPath = join(ROOT, "dist", "npm", tgzName);
    assert.ok(existsSync(tgzPath), `missing ${tgzPath} â€” run npm run pack:mcp`);

    const tmp = mkdtempSync(join(tmpdir(), `theziz-${pkg.dir}-iso-`));
    try {
      const cli = npmCliPath();
      const npmArgs = cli.endsWith(".js")
        ? [cli, "install", tgzPath, "--prefix", tmp, "--no-audit", "--no-fund", "--ignore-scripts", "--loglevel=error"]
        : ["install", tgzPath, "--prefix", tmp, "--no-audit", "--no-fund", "--ignore-scripts", "--loglevel=error"];
      execFileSync(cli.endsWith(".js") ? process.execPath : cli, npmArgs, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "inherit"],
        timeout: 120000,
      });

      const installedEntry = join(
        tmp,
        "node_modules",
        pkgJson.name,
        "dist",
        "mcp.cjs"
      );
      assert.ok(existsSync(installedEntry), `installed entry missing: ${installedEntry}`);
      // Prove zero runtime deps: the installed package must not need node_modules
      // resolution beyond itself â€” mcp.cjs is fully bundled.
      const installedPkg = join(tmp, "node_modules", pkgJson.name, "package.json");
      const installedJson = JSON.parse(readFileSync(installedPkg, "utf8"));
      assert.ok(!installedJson.dependencies || Object.keys(installedJson.dependencies).length === 0,
        "tarball must have zero runtime dependencies");

      const mcp = startMcp(installedEntry);
      try {
        const { init, list } = await handshake(mcp, { doCall: false });
        assert.equal(init.result.serverInfo.name, manifest.id);
        const names = list.result.tools.map((t) => t.name).sort();
        assert.deepEqual(names, [...manifest.expectedTools].sort());
        assert.equal(mcp.nonJsonLines.length, 0);
        await mcp.close();
      } finally {
        if (mcp.exited !== true) {
          try {
            mcp.child.kill("SIGKILL");
          } catch {}
        }
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
}

test("ota zip layout stays backward compatible", async () => {
  const outDir = join(ROOT, "dist", "components");
  for (const pkg of PACKAGES) {
    const manifest = componentJson(pkg.dir);
    const zipName = `${manifest.id}-${manifest.version}-${manifest.platform}-${manifest.architecture}.zip`;
    const zipPath = join(outDir, zipName);
    assert.ok(existsSync(zipPath), `missing ${zipPath}`);

    const zip = await JSZip.loadAsync(readFileSync(zipPath));
    const names = Object.keys(zip.files);
    assert.ok(names.includes("component.json"), `${zipName}: missing component.json`);
    assert.ok(names.includes(manifest.entry), `${zipName}: missing ${manifest.entry}`);
    assert.ok(names.some((n) => n.startsWith("LICENSES/")), `${zipName}: missing LICENSES/`);
    for (const n of names) {
      assert.ok(!n.includes("..") && !n.includes("\\") && !n.startsWith("/"),
        `${zipName}: unsafe entry ${n}`);
    }
    // mcp.cjs must NOT leak into the OTA zip â€” it is terminal-only.
    assert.ok(!names.includes("mcp.cjs"), `${zipName}: mcp.cjs must not ship in OTA zip`);

    const shipped = JSON.parse(await zip.files["component.json"].async("string"));
    assert.equal(shipped.id, manifest.id);
    assert.equal(shipped.version, manifest.version);
    assert.deepEqual(shipped.expectedTools, manifest.expectedTools);
  }
});

test("index.cjs export contract unchanged for theziz-desktop", async () => {
  const factories = {
    "office-word": "createWordComponent",
    "office-excel": "createExcelComponent",
    "office-powerpoint": "createPowerPointComponent",
  };
  for (const pkg of PACKAGES) {
    const mod = require(join(ROOT, "internal_plugins", pkg.dir, "dist", "index.cjs"));
    const factory = mod[factories[pkg.dir]];
    assert.equal(typeof factory, "function", `${pkg.dir}: missing ${factories[pkg.dir]}`);
    const component = factory();
    const manifest = componentJson(pkg.dir);
    assert.equal(component.manifest.id, manifest.id);
    assert.deepEqual(
      component.tools.map((t) => t.name).sort(),
      [...manifest.expectedTools].sort(),
      `${pkg.dir}: component.tools must match expectedTools`
    );
    const result = await component.invoke(pkg.callTool.name, pkg.callTool.arguments);
    assert.ok(result && typeof result === "object");
  }
});

test("pack:mcp produces one tarball per package", () => {
  const packages = listMcpPackages().sort();
  assert.deepEqual(packages, ["office-excel", "office-powerpoint", "office-word"]);
  const npmDir = join(ROOT, "dist", "npm");
  for (const pkg of packages) {
    const pkgJson = JSON.parse(
      readFileSync(join(ROOT, "internal_plugins", pkg, "package.json"), "utf8")
    );
    assert.ok(
      existsSync(join(npmDir, `${pkgJson.name}-${pkgJson.version}.tgz`)),
      `missing dist/npm/${pkgJson.name}-${pkgJson.version}.tgz`
    );
  }
});
