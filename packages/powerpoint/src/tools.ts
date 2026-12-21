import componentJson from "../component.json";
import type { ComponentManifest, OfficeTool } from "../../../shared/types/index";

const manifest = componentJson as ComponentManifest;

/**
 * office.powerpoint scaffold.
 *
 * TODO: implement the PowerPoint tool surface matching the Theziz Office
 * contract (e.g. create_pptx, read_pptx, edit_pptx_slides,
 * export_formatted_deck). Until then the component exposes only a
 * `status` tool so hosts can verify discovery, versioning and the stdio
 * protocol end-to-end.
 *
 * Single source of truth shared by src/index.ts (OTA component) and
 * src/mcp.ts (standalone MCP server).
 */
export const tools: OfficeTool[] = [
  {
    name: "status",
    description: "Report component status. office.powerpoint tools are not implemented yet.",
    handler: () => ({
      id: manifest.id,
      version: manifest.version,
      apiVersion: manifest.apiVersion,
      implemented: false,
    }),
  },
];
