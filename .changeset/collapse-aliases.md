---
'mppx': minor
---

Removed duplicate public names for the MCP entrypoints and the Tempo client session method.

- Removed the `mppx/mcp-sdk/client` and `mppx/mcp-sdk/server` subpaths. Import from `mppx/mcp/client` and `mppx/mcp/server` instead.
- Removed the `session` and `sessionMethod` exports from `mppx/client` and `mppx/tempo/client`, and `Session.Client.session` from `mppx/tempo`. Use `tempo.session()` instead, and `tempo.session.manager()` in place of `session.manager()`.
- `tempo` from `mppx/mcp/client` is now the same `tempo` method namespace as `mppx/client` (`tempo.charge()`, `tempo.session()`, `tempo.session.manager()`, `tempo.subscription()`), instead of the whole Tempo client module. Import other Tempo client helpers, such as `createChannelStore`, from `mppx/tempo/client`.
