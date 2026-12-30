# External Plugins

Reserved for third-party plugins **hosted by TheZiz** (not arbitrary user URLs).
An external plugin may only live here when:

- its license is SPDX-listed and permits redistribution of the packaged ZIP;
- it ships either a `skills/<slug>/SKILL.md` bundle or a `remote-mcp-https`
  connector (no local executables / stdio MCP for `ownership: "external"`);
- it is registered via `.github/ISSUE_TEMPLATE/plugin-submission.yml` with a
  pinned 40-char commit SHA, permissions list, and privacy/docs URLs.

Plugins that fail license or runtime rules are rejected at review.
