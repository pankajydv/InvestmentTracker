const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const http = require('node:http');
const https = require('node:https');
const providerHttp = require('../server/services/providerHttp');
const { fetchDividendEventsForRange, resolveAmfiCodeByISIN } = require('../server/services/priceService');

function createRequest(context) {
  const req = new EventEmitter();
  req.destroy = context.mock.fn((error) => req.emit('error', error));
  return req;
}

for (const method of ['get', 'request']) {
  test(`${method} aborts a provider that never sends headers`, async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    const req = createRequest(context);
    context.mock.method(https, method, () => req);

    const pending = new Promise((resolve, reject) => {
      const request = method === 'get'
        ? providerHttp.get('https://example.test/prices', resolve)
        : providerHttp.request({ hostname: 'example.test', path: '/prices' }, resolve);
      request.on('error', reject);
    });
    const rejected = assert.rejects(pending, { code: 'ETIMEDOUT' });
    context.mock.timers.tick(providerHttp.REQUEST_TIMEOUT_MS);
    await rejected;
    assert.equal(req.destroy.mock.callCount(), 1);
  });
}

test('NASDAQ dividend timeout rejects and a subsequent fetch can succeed', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const stalled = createRequest(context);
  context.mock.method(https, 'get', () => stalled);

  const rejected = assert.rejects(
    fetchDividendEventsForRange('MSFT', '2026-01-01', '2026-12-31', { assetType: 'FOREIGN_STOCK' }),
    /Provider request timed out/
  );
  context.mock.timers.tick(providerHttp.REQUEST_TIMEOUT_MS);
  await rejected;

  context.mock.method(https, 'get', (url, options, callback) => {
    assert.equal(new URL(url).hostname, 'api.nasdaq.com');
    const req = createRequest(context);
    const res = Readable.from([JSON.stringify({
      data: { dividends: { rows: [{
        amount: '$0.91', exOrEffDate: '11/19/2026', recordDate: '11/19/2026', paymentDate: '12/10/2026',
      }] } },
    })]);
    res.statusCode = 200;
    queueMicrotask(() => {
      req.emit('response', res);
      callback(res);
    });
    return req;
  });

  const result = await fetchDividendEventsForRange('MSFT', '2026-01-01', '2026-12-31', {
    assetType: 'FOREIGN_STOCK',
  });
  assert.equal(result.dividends.length, 1);
  assert.equal(result.dividends[0].payment_date, '2026-12-10');
});

test('a trickling response body cannot extend the request deadline', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const req = createRequest(context);
  const res = new EventEmitter();
  context.mock.method(https, 'get', (url, options, callback) => {
    queueMicrotask(() => {
      req.emit('response', res);
      callback(res);
    });
    return req;
  });

  const pending = new Promise((resolve, reject) => {
    providerHttp.get('https://example.test/prices', {}, (response) => {
      response.on('data', () => {});
      response.on('end', resolve);
      response.on('error', reject);
    }).on('error', reject);
  });
  const rejected = assert.rejects(pending, { code: 'ETIMEDOUT' });
  await Promise.resolve();
  context.mock.timers.tick(providerHttp.REQUEST_TIMEOUT_MS / 2);
  res.emit('data', 'partial');
  context.mock.timers.tick(providerHttp.REQUEST_TIMEOUT_MS / 2);
  await rejected;
});

test('deadline destroys the real connection when a response stops mid-body', async (context) => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('{"partial":');
  });
  context.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.mock.method(https, 'get', (...args) => http.get(...args));
  context.mock.timers.enable({ apis: ['setTimeout'] });

  let responseReceived;
  const ready = new Promise((resolve) => { responseReceived = resolve; });
  let response;
  const pending = new Promise((resolve, reject) => {
    providerHttp.get(`http://127.0.0.1:${server.address().port}/prices`, (res) => {
      response = res;
      res.on('data', () => {});
      res.on('end', resolve);
      res.on('error', reject);
      responseReceived();
    }).on('error', reject);
  });
  const rejected = assert.rejects(pending, { code: 'ETIMEDOUT' });
  await ready;
  const closed = new Promise((resolve) => response.once('close', resolve));
  context.mock.timers.tick(providerHttp.REQUEST_TIMEOUT_MS);
  await rejected;
  await closed;
  assert.equal(response.destroyed, true);
});

test('completed and failed requests cancel their deadlines', (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = [];
  context.mock.method(https, 'get', () => {
    const req = createRequest(context);
    requests.push(req);
    return req;
  });

  const completed = providerHttp.get('https://example.test/complete', () => {});
  const res = new EventEmitter();
  completed.emit('response', res);
  res.emit('end');
  const failed = providerHttp.get('https://example.test/failed', () => {});
  failed.emit('error', new Error('connection failed'));

  context.mock.timers.tick(providerHttp.REQUEST_TIMEOUT_MS);
  assert.ok(requests.every((req) => req.destroy.mock.callCount() === 0));
});

test('fetch deadline remains active during body reading and preserves caller cancellation', async (context) => {
  const deadline = new AbortController();
  const caller = new AbortController();
  context.mock.method(AbortSignal, 'timeout', (ms) => {
    assert.equal(ms, providerHttp.REQUEST_TIMEOUT_MS);
    return deadline.signal;
  });
  context.mock.method(globalThis, 'fetch', async (url, options) => ({
    json: () => new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
    }),
  }));

  const response = await providerHttp.fetchWithTimeout('https://example.test/prices', { signal: caller.signal });
  const rejected = assert.rejects(response.json(), /deadline expired/);
  deadline.abort(new Error('deadline expired'));
  await rejected;

  const freshDeadline = new AbortController();
  context.mock.method(AbortSignal, 'timeout', () => freshDeadline.signal);
  const nextResponse = await providerHttp.fetchWithTimeout('https://example.test/prices', { signal: caller.signal });
  const callerRejected = assert.rejects(nextResponse.json(), /caller cancelled/);
  caller.abort(new Error('caller cancelled'));
  await callerRejected;
  assert.equal(freshDeadline.signal.aborted, false);
});

test('AMFI redirect loops fail instead of keeping a lookup alive indefinitely', async (context) => {
  let requests = 0;
  context.mock.method(https, 'get', (url, options, callback) => {
    requests += 1;
    const req = createRequest(context);
    const res = Readable.from([]);
    res.statusCode = 302;
    res.headers = { location: '/spages/NAVAll.txt' };
    queueMicrotask(() => {
      req.emit('response', res);
      callback(res);
    });
    return req;
  });

  await assert.rejects(resolveAmfiCodeByISIN(['TEST']), /exceeded redirect limit/);
  assert.equal(requests, 6);
});
