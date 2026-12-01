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
  response.headers[Symbol.iterator] = () => {
    throw new Error('clone must not iterate through user code');
  };
  const clone = response.clone();
  const secondClone = response.clone();
  assert(clone.status, 201);
  assert(clone.statusText, 'Created');
  assert(clone.url, response.url);
  assert(clone.type, response.type);
  clone.headers.set('x-test', 'clone');
  assert(response.headers.get('x-test'), 'original');
  assert(clone.headers.get('x-test'), 'clone');
  assert(clone.headers.getSetCookie(), ['a=1', 'b=2']);
  assert(await clone.text(), 'hello');
  assert(response.bodyUsed, false);
  assert(await response.text(), 'hello');
  assert(await secondClone.text(), 'hello');
  assertThrows(() => response.clone(), TypeError);
});

routes.set('/response/clone/send', async () => {
  const response = new Response('hello', { status: 201 });
  return response.clone();
});

routes.set('/response/clone/cancel', async () => {
  const response = new Response('hello');
  const clone = response.clone();
  const canceled = response.body.cancel('original canceled');
  assert(response.bodyUsed, true);
  assert(clone.bodyUsed, false);
  assert(await clone.text(), 'hello');
  await canceled;

  let sourceCanceled = false;
  const source = new ReadableStream({
    cancel() {
      sourceCanceled = true;
    },
  });
  const streamed = new Response(source);
  const streamedClone = streamed.clone();
  const reader = streamed.body.getReader();
  const pendingRead = reader.read();
  await Promise.all([
    reader.cancel('original'),
    streamedClone.body.cancel('clone'),
  ]);
  assert((await pendingRead).done, true);
  assert(sourceCanceled, false);
  assert(source.locked, true);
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

routes.set('/response/clone/empty-and-locked', async () => {
  const empty = new Response(null, { status: 204 });
  const clone = empty.clone();
  assert(clone.status, 204);
  assert(clone.body, null);
  assert(await clone.text(), '');

  const response = new Response('hello');
  const reader = response.body.getReader();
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
  const first = await response.body.getReader().read();
  assert(first.value === chunk, true);
  first.value[0] = 9;
  const second = await clone.body.getReader().read();
  assert(second.value === chunk, false);
  assert(second.value[0], 1);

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
