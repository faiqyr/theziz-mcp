# theziz-word-mcp

Standalone MCP server (stdio) for **Theziz Word** (`office.word`) — create,
read, edit and export-thesis `.docx` files via pure OOXML (no Microsoft Word
installation required).

## Tools

`create_docx`, `read_docx`, `edit_docx_sections`, `export_formatted_thesis`,
`word_com_status` (stub — reports COM availability; always `false` for now).

## Usage

```sh
npm install -g https://github.com/faiqyr/theziz-mcp/releases/download/<TAG>/theziz-word-mcp-<VER>.tgz
theziz-word-mcp
```

Or point any MCP client at `node /path/to/dist/mcp.cjs` via stdio.

This package is also built into the Theziz Desktop OTA component ZIP
(`component.json` + `index.cjs`) — see the repository README.
