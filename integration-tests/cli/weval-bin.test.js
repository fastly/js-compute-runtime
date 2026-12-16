import test from 'brittle';
import { getBinPath } from 'get-bin-path';
import { prepareEnvironment } from '@jakechampion/cli-testing-library';
import { chmodSync } from 'node:fs';

const cli = await getBinPath({ name: 'js-compute' });

// The fake weval binary is a shell script. Windows has no equivalent that
// Node can spawn without a shell (it refuses .bat/.cmd files, see
// CVE-2024-27980), so this only runs on Unix-like platforms.
const testUnix = process.platform === 'win32' ? test.skip : test;

testUnix(
  'should use --weval-bin when set and AOT is enabled',
  async function (t) {
    const { execute, cleanup, writeFile, exists, path } =
      await prepareEnvironment();
    t.teardown(async function () {
      await cleanup();
    });

    await writeFile('./index.js', `addEventListener('fetch', function(){})`);
    await writeFile('./dummy.wasm', '');

    const markerPath = `${path}/weval-bin-invoked`;
    const wrapperPath = `${path}/weval-wrapper.sh`;

    await writeFile(
      './weval-wrapper.sh',
      `#!/bin/sh
echo "invoked" > "${markerPath}"
exit 1
`,
    );
    chmodSync(wrapperPath, 0o755);

    const { code } = await execute(
      process.execPath,
      `${cli} ${path}/index.js ${path}/out.wasm --enable-aot --engine-wasm=${path}/dummy.wasm --weval-bin=${wrapperPath}`,
    );

    t.is(await exists('./weval-bin-invoked'), true);
    t.is(code, 1);
  },
);
