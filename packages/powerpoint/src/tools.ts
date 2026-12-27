import type { OfficeTool } from "../../../shared/types/index";
import { createPptx, readPptx, updateSlideContent, exportDefenseDeck } from "./pptx";

/**
 * office.powerpoint — real PPTX (OOXML) implementation via JSZip.
 *
 * Tools match the Theziz Office contract (connectorCatalog):
 *   create_pptx, read_pptx, update_slide_content, export_defense_deck
 *
 * Single source of truth shared by src/index.ts (OTA component) and
 * src/mcp.ts (standalone MCP server).
 */

export const tools: OfficeTool[] = [
  {
    name: "create_pptx",
    description:
      "Create a valid .pptx presentation (16:9 or 4:3) with layouts: title, section, bullets, two_column, table, blank. Supports speaker notes, simple shapes, theme palette, and local PNG/JPEG images. Returns base64 pptx.",
    handler: async (args: unknown) => {
      const a = args as Parameters<typeof createPptx>[0];
      return createPptx(a);
    },
    inputSchema: {
      type: "object",
      required: ["slides"],
      properties: {
        slides: {
          type: "array",
          description: "Slide specs: {layout:'title'|'section'|'bullets'|'two_column'|'table'|'blank', ...fields, notes?, images?}",
          items: { type: "object" },
        },
        aspect: { type: "string", enum: ["16:9", "4:3"] },
        palette: {
          type: "object",
          properties: {
            primary: { type: "string" }, accent: { type: "string" },
            bg: { type: "string" }, text: { type: "string" },
          },
        },
      },
    },
  },
  {
    name: "read_pptx",
    description:
      "Read a .pptx file: slide size, slide count, ordered slide list (sldIdLst order), per-slide texts and speaker notes.",
    handler: async (args: unknown) => {
      const a = args as Parameters<typeof readPptx>[0];
      return readPptx(a);
    },
    inputSchema: {
      type: "object",
      required: ["contentBase64"],
      properties: {
        contentBase64: { type: "string", description: "Base64-encoded .pptx bytes" },
      },
    },
  },
  {
    name: "update_slide_content",
    description:
      "Edit an existing .pptx: per-slide find/replace across text runs, set title, replace bullets, update/create/clear speaker notes, append slides, or remove slides — preserving masters, layouts, theme and relationships.",
    handler: async (args: unknown) => {
      const a = args as Parameters<typeof updateSlideContent>[0];
      return updateSlideContent(a);
    },
    inputSchema: {
      type: "object",
      properties: {
        contentBase64: { type: "string" },
        inputPath: { type: "string", description: "Local .pptx path (alternative to contentBase64)" },
        outputPath: { type: "string", description: "Write result here; omit to get contentBase64" },
        operations: {
          type: "array",
          items: {
            type: "object",
            required: ["slide"],
            properties: {
              slide: { type: "number", description: "1-based slide number" },
              replacements: { type: "array", items: { type: "object" } },
              title: { type: "string" },
              bullets: { type: "array", items: {} },
              notes: { description: "string to set notes, null to clear" },
            },
          },
        },
        addSlides: { type: "array", items: { type: "object" } },
        removeSlides: { type: "array", items: { type: "number" } },
      },
    },
  },
  {
    name: "export_defense_deck",
    description:
      "Generate a ready thesis-defense / academic seminar slide deck (cover, background, problem statement & goals, literature review, methodology, results table, conclusions, closing/Q&A) with professional theme and optional speaker notes. Returns base64 pptx or writes outputPath.",
    handler: async (args: unknown) => {
      const a = args as Parameters<typeof exportDefenseDeck>[0];
      return exportDefenseDeck(a);
    },
    inputSchema: {
      type: "object",
      required: ["title", "author"],
      properties: {
        title: { type: "string" },
        author: {
          type: "object",
          required: ["name"],
          properties: {
            name: { type: "string" }, nim: { type: "string" },
            program: { type: "string" }, pembimbing: { type: "string" },
          },
        },
        institution: { type: "string" },
        content: { type: "object" },
        notes: { type: "object" },
        palette: { type: "object" },
        outputPath: { type: "string" },
      },
    },
  },
];
