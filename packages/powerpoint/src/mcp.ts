/**
 * Standalone MCP server over stdio for office.powerpoint.
 *
 * Built to dist/mcp.cjs (with `#!/usr/bin/env node`) and shipped inside the
 * per-package npm tarball (theziz-powerpoint-mcp). Shares 100% of its tool
 * definitions and handlers with src/index.ts via ./tools — zero duplicated
 * logic.
 *
 * CRITICAL: stdout carries JSON-RPC framing only. NEVER console.log() here —
 * all diagnostics go to stderr (console.error).
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import componentJson from "../component.json";
import type { ComponentManifest } from "../../../shared/types/index";
import { tools } from "./tools";

const manifest = componentJson as ComponentManifest;

function missingRequiredArgs(inputSchema: unknown, args: unknown): string[] {
  const required = (inputSchema as { required?: unknown } | undefined)?.required;
  if (!Array.isArray(required)) return [];
  const obj = (args ?? {}) as Record<string, unknown>;
  return required.filter(
    (k): k is string => typeof k === "string" && !(k in obj && obj[k] !== undefined)
  );
}

async function main() {
  const server = new Server(
    { name: manifest.id, version: manifest.version },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: (t.inputSchema ?? {
        type: "object",
        properties: {},
      }) as Record<string, unknown>,
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const tool = tools.find((t) => t.name === name);
    if (!tool) {
      return {
        content: [{ type: "text" as const, text: `unknown tool "${name}"` }],
        isError: true,
      };
    }
    const missing = missingRequiredArgs(tool.inputSchema, args);
    if (missing.length > 0) {
      return {
        content: [
          {
            type: "text" as const,
            text: `missing required argument(s): ${missing.join(", ")}`,
          },
        ],
        isError: true,
      };
    }
    try {
      const result = await tool.handler(args ?? {});
      const text =
        typeof result === "string" ? result : JSON.stringify(result, null, 2);
      return { content: [{ type: "text" as const, text }] };
    } catch (err) {
      return {
        content: [
          {
            type: "text" as const,
            text: err instanceof Error ? err.message : String(err),
          },
        ],
        isError: true,
      };
    }
  });

  const transport = new StdioServerTransport();
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    try {
      await server.close();
    } catch {
      // ignore shutdown races
    }
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  process.stdin.on("end", () => void shutdown());
  process.stdin.on("close", () => void shutdown());

  await server.connect(transport);
  console.error(`[${manifest.id}] MCP stdio server ready (v${manifest.version})`);
}

main().catch((err) => {
  console.error(`[${manifest.id}] fatal:`, err);
  process.exit(1);
});
