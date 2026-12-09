import test from 'brittle';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  chmod,
  copyFile,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installWasmtime } from '../../scripts/install-wasmtime.js';

const testUnix = process.platform === 'win32' ? test.skip : test;

const { wasmtime } = JSON.parse(
  await readFile(new URL('../../package.json', import.meta.url), 'utf8'),
);
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

async function withFetch(fake, fn) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fake;
  try {
    return await fn();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

const noDownload = async () => {
  throw new Error('unexpected download');
};
const badArchive = async () => new Response('not a valid release archive');

// The recorded checksum only matches the real release binary, so these tests
// copy it in from a real install when one is present, and otherwise check the
// mismatch path alone.
testUnix(
  'existing binary matching the recorded checksum is kept without downloading',
  async function (t) {
    const real = join(
      fileURLToPath(new URL('../../vendor/wasmtime/bin/', import.meta.url)),
      'wasmtime',
    );
    const { platform, arch } = process;
    const archive = {
      'linux-x64': 'x86_64-linux.tar.xz',
      'linux-arm64': 'aarch64-linux.tar.xz',
      'darwin-x64': 'x86_64-macos.tar.xz',
      'darwin-arm64': 'aarch64-macos.tar.xz',
    }[`${platform}-${arch}`];
    if (
      !archive ||
      !existsSync(real) ||
      sha256(await readFile(real)) !== wasmtime.binarySha256[archive]
    ) {
      t.comment('no verified wasmtime install to copy; skipping');
      return;
    }

    const destination = await mkdtemp(join(tmpdir(), 'wasmtime-test-'));
    t.teardown(() => rm(destination, { recursive: true, force: true }));
    const binary = join(destination, 'wasmtime');
    await copyFile(real, binary);
    await chmod(binary, 0o600);

    await withFetch(noDownload, () => installWasmtime({ destination }));

    t.is((await stat(binary)).mode & 0o777, 0o755);
  },
);

test('existing binary not matching the recorded checksum is removed and reinstalled', async function (t) {
  const destination = await mkdtemp(join(tmpdir(), 'wasmtime-test-'));
  t.teardown(() => rm(destination, { recursive: true, force: true }));
  await writeFile(join(destination, 'wasmtime'), 'partial or tampered');

  await withFetch(badArchive, () =>
    assert.rejects(
      installWasmtime({ destination, platform: 'linux', arch: 'x64' }),
      /SHA-256 checksum mismatch/,
    ),
  );
  // The download failed, so nothing unverified may be left behind.
  t.alike(await readdir(destination), []);
});

test('rejects a bad checksum before extracting or installing', async function (t) {
  const destination = await mkdtemp(join(tmpdir(), 'wasmtime-test-'));
  t.teardown(() => rm(destination, { recursive: true, force: true }));
  await withFetch(badArchive, () =>
    assert.rejects(
      installWasmtime({ destination, platform: 'linux', arch: 'x64' }),
      /SHA-256 checksum mismatch/,
    ),
  );
  t.alike(await readdir(destination), []);
});

test('postinstall can be skipped without downloading', function (t) {
  const script = fileURLToPath(
    new URL('../../scripts/install-wasmtime.js', import.meta.url),
  );
  const result = spawnSync(process.execPath, [script], {
    encoding: 'utf8',
    env: { ...process.env, FASTLY_SKIP_WASMTIME_INSTALL: '1' },
  });
  t.is(result.status, 0);
  t.ok(result.stdout.includes('Skipping Wasmtime installation'));
});
