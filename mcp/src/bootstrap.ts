/**
 * bootstrap.ts
 *
 * Ensures `tools/react-inspector.cjs` exists in the target project.
 * Downloads from GitHub if missing, so projects never need to commit the file.
 */

import * as fs from 'fs';
import * as path from 'path';
import { createWriteStream } from 'fs';
import { pipeline } from 'stream/promises';
import { get as httpsGet } from 'https';
import { IncomingMessage } from 'http';

// The raw URL for the inspector script on GitHub.
// Override via RI_GITHUB_URL env var if you fork the repo.
const DEFAULT_URL =
  process.env.RI_GITHUB_URL ??
  'https://raw.githubusercontent.com/teddybarbin/react-arch-inspector/main/inspector/react-inspector.cjs';

function httpsGetAsync(url: string): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    httpsGet(url, (res) => {
      // Follow redirects (GitHub raw URLs may redirect)
      if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        httpsGetAsync(res.headers.location).then(resolve, reject);
        res.resume();
        return;
      }
      if (res.statusCode !== 200) {
        reject(new Error(`HTTP ${res.statusCode} fetching inspector from ${url}`));
        res.resume();
        return;
      }
      resolve(res);
    }).on('error', reject);
  });
}

/**
 * Ensures the inspector script is present at `{rootDir}/tools/react-inspector.cjs`.
 * Downloads from GitHub if the file does not exist.
 *
 * @param rootDir - absolute path to the project root
 * @returns absolute path to the inspector script
 */
export async function ensureInspector(rootDir: string): Promise<string> {
  const toolsDir     = path.join(rootDir, 'tools');
  const inspectorPath = path.join(toolsDir, 'react-inspector.cjs');

  if (fs.existsSync(inspectorPath)) {
    return inspectorPath;
  }

  // Create tools/ directory if needed
  fs.mkdirSync(toolsDir, { recursive: true });

  process.stderr.write(
    `[react-arch-inspector] react-inspector.cjs not found in ${toolsDir}\n` +
    `[react-arch-inspector] Downloading from GitHub...\n`
  );

  const url = DEFAULT_URL;
  const res = await httpsGetAsync(url);
  const tmpPath = inspectorPath + '.tmp';

  try {
    await pipeline(res, createWriteStream(tmpPath));
    fs.renameSync(tmpPath, inspectorPath);
    process.stderr.write(`[react-arch-inspector] Downloaded to ${inspectorPath}\n`);
  } catch (err) {
    // Clean up partial download
    if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    throw err;
  }

  return inspectorPath;
}
