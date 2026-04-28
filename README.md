# react-arch-inspector

Static architecture analyser for **React**, **React Native**, and **Expo** projects — exposed as an **MCP server** for use with Claude and other LLM clients.

## What it does

- Scans all `.ts / .tsx / .js / .jsx` source files
- Builds a full dependency graph (nodes + edges)
- Detects architectural issues: dead files, dual-hook state bugs, unguarded logs, async stubs, TODO density
- Distinguishes dead runtime code from unused TypeScript type-only files
- Scans test files to avoid false-positive dead-file alerts
- Exposes everything as MCP tools — no config needed

## Repo structure

```
react-arch-inspector/
├── inspector/
│   └── react-inspector.cjs   # Standalone scanner (zero dependencies, plain Node.js)
└── mcp/
    ├── src/                  # TypeScript MCP server
    │   ├── index.ts
    │   ├── bootstrap.ts      # Auto-downloads inspector into target project
    │   ├── runner.ts         # Runs inspector, caches results
    │   └── types.ts
    ├── package.json
    └── tsconfig.json
```

## MCP tools

| Tool | Description |
|------|-------------|
| `ri_inspect` | Full scan — stats, issues, hubs, largest files |
| `ri_issues` | Issues list, filterable by type |
| `ri_file_info` | Details on a specific file: type, LOC, imports, importers, issues |
| `ri_dependents` | Who imports a file (blast-radius analysis) |
| `ri_dependencies` | What a file imports |
| `ri_hubs` | Most-imported files (architecture hot-spots) |
| `ri_largest_files` | Biggest files by lines of code |
| `ri_rescan` | Force cache invalidation and re-scan |

## Self-installing inspector

The MCP server automatically downloads `react-inspector.cjs` from this repo into  
`{project}/tools/react-inspector.cjs` on first use. No manual setup required.

Override the download URL via the `RI_GITHUB_URL` environment variable if you fork.

## Setup

### 1. Build the MCP server

```bash
cd mcp
npm install
npm run build
```

### 2. Register with Claude Desktop

Add to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "react-arch-inspector": {
      "command": "node",
      "args": ["/absolute/path/to/react-arch-inspector/mcp/dist/index.js"]
    }
  }
}
```

### 3. Use

Ask Claude:
- *"Analyse the architecture of my project at /Users/me/myapp"*
- *"Find all dead files in /Users/me/myapp"*
- *"What imports styles/designTokens.ts?"*
- *"Show me the top 10 largest components"*

## Standalone CLI

The inspector also works as a standalone CLI — no MCP required:

```bash
# HTML report (opens in browser)
node inspector/react-inspector.cjs /path/to/project

# JSON output (pipe to jq, scripts, etc.)
node inspector/react-inspector.cjs --json /path/to/project | jq .issues
```

## Issue types

| Type | Meaning |
|------|---------|
| `DEAD_FILE` | Exports runtime code but is never imported |
| `TYPE_ONLY` | Exports only TS interfaces/types with no explicit importers (may be used structurally) |
| `DUAL_HOOK` | Stateful hook (`useState`) instantiated independently in 2+ files |
| `UNGUARDED_LOG` | `console.log` calls not wrapped in `__DEV__ &&` |
| `ASYNC_STUB` | Async functions returning a constant immediately (unimplemented) |
| `TODO` | Files with ≥2 TODO/FIXME comments |

## License

MIT
