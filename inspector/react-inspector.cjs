#!/usr/bin/env node
'use strict';

/**
 * react-inspector.cjs
 * Scans any React / React Native project and generates a self-contained
 * HTML report with a D3 force-directed dependency graph + issue detection.
 *
 * Usage:
 *   node tools/react-inspector.cjs [project-root] [output.html]
 *
 * Defaults: project-root = cwd, output = <project-root>/react-inspector.html
 */

const fs   = require('fs');
const path = require('path');

// ─── CONFIG ───────────────────────────────────────────────────────────────────

const IGNORE_DIRS = new Set([
  'node_modules','.expo','dist','.git','build','.next',
  'coverage','.cache','ios','android','.idea','.vscode',
  '__tests__','tools','.bridge','__mocks__',
]);
const SCAN_EXTS = new Set(['.ts','.tsx','.js','.jsx']);
const BUILTIN_HOOKS = new Set([
  'useState','useEffect','useCallback','useMemo','useRef','useContext',
  'useReducer','useLayoutEffect','useImperativeHandle','useDebugValue',
  'useId','useSyncExternalStore','useTransition','useDeferredValue',
  'useInsertionEffect','useActionState','useOptimistic','useFormStatus',
]);

// ─── FILE WALKING ─────────────────────────────────────────────────────────────

function walkDir(dir, files) {
  files = files || [];
  var entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
  catch (e) { return files; }
  for (var i = 0; i < entries.length; i++) {
    var e = entries[i];
    if (e.isDirectory()) {
      if (!IGNORE_DIRS.has(e.name) && e.name[0] !== '.') {
        walkDir(path.join(dir, e.name), files);
      }
    } else if (SCAN_EXTS.has(path.extname(e.name))) {
      files.push(path.join(dir, e.name));
    }
  }
  return files;
}

// ─── FILE TYPE ────────────────────────────────────────────────────────────────

function detectFileType(relPath) {
  var parts = relPath.split('/');
  var name  = path.basename(relPath, path.extname(relPath));
  if (parts.indexOf('hooks') >= 0 || /^use[A-Z]/.test(name))          return 'hook';
  if (parts.indexOf('contexts') >= 0 || name.endsWith('Context'))      return 'context';
  if (parts.indexOf('services') >= 0 || name.endsWith('Service'))      return 'service';
  if (parts.indexOf('navigation') >= 0 || name.endsWith('Navigator'))  return 'nav';
  if (parts.indexOf('types') >= 0    || name.endsWith('Types'))        return 'util';
  if (parts.indexOf('utils') >= 0    || name.endsWith('Utils'))        return 'util';
  if (parts.indexOf('constants') >= 0)                                 return 'util';
  if (parts.indexOf('styles') >= 0   || name.endsWith('Styles'))       return 'util';
  if (parts.indexOf('components') >= 0 || /^[A-Z]/.test(name))        return 'component';
  return 'other';
}

// ─── IMPORT RESOLVER ─────────────────────────────────────────────────────────

function resolveImport(importStr, fromAbsFile, rootDir, pathSet) {
  var base;
  if (importStr.startsWith('@/')) {
    base = path.join(rootDir, importStr.slice(2));
  } else if (importStr.startsWith('.')) {
    base = path.join(path.dirname(fromAbsFile), importStr);
  } else {
    return null;
  }
  var exts = ['','.tsx','.ts','.jsx','.js','/index.tsx','/index.ts','/index.jsx','/index.js'];
  for (var i = 0; i < exts.length; i++) {
    var c = base + exts[i];
    if (pathSet.has(c)) return c;
  }
  return null;
}

// ─── FILE PARSING ─────────────────────────────────────────────────────────────

