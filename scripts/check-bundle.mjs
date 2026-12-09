// Checks that the built SDK runs outside Node: it bundles dist/index.mjs, with
// every dependency, for the browser, and fails if anything needs a Node
// built-in module or a Node global (Buffer, process). React Native's Metro
// bundler resolves modules the same way, through package "browser" and
// "react-native" fields.

import { readFile } from 'node:fs/promises';
import { builtinModules } from 'node:module';
import { build } from 'esbuild';

const nodeBuiltins = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));
const problems = [];

const result = await build({
  entryPoints: ['dist/index.mjs'],
  bundle: true,
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
  write: false,
  metafile: true,
  logLevel: 'silent',
  mainFields: ['browser', 'module', 'main'],
  conditions: ['browser', 'import', 'default'],
  plugins: [
    {
      name: 'refuse-node-builtins',
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, (args) => {
          if (nodeBuiltins.has(args.path)) {
            problems.push(`${args.importer} imports the Node built-in "${args.path}"`);
            return { path: args.path, external: true };
          }
          return undefined;
        });
      },
    },
  ],
}).catch((error) => {
  for (const message of error.errors ?? [error]) problems.push(message.text ?? String(message));
  return undefined;
});

// The SDK's own code must not use Node globals, even behind checks.
const own = await readFile('dist/index.mjs', 'utf8');
for (const global of ['Buffer', 'process', 'require(']) {
  const pattern = new RegExp(`(?<![\\w.$'"])${global.replace('(', '\\(')}(?![\\w$])`);
  if (pattern.test(own)) problems.push(`dist/index.mjs uses the Node global ${global}`);
}

if (problems.length > 0) {
  console.error('The SDK does not bundle for the browser:');
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}

const bytes = result.outputFiles.reduce((total, file) => total + file.contents.byteLength, 0);
const inputs = Object.keys(result.metafile.inputs).length;
console.log(
  `Browser bundle OK: ${inputs} modules, ${(bytes / 1024).toFixed(0)} KiB unminified, no Node built-ins.`,
);
