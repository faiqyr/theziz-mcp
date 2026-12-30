import type { OfficeTool } from "../../../shared/types/index";
import { createXlsx, readXlsx, updateFormulas, buildSummarySheet } from "./xlsx";

/**
 * office.excel — real XLSX (OOXML) implementation via JSZip.
 *
 * Tools match the Theziz Office contract (connectorCatalog):
 *   create_xlsx, read_xlsx, update_formulas, build_summary_sheet
 *
 * Single source of truth shared by src/index.ts (OTA component) and
 * src/mcp.ts (standalone MCP server).
 */

export const tools: OfficeTool[] = [
  {
    name: "create_xlsx",
    description:
      "Create a valid .xlsx workbook (OOXML). Supports multiple worksheets, header styling (bold + soft fill + thin borders), cell formatting (bold/italic/align/fill/number format), automatic column widths, freeze-pane headers, and real formulas with cached values for SUM/AVERAGE/COUNT/COUNTA/MIN/MAX and simple cell arithmetic. Returns base64 xlsx.",
    handler: async (args: unknown) => {
      const a = args as Parameters<typeof createXlsx>[0];
      return createXlsx(a);
    },
    inputSchema: {
      type: "object",
      required: ["sheets"],
      properties: {
        sheets: {
          type: "array",
          description: "Worksheet specs: [{name, rows: Cell[][], columns?, headerRow?, freezeHeader?, borders?}]",
          items: {
            type: "object",
            required: ["name", "rows"],
            properties: {
              name: { type: "string" },
              rows: { type: "array", items: { type: "array", items: {} } },
              columns: { type: "array", items: {} },
              headerRow: { type: "boolean" },
              freezeHeader: { type: "boolean" },
              borders: { type: "boolean" },
            },
          },
        },
        activeSheet: { type: "string" },
      },
    },
  },
  {
    name: "read_xlsx",
    description:
      "Read a .xlsx workbook. Returns sheet names and structured rows for the selected sheet (cells expose {v, f?}; formulas appear without '='). Supports sheet name/index selection and maxRows/maxCols preview limits for large files.",
    handler: async (args: unknown) => {
      const a = args as Parameters<typeof readXlsx>[0];
      return readXlsx(a);
    },
    inputSchema: {
      type: "object",
      required: ["contentBase64"],
      properties: {
        contentBase64: { type: "string", description: "Base64-encoded .xlsx bytes" },
        sheet: { description: "Sheet name or 1-based index (default: first)" },
        maxRows: { type: "number" },
        maxCols: { type: "number" },
      },
    },
  },
  {
    name: "update_formulas",
    description:
      "Open an existing .xlsx and add/change formulas or cell values on a target worksheet without touching other sheets. Sets fullCalcOnLoad so Excel recalculates on open. Returns per-cell before/after summary; writes to outputPath or returns base64.",
    handler: async (args: unknown) => {
      const a = args as Parameters<typeof updateFormulas>[0];
      return updateFormulas(a);
    },
    inputSchema: {
      type: "object",
      required: ["updates"],
      properties: {
        contentBase64: { type: "string" },
        inputPath: { type: "string", description: "Local .xlsx path (alternative to contentBase64)" },
        outputPath: { type: "string", description: "Write result here; omit to get contentBase64" },
        sheet: { description: "Sheet name or 1-based index (default: first)" },
        updates: {
          type: "array",
          items: {
            type: "object",
            required: ["cell"],
            properties: {
              cell: { type: "string", description: "A1-style ref, e.g. B2" },
              formula: { type: "string", description: "Formula without '='" },
              value: {},
            },
          },
        },
      },
    },
  },
  {
    name: "build_summary_sheet",
    description:
      "Read a table from a source sheet and append (or replace) a 'Summary' sheet with real Excel formulas (COUNT/COUNTA/SUM/AVERAGE/MIN/MAX) plus cached values, styled headers and column widths. Other sheets are preserved byte-for-byte.",
    handler: async (args: unknown) => {
      const a = args as Parameters<typeof buildSummarySheet>[0];
      return buildSummarySheet(a);
    },
    inputSchema: {
      type: "object",
      properties: {
        contentBase64: { type: "string" },
        inputPath: { type: "string" },
        outputPath: { type: "string" },
        sourceSheet: { description: "Sheet name or 1-based index (default: first)" },
        targetSheet: { type: "string", description: "Default 'Summary'" },
      },
    },
  },
];