function parseFile(absPath, rootDir) {
  var src;
  try { src = fs.readFileSync(absPath, 'utf-8'); }
  catch (e) { return null; }

  var relPath = path.relative(rootDir, absPath).replace(/\\/g, '/');

  // Strip block + line comments (preserve line count)
  var stripped = src
    .replace(/\/\*[\s\S]*?\*\//g, function(m){ return ' '.repeat(m.length); })
    .replace(/\/\/[^\n]*/g, '');

  // Local imports
  var localImports = [];
  var importRe = /import\s[\s\S]*?from\s+['"]([^'"]+)['"]/g;
  var m;
  while ((m = importRe.exec(stripped)) !== null) {
    var s = m[1];
    if (s.startsWith('.') || s.startsWith('@/')) localImports.push(s);
  }
  // re-exports: export { X } from './Y'  AND  export * from './Y'
  var reExRe = /export\s+(?:\{[^}]*\}|\*(?:\s+as\s+\w+)?)\s+from\s+['"]([^'"]+)['"]/g;
  while ((m = reExRe.exec(stripped)) !== null) {
    var s2 = m[1];
    if (s2.startsWith('.') || s2.startsWith('@/')) localImports.push(s2);
  }

  // Named exports
  var exports = {};
  var expRe = /export\s+(?:default\s+)?(?:const|function|class|interface|type|enum|abstract\s+class)\s+(\w+)/g;
  while ((m = expRe.exec(stripped)) !== null) exports[m[1]] = true;
  var expBraceRe = /export\s+\{([^}]+)\}/g;
  while ((m = expBraceRe.exec(stripped)) !== null) {
    var parts = m[1].split(',');
    for (var i = 0; i < parts.length; i++) {
      var name = parts[i].trim().split(/\s+as\s+/).pop().trim();
      if (name && /^\w+$/.test(name)) exports[name] = true;
    }
  }

  // Hook that this file itself DEFINES (to exclude from its own callsite list)
  var definesHookMatch = stripped.match(/export\s+(?:default\s+)?(?:const|function)\s+(use[A-Z][A-Za-z0-9]*)/);
  var definesHook = definesHookMatch ? definesHookMatch[1] : null;

  // Custom hook calls — exclude built-ins AND the hook this file defines
  var hookCalls = {};
  var hookRe = /\b(use[A-Z][A-Za-z0-9]*)\s*\(/g;
  while ((m = hookRe.exec(stripped)) !== null) {
    var hname = m[1];
    if (!BUILTIN_HOOKS.has(hname) && hname !== definesHook) hookCalls[hname] = true;
  }

  // Does this file consume a React context (i.e. it IS a context-based hook)?
  var usesContext = /\buseContext\s*\(/.test(stripped);

  // Does this file own local state?
  var hasOwnState = /\buseState\s*\(|\buseReducer\s*\(/.test(stripped);

  // Unguarded console.log
  var allLogs     = (src.match(/console\.(log|warn)\s*\(/g) || []).length;
  var guardedLogs = (src.match(/__DEV__\s*&&[^\n]*console\.|if\s*\([^)]*__DEV__/g) || []).length;
  var unguardedLogs = Math.max(0, allLogs - guardedLogs);

  // TODOs / FIXMEs
  var todos = (src.match(/\/\/\s*(TODO|FIXME|HACK|XXX)[:\s]/gi) || []).length;

  // Async stubs
  var asyncStubs = (src.match(/async\s+\w+\s*\([^)]*\)\s*\{[\s\n\r]*return\s+(true|false|null|undefined)/g) || []).length;

  // Type-only file: exports only TypeScript interface/type declarations, no runtime code.
  // These can be used via structural typing without an explicit import, so a missing
  // import does NOT mean the file is dead — flag differently from DEAD_FILE.
  var hasRuntimeExport = /export\s+(?:default\s+)?(?:const|function|class|enum|abstract\s+class)\s+\w/.test(stripped);
  var hasTypeExport    = /export\s+(?:interface|type)\s+\w/.test(stripped);
  var typeOnly = !hasRuntimeExport && hasTypeExport;

  return {
    id:           relPath,
    relPath:      relPath,
    absPath:      absPath,
    type:         detectFileType(relPath),
    localImports: Array.from(new Set(localImports)),
    exports:      Object.keys(exports),
    hookCalls:    Object.keys(hookCalls),
    definesHook:  definesHook,
    usesContext:  usesContext,
    hasOwnState:  hasOwnState,
    typeOnly:     typeOnly,
    unguardedLogs: unguardedLogs,
    todos:        todos,
    asyncStubs:   asyncStubs,
    stateCount:   (stripped.match(/\buseState\s*\(/g) || []).length,
    loc:          src.split('\n').length,
    preview:      src.slice(0, 3000),
  };
}

// ─── ISSUE DETECTION ─────────────────────────────────────────────────────────

function detectIssues(parsedFiles, importedRelPaths) {
  var issues = [];

  // 1. DUAL_HOOK
  // Build: hookName → the file that defines it (so we can inspect its internals)
  var hookDefMap = {};
  for (var i = 0; i < parsedFiles.length; i++) {
    var f = parsedFiles[i];
    if (f.definesHook) hookDefMap[f.definesHook] = f;
  }

  var hookCallers = {};
  for (var i = 0; i < parsedFiles.length; i++) {
    var f = parsedFiles[i];
    for (var j = 0; j < f.hookCalls.length; j++) {
      var h = f.hookCalls[j];
      if (!hookCallers[h]) hookCallers[h] = [];
      hookCallers[h].push(f.relPath);
    }
  }

  var hookNames = Object.keys(hookCallers);
  for (var k = 0; k < hookNames.length; k++) {
    var hook = hookNames[k];
    var callers = hookCallers[hook];
    if (callers.length < 2) continue;

    // Look up the hook's definition to decide if it's a state-owning hook
    var defFile = hookDefMap[hook];
    if (defFile) {
      // Skip context consumer hooks: they wrap useContext → designed to be called everywhere
      if (defFile.usesContext) continue;
      // Skip if defined in a contexts/ folder (always shared by design)
      if (defFile.type === 'context') continue;
      // Skip if the hook has no own state — it's a pure computation hook, not stateful
      if (!defFile.hasOwnState) continue;
    } else {
      // Hook defined outside the project (e.g. third-party) — skip
      continue;
    }

    issues.push({
      type:          'DUAL_HOOK',
      severity:      'warning',
      hook:          hook,
      affectedFiles: callers,
      description:   '`' + hook + '` creates its own `useState` and is instantiated in **' + callers.length + ' files** — each call gets a separate, independent state',
      tip:           'If they need shared state, lift the hook to a common ancestor and pass the result down as props.',
    });
  }

  // 2. DEAD_FILE / TYPE_ONLY
  var entryPoints = { 'App.tsx':1,'App.ts':1,'index.ts':1,'index.tsx':1,'main.ts':1,'main.tsx':1,'_layout.tsx':1,'_layout.ts':1 };
  for (var i = 0; i < parsedFiles.length; i++) {
    var f = parsedFiles[i];
    if (f.exports.length === 0) continue;
    if (importedRelPaths[f.relPath]) continue;
    var base = path.basename(f.relPath);
    if (entryPoints[base]) continue;
    if (f.typeOnly) {
      // Only interface/type exports — TypeScript may resolve these structurally
      // without an explicit import statement. Flag separately, not as dead code.
      issues.push({
        type:          'TYPE_ONLY',
        severity:      'info',
        affectedFiles: [f.relPath],
        description:   '`' + f.relPath + '` exports only TypeScript interfaces/types and has **no explicit importers**',
        tip:           'TypeScript types can be used structurally without an explicit import. Verify before deleting.',
      });
    } else {
      issues.push({
        type:          'DEAD_FILE',
        severity:      'info',
        affectedFiles: [f.relPath],
        description:   '`' + f.relPath + '` exports symbols but is **never imported** anywhere in the project',
        tip:           'May be dead code or an orphaned feature.',
      });
    }
  }

  // 3. UNGUARDED_LOG
  for (var i = 0; i < parsedFiles.length; i++) {
    var f = parsedFiles[i];
    if (f.unguardedLogs < 3) continue;
    issues.push({
      type:          'UNGUARDED_LOG',
      severity:      'info',
      affectedFiles: [f.relPath],
      description:   f.unguardedLogs + ' unguarded `console.log/warn` calls in `' + path.basename(f.relPath) + '`',
      tip:           'Wrap with `if (__DEV__)` to strip from production bundles.',
    });
  }

  // 4. ASYNC_STUB
  for (var i = 0; i < parsedFiles.length; i++) {
    var f = parsedFiles[i];
    if (f.asyncStubs < 2) continue;
    issues.push({
      type:          'ASYNC_STUB',
      severity:      'info',
      affectedFiles: [f.relPath],
      description:   f.asyncStubs + ' async functions return a constant immediately in `' + path.basename(f.relPath) + '`',
      tip:           'These may be unimplemented stubs.',
    });
  }

  // 5. TODO/FIXME
  for (var i = 0; i < parsedFiles.length; i++) {
    var f = parsedFiles[i];
    if (f.todos < 2) continue;
    issues.push({
      type:          'TODO',
      severity:      'info',
      affectedFiles: [f.relPath],
      description:   f.todos + ' TODO/FIXME comments in `' + path.basename(f.relPath) + '`',
      tip:           'Address before shipping.',
    });
  }

  return issues;
}

// ─── MAIN ─────────────────────────────────────────────────────────────────────

var args       = process.argv.slice(2);
var jsonMode   = args.indexOf('--json') >= 0;
var positional = args.filter(function(a){ return a !== '--json'; });
var rootDir    = positional[0] ? path.resolve(positional[0]) : process.cwd();
var outputPath = positional[1]
  ? path.resolve(positional[1])
  : path.join(rootDir, 'react-inspector.html');

// In JSON mode: status lines go to stderr so stdout stays clean JSON.
var log = jsonMode
  ? function() { process.stderr.write(Array.prototype.slice.call(arguments).join(' ') + '\n'); }
  : function() { console.log.apply(console, arguments); };

log('\n[React Inspector] Scanning ' + rootDir + ' ...');
var allAbsPaths = walkDir(rootDir);
var pathSet     = new Set(allAbsPaths);
log('[React Inspector] ' + allAbsPaths.length + ' source files found');

var parsedFiles = allAbsPaths.map(function(f){ return parseFile(f, rootDir); }).filter(Boolean);
log('[React Inspector] ' + parsedFiles.length + ' files parsed');

// Build edges + track imported files
var edges            = [];
var importedRelPaths = {};
var fileByRel        = {};
for (var i = 0; i < parsedFiles.length; i++) {
  fileByRel[parsedFiles[i].relPath] = parsedFiles[i];
}

for (var i = 0; i < parsedFiles.length; i++) {
  var f = parsedFiles[i];
  for (var j = 0; j < f.localImports.length; j++) {
    var abs = resolveImport(f.localImports[j], f.absPath, rootDir, pathSet);
    if (!abs) continue;
    var rel = path.relative(rootDir, abs).replace(/\\/g, '/');
    if (!fileByRel[rel] || rel === f.relPath) continue;
    importedRelPaths[rel] = true;
    edges.push({ source: f.relPath, target: rel });
  }
}

// ── Test-file import scan ────────────────────────────────────────────────────
// Scan *.test.* / *.spec.* files and __tests__ directories for imports so that
// test utilities (e.g. test-utils.tsx) are not falsely flagged as DEAD_FILE.
// These files are NOT added as graph nodes — they only populate importedRelPaths.
function walkTestFiles(dir, out) {
  out = out || [];
  var entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
  catch (e) { return out; }
  var SKIP = new Set(['node_modules','.expo','dist','.git','build','coverage','.cache','ios','android','tools','.bridge']);
  for (var i = 0; i < entries.length; i++) {
    var e = entries[i];
    if (e.isDirectory()) {
      if (!SKIP.has(e.name) && e.name[0] !== '.') walkTestFiles(path.join(dir, e.name), out);
    } else if (SCAN_EXTS.has(path.extname(e.name))) {
      var n = e.name;
      var inTestDir = dir.replace(/\\/g, '/').indexOf('__tests__') >= 0 ||
                      dir.replace(/\\/g, '/').indexOf('__mocks__') >= 0;
      if (inTestDir || n.indexOf('.test.') >= 0 || n.indexOf('.spec.') >= 0) {
        out.push(path.join(dir, e.name));
      }
    }
  }
  return out;
}
var testFiles = walkTestFiles(rootDir);
var importRe2 = /import\s[\s\S]*?from\s+['"]([^'"]+)['"]/g;
for (var ti = 0; ti < testFiles.length; ti++) {
  var tsrc;
  try { tsrc = fs.readFileSync(testFiles[ti], 'utf-8'); } catch(e) { continue; }
  var tm;
  importRe2.lastIndex = 0;
  while ((tm = importRe2.exec(tsrc)) !== null) {
    var ts2 = tm[1];
    if (!ts2.startsWith('.') && !ts2.startsWith('@/')) continue;
    var tabs = resolveImport(ts2, testFiles[ti], rootDir, pathSet);
    if (!tabs) continue;
    var trel = path.relative(rootDir, tabs).replace(/\\/g, '/');
    importedRelPaths[trel] = true;
  }
}
// ────────────────────────────────────────────────────────────────────────────

var issues = detectIssues(parsedFiles, importedRelPaths);
log('[React Inspector] ' + issues.length + ' issues detected');

// Per-file issue index
var fileIssueMap = {};
for (var i = 0; i < issues.length; i++) {
  var iss = issues[i];
  for (var j = 0; j < (iss.affectedFiles || []).length; j++) {
    var fp = iss.affectedFiles[j];
    if (!fileIssueMap[fp]) fileIssueMap[fp] = [];
    fileIssueMap[fp].push(iss);
  }
}

var stats = { totalFiles: parsedFiles.length, byType: {}, totalEdges: edges.length, issuesByType: {} };
for (var i = 0; i < parsedFiles.length; i++) {
  var t = parsedFiles[i].type;
  stats.byType[t] = (stats.byType[t] || 0) + 1;
}
for (var i = 0; i < issues.length; i++) {
  var t = issues[i].type;
  stats.issuesByType[t] = (stats.issuesByType[t] || 0) + 1;
}

var graphData = {
  nodes: parsedFiles.map(function(f) {
    return {
      id:          f.relPath,
      label:       path.basename(f.relPath, path.extname(f.relPath)),
      type:        f.type,
      loc:         f.loc,
      stateCount:  f.stateCount,
      hasOwnState: f.hasOwnState,
      hookCalls:   f.hookCalls,
      exports:     f.exports,
      issues:      fileIssueMap[f.relPath] || [],
      todos:       f.todos,
      preview:     f.preview,
    };
  }),
  edges:       edges,
  issues:      issues,
  stats:       stats,
  rootDir:     rootDir,
  generatedAt: new Date().toISOString(),
};

// ─── HTML GENERATION ──────────────────────────────────────────────────────────
// NOTE: getClientScript() is a SEPARATE function so its template literal
//       does not nest inside generateHTML. Inner JS template literals
//       inside getClientScript are escaped as \` and \${ so Node outputs
//       them as literal characters for the browser to evaluate.

function getClientScript(jsonPayload) {
  // Each \` in this template literal becomes a literal backtick in the HTML output.
  // Each \${ becomes a literal ${ for the browser to evaluate.
  return 'const DATA = ' + jsonPayload + ';\n' +
    getD3Code();
}

function getD3Code() {
  var lines = [
    'const TYPE_COLOR = {',
    '  component:"#3b82f6", hook:"#a855f7", service:"#22c55e",',
    '  context:"#f97316", util:"#6b7280", nav:"#94a3b8", other:"#4b5563"',
    '};',
    'const TYPE_LABEL = {',
    '  component:"Components", hook:"Hooks", service:"Services",',
    '  context:"Contexts", util:"Utils / Types", nav:"Navigators", other:"Other"',
    '};',

    // Stats
    '(function() {',
    '  var s = DATA.stats;',
    '  document.getElementById("st-components").textContent = s.byType.component || 0;',
    '  document.getElementById("st-hooks").textContent      = s.byType.hook      || 0;',
    '  document.getElementById("st-services").textContent   = s.byType.service   || 0;',
    '  document.getElementById("st-contexts").textContent   = s.byType.context   || 0;',
    '  document.getElementById("st-issues").textContent     = DATA.issues.length;',
    '  document.getElementById("issue-count").textContent   = "(" + DATA.issues.length + ")";',
    '})();',

    // Markdown renderer (no template literals)
    'function renderMd(str) {',
    '  return str',
    '    .replace(/`([^`]+)`/g, function(_,t){ return "<code>" + t + "</code>"; })',
    '    .replace(/\\*\\*([^*]+)\\*\\*/g, function(_,t){ return "<strong>" + t + "</strong>"; });',
    '}',

    // Issue sidebar
    'var filterType = "";',
    'function renderIssueList(issues) {',
    '  var el = document.getElementById("issue-list");',
    '  if (!issues.length) { el.innerHTML = \'<div class="no-issues">No issues found ✓</div>\'; return; }',
    '  el.innerHTML = issues.map(function(iss, i) {',
    '    var files = (iss.affectedFiles || []).map(function(f) {',
    '      var short = f.split("/").slice(-2).join("/");',
    '      return \'<span class="ifile">\' + short + "</span>";',
    '    }).join("");',
    '    return \'<div class="issue-card sev-\' + iss.severity + \'" onclick="highlightIssue(\' + i + \')">\' +',
    '      \'<div class="itype">\' + iss.type.replace(/_/g," ") + (iss.hook ? " · " + iss.hook : "") + "</div>" +',
    '      \'<div class="idesc">\' + renderMd(iss.description) + "</div>" +',
    '      (iss.tip ? \'<div class="itip">\u{1F4A1} \' + iss.tip + "</div>" : "") +',
    '      \'<div class="ifiles">\' + files + "</div>" +',
    '      "</div>";',
    '  }).join("");',
    '}',
    'renderIssueList(DATA.issues);',

    'document.getElementById("filter-type").addEventListener("change", function(e) {',
    '  filterType = e.target.value;',
    '  var filtered = filterType ? DATA.issues.filter(function(i){ return i.type === filterType; }) : DATA.issues;',
    '  renderIssueList(filtered);',
    '  if (filterType) highlightByType(filterType); else clearHighlight();',
    '});',

    'document.getElementById("search").addEventListener("input", function(e) {',
    '  searchNodes(e.target.value.toLowerCase());',
    '});',

    // ── shared infra ──
    'var canvas  = document.getElementById("canvas");',
    'var W = canvas.clientWidth, H = canvas.clientHeight;',
    'var svg = d3.select("#graph");',
    'var g   = svg.append("g");',
    'var zoom = d3.zoom().scaleExtent([0.04, 6]).on("zoom", function(e){ g.attr("transform", e.transform); });',
    'svg.call(zoom);',
    'var tooltip = document.getElementById("tooltip");',
    'var viewMode = "force";', // "force" | "mindmap"
    'var sim, linkSel, nodeSel;',

    // ── shared helpers ──
    'function nodeR(d) { return Math.max(5, Math.min(18, Math.sqrt(d.loc || 1) * 0.7)); }',
    'function esc(s) { return String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;"); }',

    'function showTooltip(e, d) {',
    '  var ht = "<div class=\'tname\'>" + d.label + "</div>" +',
    '    "<div class=\'tmeta\'>Type: " + d.type + "<br>Lines: " + d.loc +',
    '    (d.hookCalls && d.hookCalls.length ? "<br>Hooks: " + d.hookCalls.join(", ") : "") +',
    '    (d.stateCount ? "<br>useState \xd7 " + d.stateCount : "") + "</div>" +',
    '    (d.issues && d.issues.length ? "<div class=\'tissue\'>⚠ " + d.issues.length + " issue" + (d.issues.length>1?"s":"") + "</div>" : "");',
    '  tooltip.innerHTML = ht; tooltip.style.display = "block";',
    '}',
    'function moveTooltip(e) {',
    '  var r = canvas.getBoundingClientRect();',
    '  var x = e.clientX - r.left + 12, y = e.clientY - r.top + 12;',
    '  if (x + 270 > W) x -= 285;',
    '  tooltip.style.left = x + "px"; tooltip.style.top = y + "px";',
    '}',

    // ── detail panel ──
    'function showDetail(d) {',
    '  var col = TYPE_COLOR[d.type] || "#4b5563";',
    '  var html = "<h2>" + esc(d.label) + "</h2>" +',
    '    "<span class=\'detail-type\' style=\'background:" + col + "22;color:" + col + "\'>" + d.type + "</span>" +',
    '    "<div class=\'detail-meta\'><b>File:</b> " + esc(d.id) + "<br><b>Lines:</b> " + d.loc + (d.stateCount ? "<br><b>useState:</b> \xd7"+d.stateCount : "") + "</div>";',
    '  if (d.exports && d.exports.length)',
    '    html += "<div class=\'detail-section\'><h3>Exports</h3>" + d.exports.slice(0,20).map(function(e){ return "<span class=\'detail-tag\'>" + esc(e) + "</span>"; }).join("") + "</div>";',
    '  if (d.hookCalls && d.hookCalls.length)',
    '    html += "<div class=\'detail-section\'><h3>Hooks used</h3>" + d.hookCalls.map(function(h){ return "<span class=\'detail-tag\' style=\'color:#c4b5fd\'>" + esc(h) + "</span>"; }).join("") + "</div>";',
    '  if (d.issues && d.issues.length)',
    '    html += "<div class=\'detail-section\'><h3>Issues</h3>" + d.issues.map(function(i){ return "<div class=\'detail-issue sev-"+i.severity+"\'>" + renderMd(i.description) + "</div>"; }).join("") + "</div>";',
    '  if (d.preview)',
    '    html += "<div class=\'detail-section\'><h3>Preview</h3><pre>" + esc(d.preview.slice(0,1200)) + "</pre></div>";',
    '  document.getElementById("detail-content").innerHTML = html;',
    '  document.getElementById("detail").classList.add("open");',
    '}',
    'function closeDetail() { document.getElementById("detail").classList.remove("open"); }',
    'document.getElementById("detail-close").addEventListener("click", closeDetail);',

    // ── highlight / search (force mode only) ──
    'function highlightIssue(idx) {',
    '  if (viewMode !== "force") return;',
    '  var filtered = filterType ? DATA.issues.filter(function(i){ return i.type === filterType; }) : DATA.issues;',
    '  var iss = filtered[idx]; if (!iss) return;',
    '  document.querySelectorAll(".issue-card").forEach(function(el,i){ el.classList.toggle("active", i===idx); });',
    '  var affected = {};',
    '  (iss.affectedFiles||[]).forEach(function(f){ affected[f]=true; });',
    '  if (nodeSel) nodeSel.classed("faded", function(d){ return Object.keys(affected).length > 0 && !affected[d.id]; });',
    '  if (linkSel) linkSel.classed("highlight", function(d){ return affected[d.source.id] && affected[d.target.id]; });',
    '  if (iss.affectedFiles && iss.affectedFiles.length > 0) {',
    '    var node = DATA.nodes.find(function(n){ return n.id === iss.affectedFiles[0]; });',
    '    if (node && node.x != null) {',
    '      var sc = 1.5;',
    '      svg.transition().duration(500).call(zoom.transform,',
    '        d3.zoomIdentity.translate(W/2 - node.x*sc, H/2 - node.y*sc).scale(sc));',
    '    }',
    '  }',
    '}',
    'window.highlightIssue = highlightIssue;',

    'function highlightByType(type) {',
    '  if (viewMode !== "force") return;',
    '  var issFiles = {};',
    '  DATA.issues.filter(function(i){ return i.type===type; })',
    '    .forEach(function(i){ (i.affectedFiles||[]).forEach(function(f){ issFiles[f]=true; }); });',
    '  if (nodeSel) nodeSel.classed("faded", function(d){ return Object.keys(issFiles).length > 0 && !issFiles[d.id]; });',
    '  if (linkSel) linkSel.classed("highlight", false);',
    '}',

    'function clearHighlight() {',
    '  if (nodeSel) nodeSel.classed("faded", false);',
    '  if (linkSel) linkSel.classed("highlight", false);',
    '  document.querySelectorAll(".issue-card").forEach(function(el){ el.classList.remove("active"); });',
    '}',

    'function searchNodes(q) {',
    '  if (viewMode !== "force" || !nodeSel) return;',
    '  if (!q) { clearHighlight(); return; }',
    '  nodeSel.classed("faded", function(d){',
    '    return !d.id.toLowerCase().includes(q) && !d.label.toLowerCase().includes(q);',
    '  });',
    '}',

    // ── FORCE GRAPH ──
    'function renderForce() {',
    '  viewMode = "force";',
    '  g.selectAll("*").remove();',
    '  if (sim) sim.stop();',

    '  sim = d3.forceSimulation(DATA.nodes)',
    '    .force("link", d3.forceLink(DATA.edges).id(function(d){ return d.id; }).distance(70).strength(0.3))',
    '    .force("charge", d3.forceManyBody().strength(-220))',
    '    .force("center", d3.forceCenter(W/2, H/2))',
    '    .force("collision", d3.forceCollide().radius(function(d){ return nodeR(d) + 9; }));',

    // Build a fast node-type map for semantic edge coloring (used before D3 resolves sources)
    '  var fNodeTypeMap = {};',
    '  DATA.nodes.forEach(function(n){ fNodeTypeMap[n.id] = n.type; });',
    '  linkSel = g.append("g").attr("class","links")',
    '    .selectAll("line").data(DATA.edges).join("line")',
    '    .attr("class","link")',
    '    .attr("stroke", function(e) {',
    '      var st = e.source && e.source.type ? e.source.type : (fNodeTypeMap[e.source] || "");',
    '      var tt = e.target && e.target.type ? e.target.type : (fNodeTypeMap[e.target] || "");',
    '      if (tt === "context") return "rgba(249,115,22,0.50)";',
    '      if (st === "component" && tt === "hook") return "rgba(168,85,247,0.50)";',
    '      if (st === "hook" && tt === "service") return "rgba(34,197,94,0.50)";',
    '      return "#1e2a3a";',
    '    })',
    '    .attr("stroke-opacity", 0.7);',

    '  nodeSel = g.append("g").attr("class","nodes")',
    '    .selectAll("g").data(DATA.nodes).join("g")',
    '    .attr("class","node")',
    '    .call(d3.drag()',
    '      .on("start", function(e,d){ if(!e.active) sim.alphaTarget(0.3).restart(); d.fx=d.x; d.fy=d.y; })',
    '      .on("drag",  function(e,d){ d.fx=e.x; d.fy=e.y; })',
    '      .on("end",   function(e,d){ if(!e.active) sim.alphaTarget(0); d.fx=null; d.fy=null; })',
    '    );',

    '  nodeSel.append("circle")',
    '    .attr("r", nodeR)',
    '    .attr("fill", function(d){ return TYPE_COLOR[d.type] || "#4b5563"; })',
    '    .attr("stroke", function(d){ return d.issues.length ? "#ef4444" : "rgba(255,255,255,0.12)"; })',
    '    .attr("stroke-width", function(d){ return d.issues.length ? 2.5 : 1.5; });',

    '  nodeSel.filter(function(d){ return d.issues.length > 0; })',
    '    .append("circle").attr("class","issue-ring")',
    '    .attr("r", function(d){ return nodeR(d) + 5; });',

    '  nodeSel.append("text")',
    '    .attr("x", function(d){ return nodeR(d) + 4; })',
    '    .attr("y", "0.35em")',
    '    .text(function(d){ return d.label; })',
    '    .attr("font-size","9px");',

    '  nodeSel',
    '    .on("mouseover", function(e, d){ showTooltip(e, d); })',
    '    .on("mousemove", moveTooltip)',
    '    .on("mouseout",  function(){ tooltip.style.display = "none"; })',
    '    .on("click",     function(e, d){ e.stopPropagation(); showDetail(d); });',

    '  svg.on("click", function(){ clearHighlight(); closeDetail(); });',

    '  sim.on("tick", function() {',
    '    linkSel',
    '      .attr("x1", function(d){ return d.source.x; }).attr("y1", function(d){ return d.source.y; })',
    '      .attr("x2", function(d){ return d.target.x; }).attr("y2", function(d){ return d.target.y; });',
    '    nodeSel.attr("transform", function(d){ return "translate("+d.x+","+d.y+")"; });',
    '  });',
    '  document.getElementById("btn-cluster").style.display = "";',
    '}',

    // ── MIND MAP ──
    'var TYPE_ORDER_MM = ["component","hook","service","context","nav","util","other"];',

    'function buildMindMapData() {',
    '  var groups = {};',
    '  DATA.nodes.forEach(function(n){ if (!groups[n.type]) groups[n.type]=[]; groups[n.type].push(n); });',
    '  var children = [];',
    '  TYPE_ORDER_MM.forEach(function(t) {',
    '    if (!groups[t] || !groups[t].length) return;',
    '    var sorted = groups[t].slice().sort(function(a,b){ return a.label.localeCompare(b.label); });',
    '    var MAX = 25;',
    '    var items = sorted.slice(0, MAX).map(function(n){',
    '      return { name: n.label, nodeData: n, issueCount: n.issues.length };',
    '    });',
    '    if (sorted.length > MAX)',
    '      items.push({ name: "… "+(sorted.length-MAX)+" more", nodeData: null, issueCount: 0 });',
    '    children.push({ name: (TYPE_LABEL[t]||t) + " (" + sorted.length + ")", groupType: t, children: items });',
    '  });',
    '  return { name: DATA.rootDir.split(/[\\/]/).pop() || "Project", children: children };',
    '}',

    'function renderMindMap() {',
    '  viewMode = "mindmap";',
    '  g.selectAll("*").remove();',
    '  if (sim) sim.stop();',
    '  nodeSel = null; linkSel = null;',
    '  svg.on("click", function(){ closeDetail(); });',
    '  document.getElementById("btn-cluster").style.display = "none";',

    '  var root = d3.hierarchy(buildMindMapData());',

    // Node spacing: [vertical gap between leaves, horizontal depth step]
    '  var LEAF_H = 22, DEPTH_W = 230;',
    '  d3.tree().nodeSize([LEAF_H, DEPTH_W])(root);',

    // Vertical centering
    '  var allNodes = root.descendants();',
    '  var minX = d3.min(allNodes, function(d){ return d.x; });',
    '  var maxX = d3.max(allNodes, function(d){ return d.x; });',
    '  var treeH = maxX - minX;',
    '  var offY = H/2 - treeH/2 - minX;',
    '  var offX = 60;',

    // Resolve branch color: walk up to depth-1 ancestor
    '  function branchColor(d) {',
    '    var n = d;',
    '    while (n.depth > 1) n = n.parent;',
    '    return n.data.groupType ? (TYPE_COLOR[n.data.groupType] || "#6b7280") : "#6b7280";',
    '  }',

    // Bezier link path (S-curve like the screenshot)
    '  function bezierPath(d) {',
    '    var sx = d.source.y + offX, sy = d.source.x + offY;',
    '    var tx = d.target.y + offX, ty = d.target.x + offY;',
    '    var mx = (sx + tx) / 2;',
    '    return "M"+sx+","+sy + "C"+mx+","+sy+" "+mx+","+ty+" "+tx+","+ty;',
    '  }',

    // Draw links
    '  g.append("g").selectAll("path").data(root.links()).join("path")',
    '    .attr("fill","none")',
    '    .attr("stroke", function(d){ return branchColor(d.target); })',
    '    .attr("stroke-width", function(d){ return d.source.depth===0 ? 3 : d.source.depth===1 ? 2 : 1.5; })',
    '    .attr("stroke-opacity", function(d){ return d.source.depth===0 ? 0.9 : 0.7; })',
    '    .attr("d", bezierPath);',

    // Draw nodes
    '  var ng = g.append("g").selectAll("g").data(allNodes).join("g")',
    '    .attr("transform", function(d){ return "translate("+(d.y+offX)+","+(d.x+offY)+")"; });',

    // Root pill
    '  ng.filter(function(d){ return d.depth === 0; })',
    '    .append("rect")',
    '    .attr("x",-52).attr("y",-13).attr("width",104).attr("height",26)',
    '    .attr("rx",13).attr("fill","#1e1e2e").attr("stroke","#6366f1").attr("stroke-width",2);',

    '  ng.filter(function(d){ return d.depth === 0; })',
    '    .append("text")',
    '    .attr("text-anchor","middle").attr("y","0.38em")',
    '    .attr("fill","#f8fafc").attr("font-size",13).attr("font-weight",700)',
    '    .text(function(d){ return d.data.name; });',

    // Category circles + labels (depth 1)
    '  ng.filter(function(d){ return d.depth === 1; })',
    '    .append("circle")',
    '    .attr("r",9)',
    '    .attr("fill", function(d){ return TYPE_COLOR[d.data.groupType] || "#6b7280"; })',
    '    .attr("fill-opacity",0.25)',
    '    .attr("stroke", function(d){ return TYPE_COLOR[d.data.groupType] || "#6b7280"; })',
    '    .attr("stroke-width",2);',

    '  ng.filter(function(d){ return d.depth === 1; })',
    '    .append("text")',
    '    .attr("x",-16).attr("text-anchor","end").attr("y","0.38em")',
    '    .attr("fill", function(d){ return TYPE_COLOR[d.data.groupType] || "#94a3b8"; })',
    '    .attr("font-size",12).attr("font-weight",700)',
    '    .text(function(d){ return d.data.name; });',

    // Leaf circles + checkbox + label (depth 2)
    '  var leaves = ng.filter(function(d){ return d.depth >= 2; })',
    '    .style("cursor", function(d){ return d.data.nodeData ? "pointer" : "default"; })',
    '    .on("click", function(e, d){',
    '      if (!d.data.nodeData) return;',
    '      e.stopPropagation(); showDetail(d.data.nodeData);',
    '    })',
    '    .on("mouseover", function(e, d){',
    '      if (!d.data.nodeData) return;',
    '      showTooltip(e, d.data.nodeData);',
    '    })',
    '    .on("mousemove", moveTooltip)',
    '    .on("mouseout", function(){ tooltip.style.display = "none"; });',

    // Checkbox circle
    '  leaves.append("circle")',
    '    .attr("r",5)',
    '    .attr("cx",0).attr("cy",0)',
    '    .attr("fill", function(d){ return d.data.issueCount > 0 ? "rgba(239,68,68,0.2)" : "rgba(255,255,255,0.05)"; })',
    '    .attr("stroke", function(d){ return d.data.issueCount > 0 ? "#ef4444" : branchColor(d); })',
    '    .attr("stroke-width",1.5);',

    // Checkmark for files with NO issues (like checked items in the screenshot)
    '  leaves.filter(function(d){ return d.data.issueCount === 0 && d.data.nodeData; })',
    '    .append("text")',
    '    .attr("x",0).attr("y","0.38em")',
    '    .attr("text-anchor","middle")',
    '    .attr("font-size",7).attr("fill", function(d){ return branchColor(d); })',
    '    .text("✓");',

    // Issue dot for files with issues
    '  leaves.filter(function(d){ return d.data.issueCount > 0; })',
    '    .append("text")',
    '    .attr("x",0).attr("y","0.42em")',
    '    .attr("text-anchor","middle")',
    '    .attr("font-size",7).attr("fill","#ef4444")',
    '    .text("!");',

    // File label
    '  leaves.append("text")',
    '    .attr("x",10).attr("y","0.38em")',
    '    .attr("fill", function(d){ return d.data.issueCount > 0 ? "#fca5a5" : "#cbd5e1"; })',
    '    .attr("font-size",10).attr("font-weight", function(d){ return d.data.issueCount > 0 ? 600 : 400; })',
    '    .text(function(d){ return d.data.name; });',

    // Issue count badge
    '  leaves.filter(function(d){ return d.data.issueCount > 0; })',
    '    .append("text")',
    '    .attr("x", function(d){ return 14 + d.data.name.length * 5.5; })',
    '    .attr("y","0.38em")',
    '    .attr("fill","#ef4444").attr("font-size",9)',
    '    .text(function(d){ return "⚠"; });',

    // Underline (like the screenshot)
    '  leaves.append("line")',
    '    .attr("x1",10).attr("x2", function(d){ return 10 + d.data.name.length * 5.5 + (d.data.issueCount ? 14 : 0); })',
    '    .attr("y1",7).attr("y2",7)',
    '    .attr("stroke", function(d){ return branchColor(d); })',
    '    .attr("stroke-width",0.8).attr("stroke-opacity",0.4);',

    // Auto-fit the tree
    '  var bbox = g.node().getBBox();',
    '  var scale = Math.min(0.95, Math.min(W / (bbox.width + 40), H / (bbox.height + 40)));',
    '  var tx = (W - bbox.width * scale) / 2 - bbox.x * scale;',
    '  var ty = (H - bbox.height * scale) / 2 - bbox.y * scale;',
    '  svg.transition().duration(400)',
    '    .call(zoom.transform, d3.zoomIdentity.translate(tx, ty).scale(scale));',
    '}',

    // ── PIPELINE (semantic architectural layers) ──
    'function renderPipeline() {',
    '  viewMode = "pipeline";',
    '  g.selectAll("*").remove();',
    '  if (sim) sim.stop();',
    '  nodeSel = null; linkSel = null;',
    '  svg.on("click", function(){ closeDetail(); });',
    '  document.getElementById("btn-cluster").style.display = "none";',

    '  var CARD_W = 152, CARD_H = 46, COL_GAP = 56, ROW_GAP = 9;',
    '  var HEADER_H = 38;',

    // ── Semantic layer definitions (left → right = Navigators → Utils) ──
    '  var LAYERS = [',
    '    { id:"nav",       label:"Navigators",   color:"#94a3b8", bg:"rgba(30,41,59,0.55)" },',
    '    { id:"screen",    label:"Screens",      color:"#60a5fa", bg:"rgba(23,32,51,0.55)" },',
    '    { id:"component", label:"Components",   color:"#3b82f6", bg:"rgba(15,30,51,0.55)" },',
    '    { id:"statehook", label:"State Hooks",  color:"#c084fc", bg:"rgba(30,16,48,0.55)" },',
    '    { id:"hook",      label:"Hooks",        color:"#a855f7", bg:"rgba(22,13,42,0.55)" },',
    '    { id:"service",   label:"Services",     color:"#22c55e", bg:"rgba(13,31,18,0.55)" },',
    '    { id:"context",   label:"Contexts",     color:"#f97316", bg:"rgba(31,18,8,0.55)"  },',
    '    { id:"util",      label:"Utils / Types",color:"#6b7280", bg:"rgba(17,24,39,0.55)" },',
    '  ];',

    // Classify each node into a semantic layer index (first match wins)
    '  function semLayer(n) {',
    '    if (n.type === "nav") return 0;',
    '    if (n.type === "component" && (',
    '      n.id.toLowerCase().indexOf("screen") >= 0 ||',
    '      n.label.toLowerCase().indexOf("screen") >= 0)) return 1;',
    '    if (n.type === "component") return 2;',
    '    if (n.type === "hook" && n.hasOwnState) return 3;',
    '    if (n.type === "hook") return 4;',
    '    if (n.type === "service") return 5;',
    '    if (n.type === "context") return 6;',
    '    return 7;',
    '  }',

    // Connection count per node for sorting within column
    '  var inDeg = {}, outDeg = {};',
    '  DATA.nodes.forEach(function(n){ inDeg[n.id] = 0; outDeg[n.id] = 0; });',
    '  DATA.edges.forEach(function(e) {',
    '    var s = (e.source && e.source.id) ? e.source.id : e.source;',
    '    var t = (e.target && e.target.id) ? e.target.id : e.target;',
    '    if (outDeg[s] !== undefined) outDeg[s]++;',
    '    if (inDeg[t]  !== undefined) inDeg[t]++;',
    '  });',

    // Bucket nodes into 8 semantic columns
    '  var semGroups = [[],[],[],[],[],[],[],[]];',
    '  DATA.nodes.forEach(function(n){ semGroups[semLayer(n)].push(n); });',
    '  semGroups.forEach(function(grp) {',
    '    grp.sort(function(a,b){',
    '      return (outDeg[b.id]+inDeg[b.id]) - (outDeg[a.id]+inDeg[a.id]);',
    '    });',
    '  });',

    // Assign positions: one column per non-empty semantic layer
    '  var MAX_PER_COL = 14;',
    '  var nodePos = {};',
    '  var visibleCols = [];',
    '  var colX = 40;',
    '  LAYERS.forEach(function(layer, li) {',
    '    var grp = semGroups[li].slice(0, MAX_PER_COL);',
    '    if (grp.length === 0) return;',
    '    var totalH = grp.length * (CARD_H + ROW_GAP) - ROW_GAP;',
    '    var startY = H / 2 - totalH / 2 + HEADER_H;',
    '    grp.forEach(function(n, i) {',
    '      nodePos[n.id] = { x: colX, y: startY + i * (CARD_H + ROW_GAP) };',
    '    });',
    '    visibleCols.push({ layer: layer, li: li, x: colX, grp: grp, totalH: totalH, startY: startY });',
    '    colX += CARD_W + COL_GAP;',
    '  });',

    // topSet = nodes that received a position (used to filter edges)
    '  var topSet = {};',
    '  Object.keys(nodePos).forEach(function(id){ topSet[id] = true; });',

    // ── Barycenter crossing-reduction (Sugiyama step 3, 4 passes) ──────────
    // For each node, compute the average Y of its neighbours in adjacent
    // columns, then re-sort each column by that value.  This pulls connected
    // nodes to the same vertical level so edges stay short and parallel.
    '  var bcEdges = DATA.edges.map(function(e){',
    '    return { s:(e.source&&e.source.id)?e.source.id:e.source,',
    '             t:(e.target&&e.target.id)?e.target.id:e.target };',
    '  }).filter(function(e){ return topSet[e.s] && topSet[e.t]; });',

    '  for (var _pass = 0; _pass < 4; _pass++) {',
    '    visibleCols.forEach(function(col) {',
    '      var bary = {};',
    '      col.grp.forEach(function(n) {',
    '        var ysum = 0, cnt = 0;',
    '        bcEdges.forEach(function(e) {',
    '          if (e.s === n.id && nodePos[e.t]) { ysum += nodePos[e.t].y; cnt++; }',
    '          if (e.t === n.id && nodePos[e.s]) { ysum += nodePos[e.s].y; cnt++; }',
    '        });',
    '        bary[n.id] = cnt > 0 ? ysum / cnt : (nodePos[n.id] ? nodePos[n.id].y : 9999);',
    '      });',
    '      col.grp.sort(function(a, b){ return bary[a.id] - bary[b.id]; });',
    '      var _totalH = col.grp.length * (CARD_H + ROW_GAP) - ROW_GAP;',
    '      var _startY = H / 2 - _totalH / 2 + HEADER_H;',
    '      col.grp.forEach(function(n, i){',
    '        nodePos[n.id] = { x: nodePos[n.id].x, y: _startY + i * (CARD_H + ROW_GAP) };',
    '      });',
    '    });',
    '  }',
    // ── End barycenter ────────────────────────────────────────────────────────

    // --- Dot-grid background ---
    '  var defs = g.append("defs");',
    '  var pat = defs.append("pattern").attr("id","dotgrid-pip")',
    '    .attr("width",24).attr("height",24).attr("patternUnits","userSpaceOnUse");',
    '  pat.append("circle").attr("cx",1).attr("cy",1).attr("r",1)',
    '    .attr("fill","#1e2a3a").attr("fill-opacity",0.85);',
    '  g.append("rect")',
    '    .attr("x",-9000).attr("y",-9000).attr("width",20000).attr("height",20000)',
    '    .attr("fill","url(#dotgrid-pip)");',

    // --- Arrow markers (default + semantic colours) ---
    '  var ARROW_DEFS = [',
    '    { id:"arr-default", color:"#475569" },',
    '    { id:"arr-purple",  color:"#a855f7" },',
    '    { id:"arr-green",   color:"#22c55e" },',
    '    { id:"arr-orange",  color:"#f97316" },',
    '  ];',
    '  ARROW_DEFS.forEach(function(ad) {',
    '    var mk = defs.append("marker").attr("id", ad.id)',
    '      .attr("viewBox","0 0 8 8").attr("refX",7).attr("refY",4)',
    '      .attr("markerWidth",6).attr("markerHeight",6).attr("orient","auto");',
    '    mk.append("path").attr("d","M0,0 L8,4 L0,8 Z").attr("fill", ad.color);',
    '  });',

    // --- Column lane backgrounds + header labels ---
    '  visibleCols.forEach(function(col) {',
    '    var laneY = col.startY - HEADER_H - 8;',
    '    var laneH = col.totalH + HEADER_H + 16;',
    '    g.append("rect")',
    '      .attr("x", col.x - 8).attr("y", laneY)',
    '      .attr("width", CARD_W + 16).attr("height", laneH)',
    '      .attr("rx", 7)',
    '      .attr("fill", col.layer.bg)',
    '      .attr("stroke", col.layer.color).attr("stroke-opacity", 0.18).attr("stroke-width", 1);',
    '    g.append("text")',
    '      .attr("x", col.x + CARD_W / 2).attr("y", laneY + HEADER_H * 0.62)',
    '      .attr("text-anchor","middle")',
    '      .attr("font-size",10).attr("font-weight",700)',
    '      .attr("fill", col.layer.color)',
    '      .text(col.layer.label + " (" + semGroups[col.li].length + ")");',
    '    if (semGroups[col.li].length > MAX_PER_COL) {',
    '      g.append("text")',
    '        .attr("x", col.x + CARD_W / 2).attr("y", laneY + HEADER_H * 0.62 + 12)',
    '        .attr("text-anchor","middle")',
    '        .attr("font-size",8).attr("fill", col.layer.color).attr("fill-opacity",0.5)',
    '        .text("top " + MAX_PER_COL + " of " + semGroups[col.li].length);',
    '    }',
    '  });',

    // --- Edges with semantic colours ---
    '  var pipNodeTypeMap = {};',
    '  DATA.nodes.forEach(function(n){ pipNodeTypeMap[n.id] = n.type; });',
    '  function edgeStroke(e) {',
    '    var s = (e.source && e.source.id) ? e.source.id : e.source;',
    '    var t = (e.target && e.target.id) ? e.target.id : e.target;',
    '    var st = pipNodeTypeMap[s] || "", tt = pipNodeTypeMap[t] || "";',
    '    if (tt === "context") return "rgba(249,115,22,0.65)";',
    '    if (st === "component" && tt === "hook") return "rgba(168,85,247,0.65)";',
    '    if (st === "hook" && tt === "service") return "rgba(34,197,94,0.65)";',
    '    return "rgba(71,85,105,0.55)";',
    '  }',
    '  function edgeArrow(e) {',
    '    var s = (e.source && e.source.id) ? e.source.id : e.source;',
    '    var t = (e.target && e.target.id) ? e.target.id : e.target;',
    '    var st = pipNodeTypeMap[s] || "", tt = pipNodeTypeMap[t] || "";',
    '    if (tt === "context") return "url(#arr-orange)";',
    '    if (st === "component" && tt === "hook") return "url(#arr-purple)";',
    '    if (st === "hook" && tt === "service") return "url(#arr-green)";',
    '    return "url(#arr-default)";',
    '  }',
    '  var pipEdges = DATA.edges.filter(function(e) {',
    '    var s = (e.source && e.source.id) ? e.source.id : e.source;',
    '    var t = (e.target && e.target.id) ? e.target.id : e.target;',
    '    return topSet[s] && topSet[t] && nodePos[s] && nodePos[t];',
    '  });',
    // Edge opacity: short/local connections bright, long-range ones faded
    '  function edgeOpacity(e) {',
    '    var s = (e.source && e.source.id) ? e.source.id : e.source;',
    '    var t = (e.target && e.target.id) ? e.target.id : e.target;',
    '    var sp = nodePos[s], tp = nodePos[t];',
    '    if (!sp || !tp) return 0.3;',
    '    var dy = Math.abs(sp.y - tp.y);',
    '    var dx = Math.abs(sp.x - tp.x);',
    '    // short vertical distance → bright; long crossing → faded',
    '    return Math.max(0.12, 0.75 - (dy / (H * 0.45)) * 0.55 - (dx / (CARD_W * 6)) * 0.1);',
    '  }',

    '  g.append("g").selectAll("path").data(pipEdges).join("path")',
    '    .attr("fill","none")',
    '    .attr("stroke", edgeStroke)',
    '    .attr("stroke-width", function(e) {',
    '      var s = (e.source && e.source.id) ? e.source.id : e.source;',
    '      var t = (e.target && e.target.id) ? e.target.id : e.target;',
    '      var sp = nodePos[s], tp = nodePos[t];',
    '      if (!sp || !tp) return 1;',
    '      return Math.abs(sp.y - tp.y) < CARD_H * 2 ? 1.8 : 1;',
    '    })',
    '    .attr("stroke-opacity", edgeOpacity)',
    '    .attr("marker-end", edgeArrow)',
    '    .attr("d", function(e) {',
    '      var s = (e.source && e.source.id) ? e.source.id : e.source;',
    '      var t = (e.target && e.target.id) ? e.target.id : e.target;',
    '      var sp = nodePos[s], tp = nodePos[t];',
    '      var sx = sp.x + CARD_W, sy = sp.y + CARD_H/2;',
    '      var tx2 = tp.x,        ty2 = tp.y + CARD_H/2;',
    '      var mx = (sx + tx2) / 2;',
    '      return "M"+sx+","+sy+"C"+mx+","+sy+" "+mx+","+ty2+" "+tx2+","+ty2;',
    '    });',

    // --- Node cards ---
    '  var topNodes = DATA.nodes.filter(function(n){ return topSet[n.id] && nodePos[n.id]; });',
    '  var pnodes = g.append("g").selectAll("g").data(topNodes).join("g")',
    '    .attr("transform", function(d){ var p = nodePos[d.id]; return "translate("+p.x+","+p.y+")"; })',
    '    .style("cursor","pointer")',
    '    .on("click", function(e, d){ e.stopPropagation(); showDetail(d); })',
    '    .on("mouseover", function(e, d){ showTooltip(e, d); })',
    '    .on("mousemove", moveTooltip)',
    '    .on("mouseout", function(){ tooltip.style.display="none"; });',

    // Card bg
    '  pnodes.append("rect")',
    '    .attr("width",CARD_W).attr("height",CARD_H).attr("rx",5)',
    '    .attr("fill","#0c1220")',
    '    .attr("stroke", function(d){ return d.issues.length ? "#ef4444" : "#1e293b"; })',
    '    .attr("stroke-width", function(d){ return d.issues.length ? 1.5 : 1; });',

    // Left accent bar (type colour)
    '  pnodes.append("rect")',
    '    .attr("width",4).attr("height",CARD_H).attr("rx",3)',
    '    .attr("fill", function(d){ return TYPE_COLOR[d.type] || "#4b5563"; });',

    // Type icon
    '  var PICON = { component:"⊞", hook:"⚙", service:"◈", context:"⊙", nav:"⇌", util:"◻", other:"·" };',
    '  pnodes.append("text")',
    '    .attr("x",11).attr("y", CARD_H * 0.62)',
    '    .attr("font-size",10)',
    '    .attr("fill", function(d){ return TYPE_COLOR[d.type] || "#6b7280"; })',
    '    .text(function(d){ return PICON[d.type] || "·"; });',

    // Label (truncated at 16 chars)
    '  pnodes.append("text")',
    '    .attr("x",25).attr("y", CARD_H * 0.40)',
    '    .attr("font-size",10).attr("font-weight",600)',
    '    .attr("fill", function(d){ return d.issues.length ? "#fca5a5" : "#f1f5f9"; })',
    '    .text(function(d){ var l=d.label; return l.length>16 ? l.slice(0,15)+"…" : l; });',

    // Subtitle: LOC · optional state indicator
    '  pnodes.append("text")',
    '    .attr("x",25).attr("y", CARD_H * 0.76)',
    '    .attr("font-size",8)',
    '    .attr("fill", function(d){ return TYPE_COLOR[d.type] || "#6b7280"; })',
    '    .text(function(d){',
    '      var s = d.loc + "L";',
    '      if (d.hasOwnState && d.stateCount) s += " ◆\xd7" + d.stateCount;',
    '      return s;',
    '    });',

    // Issue badge (top-right red dot)
    '  pnodes.filter(function(d){ return d.issues.length > 0; })',
    '    .append("circle")',
    '    .attr("cx",CARD_W-8).attr("cy",CARD_H/2).attr("r",6)',
    '    .attr("fill","#ef4444").attr("fill-opacity",0.15)',
    '    .attr("stroke","#ef4444").attr("stroke-width",1.5);',
    '  pnodes.filter(function(d){ return d.issues.length > 0; })',
    '    .append("text")',
    '    .attr("x",CARD_W-8).attr("y",CARD_H/2+3.5)',
    '    .attr("text-anchor","middle")',
    '    .attr("font-size",7).attr("fill","#ef4444").attr("font-weight",700)',
    '    .text(function(d){ return d.issues.length; });',

    // Auto-fit (manual bbox from nodePos — avoids dot-grid rect inflation)
    '  var ids = Object.keys(nodePos);',
    '  if (ids.length > 0) {',
    '    var bx0=Infinity, by0=Infinity, bx1=-Infinity, by1=-Infinity;',
    '    ids.forEach(function(id) {',
    '      var p = nodePos[id];',
    '      if (p.x < bx0) bx0=p.x;',
    '      if (p.y - HEADER_H - 8 < by0) by0=p.y - HEADER_H - 8;',
    '      if (p.x+CARD_W > bx1) bx1=p.x+CARD_W;',
    '      if (p.y+CARD_H > by1) by1=p.y+CARD_H;',
    '    });',
    '    var bw=bx1-bx0, bh=by1-by0;',
    '    var sc2 = Math.min(0.88, Math.min((W-80)/bw, (H-100)/bh));',
    '    var ptx = (W - bw*sc2)/2 - bx0*sc2;',
    '    var pty = (H - bh*sc2)/2 - by0*sc2;',
    '    svg.transition().duration(400)',
    '      .call(zoom.transform, d3.zoomIdentity.translate(ptx,pty).scale(sc2));',
    '  }',
    '}',

    // ── Controls ──
    'document.getElementById("btn-mindmap").addEventListener("click", function() {',
    '  var btn = document.getElementById("btn-mindmap");',
    '  var pipBtn = document.getElementById("btn-pipeline");',
    '  if (viewMode === "mindmap") {',
    '    btn.textContent = "🌱 Mind Map"; btn.style.background = "";',
    '    renderForce();',
    '  } else {',
    '    btn.textContent = "⚡ Force Graph"; btn.style.background = "#2d2d4e";',
    '    if (pipBtn) { pipBtn.textContent = "◈ Pipeline"; pipBtn.style.background = ""; }',
    '    renderMindMap();',
    '  }',
    '  clearHighlight();',
    '});',

    'document.getElementById("btn-pipeline").addEventListener("click", function() {',
    '  var btn = document.getElementById("btn-pipeline");',
    '  var mmBtn = document.getElementById("btn-mindmap");',
    '  if (viewMode === "pipeline") {',
    '    btn.textContent = "◈ Pipeline"; btn.style.background = "";',
    '    renderForce();',
    '  } else {',
    '    btn.textContent = "⚡ Force Graph"; btn.style.background = "#1e2a3a";',
    '    if (mmBtn) { mmBtn.textContent = "🌱 Mind Map"; mmBtn.style.background = ""; }',
    '    renderPipeline();',
    '  }',
    '  clearHighlight();',
    '});',

    'var clustered = false;',
    'var TYPE_ORDER = ["context","hook","service","component","nav","util","other"];',
    'document.getElementById("btn-cluster").addEventListener("click", function() {',
    '  if (viewMode !== "force") return;',
    '  clustered = !clustered;',
    '  document.getElementById("btn-cluster").textContent = clustered ? "Force layout" : "Cluster by type";',
    '  if (clustered) {',
    '    sim.force("x", d3.forceX(function(d){ var i=TYPE_ORDER.indexOf(d.type); return W*(i+1)/(TYPE_ORDER.length+1); }).strength(0.5));',
    '    sim.force("y", d3.forceY(H/2).strength(0.2));',
    '  } else {',
    '    sim.force("x",null).force("y",null);',
    '    sim.force("center", d3.forceCenter(W/2, H/2));',
    '  }',
    '  sim.alpha(0.8).restart();',
    '});',

    'document.getElementById("btn-reset").addEventListener("click", function() {',
    '  svg.transition().duration(400).call(zoom.transform, d3.zoomIdentity);',
    '  clearHighlight(); closeDetail();',
    '});',

    'window.addEventListener("resize", function() {',
    '  W = canvas.clientWidth; H = canvas.clientHeight;',
    '  if (viewMode === "force" && sim) sim.force("center", d3.forceCenter(W/2, H/2)).alpha(0.3).restart();',
    '});',

    // Boot into force graph
    'renderForce();',
    'console.log("[ReactInspector] Loaded.", DATA.stats);',
  ];
  return lines.join('\n');
}

function getCss() {
  return [
    '*{box-sizing:border-box;margin:0;padding:0}',
    'body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#0a0a0a;color:#e2e8f0;height:100vh;display:flex;flex-direction:column;overflow:hidden}',
    '#topbar{display:flex;align-items:center;gap:12px;padding:8px 14px;background:#111;border-bottom:1px solid #1e1e2e;flex-shrink:0;flex-wrap:wrap}',
    '#topbar h1{font-size:14px;font-weight:700;color:#f8fafc;white-space:nowrap}',
    '#topbar .rootpath{font-size:10px;color:#4b5563;font-family:monospace;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:260px}',
    '.stat-pill{display:flex;align-items:center;gap:5px;padding:3px 9px;border-radius:20px;font-size:11px;font-weight:600;background:#1e1e2e;white-space:nowrap}',
    '.stat-pill .dot{width:7px;height:7px;border-radius:50%;flex-shrink:0}',
    '.spacer{flex:1}',
    '#search{background:#1e1e2e;border:1px solid #2d2d3e;color:#e2e8f0;padding:4px 9px;border-radius:6px;font-size:11px;width:160px;outline:none}',
    '#search::placeholder{color:#475569}',
    '#search:focus{border-color:#6366f1}',
    '#filter-type{background:#1e1e2e;border:1px solid #2d2d3e;color:#e2e8f0;padding:4px 7px;border-radius:6px;font-size:11px;outline:none;cursor:pointer}',
    '#layout{display:flex;flex:1;overflow:hidden}',
    '#sidebar{width:290px;flex-shrink:0;background:#0f0f1a;border-right:1px solid #1e1e2e;overflow-y:auto;display:flex;flex-direction:column}',
    '#sidebar-header{padding:9px 12px;font-size:10px;font-weight:700;color:#94a3b8;text-transform:uppercase;letter-spacing:.08em;border-bottom:1px solid #1e1e2e;flex-shrink:0}',
    '#issue-list{flex:1;overflow-y:auto;padding:6px}',
    '.issue-card{padding:8px 10px;border-radius:7px;margin-bottom:5px;cursor:pointer;border:1px solid transparent;transition:all .15s}',
    '.issue-card:hover{border-color:#2d2d4e;background:#12122a}',
    '.issue-card.active{border-color:#6366f1;background:#16163a}',
    '.issue-card .itype{font-size:10px;font-weight:700;letter-spacing:.06em;margin-bottom:3px}',
    '.issue-card .idesc{font-size:11px;color:#cbd5e1;line-height:1.45}',
    '.issue-card .idesc code{background:#1e1e3e;padding:1px 4px;border-radius:3px;font-family:monospace;color:#a78bfa;font-size:10px}',
    '.issue-card .itip{font-size:10px;color:#64748b;margin-top:4px;line-height:1.4;font-style:italic}',
    '.issue-card .ifiles{display:flex;flex-direction:column;gap:2px;margin-top:5px}',
    '.issue-card .ifile{font-size:10px;font-family:monospace;color:#818cf8;background:#1e1e3e;padding:1px 5px;border-radius:3px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.sev-warning .itype{color:#f59e0b}',
    '.sev-info .itype{color:#60a5fa}',
    '.no-issues{text-align:center;color:#475569;font-size:13px;padding:32px 16px}',
    '#canvas{flex:1;position:relative;overflow:hidden}',
    'svg#graph{width:100%;height:100%;background:#0a0a0a}',
    '.link{stroke:#1e2a3a;stroke-width:1}',
    '.link.highlight{stroke:#4f46e5;stroke-width:2;stroke-opacity:.8}',
    '.node circle{stroke-width:2;cursor:pointer}',
    '.node text{font-size:9px;fill:#94a3b8;pointer-events:none;user-select:none}',
    '.node.faded{opacity:.1;pointer-events:none}',
    '.issue-ring{fill:none;stroke:#ef4444;stroke-width:2;animation:pulse 2s infinite}',
    '@keyframes pulse{0%,100%{stroke-opacity:.8}50%{stroke-opacity:.2}}',
    '.tooltip{position:absolute;background:#1e1e2e;border:1px solid #2d2d4e;border-radius:8px;padding:8px 12px;font-size:11px;max-width:260px;pointer-events:none;z-index:100;box-shadow:0 4px 20px rgba(0,0,0,.6)}',
    '.tooltip .tname{font-weight:700;font-size:13px;color:#f8fafc;margin-bottom:4px;word-break:break-all}',
    '.tooltip .tmeta{color:#94a3b8;line-height:1.6}',
    '.tooltip .tissue{color:#f59e0b;font-weight:600;margin-top:4px}',
    '#detail{position:absolute;right:0;top:0;bottom:0;width:310px;background:#0f0f1a;border-left:1px solid #1e1e2e;transform:translateX(100%);transition:transform .25s;overflow-y:auto;z-index:50;padding:16px}',
    '#detail.open{transform:translateX(0)}',
    '#detail-close{position:absolute;top:10px;right:12px;background:none;border:none;color:#64748b;font-size:18px;cursor:pointer;line-height:1}',
    '#detail-close:hover{color:#f8fafc}',
    '#detail h2{font-size:13px;font-weight:700;color:#f8fafc;margin-bottom:2px;padding-right:24px;word-break:break-all}',
    '.detail-type{display:inline-block;font-size:10px;font-weight:700;padding:2px 8px;border-radius:10px;margin-bottom:10px;text-transform:uppercase;letter-spacing:.06em}',
    '.detail-meta{font-size:11px;color:#94a3b8;line-height:1.8;margin-bottom:10px}',
    '.detail-meta b{color:#cbd5e1}',
    '.detail-section{margin-bottom:10px}',
    '.detail-section h3{font-size:10px;font-weight:700;color:#475569;text-transform:uppercase;letter-spacing:.08em;margin-bottom:5px}',
    '.detail-tag{display:inline-block;font-size:10px;font-family:monospace;color:#818cf8;background:#1e1e3e;padding:1px 6px;border-radius:3px;margin:2px}',
    '.detail-issue{font-size:11px;padding:6px 8px;border-radius:6px;margin-bottom:4px;border-left:3px solid #f59e0b;background:#1a1500;color:#fcd34d;line-height:1.4}',
    '.detail-issue.sev-info{border-color:#3b82f6;color:#93c5fd;background:#020c1a}',
    '#detail pre{font-size:9px;font-family:monospace;color:#475569;background:#050508;padding:8px;border-radius:6px;overflow:auto;max-height:150px;line-height:1.5;border:1px solid #1e1e2e}',
    '#legend{position:absolute;bottom:12px;left:8px;background:rgba(10,10,26,.88);border:1px solid #1e1e2e;border-radius:8px;padding:8px 12px;font-size:10px;line-height:2;backdrop-filter:blur(4px)}',
    '#legend .lg{display:flex;align-items:center;gap:6px}',
    '#legend .lg-dot{width:7px;height:7px;border-radius:50%;flex-shrink:0}',
    '#legend .lg-line{width:18px;height:2px;border-radius:1px;flex-shrink:0}',
    '#legend .lg-title{font-size:9px;font-weight:700;text-transform:uppercase;letter-spacing:.07em;color:#475569;margin-top:2px}',
    '#controls{position:absolute;top:10px;right:10px;display:flex;gap:6px;z-index:20}',
    '.ctrl-btn{background:#1e1e2e;border:1px solid #2d2d3e;color:#94a3b8;padding:5px 10px;border-radius:6px;font-size:11px;cursor:pointer;transition:all .15s}',
    '.ctrl-btn:hover{background:#2d2d4e;color:#e2e8f0}',
    '::-webkit-scrollbar{width:4px}::-webkit-scrollbar-track{background:transparent}::-webkit-scrollbar-thumb{background:#2d2d4e;border-radius:2px}',
  ].join('\n');
}

function generateHTML(data, rootDir) {
  var jsonPayload = JSON.stringify(data);
  var rootLabel   = rootDir.replace(/\\/g, '/');

  var parts = [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="UTF-8"/>',
    '<meta name="viewport" content="width=device-width,initial-scale=1.0"/>',
    '<title>React Inspector — ' + path.basename(rootDir) + '</title>',
    '<script src="https://d3js.org/d3.v7.min.js"></script>',
    '<style>',
    getCss(),
    '</style>',
    '</head>',
    '<body>',

    '<div id="topbar">',
    '  <h1>⚡ React Inspector</h1>',
    '  <span class="rootpath" title="' + rootLabel + '">' + rootLabel + '</span>',
    '  <div class="stat-pill"><span class="dot" style="background:#3b82f6"></span><span id="st-components">0</span> Components</div>',
    '  <div class="stat-pill"><span class="dot" style="background:#a855f7"></span><span id="st-hooks">0</span> Hooks</div>',
    '  <div class="stat-pill"><span class="dot" style="background:#22c55e"></span><span id="st-services">0</span> Services</div>',
    '  <div class="stat-pill"><span class="dot" style="background:#f97316"></span><span id="st-contexts">0</span> Contexts</div>',
    '  <div class="stat-pill"><span class="dot" style="background:#ef4444"></span><span id="st-issues">0</span> Issues</div>',
    '  <div class="spacer"></div>',
    '  <input id="search" type="search" placeholder="Search file…"/>',
    '  <select id="filter-type">',
    '    <option value="">All types</option>',
    '    <option value="DUAL_HOOK">Dual Hook</option>',
    '    <option value="DEAD_FILE">Dead File</option>',
    '    <option value="TYPE_ONLY">Type-Only (no importers)</option>',
    '    <option value="UNGUARDED_LOG">Unguarded Log</option>',
    '    <option value="ASYNC_STUB">Async Stub</option>',
    '    <option value="TODO">TODO</option>',
    '  </select>',
    '</div>',

    '<div id="layout">',
    '  <div id="sidebar">',
    '    <div id="sidebar-header">Issues <span id="issue-count"></span></div>',
    '    <div id="issue-list"></div>',
    '  </div>',
    '  <div id="canvas">',
    '    <svg id="graph"></svg>',
    '    <div class="tooltip" id="tooltip" style="display:none"></div>',
    '    <div id="controls">',
    '      <button class="ctrl-btn" id="btn-reset">⟳ Reset</button>',
    '      <button class="ctrl-btn" id="btn-cluster">Cluster by type</button>',
    '      <button class="ctrl-btn" id="btn-mindmap">🌱 Mind Map</button>',
    '      <button class="ctrl-btn" id="btn-pipeline">◈ Pipeline</button>',
    '    </div>',
    '    <div id="legend">',
    '      <div class="lg-title">Nodes</div>',
    '      <div class="lg"><span class="lg-dot" style="background:#3b82f6"></span>Component</div>',
    '      <div class="lg"><span class="lg-dot" style="background:#a855f7"></span>Hook</div>',
    '      <div class="lg"><span class="lg-dot" style="background:#22c55e"></span>Service</div>',
    '      <div class="lg"><span class="lg-dot" style="background:#f97316"></span>Context</div>',
    '      <div class="lg"><span class="lg-dot" style="background:#94a3b8"></span>Navigator</div>',
    '      <div class="lg"><span class="lg-dot" style="background:#6b7280"></span>Util / Type</div>',
    '      <div class="lg"><span class="lg-dot" style="background:#ef4444"></span>Has issues</div>',
    '      <div class="lg-title" style="margin-top:6px">Edges</div>',
    '      <div class="lg"><span class="lg-line" style="background:#a855f7"></span>component→hook</div>',
    '      <div class="lg"><span class="lg-line" style="background:#22c55e"></span>hook→service</div>',
    '      <div class="lg"><span class="lg-line" style="background:#f97316"></span>→context</div>',
    '    </div>',
    '  </div>',
    '  <div id="detail">',
    '    <button id="detail-close">✕</button>',
    '    <div id="detail-content"></div>',
    '  </div>',
    '</div>',

    '<script>',
    getClientScript(jsonPayload),
    '</script>',
    '</body>',
    '</html>',
  ];

  return parts.join('\n');
}

// ─── JSON OUTPUT (MCP mode) ───────────────────────────────────────────────────
if (jsonMode) {
  // Compute hubs (most-imported files) and largest files for MCP consumers.
  var importCounts = {};
  for (var ei = 0; ei < edges.length; ei++) {
    var tgt = edges[ei].target;
    importCounts[tgt] = (importCounts[tgt] || 0) + 1;
  }
  var hubs = Object.keys(importCounts)
    .map(function(rel) { return { file: rel, importedBy: importCounts[rel] }; })
    .sort(function(a, b) { return b.importedBy - a.importedBy; })
    .slice(0, 20);

  var largestFiles = parsedFiles
    .slice()
    .sort(function(a, b) { return b.loc - a.loc; })
    .slice(0, 20)
    .map(function(f) { return { file: f.relPath, loc: f.loc, type: f.type }; });

  var jsonOut = {
    version:     '1.0.0',
    rootDir:     rootDir,
    scannedAt:   new Date().toISOString(),
    stats:       stats,
    issues:      issues,
    nodes:       graphData.nodes.map(function(n) {
      return { id: n.id, label: n.label, type: n.type, loc: n.loc,
               hasOwnState: n.hasOwnState, exports: n.exports,
               issues: (n.issues || []).map(function(i) { return i.type; }) };
    }),
    edges:       edges,
    hubs:        hubs,
    largestFiles: largestFiles,
  };
  process.stdout.write(JSON.stringify(jsonOut) + '\n');
  // Still write INSPECT.md so the project file stays up to date.
  var inspectMdPathJ = path.join(rootDir, 'INSPECT.md');
  var inspectMdJ     = generateInspectMd(graphData, rootDir);
  fs.writeFileSync(inspectMdPathJ, inspectMdJ, 'utf-8');
  process.exit(0);
}
// ─────────────────────────────────────────────────────────────────────────────

var html = generateHTML(graphData, rootDir);
fs.writeFileSync(outputPath, html, 'utf-8');
log('[React Inspector] Report saved to ' + outputPath);

// ─── INSPECT.md ───────────────────────────────────────────────────────────────
// Always write a human + AI-readable summary alongside the HTML report.
// Claude Cowork reads this file at session start to instantly know the codebase state.

function generateInspectMd(data, rootDir) {
  var s    = data.stats;
  var now  = new Date().toISOString();
  var proj = path.basename(rootDir);

  var lines = [];
  lines.push('# INSPECT.md — ' + proj + ' — Architecture Report');
  lines.push('> Last updated: ' + now + ' | ' + s.totalFiles + ' files | ' + data.issues.length + ' issues');
  lines.push('');
  lines.push('---');
  lines.push('');
  lines.push('## Stats');
  lines.push('');
  lines.push('| Type | Count |');
  lines.push('|------|-------|');
  lines.push('| Components | ' + (s.byType.component || 0) + ' |');
  lines.push('| Hooks | ' + (s.byType.hook      || 0) + ' |');
  lines.push('| Services | ' + (s.byType.service  || 0) + ' |');
  lines.push('| Contexts | ' + (s.byType.context  || 0) + ' |');
  lines.push('| Navigators | ' + (s.byType.nav     || 0) + ' |');
  lines.push('| Util / Types | ' + (s.byType.util   || 0) + ' |');
  lines.push('| Other | ' + (s.byType.other  || 0) + ' |');
  lines.push('| **Dependency edges** | ' + s.totalEdges + ' |');
  lines.push('');

  if (data.issues.length === 0) {
    lines.push('## Issues');
    lines.push('');
    lines.push('No issues detected. ✓');
    lines.push('');
  } else {
    lines.push('## Issues (' + data.issues.length + ')');
    lines.push('');

    var SEV_ICON = { warning: '⚠️', info: 'ℹ️' };

    data.issues.forEach(function(iss) {
      var icon = SEV_ICON[iss.severity] || '•';
      var title = icon + ' **' + iss.type.replace(/_/g, ' ') + '**' +
                  (iss.hook ? ' — `' + iss.hook + '`' : '');
      lines.push('### ' + title);
      lines.push('');
      // Strip markdown bold/code for clean plain rendering too, keep as-is
      lines.push(iss.description);
      lines.push('');
      if (iss.affectedFiles && iss.affectedFiles.length) {
        iss.affectedFiles.forEach(function(f) {
          lines.push('- `' + f + '`');
        });
        lines.push('');
      }
      if (iss.tip) {
        lines.push('> 💡 ' + iss.tip);
        lines.push('');
      }
      lines.push('---');
      lines.push('');
    });
  }

  // ── Top 10 largest files (hotspots)
  var byLoc = data.nodes.slice().sort(function(a, b) { return b.loc - a.loc; });
  lines.push('## Largest Files (top 10)');
  lines.push('');
  lines.push('| File | LOC | Type | Issues |');
  lines.push('|------|-----|------|--------|');
  byLoc.slice(0, 10).forEach(function(n) {
    lines.push('| `' + n.id + '` | ' + n.loc + ' | ' + n.type + ' | ' + n.issues.length + ' |');
  });
  lines.push('');

  // ── Most-imported files (hubs)
  var importCount = {};
  data.edges.forEach(function(e) {
    var t = (e.target && e.target.id) ? e.target.id : e.target;
    importCount[t] = (importCount[t] || 0) + 1;
  });
  var byImport = Object.keys(importCount)
    .sort(function(a, b) { return importCount[b] - importCount[a]; })
    .slice(0, 10);

  lines.push('## Most Imported Files (hubs)');
  lines.push('');
  lines.push('| File | Imported by |');
  lines.push('|------|-------------|');
  byImport.forEach(function(id) {
    lines.push('| `' + id + '` | ' + importCount[id] + ' files |');
  });
  lines.push('');

  lines.push('---');
  lines.push('*Generated by tools/react-inspector.cjs — edit any source file to trigger a rebuild.*');

  return lines.join('\n');
}

var inspectMdPath = path.join(rootDir, 'INSPECT.md');
var inspectMd     = generateInspectMd(graphData, rootDir);
fs.writeFileSync(inspectMdPath, inspectMd, 'utf-8');
log('[React Inspector] INSPECT.md updated (' + graphData.issues.length + ' issues)');
log('[React Inspector] Open in a browser to explore the architecture.');
