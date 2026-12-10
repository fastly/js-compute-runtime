#!/usr/bin/env node
// Mirror the main @fastly/js-compute version into each per-platform
// NightMonkey subpackage, and update the main package's optionalDependencies
// pins to match. Run from release-please's lock-and-docs step and in the
// publish job before `npm publish`.
import { readFile, writeFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const mainPkgPath = join(repoRoot, 'package.json');
const mainPkg = JSON.parse(await readFile(mainPkgPath, 'utf8'));
const { version } = mainPkg;

const packagesDir = join(repoRoot, 'packages');
const entries = await readdir(packagesDir, { withFileTypes: true });
const subpackages = entries
  .filter((e) => e.isDirectory() && e.name.startsWith('js-compute-nightmonkey-'))
  .map((e) => e.name);

for (const name of subpackages) {
  const pkgPath = join(packagesDir, name, 'package.json');
  const pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
  if (pkg.version === version) continue;
  pkg.version = version;
  await writeFile(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
  console.log(`  ${pkg.name} -> ${version}`);
}

const optDeps = mainPkg.optionalDependencies ?? {};
let mainChanged = false;
for (const name of subpackages) {
  const scoped = `@fastly/${name}`;
  if (optDeps[scoped] !== version) {
    optDeps[scoped] = version;
    mainChanged = true;
  }
}
if (mainChanged) {
  mainPkg.optionalDependencies = optDeps;
  await writeFile(mainPkgPath, JSON.stringify(mainPkg, null, 2) + '\n');
  console.log(`  @fastly/js-compute optionalDependencies -> ${version}`);
}
