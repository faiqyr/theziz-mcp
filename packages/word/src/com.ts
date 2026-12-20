/**
 * COM adapter stub for office.word.
 *
 * Room for a future adapter that drives real Microsoft Word via COM
 * automation (Word.Application) on the Windows host — e.g. for features
 * that pure-OOXML generation cannot cover (track changes review, mail
 * merge, macro-free .docm handling, live document editing).
 *
 * This module intentionally contains no implementation yet: it exists so
 * the tool surface and packaging already account for the adapter's
 * presence. Any real implementation must be Windows-only, must never
 * require user-installed Python/`uv`, and must degrade gracefully when
 * Word is not installed.
 */

export interface ComAdapterCapabilities {
  /** Whether the host has Microsoft Word installed and COM is available. */
  available: boolean;
  /** Word version string if detectable, else null. */
  version: string | null;
}

/**
 * Probe COM availability for Word. Always returns unavailable until a real
 * adapter is implemented.
 */
export async function probeWordCom(): Promise<ComAdapterCapabilities> {
  return { available: false, version: null };
}

/**
 * Reserved entry point for COM-backed operations.
 * Throws until implemented.
 */
export async function invokeViaCom(_operation: string, _args: unknown): Promise<never> {
  throw new Error(
    "office.word: COM adapter is not implemented in this build; " +
      "use the built-in OOXML tools (create_docx, read_docx, edit_docx_sections, export_formatted_thesis)"
  );
}
