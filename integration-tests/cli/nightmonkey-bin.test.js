import test from 'brittle';
import { getBinPath } from 'get-bin-path';
import { prepareEnvironment } from '@jakechampion/cli-testing-library';

const cli = await getBinPath({ name: 'js-compute' });

test('--enable-nightmonkey and --disable-aot are mutually exclusive', async function (t) {
  const { execute, cleanup, writeFile, path } = await prepareEnvironment();
  t.teardown(async function () {
    await cleanup();
  });

  await writeFile('./index.js', `addEventListener('fetch', function(){})`);
  await writeFile('./dummy.wasm', '');

  const { code, stderr } = await execute(
    process.execPath,
    `${cli} ${path}/index.js ${path}/out.wasm --enable-nightmonkey --disable-aot --engine-wasm=${path}/dummy.wasm`,
  );

  const stderrText = stderr.join('\n');
  t.not(code, 0);
  t.ok(
    stderrText.includes(
      '--enable-nightmonkey cannot be combined with --disable-aot',
    ),
    `stderr should mention the conflict, got: ${stderrText}`,
  );
});

test('--nightmonkey-bin without --enable-nightmonkey warns', async function (t) {
  const { execute, cleanup, writeFile, path } = await prepareEnvironment();
  t.teardown(async function () {
    await cleanup();
  });

  await writeFile('./index.js', `addEventListener('fetch', function(){})`);
  await writeFile('./dummy.wasm', '');

  const { stderr } = await execute(
    process.execPath,
    `${cli} ${path}/index.js ${path}/out.wasm --nightmonkey-bin=${path}/does-not-matter --engine-wasm=${path}/dummy.wasm`,
  );

  const stderrText = stderr.join('\n');
  t.ok(
    stderrText.includes(
      '--nightmonkey-bin has no effect without --enable-nightmonkey',
    ),
    `stderr should warn, got: ${stderrText}`,
  );
});

test('--help documents --enable-nightmonkey and --nightmonkey-bin', async function (t) {
  const { execute, cleanup } = await prepareEnvironment();
  t.teardown(async function () {
    await cleanup();
  });

  const { code, stdout } = await execute(process.execPath, `${cli} --help`);
  const stdoutText = stdout.join('\n');
  t.is(code, 0);
  t.ok(
    stdoutText.includes('--enable-nightmonkey'),
    `help should document --enable-nightmonkey`,
  );
  t.ok(
    stdoutText.includes('--nightmonkey-bin'),
    `help should document --nightmonkey-bin`,
  );
});
