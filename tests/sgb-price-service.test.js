const { it } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const https = require('node:https');
const { fetchSGBLivePrice } = require('../server/services/priceService');
const { fetchSGBNseHistoricalRaw } = require('../server/services/sgbNseHistorical');

function mockRequest(options, callback, payload, headers = {}) {
  const hostname = typeof options === 'string' ? new URL(options).hostname : options.hostname;
  const response = Readable.from([JSON.stringify(payload)]);
  response.statusCode = hostname === 'www.nseindia.in' ? 200 : 301;
  response.headers = headers;

  const request = new EventEmitter();
  request.setTimeout = () => request;
  request.end = () => queueMicrotask(() => callback(response));
  return request;
}

it('fetches a live SGB quote from the migrated NSE domain', async (context) => {
  context.mock.method(https, 'get', (url, options, callback) => {
    const target = new URL(url);
    assert.equal(target.searchParams.get('functionName'), 'getSymbolData');
    assert.equal(target.searchParams.get('symbol'), 'SGBSEP28VI');
    assert.equal(options.headers.Referer, 'https://www.nseindia.in/get-quotes/bonds?symbol=SGBSEP28VI');
    const request = mockRequest(url, callback, {
      equityResponse: [{
        tradeInfo: { lastPrice: 13700, secwisedelposdate: '17-Nov-2026 10:00:00' },
        metaData: { previousClose: 13539.86, change: 160.14, pChange: 1.18 },
      }],
    });
    request.end();
    return request;
  });

  assert.deepEqual(await fetchSGBLivePrice('SGBSEP28VI'), {
    price: 13700,
    change: 160.14,
    changePercent: 1.18,
    previousClose: 13539.86,
    date: '2026-11-17',
  });
});

it('fetches SGB history using a session from the migrated NSE domain', async (context) => {
  const paths = [];
  context.mock.method(https, 'request', (options, callback) => {
    paths.push(options.path);
    if (options.path === '/api/marketStatus') {
      assert.equal(options.hostname, 'www.nseindia.in');
      return mockRequest(options, callback, {}, {
        'set-cookie': ['nse-session=test-session; Path=/; Secure'],
      });
    }

    assert.equal(options.headers.Cookie, 'nse-session=test-session');
    assert.equal(options.headers.Referer, 'https://www.nseindia.in/get-quotes/bonds?symbol=SGBSEP28VI');
    const target = new URL(options.path, 'https://www.nseindia.in');
    assert.equal(target.searchParams.get('functionName'), 'getHistoricalTradeData');
    assert.equal(target.searchParams.get('fromDate'), '13-11-2026');
    assert.equal(target.searchParams.get('toDate'), '16-11-2026');
    return mockRequest(options, callback, [
      { mtimestamp: '16-Nov-2026', chClosingPrice: 13539.86 },
      { mtimestamp: '13-Nov-2026', chClosingPrice: 13740.67 },
    ]);
  });

  assert.deepEqual(
    await fetchSGBNseHistoricalRaw('SGBSEP28VI', '2026-11-13', '2026-11-16'),
    [
      { date: '2026-11-13', close: 13740.67, source: 'NSE_HISTORICAL_TRADE' },
      { date: '2026-11-16', close: 13539.86, source: 'NSE_HISTORICAL_TRADE' },
    ]
  );
  assert.equal(paths.length, 2);
  assert.equal(paths[0], '/api/marketStatus');
});
