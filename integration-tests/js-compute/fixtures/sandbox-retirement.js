// Regression fixture for sandbox retirement, including issues #1642, #1645 and #1646.

import { setReusableSandboxOptions } from 'fastly:runtime';

setReusableSandboxOptions({ maxRequests: 0, betweenRequestTimeoutMs: 2000 });

addEventListener('fetch', (event) => {
  const path = new URL(event.request.url).pathname;
  if (path === '/idle') {
    event.respondWith(new Response('ok\n'));
    return;
  }
  if (path === '/throw') {
    throw new Error('request handler failed');
  }
  if (path === '/incomplete') {
    event.respondWith(new Promise(() => {}));
    return;
  }

  let sent = 0;
  let body = new ReadableStream({
    pull(controller) {
      if (sent >= 5 * 1024 * 1024) {
        controller.close();
        return;
      }
      const chunk = crypto.getRandomValues(new Uint8Array(65536));
      sent += chunk.length;
      controller.enqueue(chunk);
    },
  });
  if (path === '/gzip') {
    body = body.pipeThrough(new CompressionStream('gzip'));
  }
  event.respondWith(new Response(body));
});
