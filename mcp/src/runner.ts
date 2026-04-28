/**
 * runner.ts
 *
 * Executes react-inspector.cjs with --json flag and returns parsed results.
 * Caches the last result per rootDir to avoid re-scanning on every tool call
 * within the same session.
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import * as path from 'path';
import { ensureInspector } from './bootstrap.js';
import type { InspectorResult } from './types.js';

const execFileAsync = promisify(execFile);

// Simple in-session cache: rootDir → { result, scannedAt }
const cache = new Map<string, InspectorResult>();

/**
 * Run the inspector on `rootDir` and return the parsed JSON result.
 *
 * @param rootDir   - absolute path to the project root to analyse
 * @param forceRescan - skip cache and re-run even if cached (default false)
 */
export async function runInspector(
  rootDir: string,
  forceRescan = false,
): Promise<InspectorResult> {
  if (!forceRescan && cache.has(rootDir)) {
    return cache.get(rootDir)!;
  }

  const inspectorPath = await ensureInspector(rootDir);
  const nodeBin = process.execPath; // same Node binary that's running the MCP

  let stdout: string;
  try {
    const result = await execFileAsync(
      nodeBin,
      [inspectorPath, '--json', rootDir],
      {
        maxBuffer: 100 * 1024 * 1024, // 100 MB — large projects can produce big JSON
        timeout: 120_000,             // 2 min max
      },
    );
    stdout = result.stdout;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Inspector subprocess failed: ${msg}`);
  }

  let parsed: InspectorResult;
  try {
    parsed = JSON.parse(stdout) as InspectorResult;
  } catch {
    throw new Error(`Inspector returned invalid JSON. stdout: ${stdout.slice(0, 500)}`);
  }

  cache.set(rootDir, parsed);
  return parsed;
}

/**
 * Resolve a relative file path against rootDir, normalise separators.
 */
export function normaliseFilePath(rootDir: string, filePath: string): string {
  // Accept both absolute paths and rootDir-relative paths
  const abs = path.isAbsolute(filePath)
    ? filePath
    : path.join(rootDir, filePath);
  return path.relative(rootDir, abs).replace(/\\/g, '/');
}
