import { createInterface } from "node:readline";
import componentJson from "../component.json";
import type { ComponentManifest, OfficeTool, TheZizOfficeComponent } from "../../../shared/types/index";
import {
  createDocx,
  readDocx,
  editDocxSections,
  exportFormattedThesis,
} from "./docx";
import { probeWordCom } from "./com";

const manifest = componentJson as ComponentManifest;

const tools: OfficeTool[] = [
  {
    name: "create_docx",
    description: "Create a new .docx document. Returns base64-encoded DOCX bytes.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        paragraphs: { type: "array", items: { type: "string" } },
      },
    },
    handler: createDocx,
  },
  {
    name: "read_docx",
    description: "Extract plain text from a .docx file. Input is base64-encoded DOCX bytes.",
    inputSchema: {
      type: "object",
      required: ["contentBase64"],
      properties: { contentBase64: { type: "string" } },
    },
    handler: readDocx,
  },
  {
    name: "edit_docx_sections",
    description: "Apply literal find/replace edits and/or append paragraphs inside word/document.xml.",
    inputSchema: {
      type: "object",
      required: ["contentBase64"],
      properties: {
        contentBase64: { type: "string" },
        replacements: {
          type: "array",
          items: {
            type: "object",
            required: ["find", "replace"],
            properties: { find: { type: "string" }, replace: { type: "string" } },
          },
        },
        append: { type: "array", items: { type: "string" } },
      },
    },
    handler: editDocxSections,
  },
  {
    name: "export_formatted_thesis",
    description: "Generate a formatted thesis .docx with title, optional subtitle/author, and headed sections.",
    inputSchema: {
      type: "object",
      required: ["title"],
      properties: {
        title: { type: "string" },
        subtitle: { type: "string" },
        author: { type: "string" },
        sections: {
          type: "array",
          items: {
            type: "object",
            required: ["heading"],
            properties: {
              heading: { type: "string" },
              paragraphs: { type: "array", items: { type: "string" } },
            },
          },
        },
      },
    },
    handler: exportFormattedThesis,
  },
  {
    name: "word_com_status",
    description: "Report whether the (future) Word COM automation adapter is available on this host.",
    handler: () => probeWordCom(),
  },
];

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
