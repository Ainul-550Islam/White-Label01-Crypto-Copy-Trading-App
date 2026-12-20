#!/usr/bin/env node
// # Responsibility: fails when two implementation modules claim the same import path — a file and a directory with one stem, a Python package shadowing its sibling module, or a compiled artefact left beside its source — because the resolver silently picks one and nothing else in the build says which.
//
// WHY THE RULES ARE SHAPED THIS WAY
// ---------------------------------
// A file and a directory with the same stem are not equally ambiguous in every
// language, and flagging them as if they were would make this check noise. What
// actually goes wrong is narrower, and each rule below is one instance of it:
//
//   ts-stem-collision   `<name>.ts` beside `<name>/index.ts`. A relative import `./<name>`
//                       resolves to `<name>.ts`, so `<name>/index.ts` is reachable only by
//                       `./x/index`, and a reader who opens the directory edits
//                       code the resolver never reaches. Batch 04 shipped five
//                       such pairs; this is what stops the sixth.
//   py-shadow           `<name>.py` beside a package directory `<name>/`. Python makes the
//                       PACKAGE win, so the module file cannot be imported at all:
//                       `from app.security import ...` reaches
//                       `app/security/__init__.py`, never `app/security.py`. The
//                       file exists, passes a syntax check, and can never run.
//                       Batch 05's cleanup removed exactly this shape from the
//                       execution engine.
//   compiled-artefact   `<name>.js`/`<name>.js.map`/`<name>.d.ts` committed beside `<name>.ts` in a
//                       source tree. The resolver prefers the `.js`, so the stale
//                       compiled copy wins over the source that was edited.
//   duplicate-symbol    the same exported class name defined under two modules
//                       (the `providers/` vs `venues/` case). Checked for names a
//                       DI container or factory binds, because those are the ones
//                       that cannot be told apart at run time.
//
// A directory with no module entry point at its root (`prisma/seed/`) is not a
// collision: nothing resolves `./seed` to it. Those are the false positives this
// check avoids on purpose.
//
// Usage:
//   node scripts/check-no-duplicate-modules.mjs           scan the tree
//   node scripts/check-no-duplicate-modules.mjs --json    machine-readable output
// Exit codes: 0 clean, 1 findings, 2 configuration error.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Directories that hold no source of ours and would only produce noise. */
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.next', 'dist', 'build', 'coverage', 'target',
  '.turbo', '.venv', 'venv', '__pycache__', '.mypy_cache', '.pytest_cache',
  '.dart_tool', 'Pods', '.gradle', 'out', '.expo', 'android', 'ios',
]);

/** Extensions that make a directory a module root. */
const MODULE_EXTENSIONS = ['.ts', '.tsx', '.js', '.mjs', '.cjs', '.py'];

/** Roots that legitimately repeat names: generated output, fixtures and evidence. */
const IGNORED_PREFIXES = [
  'docs/',
  'evidence/',
  'ops/',
  'scripts/',
  'tests/e2e/browser/support/',
  'packages/sdk-typescript/src/generated/',
];

/** Source trees to scan, relative to the monorepo root. */
const SCAN_ROOTS = ['apps', 'services', 'packages', 'libs'];

/** Names a DI container or factory binds; a second definition is a real ambiguity. */
const BINDABLE_NAME = /^(?:[A-Z][A-Za-z0-9]*)(Provider|Service|Controller|Guard|Repository|Factory|Adapter|Resolver)$/;

function isIgnored(relPath) {
  return IGNORED_PREFIXES.some((prefix) => relPath.startsWith(prefix));
}

function walk(dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function rel(full) {
  return path.relative(ROOT, full).split(path.sep).join('/');
}

function stemOf(file) {
  const base = path.basename(file);
  const ext = path.extname(base);
  return base.slice(0, base.length - ext.length);
}

/**
 * Does this directory hold a module entry point a stem could resolve to?
 *
 * A Python package is a module root the moment `__init__.py` exists — it does not
 * need an index file of its own, because the package itself IS the module. A TypeScript or
 * JavaScript directory only answers a bare stem when it carries `index.<ext>`.
 * Treating the two the same way is what let `app/security.py` sit beside
 * `app/security/__init__.py` without this check noticing.
 */
function isModuleDirectory(dir) {
  if (fs.existsSync(path.join(dir, '__init__.py'))) return true;
  return MODULE_EXTENSIONS.some((ext) => fs.existsSync(path.join(dir, `index${ext}`)));
}

function scanStemCollisions(files) {
  const findings = [];
  for (const file of files) {
    const dir = path.dirname(file);
    const stem = stemOf(file);
    const ext = path.extname(file);
    const sibling = path.join(dir, stem);
    if (!fs.existsSync(sibling) || !fs.statSync(sibling).isDirectory()) continue;
    if (!isModuleDirectory(sibling)) continue;

    const relFile = rel(file);
    const relDir = rel(sibling);
    if (isIgnored(relFile) || isIgnored(relDir)) continue;

    if (ext === '.py') {
      findings.push({
        rule: 'py-shadow',
        severity: 'error',
        file: relFile,
        other: relDir,
        message:
          `${relFile} can never be imported: Python resolves the package ${relDir}/ first. ` +
          'Move the module into the package or delete the file that cannot run.',
      });
      continue;
    }
    findings.push({
      rule: 'ts-stem-collision',
      severity: 'error',
      file: relFile,
      other: `${relDir}/index${ext}`,
      message:
        `${relFile} and ${relDir}/index${ext} both answer to a relative import of ./${stem}. ` +
        'The file wins and the directory entry point is unreachable; keep one.',
    });
  }
  return findings;
}

function scanCompiledArtefacts(files) {
  const findings = [];
  const compiled = ['.js', '.js.map', '.d.ts', '.d.ts.map', '.pyc'];
  for (const file of files) {
    const relFile = rel(file);
    if (isIgnored(relFile)) continue;
    const ext = compiled.find((candidate) => relFile.endsWith(candidate));
    if (!ext) continue;
    if (relFile.includes('/generated/')) continue;
    const base = file.slice(0, file.length - ext.length);
    const sources = ['.ts', '.tsx', '.py'].filter((sourceExt) => fs.existsSync(`${base}${sourceExt}`));
    if (sources.length === 0) continue;
    findings.push({
      rule: 'compiled-artefact',
      severity: 'error',
      file: relFile,
      other: `${rel(base)}${sources[0]}`,
      message:
        `${relFile} is a compiled copy of ${rel(base)}${sources[0]} beside it. The resolver prefers ` +
        'the .js, so an edited source is silently ignored; build output belongs in dist/.',
    });
  }
  return findings;
}

const DEFINITION_PATTERNS = [
  /^\s*export\s+(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z0-9_]+)/,
  /^\s*export\s+interface\s+([A-Za-z0-9_]+)/,
  /^\s*export\s+(?:const|function)\s+([A-Za-z0-9_]+)/,
  /^class\s+([A-Za-z0-9_]+)/,
];

