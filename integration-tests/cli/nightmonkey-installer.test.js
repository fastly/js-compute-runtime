import test from 'brittle';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installNightmonkey } from '../../scripts/install-nightmonkey.js';

const testUnix = process.platform === 'win32' ? test.skip : test;

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const RELEASE = 'release nightmonkey binary';
const RELEASE_SHA = sha256(RELEASE);

async function setup(t) {
  const destination = await mkdtemp(join(tmpdir(), 'nightmonkey-test-'));
  t.teardown(() => rm(destination, { recursive: true, force: true }));
  return { destination, binary: join(destination, 'nightmonkey') };
}

async function install(destination, { expectedSha, fetch }) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch =
    fetch ??
    (async () => {
      throw new Error('unexpected download');
    });
  try {
    await installNightmonkey({
      destination,
      platform: 'linux',
      arch: 'x64',
      localSrc: undefined,
      expectedSha,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
}

testUnix(
  'existing binary matching the recorded SHA256 is kept without downloading',
  async function (t) {
    const { destination, binary } = await setup(t);
    await writeFile(binary, RELEASE, { mode: 0o600 });

    await install(destination, { expectedSha: RELEASE_SHA });

    t.is(await readFile(binary, 'utf8'), RELEASE);
    t.is((await stat(binary)).mode & 0o777, 0o755);
  },
);

test('existing binary not matching the recorded SHA256 is replaced', async function (t) {
  const { destination, binary } = await setup(t);
  await writeFile(binary, 'partial or tampered');

  await install(destination, {
    expectedSha: RELEASE_SHA,
    fetch: async () => new Response(RELEASE),
  });

  t.is(await readFile(binary, 'utf8'), RELEASE);
  t.alike(await readdir(destination), ['nightmonkey']);
});

test('a failed download leaves no unverified binary behind', async function (t) {
  const { destination } = await setup(t);
  await writeFile(join(destination, 'nightmonkey'), 'partial or tampered');

  await assert.rejects(
    install(destination, {
      expectedSha: RELEASE_SHA,
      fetch: async () => new Response('wrong binary'),
    }),
    /SHA256 mismatch/,
  );

  t.alike(await readdir(destination), []);
});

test('existing binary is kept when no SHA256 is recorded', async function (t) {
  const { destination, binary } = await setup(t);
  await writeFile(binary, 'locally built binary');

  await install(destination, { expectedSha: '' });

  t.is(await readFile(binary, 'utf8'), 'locally built binary');
});
