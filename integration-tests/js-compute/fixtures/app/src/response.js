/* eslint-env serviceworker */

import { routes } from './routes.js';
import {
  assert,
  assertRejects,
  assertThrows,
  streamToString,
} from './assertions.js';
import { allowDynamicBackends } from 'fastly:backend';
import { CacheOverride } from 'fastly:cache-override';

routes.set('/response/stall', async (event) => {
  // keep connection open 10 seconds
  event.waitUntil(new Promise((resolve) => setTimeout(resolve, 10_000)));
  return new Response(
    new ReadableStream({
      start(controller) {
        // stall
      },
    }),
  );
});

routes.set('/response/text/guest-backed-stream', async () => {
  let contents = new Array(10).fill(new Uint8Array(500).fill(65));
  contents.push(new Uint8Array([0, 66]));
  contents.push(new Uint8Array([1, 1, 2, 65]));
  let res = new Response(iteratableToStream(contents));
  let text = await res.text();

  assert(
    text,
    'A'.repeat(5000) + '\x00B\x01\x01\x02A',
    `await res.text() === "a".repeat(5000)`,
  );
});

routes.set('/response/json/guest-backed-stream', async () => {
  let obj = { a: 1, b: 2, c: { d: 3 } };
  let encoder = new TextEncoder();
  let contents = encoder.encode(JSON.stringify(obj));
  let res = new Response(iteratableToStream([contents]));
  let json = await res.json();

  assert(json, obj, `await res.json() === obj`);
});

routes.set('/response/arrayBuffer/guest-backed-stream', async () => {
  let obj = { a: 1, b: 2, c: { d: 3 } };
  let encoder = new TextEncoder();
  let contents = encoder.encode(JSON.stringify(obj));
  let res = new Response(iteratableToStream([contents]));
  let json = await res.arrayBuffer();

  assert(json, contents.buffer, `await res.json() === contents.buffer`);
});

routes.set('/response/ip-port-undefined', async () => {
  let res = new Response();
  assert(res.ip, undefined);
  assert(res.port, undefined);
});

routes.set('/response/clone', async () => {
  const response = new Response('hello', {
    status: 201,
    statusText: 'Created',
    headers: { 'x-test': 'original' },
  });
  response.headers.append('set-cookie', 'a=1');
  response.headers.append('set-cookie', 'b=2');
  const clone = response.clone();
  const secondClone = response.clone();
  clone.headers.set('x-test', 'clone');
  assert(response.headers.get('x-test'), 'original');
  assert(clone.headers.get('x-test'), 'clone');
  assert(clone.headers.getSetCookie(), ['a=1', 'b=2']);
  assert(await clone.text(), 'hello');
  assert(await response.text(), 'hello');
  assert(await secondClone.text(), 'hello');
});

routes.set('/response/clone/send', async () => {
  const response = new Response('hello', { status: 201 });
  return response.clone();
});

