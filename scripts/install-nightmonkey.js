#!/usr/bin/env node
// Postinstall downloader for the NightMonkey AOT compiler binary.
// Follows the same pattern as install-wasmtime.js: artifact name is derived
// from host platform/arch, downloaded from this repo's GitHub Releases for
// the version in package.json, SHA256-verified, and installed into
// vendor/nightmonkey/bin/.
//
// Local-testing overrides (checked in order, first match wins):
//   1. NIGHTMONKEY_BIN_SRC=<path>     copy a prebuilt binary from <path>
//                                     instead of downloading
//   2. existing binary at target      kept as-is when package.json records no
//                                     SHA256 for this platform (development
//                                     builds), so you can drop in your own,
//                                     e.g. from build-release-nightmonkey.sh.
//                                     When a SHA256 is recorded (releases),
//                                     the existing binary is re-verified and
//                                     replaced if it does not match.
//
// Opt-out:
//   FASTLY_SKIP_NIGHTMONKEY_INSTALL=1  skip entirely (CLI will then fall back
//                                      to --nightmonkey-bin or the dev path
//                                      at the repo root, if either exists)
//
// Local-development invocation:
//   node scripts/install-nightmonkey.js --local [path]
//     Same as setting NIGHTMONKEY_BIN_SRC; path defaults to the repo-root
//     fastly-nightmonkey[.exe] produced by build-release-nightmonkey.sh.
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
} from 'node:fs/promises';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, '..');
const binDir = join(repoRoot, 'vendor', 'nightmonkey', 'bin');

function getPlatformInfo(platform, arch) {
  if (platform === 'linux' && arch === 'x64') {
    return { artifact: 'x86_64-linux', binary: 'nightmonkey' };
  }
  if (platform === 'linux' && arch === 'arm64') {
    return { artifact: 'aarch64-linux', binary: 'nightmonkey' };
  }
  if (platform === 'darwin' && arch === 'arm64') {
    return { artifact: 'aarch64-macos', binary: 'nightmonkey' };
  }
  if (platform === 'win32' && arch === 'x64') {
    return { artifact: 'x86_64-windows.exe', binary: 'nightmonkey.exe' };
  }
  return null;
}

async function downloadFile(url, dest) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to download ${url}: ${response.status}`);
  }
  await pipeline(Readable.fromWeb(response.body), createWriteStream(dest));
}

async function sha256Of(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function installFromLocal(srcPath, binaryPath) {
  if (!existsSync(srcPath)) {
    throw new Error(
      `NIGHTMONKEY_BIN_SRC points to a non-existent file: ${srcPath}`,
    );
  }
  await mkdir(dirname(binaryPath), { recursive: true });
  await copyFile(srcPath, binaryPath);
  if (process.platform !== 'win32') await chmod(binaryPath, 0o755);
  console.log(`nightmonkey: installed from ${srcPath}`);
}

export async function installNightmonkey({
  destination = binDir,
  platform = process.platform,
  arch = process.arch,
  localSrc = process.env.NIGHTMONKEY_BIN_SRC,
  // Defaults to the value recorded in package.json for this platform.
  expectedSha = undefined,
} = {}) {
  const info = getPlatformInfo(platform, arch);
  if (info === null) {
    console.warn(
      `nightmonkey: no prebuilt binary is published for ${platform}-${arch}. ` +
        `--enable-nightmonkey will require --nightmonkey-bin or a binary at ` +
        `the repo root. Continuing without installing.`,
    );
    return;
  }

  const binaryPath = join(destination, info.binary);

  if (localSrc) {
    await installFromLocal(resolve(localSrc), binaryPath);
    return;
  }

  const { version, nightmonkey } = JSON.parse(
    await readFile(join(repoRoot, 'package.json'), 'utf8'),
  );
  const nmVersion = nightmonkey?.version ?? version;
  if (expectedSha === undefined) {
    expectedSha = nightmonkey?.sha256?.[info.artifact];
  }

  if (!expectedSha) {
    if (existsSync(binaryPath)) {
      // Nothing to verify against: keep a binary the developer dropped in.
      if (platform !== 'win32') await chmod(binaryPath, 0o755);
      console.log(`nightmonkey: using existing binary at ${binaryPath}`);
      return;
    }
    console.warn(
      `nightmonkey: no SHA256 recorded for ${info.artifact} in package.json. ` +
        `This is expected in development builds between releases. Skipping ` +
        `install; the CLI will fall back to --nightmonkey-bin or a repo-root ` +
        `binary at compile time.`,
    );
    return;
  }

  if (existsSync(binaryPath)) {
    if ((await sha256Of(binaryPath)) === expectedSha) {
      if (platform !== 'win32') await chmod(binaryPath, 0o755);
      console.log(`nightmonkey: already installed at ${binaryPath}`);
      return;
    }
    // Remove it before downloading, so a failed download cannot leave an
    // unverified binary in place for the CLI to pick up.
    console.warn(
      `nightmonkey: existing binary at ${binaryPath} does not match the ` +
        `recorded SHA256; reinstalling`,
    );
    await rm(binaryPath, { force: true });
  }

  const tag = `v${nmVersion}`;
  const file = `fastly-nightmonkey-${info.artifact}`;
  const url = `https://github.com/fastly/js-compute-runtime/releases/download/${tag}/${file}`;

  console.log(`nightmonkey: downloading ${file} for ${platform}-${arch}`);
  await mkdir(destination, { recursive: true });
  // Download next to the destination and rename into place only after
  // verification, so binaryPath only ever holds a verified binary.
  const tempDir = await mkdtemp(join(destination, '.nightmonkey-install-'));
  try {
    const tempPath = join(tempDir, info.binary);
    await downloadFile(url, tempPath);

    const actualSha = await sha256Of(tempPath);
    if (actualSha !== expectedSha) {
      throw new Error(
        `nightmonkey: SHA256 mismatch for ${file}: expected ${expectedSha}, got ${actualSha}`,
      );
    }

    if (platform !== 'win32') await chmod(tempPath, 0o755);
    await rename(tempPath, binaryPath);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
  console.log(`nightmonkey: installed at ${binaryPath}`);
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  if (process.env.FASTLY_SKIP_NIGHTMONKEY_INSTALL === '1') {
    console.log(
      'nightmonkey: skipping install (FASTLY_SKIP_NIGHTMONKEY_INSTALL=1)',
    );
  } else {
    let localSrc;
    const localIdx = process.argv.indexOf('--local');
    if (localIdx !== -1) {
      localSrc =
        process.argv[localIdx + 1] ??
        join(
          repoRoot,
          process.platform === 'win32'
            ? 'fastly-nightmonkey.exe'
            : 'fastly-nightmonkey',
        );
    }
    installNightmonkey({ localSrc }).catch((error) => {
      console.error('nightmonkey: install failed:', error.message);
      console.error(
        'This is non-fatal; --enable-nightmonkey will error at compile time if the binary is missing. You can set FASTLY_SKIP_NIGHTMONKEY_INSTALL=1 to suppress this message.',
      );
      // Do not exit non-zero: a missing nightmonkey binary should not fail
      // `npm install` for users who do not plan to use --enable-nightmonkey.
    });
  }
}
