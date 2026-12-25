// Typechecks a strict consumer that imports every public entry point of the BUILT
// package. An entry without declarations fails with TS7016.
//
// The entry list comes from package.json "exports", so a new entry is covered
// without touching this file. Each entry is imported by package name (Node and
// TypeScript both resolve a package's own name through its exports map) as ESM
// and as CJS under `nodenext`, and once more under `bundler`.
//
// Run after `npm run build`: it reads dist/, not the sources.

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
const specifiers = Object.keys(pkg.exports).map((key) => pkg.name + key.slice(1));

const source = specifiers
  .map((specifier, i) => `import * as entry${i} from '${specifier}';\nvoid entry${i};\n`)
  .join('');

const { ModuleKind, ModuleResolutionKind } = ts;
const consumers = [
  { file: 'consumer.mts', module: ModuleKind.NodeNext, moduleResolution: ModuleResolutionKind.NodeNext },
  { file: 'consumer.cts', module: ModuleKind.NodeNext, moduleResolution: ModuleResolutionKind.NodeNext },
  { file: 'consumer.ts', module: ModuleKind.ESNext, moduleResolution: ModuleResolutionKind.Bundler },
];

let failed = false;
for (const { file, ...resolution } of consumers) {
  const options = {
    ...resolution,
    target: ts.ScriptTarget.ES2022,
    lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    types: [],
  };
  // The consumer exists only in memory, at the package root.
  const path = resolve(root, file).replaceAll('\\', '/');
  const host = ts.createCompilerHost(options);
  const { fileExists, readFile, getSourceFile } = host;
  host.fileExists = (name) => name === path || fileExists(name);
  host.readFile = (name) => (name === path ? source : readFile(name));
  host.getSourceFile = (name, languageVersion, ...rest) =>
    name === path
      ? ts.createSourceFile(name, source, languageVersion, true)
      : getSourceFile(name, languageVersion, ...rest);

  const diagnostics = ts.getPreEmitDiagnostics(ts.createProgram([path], options, host));
  if (diagnostics.length > 0) {
    failed = true;
    console.error(ts.formatDiagnostics(diagnostics, {
      getCanonicalFileName: (name) => name,
      getCurrentDirectory: () => root,
      getNewLine: () => '\n',
    }));
  }
}

if (failed) {
  console.error('[check-entry-types] FAILED: see the entries above');
  process.exit(1);
}
console.log(`[check-entry-types] ${specifiers.length} entries typecheck in a strict consumer`);