routes.set('/response/clone/cancel', async () => {
  // Both cancellation orders must preserve branch order in the source's reasons.
  for (const cloneFirst of [false, true]) {
    let cancelCalls = 0;
    let cancelReason;
    let finishCancel;
    const source = new ReadableStream({
      cancel(reason) {
        cancelCalls++;
        cancelReason = reason;
        return new Promise((resolve) => {
          finishCancel = resolve;
        });
      },
    });
    const response = new Response(source);
    const clone = response.clone();
    const reader = response.body.getReader();
    const pendingRead = reader.read();
    const originalReason = { branch: 'original' };
    const cloneReason = { branch: 'clone' };
    let firstSettled = false;
    const first = cloneFirst
      ? clone.body.cancel(cloneReason)
      : reader.cancel(originalReason);
    first.then(() => {
      firstSettled = true;
    });
    // Canceling one branch leaves its promise pending and the source active.
    await Promise.resolve();
    assert(cancelCalls, 0);
    assert(firstSettled, false);
    const second = cloneFirst
      ? reader.cancel(originalReason)
      : clone.body.cancel(cloneReason);
    await Promise.resolve();
    assert(cancelCalls, 1);
    assert(cancelReason[0] === originalReason, true);
    assert(cancelReason[1] === cloneReason, true);
    // The first cancellation also waits for the source's cancellation.
    assert(firstSettled, false);
    finishCancel();
    await Promise.all([first, second]);
    assert((await pendingRead).done, true);
  }

  // A source cancellation failure must reject both branch cancellations.
  const failing = new Response(
    new ReadableStream({
      cancel() {
        throw new Error('cancel failed');
      },
    }),
  );
  const failingClone = failing.clone();
  const first = failing.body.cancel('original');
  const second = failingClone.body.cancel('clone');
  await Promise.all([
    assertRejects(() => first, Error, 'cancel failed'),
    assertRejects(() => second, Error, 'cancel failed'),
  ]);

  // A canceled branch must also settle if the other branch reaches source EOF.
  let controller;
  const closing = new Response(
    new ReadableStream({
      start(c) {
        controller = c;
      },
    }),
  );
  const closingClone = closing.clone();
  const canceled = closing.body.cancel();
  controller.close();
  assert(await closingClone.text(), '');
  await canceled;

  // Source errors reject the remaining branch but settle the canceled branch.
  let errorController;
  const erroring = new Response(
    new ReadableStream({
      start(c) {
        errorController = c;
      },
    }),
  );
  const erroringClone = erroring.clone();
  const canceledBeforeError = erroring.body.cancel();
  errorController.error(new Error('source failed'));
  await assertRejects(() => erroringClone.text(), Error, 'source failed');
  await canceledBeforeError;
});

routes.set('/response/clone/error', async () => {
  const response = new Response(
    new ReadableStream({
      start(controller) {
        controller.error(new Error('stream failed'));
      },
    }),
  );
  const clone = response.clone();
  await assertRejects(() => response.text(), Error, 'stream failed');
  await assertRejects(() => clone.text(), Error, 'stream failed');
});

routes.set('/response/clone/upstream', async () => {
  const response = await fetch('https://http-me.fastly.dev/json', {
    backend: 'httpme',
    cacheOverride: new CacheOverride('pass'),
  });
  const clone = response.clone();
  assert(clone.url, response.url);
  assert(clone.status, response.status);
  assert(clone.statusText, response.statusText);
  assert(clone.version, response.version);
  assert(clone.ip, response.ip);
  assert(clone.port, response.port);
  assert(
    clone.headers.get('content-type'),
    response.headers.get('content-type'),
  );
  const originalBody = await response.text();
  assert(await clone.text(), originalBody);
});

routes.set('/response/clone/locked', async () => {
  const response = new Response('hello');
  const reader = response.body.getReader();
  // A locked body is unusable even before it has been disturbed.
  assert(response.bodyUsed, false);
  assertThrows(() => response.clone(), TypeError);
  reader.releaseLock();
  assert(await response.clone().text(), 'hello');
});

routes.set('/response/clone/stream', async () => {
  const chunk = new Uint8Array([1, 2, 3]);
  const response = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(chunk);
        controller.close();
      },
    }),
  );
  const clone = response.clone();
  await response.body.getReader().read();
  // The clone must capture the chunk before the original consumer mutates it.
  chunk[0] = 9;
  const second = await clone.body.getReader().read();
  assert(second.value[0], 1);

  // An uncloneable chunk errors the cloned branch, not the original branch.
  const uncloneable = () => {};
  const failingResponse = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(uncloneable);
      },
    }),
  );
  const failingClone = failingResponse.clone();
  assert((await failingResponse.body.getReader().read()).value, uncloneable);
  await assertRejects(() => failingClone.body.getReader().read());
});

routes.set('/response/request-body-init', async () => {
  allowDynamicBackends(true);
  const downloadResp = await fetch('https://http-me.fastly.dev/json');
  const postResp = await fetch(
    new Request('https://http-me.fastly.dev/anything', {
      method: 'POST',
      body: downloadResp.body,
    }),
  );
  let body = await postResp.json();
  assert(JSON.parse(body['body'])['data']['name'] === 'Test Product', true);
});

routes.set('/response/blob', async () => {
  const blob = new Blob(['<h1>blob</h1>'], { type: 'text/html' });
  return new Response(blob);
});

function iteratableToStream(iterable) {
  return new ReadableStream({
    async pull(controller) {
      for await (const value of iterable) {
        controller.enqueue(value);
      }
      controller.close();
    },
  });
}
