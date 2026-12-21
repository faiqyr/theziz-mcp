import { createInterface } from "node:readline";
import componentJson from "../component.json";
import type { ComponentManifest, ThezizOfficeComponent } from "../../../shared/types/index";
import { tools } from "./tools";

const manifest = componentJson as ComponentManifest;

export function createWordComponent(): TheZizOfficeComponent {
  return {
    manifest,
    tools,
    async invoke(tool: string, args: unknown = {}) {
      const t = tools.find((x) => x.name === tool);
      if (!t) throw new Error(`office.word: unknown tool "${tool}"`);
      return t.handler(args);
    },
  };
}

// Line-delimited JSON stdio protocol: one request per line —
//   {"tool": "create_docx", "arguments": {...}}
// Response per line: {"id": <n>, "result": ...} or {"id": <n>, "error": "..."}
// Only active when this bundle is executed directly (node index.cjs).
declare const require: { main: unknown };
declare const module: unknown;
if (typeof require !== "undefined" && typeof module !== "undefined" && require.main === module) {
  const rl = createInterface({ input: process.stdin, terminal: false });
  const component = createWordComponent();
  let nextId = 1;
  rl.on("line", async (line) => {
    const id = nextId++;
    try {
      const req = JSON.parse(line);
      const result = await component.invoke(req.tool, req.arguments ?? {});
      process.stdout.write(JSON.stringify({ id, result }) + "\n");
    } catch (err) {
      process.stdout.write(JSON.stringify({ id, error: err instanceof Error ? err.message : String(err) }) + "\n");
    }
  });
}
