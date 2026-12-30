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

const ALIGNMENT = { type: "string", enum: ["left", "center", "right", "both"] };

const DOC_BLOCK = {
  type: "object",
  required: ["type"],
  properties: {
    type: { type: "string", enum: ["heading", "paragraph", "list", "table", "pageBreak"] },
    text: { type: "string" },
    level: { type: "integer", description: "Heading level 1-4 or list indent level 0-2" },
    alignment: ALIGNMENT,
    style: { type: "string", enum: ["bullet", "number"] },
    items: { type: "array", items: { type: "string" } },
    rows: { type: "array", items: { type: "array", items: { type: "string" } } },
    headerRow: { type: "boolean" },
  },
};

const FORMAT_OPTIONS = {
  type: "object",
  properties: {
    fontFamily: { type: "string" },
    fontSizePt: { type: "number" },
    lineSpacing: { type: "number", description: "Line spacing multiple, e.g. 1.5" },
    pageSize: {
      description: "Preset name or explicit twips dimensions",
      oneOf: [
        { type: "string", enum: ["A4", "Letter"] },
        {
          type: "object",
          properties: {
            widthTwips: { type: "integer" },
            heightTwips: { type: "integer" },
          },
        },
      ],
    },
    marginsCm: {
      type: "object",
      properties: {
        top: { type: "number" },
        right: { type: "number" },
        bottom: { type: "number" },
        left: { type: "number" },
      },
    },
  },
};

export const tools: OfficeTool[] = [
  {
    name: "create_docx",
    description:
      "Create a new .docx document with headings, paragraphs, bullet/numbered lists, tables, page breaks and configurable page setup. Returns base64-encoded DOCX bytes.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        paragraphs: { type: "array", items: { type: "string" } },
        blocks: { type: "array", items: DOC_BLOCK },
        options: FORMAT_OPTIONS,
      },
    },
    handler: createDocx,
  },
  {
    name: "read_docx",
    description:
      "Extract readable text from a .docx file: paragraphs become lines, tables become ' | '-separated rows, breaks become newlines. Input is base64-encoded DOCX bytes.",
    inputSchema: {
      type: "object",
      required: ["contentBase64"],
      properties: { contentBase64: { type: "string" } },
    },
    handler: readDocx,
  },
  {
    name: "edit_docx_sections",
    description:
      "Apply literal find/replace edits (works across split text runs inside a paragraph) and/or append paragraphs or typed blocks (lists, tables) before the document section properties.",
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
            properties: {
              find: { type: "string" },
              replace: { type: "string" },
            },
          },
        },
        append: { type: "array", items: { type: "string" } },
        appendBlocks: { type: "array", items: DOC_BLOCK },
      },
    },
    handler: editDocxSections,
  },
  {
    name: "export_formatted_thesis",
    description:
      "Generate an academic thesis .docx: centered title/subtitle/author, headed sections, justified body text. Defaults to Times New Roman 12pt, 1.5 line spacing, A4 with configurable margins; all overridable via options.",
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
              blocks: { type: "array", items: DOC_BLOCK },
            },
          },
        },
        options: {
          ...FORMAT_OPTIONS,
          type: "object",
          properties: {
            ...(FORMAT_OPTIONS.properties as Record<string, unknown>),
            appendix: { type: "array", items: DOC_BLOCK },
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
