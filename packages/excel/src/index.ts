import { createInterface } from "node:readline";
import componentJson from "../component.json";
import type { ComponentManifest, OfficeTool, TheZizOfficeComponent } from "../../../shared/types/index";

const manifest = componentJson as ComponentManifest;

/**
 * office.excel scaffold.
 *
 * TODO: implement the Excel tool surface matching the Theziz Office
 * contract (e.g. create_xlsx, read_xlsx, edit_xlsx_range,
 * export_formatted_workbook). Until then the component exposes only a
 * `status` tool so hosts can verify discovery, versioning and the stdio
 * protocol end-to-end.
 */
const tools: OfficeTool[] = [
  {
    name: "status",
    description: "Report component status. office.excel tools are not implemented yet.",
    handler: () => ({
      id: manifest.id,
      version: manifest.version,
      apiVersion: manifest.apiVersion,
      implemented: false,
    }),
  },
];

export function createExcelComponent(): TheZizOfficeComponent {
  return {
    manifest,
    tools,
    async invoke(tool: string, args: unknown = {}) {
      const t = tools.find((x) => x.name === tool);
      if (!t) throw new Error(`office.excel: unknown tool "${tool}"`);
      return t.handler(args);
    },
  };
}

// Line-delimited JSON stdio protocol — same as office.word.
declare const require: { main: unknown };
declare const module: unknown;
if (typeof require !== "undefined" && typeof module !== "undefined" && require.main === module) {
  const rl = createInterface({ input: process.stdin, terminal: false });
  const component = createExcelComponent();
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
