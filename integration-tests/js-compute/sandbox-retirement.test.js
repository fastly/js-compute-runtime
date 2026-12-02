import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const directory = await mkdtemp(join(tmpdir(), 'js-compute-retirement-'));
let server;
let exited;
let output = '';

try {
  const wasm = join(directory, 'main.wasm');
  const cli = fileURLToPath(
    new URL('../../dist/cli/js-compute-runtime-cli.js', import.meta.url),
  );
  const fixture = fileURLToPath(
    new URL('./fixtures/sandbox-retirement.js', import.meta.url),
  );
  const flags = [
    ...(process.argv.includes('--debug-build') ? ['--debug-build'] : []),
    ...(process.argv.includes('--aot') ? [] : ['--disable-aot']),
  ];
  execFileSync(process.execPath, [cli, ...flags, fixture, wasm], {
    stdio: 'inherit',
  });

  const updates = new EventEmitter();
  server = spawn('viceroy', ['-vv', '--addr', '127.0.0.1:0', wasm]);
  exited = once(server, 'exit');
  for (const stream of [server.stdout, server.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', (data) => {
      output += data;
      updates.emit('change');
    });
  }
  server.on('exit', () => updates.emit('change'));
  server.on('error', () => updates.emit('change'));

  async function waitForOutput(pattern, start = 0) {
    const signal = AbortSignal.timeout(30_000);
    while (!pattern.test(output.slice(start))) {
      assert.equal(server.exitCode, null, output);
      assert.equal(server.signalCode, null, output);
      await once(updates, 'change', { signal }).catch((cause) => {
        throw new Error(`Waiting for ${pattern} failed:\n${output}`, { cause });
      });
    }
    return output.slice(start);
  }

  await waitForOutput(/Listening on http:\/\/127\.0\.0\.1:\d+/);
  const port = Number(
    output.match(/Listening on http:\/\/127\.0\.0\.1:(\d+)/)[1],
  );

  async function request(path, disconnect, host = 'localhost') {
    const socket = createConnection({ port, host: '127.0.0.1' });
    socket.setTimeout(30_000, () => {
      socket.destroy(new Error('Timed out waiting for response'));
    });
    let response = '';
    socket.on('data', (data) => {
      response += data.toString('latin1');
      if (disconnect) socket.destroy();
    });
    const closed = once(socket, 'close');
    socket.on('connect', () => {
      socket.write(
        `GET ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`,
      );
    });
    await closed;
    if (disconnect) assert.match(response, /^HTTP\/1\.1 200/);
    return response;
  }

  for (const path of ['/stream', '/gzip']) {
    const start = output.length;
    await request(path, true);
    const logs = await waitForOutput(/request completed in /, start);
    // Ensure the disconnect reached the body writer, rather than finishing the response.
    assert.match(logs, /Unexpected error sending a chunk to a streaming body/);
    assert.doesNotMatch(
      logs,
      /WebAssembly (?:exited with error|trapped)|exit status [1-9]/,
    );
  }

  // Request failures still produce diagnostics and a 500, but not a failed Wasm invocation.
  for (const [path, host, diagnostic] of [
    [
      '/incomplete',
      'localhost',
      /JS event loop terminated without completing the request/,
    ],
    ['/throw', 'localhost', /request handler failed/],
    ['/stream', 'localhost:99999', /initialization of FetchEvent/],
  ]) {
    const start = output.length;
    const response = await request(path, false, host);
    const logs = await waitForOutput(/request completed in /, start);
    assert.match(response, /^HTTP\/1\.1 500/);
    assert.match(logs, diagnostic);
    assert.doesNotMatch(
      logs,
      /WebAssembly (?:exited with error|trapped)|exit status [1-9]/,
    );
  }

  // A successful request keeps the sandbox reusable until its idle timeout expires.
  const start = output.length;
  const response = await request('/idle', false);
  assert.match(response, /^HTTP\/1\.1 200/);
  const logs = await waitForOutput(/request completed in /, start);
  assert.doesNotMatch(
    logs,
    /WebAssembly (?:exited with error|trapped)|exit status [1-9]/,
  );
  await Promise.race([
    exited,
    new Promise((_, reject) => {
      setTimeout(
        () =>
          reject(
            new Error(
              'Timed out waiting for runtime to exit after idle timeout',
            ),
          ),
        30_000,
      );
    }),
  ]);
  assert.equal(server.signalCode, null);
  assert.equal(server.exitCode, 0);
} finally {
  if (server && server.exitCode === null && server.signalCode === null) {
    server.kill('SIGINT');
    await exited;
  }
  await rm(directory, { recursive: true, force: true });
}
