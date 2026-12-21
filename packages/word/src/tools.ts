import type { OfficeTool } from "../../../shared/types/index";
import {
  createDocx,
  readDocx,
  editDocxSections,
  exportFormattedThesis,
} from "./docx";
import { probeWordCom } from "./com";

/**
 * Single source of truth for the office.word tool surface.
 *
 * BOTH entrypoints consume this array:
 *   - src/index.ts -> dist/index.cjs  (Theziz Desktop OTA component)
 *   - src/mcp.ts    -> dist/mcp.cjs   (standalone MCP stdio server)
 *
 * Keep `name`/`description`/`inputSchema` in sync with component.json's
 * `expectedTools` and `tools` fields.
 */
export const tools: OfficeTool[] = [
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
