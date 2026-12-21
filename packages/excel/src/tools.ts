import componentJson from "../component.json";
import type { ComponentManifest, OfficeTool } from "../../../shared/types/index";

const manifest = componentJson as ComponentManifest;

/**
 * office.excel scaffold.
 *
 * TODO: implement the Excel tool surface matching the Theziz Office
 * contract (e.g. create_xlsx, read_xlsx, edit_xlsx_range,
 * export_formatted_workbook). Until then the component exposes only a
 * `status` tool so hosts can verify discovery, versioning and the stdio
 * protocol end-to-end.
 *
 * Single source of truth shared by src/index.ts (OTA component) and
 * src/mcp.ts (standalone MCP server).
 */
export const tools: OfficeTool[] = [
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
