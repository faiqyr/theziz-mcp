/**
 * Shared contract types for Theziz Office Components.
 *
 * Each distributable component (office.word, office.excel, office.powerpoint,
 * office.pdf, ...) ships a `component.json` manifest plus a bundled `index.cjs`
 * entry point that implements {@link TheZizOfficeComponent}.
 */

/** The `component.json` manifest shipped inside every component ZIP. */
export interface ComponentManifest {
  /** Stable component identifier, e.g. "office.word". */
  id: string;
  /** Human-readable name, e.g. "TheZiz Word". */
  name: string;
  /** Semver version of this component build. */
  version: string;
  /** Component protocol/API version. Currently 1. */
  apiVersion: number;
  /** Target platform. Currently "win32". */
  platform: string;
  /** Target CPU architecture. Currently "x64". */
  architecture: string;
  /** Entry point file inside the ZIP, relative to the ZIP root. */
  entry: string;
}

/** A single tool exposed by a component. */
export interface OfficeTool<I = unknown, O = unknown> {
  /** Tool name, e.g. "create_docx". */
  name: string;
  /** Human/agent-readable description of what the tool does. */
  description: string;
  /** Optional JSON-Schema describing the tool's arguments. */
  inputSchema?: Record<string, unknown>;
  /** Executes the tool. Throws on failure. */
  handler: (args: I) => O | Promise<O>;
}

/** A loaded office component instance. */
export interface TheZizOfficeComponent {
  readonly manifest: ComponentManifest;
  readonly tools: readonly OfficeTool[];
  /** Invoke a tool by name with the given arguments. */
  invoke(tool: string, args?: unknown): Promise<unknown>;
}

/** One component entry inside the release catalog manifest. */
export interface ComponentRelease {
  id: string;
  name: string;
  version: string;
  /** Component protocol/API version (additive; theziz-startup registry). */
  apiVersion?: number;
  platform: string;
  architecture: string;
  /** Additive alias of `architecture` consumed by theziz-startup. */
  arch?: string;
  /** ZIP file name inside the GitHub release, e.g. "office.word-1.0.0-win32-x64.zip". */
  zipFile: string;
  /** Lowercase hex SHA-256 of the ZIP file bytes. */
  sha256: string;
  /** Exact size of the ZIP file in bytes. */
  size: number;
  /** Additive alias of `size` consumed by theziz-startup. */
  sizeBytes?: number;
  /** Immutable download URL: .../releases/download/<catalogTag>/<zipFile>. */
  assetUrl: string;
  changelog?: string[];
  expectedTools?: string[];
  tools?: unknown[];
}

/** The signed release catalog written to dist/manifest.json. */
export interface ReleaseManifest {
  /** GitHub release tag under which newly built ZIPs are published. */
  catalogTag: string;
  /** ISO-8601 generation timestamp. */
  generatedAt: string;
  components: ComponentRelease[];
}
