#!/usr/bin/env node
/**
 * react-arch-inspector MCP Server
 *
 * Exposes static analysis of React / React Native / Expo codebases as MCP tools.
 * On first use the inspector script is automatically downloaded from GitHub into
 * the target project's tools/ directory — no manual setup required.
 *
 * Transport: stdio (local use, Claude Desktop / Claude Code)
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import * as path from 'path';
import { runInspector, normaliseFilePath } from './runner.js';
import type { InspectorIssue, InspectorNode } from './types.js';

const server = new McpServer({
  name: 'react-arch-inspector-mcp-server',
  version: '1.0.0',
});

// ─── Shared helpers ────────────────────────────────────────────────────────────

const CHARACTER_LIMIT = 40_000;

function truncate(text: string): string {
  if (text.length <= CHARACTER_LIMIT) return text;
  return text.slice(0, CHARACTER_LIMIT) +
    '\n\n[Response truncated — use more specific filters to reduce output size]';
}

function resolveRoot(rootDir: string): string {
  return path.resolve(rootDir);
}

// ─── Tool: ri_inspect ─────────────────────────────────────────────────────────

server.registerTool(
  'ri_inspect',
  {
    title: 'Inspect React/RN Project',
    description: `Scan a React, React Native, or Expo project and return a full architecture summary.

Analyses all .ts/.tsx/.js/.jsx source files, builds a dependency graph, and detects issues
(dead files, dual-hook state bugs, unguarded logs, async stubs, TODOs).

On first call the inspector script is automatically downloaded from GitHub into
{root_dir}/tools/react-inspector.cjs — no manual setup needed.

Returns:
  - stats: file counts by type (component, hook, service, context, …) and edge count
  - issues: all detected architectural issues with descriptions and fix tips
  - hubs: top 10 most-imported files (architecture hot-spots)
  - largestFiles: top 10 largest files by lines of code

Args:
  - root_dir (string): absolute path to the project root
  - force_rescan (boolean, default false): bypass session cache and re-run scanner`,
    inputSchema: z.object({
      root_dir:     z.string().describe('Absolute path to the project root directory'),
      force_rescan: z.boolean().default(false).describe('Bypass session cache and re-run scanner'),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  async ({ root_dir, force_rescan }) => {
    try {
      const rootDir = resolveRoot(root_dir);
      const data    = await runInspector(rootDir, force_rescan);

      const summary = {
        scannedAt:    data.scannedAt,
        rootDir:      data.rootDir,
        stats:        data.stats,
        issueCount:   data.issues.length,
        issues:       data.issues,
        hubs:         data.hubs.slice(0, 10),
        largestFiles: data.largestFiles.slice(0, 10),
      };

      const text = [
        `# React Arch Inspector — ${path.basename(rootDir)}`,
        `Scanned at ${data.scannedAt}`,
        '',
        '## Stats',
        `- Files: ${data.stats.totalFiles}`,
        `- Dependency edges: ${data.stats.totalEdges}`,
        ...Object.entries(data.stats.byType).map(([k, v]) => `- ${k}: ${v}`),
        '',
        `## Issues (${data.issues.length})`,
        ...data.issues.map((i: InspectorIssue) =>
          `- **${i.type}** ${i.affectedFiles[0] ?? ''}\n  ${i.description}\n  💡 ${i.tip}`),
        '',
        '## Top Hubs',
        ...data.hubs.slice(0, 10).map((h) => `- ${h.file} (${h.importedBy} importers)`),
        '',
        '## Largest Files',
        ...data.largestFiles.slice(0, 10).map((f) => `- ${f.file} — ${f.loc} lines (${f.type})`),
      ].join('\n');

      return {
        content: [{ type: 'text', text: truncate(text) }],
        structuredContent: summary,
      };
    } catch (err) {
      return { content: [{ type: 'text', text: `Error: ${err instanceof Error ? err.message : String(err)}` }] };
    }
  },
);

// ─── Tool: ri_issues ──────────────────────────────────────────────────────────

server.registerTool(
  'ri_issues',
  {
    title: 'Get Project Issues',
    description: `Return architectural issues detected in the project, optionally filtered by type.

Issue types:
  - DEAD_FILE   : file exports symbols but is never imported (orphaned code)
  - TYPE_ONLY   : file exports only TS interfaces/types with no explicit importers
  - DUAL_HOOK   : stateful hook instantiated in 2+ files (parallel state risk)
  - ASYNC_STUB  : async functions that immediately return a constant (unimplemented stubs)
  - UNGUARDED_LOG: console.log/warn calls not guarded by __DEV__
  - TODO        : files with 2+ TODO/FIXME comments

Args:
  - root_dir (string): absolute path to the project root
  - type (string, optional): filter by issue type (e.g. "DEAD_FILE")`,
    inputSchema: z.object({
      root_dir: z.string().describe('Absolute path to the project root directory'),
      type: z.string().optional().describe('Filter by issue type: DEAD_FILE | TYPE_ONLY | DUAL_HOOK | ASYNC_STUB | UNGUARDED_LOG | TODO'),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  async ({ root_dir, type }) => {
    try {
      const rootDir = resolveRoot(root_dir);
      const data    = await runInspector(rootDir);
      const issues  = type
        ? data.issues.filter((i: InspectorIssue) => i.type === type.toUpperCase())
        : data.issues;

      const text = issues.length === 0
        ? `No issues found${type ? ` of type ${type}` : ''}.`
        : issues.map((i: InspectorIssue) => [
            `### ${i.type} — ${i.affectedFiles.join(', ')}`,
            i.description,
            `💡 ${i.tip}`,
          ].join('\n')).join('\n\n');

      return {
        content: [{ type: 'text', text: truncate(text) }],
        structuredContent: { total: issues.length, issues },
      };
    } catch (err) {
      return { content: [{ type: 'text', text: `Error: ${err instanceof Error ? err.message : String(err)}` }] };
    }
  },
);

// ─── Tool: ri_file_info ───────────────────────────────────────────────────────

server.registerTool(
  'ri_file_info',
  {
    title: 'Get File Info',
    description: `Get detailed information about a specific file in the project.

Returns: file type, lines of code, exports, direct imports, direct importers, and any issues.

Args:
  - root_dir (string): absolute path to the project root
  - file_path (string): path to the file (relative to root or absolute)`,
    inputSchema: z.object({
      root_dir:  z.string().describe('Absolute path to the project root directory'),
      file_path: z.string().describe('File path, relative to root_dir or absolute'),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  async ({ root_dir, file_path }) => {
    try {
      const rootDir = resolveRoot(root_dir);
      const data    = await runInspector(rootDir);
      const relPath = normaliseFilePath(rootDir, file_path);

      const node = data.nodes.find((n: InspectorNode) => n.id === relPath);
      if (!node) {
        return { content: [{ type: 'text', text: `File not found in graph: ${relPath}` }] };
      }

      const imports   = data.edges.filter((e) => e.source === relPath).map((e) => e.target);
      const importers = data.edges.filter((e) => e.target === relPath).map((e) => e.source);
      const issues    = data.issues.filter((i: InspectorIssue) => i.affectedFiles.includes(relPath));

      const result = { ...node, imports, importers, issues };

      const text = [
        `## ${node.label} (${node.type})`,
        `Path: ${relPath}`,
        `LOC: ${node.loc} | State: ${node.hasOwnState ? 'yes' : 'no'}`,
        `Exports: ${node.exports.join(', ') || '—'}`,
        '',
        `**Imports (${imports.length}):**`,
        ...imports.map((f) => `  - ${f}`),
        '',
        `**Imported by (${importers.length}):**`,
        ...importers.map((f) => `  - ${f}`),
        '',
        issues.length > 0
          ? `**Issues:**\n${issues.map((i) => `  ⚠️ ${i.type}: ${i.description}`).join('\n')}`
          : '**Issues:** none',
      ].join('\n');

      return {
        content: [{ type: 'text', text: text }],
        structuredContent: result,
      };
    } catch (err) {
      return { content: [{ type: 'text', text: `Error: ${err instanceof Error ? err.message : String(err)}` }] };
    }
  },
);

// ─── Tool: ri_dependents ──────────────────────────────────────────────────────

server.registerTool(
  'ri_dependents',
  {
    title: 'Get File Dependents',
    description: `Find all files that import a given file (reverse dependency lookup).

Useful for understanding the blast radius of a change: if you modify this file,
which other files are affected?

Args:
  - root_dir (string): absolute path to the project root
  - file_path (string): path to the file (relative to root or absolute)`,
    inputSchema: z.object({
      root_dir:  z.string().describe('Absolute path to the project root directory'),
      file_path: z.string().describe('File path, relative to root_dir or absolute'),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  async ({ root_dir, file_path }) => {
    try {
      const rootDir   = resolveRoot(root_dir);
      const data      = await runInspector(rootDir);
      const relPath   = normaliseFilePath(rootDir, file_path);
      const importers = data.edges.filter((e) => e.target === relPath).map((e) => e.source);

      const text = importers.length === 0
        ? `No files import ${relPath}.`
        : `**${importers.length} files import ${relPath}:**\n` + importers.map((f) => `- ${f}`).join('\n');

      return {
        content: [{ type: 'text', text: text }],
        structuredContent: { file: relPath, dependentCount: importers.length, dependents: importers },
      };
    } catch (err) {
      return { content: [{ type: 'text', text: `Error: ${err instanceof Error ? err.message : String(err)}` }] };
    }
  },
);

// ─── Tool: ri_dependencies ────────────────────────────────────────────────────

server.registerTool(
  'ri_dependencies',
  {
    title: 'Get File Dependencies',
    description: `Find all files that a given file imports (direct dependency lookup).

Args:
  - root_dir (string): absolute path to the project root
  - file_path (string): path to the file (relative to root or absolute)`,
    inputSchema: z.object({
      root_dir:  z.string().describe('Absolute path to the project root directory'),
      file_path: z.string().describe('File path, relative to root_dir or absolute'),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  async ({ root_dir, file_path }) => {
    try {
      const rootDir = resolveRoot(root_dir);
      const data    = await runInspector(rootDir);
      const relPath = normaliseFilePath(rootDir, file_path);
      const imports = data.edges.filter((e) => e.source === relPath).map((e) => e.target);

      const text = imports.length === 0
        ? `${relPath} does not import any local files.`
        : `**${relPath} imports ${imports.length} files:**\n` + imports.map((f) => `- ${f}`).join('\n');

      return {
        content: [{ type: 'text', text: text }],
        structuredContent: { file: relPath, dependencyCount: imports.length, dependencies: imports },
      };
    } catch (err) {
      return { content: [{ type: 'text', text: `Error: ${err instanceof Error ? err.message : String(err)}` }] };
    }
  },
);

// ─── Tool: ri_hubs ────────────────────────────────────────────────────────────

server.registerTool(
  'ri_hubs',
  {
    title: 'Get Architecture Hubs',
    description: `Return the most-imported files in the project — the architectural hot-spots.

High-importer-count files are critical: changes to them ripple widely.
They're also good candidates for splitting or for design-token / shared-utility extraction.

Args:
  - root_dir (string): absolute path to the project root
  - limit (number, default 15): maximum number of hubs to return`,
    inputSchema: z.object({
      root_dir: z.string().describe('Absolute path to the project root directory'),
      limit:    z.number().int().min(1).max(50).default(15).describe('Maximum hubs to return'),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  async ({ root_dir, limit }) => {
    try {
      const rootDir = resolveRoot(root_dir);
      const data    = await runInspector(rootDir);
      const hubs    = data.hubs.slice(0, limit);

      const text = [
        `## Architecture Hubs — top ${hubs.length}`,
        ...hubs.map((h, i) => `${i + 1}. **${h.file}** — ${h.importedBy} importers`),
      ].join('\n');

      return {
        content: [{ type: 'text', text: text }],
        structuredContent: { count: hubs.length, hubs },
      };
    } catch (err) {
      return { content: [{ type: 'text', text: `Error: ${err instanceof Error ? err.message : String(err)}` }] };
    }
  },
);

// ─── Tool: ri_largest_files ───────────────────────────────────────────────────

server.registerTool(
  'ri_largest_files',
  {
    title: 'Get Largest Files',
    description: `Return the largest files by lines of code.

Large files are often candidates for splitting into smaller, focused modules.
Use this to identify complexity hot-spots.

Args:
  - root_dir (string): absolute path to the project root
  - limit (number, default 15): maximum number of files to return
  - type (string, optional): filter by file type (component | hook | service | context | util | nav | other)`,
    inputSchema: z.object({
      root_dir: z.string().describe('Absolute path to the project root directory'),
      limit:    z.number().int().min(1).max(50).default(15).describe('Maximum files to return'),
      type:     z.string().optional().describe('Filter by type: component | hook | service | context | util | nav | other'),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  async ({ root_dir, limit, type }) => {
    try {
      const rootDir = resolveRoot(root_dir);
      const data    = await runInspector(rootDir);
      const files   = type
        ? data.largestFiles.filter((f) => f.type === type).slice(0, limit)
        : data.largestFiles.slice(0, limit);

      const text = [
        `## Largest Files${type ? ` (${type})` : ''} — top ${files.length}`,
        ...files.map((f, i) => `${i + 1}. **${f.file}** — ${f.loc} lines (${f.type})`),
      ].join('\n');

      return {
        content: [{ type: 'text', text: text }],
        structuredContent: { count: files.length, files },
      };
    } catch (err) {
      return { content: [{ type: 'text', text: `Error: ${err instanceof Error ? err.message : String(err)}` }] };
    }
  },
);

// ─── Tool: ri_rescan ──────────────────────────────────────────────────────────

server.registerTool(
  'ri_rescan',
  {
    title: 'Force Re-scan Project',
    description: `Clear the session cache for a project and re-run the full analysis.

Use this after editing files — the MCP caches the last scan per project for speed,
so a rescan is needed to pick up changes.

Args:
  - root_dir (string): absolute path to the project root`,
    inputSchema: z.object({
      root_dir: z.string().describe('Absolute path to the project root directory'),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false },
  },
  async ({ root_dir }) => {
    try {
      const rootDir = resolveRoot(root_dir);
      const data    = await runInspector(rootDir, true);
      return {
        content: [{
          type: 'text',
          text: `Re-scan complete. ${data.stats.totalFiles} files, ${data.issues.length} issues detected.`,
        }],
        structuredContent: { scannedAt: data.scannedAt, stats: data.stats, issueCount: data.issues.length },
      };
    } catch (err) {
      return { content: [{ type: 'text', text: `Error: ${err instanceof Error ? err.message : String(err)}` }] };
    }
  },
);

// ─── Start ────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write('[react-arch-inspector] MCP server ready (stdio)\n');
}

main().catch((err) => {
  process.stderr.write(`[react-arch-inspector] Fatal: ${err}\n`);
  process.exit(1);
});