/**
 * The scope a bindable name must be unique inside: one language, one feature
 * module. `custody` and `compliance` each legitimately own a
 * `TransactionMonitoringService`, and a Python service class cannot collide with
 * a TypeScript one at run time, so comparing across those would be a false
 * positive. Inside a single module root, two definitions of the same bindable
 * name is the shape that reaches a factory as "one of them, we are not sure
 * which" — that is the error.
 */
function symbolScope(relFile) {
  const segments = relFile.split('/');
  const language = relFile.endsWith('.py') ? 'py' : 'ts';
  const moduleIndex = segments.indexOf('modules');
  if (moduleIndex !== -1 && segments.length > moduleIndex + 1) {
    return `${language}:${segments.slice(0, moduleIndex + 2).join('/')}`;
  }
  return `${language}:${segments.slice(0, 2).join('/')}`;
}

function scanDuplicateSymbols(files) {
  const byName = new Map();
  for (const file of files) {
    const relFile = rel(file);
    if (isIgnored(relFile)) continue;
    if (!relFile.endsWith('.ts') && !relFile.endsWith('.py')) continue;
    if (relFile.endsWith('.spec.ts') || relFile.endsWith('.test.ts') || relFile.includes('__tests__')) continue;
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const seen = new Set();
    for (const line of text.split('\n')) {
      let matched = null;
      for (const pattern of DEFINITION_PATTERNS) {
        const match = pattern.exec(line);
        if (match) {
          matched = match[1];
          break;
        }
      }
      if (!matched || seen.has(matched) || !BINDABLE_NAME.test(matched)) continue;
      seen.add(matched);
      if (!byName.has(matched)) byName.set(matched, []);
      byName.get(matched).push({ file: relFile, scope: symbolScope(relFile) });
    }
  }

  const findings = [];
  const crossModule = [];
  for (const [name, definitions] of byName) {
    if (definitions.length < 2) continue;
    const byScope = new Map();
    for (const definition of definitions) {
      if (!byScope.has(definition.scope)) byScope.set(definition.scope, []);
      byScope.get(definition.scope).push(definition.file);
    }
    for (const [scope, locations] of byScope) {
      if (locations.length < 2) continue;
      findings.push({
        rule: 'duplicate-symbol',
        severity: 'error',
        scope,
        file: locations[0],
        other: locations.slice(1).join(', '),
        message:
          `'${name}' is defined twice inside ${scope} (${locations.join(', ')}). ` +
          'A DI container or factory cannot tell them apart; keep one definition.',
      });
    }
    if (byScope.size > 1) {
      crossModule.push({ name, locations: definitions.map((definition) => definition.file) });
    }
  }
  return { findings, crossModule };
}

function runScan() {
  const files = [];
  for (const rootName of SCAN_ROOTS) {
    const rootDir = path.join(ROOT, rootName);
    if (fs.existsSync(rootDir)) walk(rootDir, files);
  }
  const symbols = scanDuplicateSymbols(files);
  return {
    filesScanned: files.length,
    findings: [
      ...scanStemCollisions(files),
      ...scanCompiledArtefacts(files),
      ...symbols.findings,
    ],
    // Same bindable name in two different feature modules. Reported, not failed:
    // both are reachable through their own module, and the names are descriptive
    // rather than colliding tokens.
    sameNameAcrossModules: symbols.crossModule,
  };
}

function main(argv) {
  let report;
  try {
    report = runScan();
  } catch (error) {
    console.error(`check-no-duplicate-modules: ${error.message}`);
    return 2;
  }

  if (argv.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else if (report.findings.length === 0) {
    for (const entry of report.sameNameAcrossModules) {
      console.log(`note: '${entry.name}' is defined in ${entry.locations.length} modules (${entry.locations.join(', ')}); different modules, not a collision`);
    }
    console.log(`DUPLICATE_MODULES_OK ${report.filesScanned} modules scanned, no ambiguous import path`);
  } else {
    for (const finding of report.findings) {
      console.error(`\u00d7 [${finding.rule}] ${finding.message}`);
    }
    console.error(
      `\ncheck-no-duplicate-modules: ${report.findings.length} ambiguous module path(s) in ${report.filesScanned} modules`,
    );
  }
  return report.findings.length === 0 ? 0 : 1;
}

export {
  BINDABLE_NAME,
  symbolScope,
  isModuleDirectory,
  runScan,
  scanCompiledArtefacts,
  scanDuplicateSymbols,
  scanStemCollisions,
  stemOf,
};

process.exitCode = main(process.argv.slice(2));
