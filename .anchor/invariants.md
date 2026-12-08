# Invariants

## Keep stdout clean in MCP server and core modules
- **paths**: `src/discover.ts`, `src/bootstrap.ts`, `src/harness.ts`, `src/server.ts`
- **forbid**: `/console\.log\(/`
- **reason**: MCP stdio transport uses stdout for JSON-RPC frames; never write console.log from core or server modules.

## Preserve explicit REVOKE statements in migrations
- **paths**: `src/harness.ts`
- **forbid**: `/GRANT\s+(SELECT|ALL)\b.*ON\s+ALL\s+TABLES/i`
- **reason**: Default table/sequence privileges must be set via ALTER DEFAULT PRIVILEGES in src/bootstrap.ts before migrations run, never via blanket post-migration GRANTs.
