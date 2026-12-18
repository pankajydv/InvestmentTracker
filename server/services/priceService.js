/**
 * Price fetching service for all asset types.
 *
 * - Mutual Funds: AMFI daily NAV API (free, no key needed)
 * - Indian Stocks: Yahoo Finance (NSE tickers with .NS suffix)
 * - Foreign Stocks: Yahoo Finance
 * - PPF/PF: Government-set interest rates (manual)
 */

const https = require('./providerHttp');
const { fetchWithTimeout, REQUEST_TIMEOUT_MS } = https;
const { PDFParse } = require('pdf-parse');
const { fetchUsdInrNseHistoricalRaw } = require('./fxNseHistorical');
const {
  upsertPricePoint,
  upsertPriceSeries,
  getSeries,
  getNearestOnOrBefore,
  hydrateHistoricalPriceSeries,
  getMarketSessionDates,
} = require('./marketPriceCache');
const {
  normalizeProviderDate,
  istDateFromUnixSeconds,
  utcDateFromUnixSeconds,
  exchangeDateFromUnixSeconds,
  formatIstDate,
  addDaysIso: addDaysIsoDate,
} = require('./dateUtils');
const { logAppWarn, logAppInfo } = require('./appLogger');

function isoDate(date) {
  return formatIstDate(date);
}

function addDaysIso(dateIso, days) {
  return addDaysIsoDate(dateIso, days);
}

function inferStockInstrumentType(symbol) {
  if (/\.(NS|BO)$/i.test(String(symbol || ''))) return 'INDIAN_STOCK';
  return 'FOREIGN_STOCK';
}

// ─── Market Hours & Staleness Helpers ─────────────────────────────────────────

/**
 * Determine the canonical US trading date and best available price from a Yahoo Finance
 * chart API response, correctly handling pre-market, regular, and after-hours sessions.
 *
 * Date attribution rules:
 *  - Pre-market / regular / after-hours
 *      -> providerDate remains the current exchange session date
 *
 * Rolling POST attribution to newer row dates is handled in updater logic using
 * rowDate + providerDate + allowRollingPost.
 *
 * Session phase is detected by comparing current server time (UTC seconds) against
 * provider boundaries. POST is intentionally treated as open-ended after regular end
 * until newer session metadata/candles supersede it.
 *
 * @param {object} meta - result.meta from Yahoo chart API
 * @param {number[]} timestamps - result.timestamp candle start Unix seconds
 * @param {number[]} closes - result.indicators.quote[0].close candle closes
 * @returns {{ date, price, change, changePercent, officialClose, previousClose, sessionPhase, sessionDateIst } | null}
 */
function detectForeignStockSession(meta, timestamps, closes) {
  if (!meta || !meta.regularMarketPrice) return null;

  const tp = meta.currentTradingPeriod;
  const regularStart = tp?.regular?.start;
  const regularEnd   = tp?.regular?.end;
  const preStart     = tp?.pre?.start;

  // Session phase: compare current UTC time against provider boundaries.
  // POST intentionally stays active after regular end until a newer session appears.
  const nowSec = Math.floor(Date.now() / 1000);
  const inAfterHours = Number.isFinite(regularEnd) && nowSec >= regularEnd;
  const inPreMarket = !inAfterHours
    && Number.isFinite(preStart) && Number.isFinite(regularStart)
    && nowSec >= preStart && nowSec < regularStart;

  // Use exchange session date semantics from provider timestamps.
  // Dates are attributed in the exchange's local timezone (never IST/UTC).
  const exchangeTimezoneName = String(meta.exchangeTimezoneName || '').trim();
  const sessionDateIst = regularStart ? exchangeDateFromUnixSeconds(regularStart, exchangeTimezoneName) : null;
  if (!sessionDateIst) return null;

  // Keep providerDate anchored to the actual provider session date.
  const providerDate = sessionDateIst;

  // Previous-close baseline depends on phase:
  // - pre/post (or stale market-closed windows): compare against regularMarketPrice
  // - regular session: compare against chartPreviousClose when available
  const regularMarketPrice = Number(meta.regularMarketPrice);
  const chartPreviousClose = Number(meta.chartPreviousClose);
  const previousCloseMeta = Number(meta.previousClose);

  let prevClose;
  if (inAfterHours || inPreMarket) {
    prevClose = regularMarketPrice;
  } else if (Number.isFinite(chartPreviousClose) && chartPreviousClose > 0) {
    prevClose = chartPreviousClose;
  } else if (Number.isFinite(previousCloseMeta) && previousCloseMeta > 0) {
    prevClose = previousCloseMeta;
  } else {
    prevClose = regularMarketPrice;
  }

  let latestClose = null;
  if (Array.isArray(closes) && closes.length > 0) {
    for (let i = closes.length - 1; i >= 0; i -= 1) {
      const c = Number(closes[i]);
      if (!Number.isFinite(c) || c <= 0) continue;
      latestClose = c;
      break;
    }
  }

  let price, sessionPhase;
  if (inAfterHours) {
    price = latestClose || regularMarketPrice;
    sessionPhase = 'post';
  } else if (inPreMarket) {
    price = latestClose || regularMarketPrice;
    sessionPhase = 'pre';
  } else {
    price = latestClose || regularMarketPrice;
    sessionPhase = 'regular';
  }

  if (!Number.isFinite(price) || price <= 0) return null;

  const change    = price - prevClose;
  const changePct = prevClose > 0 ? (change / prevClose) * 100 : 0;

  const officialCloseCandidate = Number(meta.regularMarketPrice);
  const officialClose = Number.isFinite(officialCloseCandidate) && officialCloseCandidate > 0
    ? officialCloseCandidate
    : null;

  return {
    price,
    change:          Math.round(change * 100) / 100,
    changePercent:   Math.round(changePct * 100) / 100,
    previousClose:   prevClose,
    officialClose,
    date:            providerDate,   // intended investment_metrics_daily date
    sessionDateIst,                  // actual US session date (for after-hours writeback)
    sessionPhase,                    // 'pre' | 'regular' | 'post'
  };
}

/**
 * Determine provider date attribution for Indian stocks from observed quote/candle
 * timestamps instead of foreign session metadata.
 *
 * This avoids advancing to the next IST day before a true new-day quote exists.
 *
 * @param {object} meta - result.meta from Yahoo chart API
 * @param {number[]} timestamps - result.timestamp candle start Unix seconds
 * @returns {{ date, price, change, changePercent, officialClose, previousClose, sessionPhase, sessionDateIst } | null}
 */
function detectIndianStockSession(meta, timestamps) {
  if (!meta || !meta.regularMarketPrice) return null;

  let providerDate = null;
  const regularMarketTime = Number(meta.regularMarketTime);
  if (Number.isFinite(regularMarketTime) && regularMarketTime > 0) {
    providerDate = istDateFromUnixSeconds(regularMarketTime);
  }

  if (!providerDate && Array.isArray(timestamps) && timestamps.length > 0) {
    for (let i = timestamps.length - 1; i >= 0; i -= 1) {
      const ts = Number(timestamps[i]);
      if (!Number.isFinite(ts) || ts <= 0) continue;
      providerDate = istDateFromUnixSeconds(ts);
      if (providerDate) break;
    }
  }

  if (!providerDate) return null;

  const price = Number(meta.regularMarketPrice);
  if (!Number.isFinite(price) || price <= 0) return null;

  const prevCloseRaw = Number(meta.chartPreviousClose ?? meta.previousClose);
  const previousClose = Number.isFinite(prevCloseRaw) && prevCloseRaw > 0
    ? prevCloseRaw
    : price;

  const changeRaw = Number(meta.regularMarketChange);
  const change = Number.isFinite(changeRaw)
    ? changeRaw
    : (price - previousClose);

  const changePercentRaw = Number(meta.regularMarketChangePercent);
  const changePercent = Number.isFinite(changePercentRaw)
    ? changePercentRaw
    : (previousClose > 0 ? (change / previousClose) * 100 : 0);

  return {
    price,
    change: Math.round(change * 100) / 100,
    changePercent: Math.round(changePercent * 100) / 100,
    previousClose,
    officialClose: null,
    date: providerDate,
    sessionDateIst: providerDate,
    sessionPhase: 'regular',
  };
}

/**
 * Check if a date (YYYY-MM-DD) is a weekday (Mon-Fri), used for NSE trading day.
 * @param {string} dateIso - ISO date string (YYYY-MM-DD)
 * @returns {boolean}
 */
function isWeekday(dateIso) {
  const d = new Date(`${dateIso}T00:00:00.000Z`);
  const dayOfWeek = d.getUTCDay();
  return dayOfWeek >= 1 && dayOfWeek <= 5; // 0=Sun, 1=Mon, ..., 6=Sat
}

/**
 * Check if data for a given date should be marked LIVE or LOCF based on asset type.
 * NSE trades 9:15 AM - 3:30 PM IST (weekdays only).
 * - If NOT a weekday: definitely LOCF (market closed)
 * - If weekday but before 9:15 AM or after 3:30 PM IST: likely LOCF (market hours haven't started or have ended)
 * - If weekday and within 9:15 AM - 3:30 PM IST: could be LIVE
 * 
 * For asset types where API returns date info (e.g. MF), prefer explicit date check over this.
 * 
 * @param {string} dateIso - ISO date string (YYYY-MM-DD)
 * @param {Date} [now] - Current time (defaults to now)
 * @returns {string} - 'LIVE' if likely market is/was open, 'LOCF' if likely market was closed
 */
function getMarketDataSourceForNSE(dateIso, now = new Date()) {
  if (!isWeekday(dateIso)) {
    return 'LOCF'; // Weekend, definitely closed
  }
  
  // Convert now to IST (UTC+5:30)
  const istNow = new Date(now.getTime() + 5.5 * 60 * 60 * 1000);
  const hours = istNow.getUTCHours();
  const minutes = istNow.getUTCMinutes();
  const timeInMinutes = hours * 60 + minutes;
  
  const nseOpenIST = 9 * 60 + 15; // 9:15 AM
  const nseCloseIST = 15 * 60 + 30; // 3:30 PM
  
  if (timeInMinutes >= nseOpenIST && timeInMinutes <= nseCloseIST) {
    return 'LIVE';
  } else {
    return 'LOCF';
  }
}

function resolvePriceSourceFromProviderDate({
  providerDate,
  rowDate,
  runDate,
  assetType,
  sessionPhase = null,
  authoritativeClose = false,
  allowRollingPost = false,
}) {
  const normalizedRowDate = normalizeProviderDate(rowDate || runDate);
  const normalizedProviderDate = normalizeProviderDate(providerDate);

  if (!normalizedProviderDate) {
    return { priceSource: 'LOCF', providerDate: null };
  }

  const normalizedAssetType = String(assetType || '').toUpperCase();

  if (normalizedAssetType === 'FOREIGN_STOCK') {
    if (authoritativeClose && normalizedProviderDate <= normalizedRowDate) {
      return { priceSource: 'LIVE', providerDate: normalizedProviderDate };
    }

    if (normalizedProviderDate === normalizedRowDate) {
      if (sessionPhase === 'pre') return { priceSource: 'PRE', providerDate: normalizedProviderDate };
      if (sessionPhase === 'post') return { priceSource: 'POST', providerDate: normalizedProviderDate };
      return { priceSource: 'LIVE', providerDate: normalizedProviderDate };
    }

    if (allowRollingPost && sessionPhase === 'post' && normalizedProviderDate < normalizedRowDate) {
      return { priceSource: 'POST', providerDate: normalizedProviderDate };
    }

    return { priceSource: 'LOCF', providerDate: normalizedProviderDate };
  }

  return {
    priceSource: normalizedProviderDate === normalizedRowDate ? 'LIVE' : 'LOCF',
    providerDate: normalizedProviderDate,
  };
}

// ─── Mutual Fund NAV from AMFI ────────────────────────────────────────────────

/**
 * Fetch latest NAV for a mutual fund scheme from mfapi.in.
 * Uses date-range filtering (last 10 days) to get current + previous NAV
 * in a single fast request, so day change can be computed like Yahoo does for stocks.
 * @param {string} amfiCode - AMFI scheme code
 * @returns {Promise<{nav: number, date: string, change: number, changePercent: number, schemeName: string}>}
 */
async function fetchMutualFundNAV(amfiCode) {
  return new Promise((resolve, reject) => {
    const end = new Date();
    const start = new Date();
    start.setDate(end.getDate() - 10);
    const fmt = d => formatIstDate(d);
    const url = `https://api.mfapi.in/mf/${amfiCode}?startDate=${fmt(start)}&endDate=${fmt(end)}`;
    https.get(url, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          if (json.data && json.data.length > 0) {
            const currentNav = parseFloat(json.data[0].nav);
            const prevNav = json.data.length > 1 ? parseFloat(json.data[1].nav) : null;
            const change = prevNav != null ? currentNav - prevNav : 0;
            const changePercent = prevNav != null && prevNav > 0
              ? (change / prevNav) * 100 : 0;
            resolve({
              nav: currentNav,
              date: normalizeProviderDate(json.data[0].date),
              schemeName: json.meta?.scheme_name || '',
              change: Math.round(change * 10000) / 10000,
              changePercent: Math.round(changePercent * 100) / 100,
            });
          } else {
            reject(new Error(`No NAV data for scheme ${amfiCode}`));
          }
        } catch (e) {
          reject(new Error(`Failed to parse NAV for ${amfiCode}: ${e.message}`));
        }
      });
      res.on('error', reject);
    }).on('error', reject);
  });
}

/**
 * Search mutual funds by name
 * @param {string} query
 * @returns {Promise<Array<{schemeCode: string, schemeName: string}>>}
 */
async function searchMutualFunds(query) {
  return new Promise((resolve, reject) => {
    const url = `https://api.mfapi.in/mf/search?q=${encodeURIComponent(query)}`;
    https.get(url, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const results = JSON.parse(data);
          resolve(results.slice(0, 20).map(r => ({
            schemeCode: String(r.schemeCode),
            schemeName: r.schemeName,
          })));
        } catch (e) {
          reject(new Error(`Failed to search mutual funds: ${e.message}`));
        }
      });
      res.on('error', reject);
    }).on('error', reject);
  });
}

/**
 * Fetch historical NAV for a mutual fund
 * @param {string} amfiCode
 * @returns {Promise<Array<{date: string, nav: number}>>}
 */
async function fetchMutualFundHistory(amfiCode) {
  return new Promise((resolve, reject) => {
    const url = `https://api.mfapi.in/mf/${amfiCode}`;
    https.get(url, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          if (json.data && json.data.length > 0) {
            const rows = json.data.map(d => ({
              date: d.date,
              nav: parseFloat(d.nav),
            }));
            resolve(rows);
          } else {
            reject(new Error(`No history for scheme ${amfiCode}`));
          }
        } catch (e) {
          reject(e);
        }
      });
      res.on('error', reject);
    }).on('error', reject);
  });
}

// ─── Stock Prices from Yahoo Finance ──────────────────────────────────────────

let yahooFinance = null;

const QUOTE_PROVIDER_COOLDOWN_MS = 5 * 60 * 1000;
const QUOTE_PROVIDER_MAX_CONSECUTIVE_FAILURES = 3;
const QUOTE_AUTH_TTL_MS = 30 * 60 * 1000;

const YAHOO_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const quoteProviderHealth = {
  consecutiveFailures: 0,
  cooldownUntilMs: 0,
  lastFailureCode: null,
};

const quoteAuthState = {
  cookieHeader: null,
  crumb: null,
  expiresAtMs: 0,
};

function safeBodySnippet(body, max = 300) {
  const text = String(body || '').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  return text.slice(0, max);
}

function quoteHealthSnapshot() {
  return {
    consecutiveFailures: Number(quoteProviderHealth.consecutiveFailures || 0),
    lastFailureCode: quoteProviderHealth.lastFailureCode || null,
    cooldownUntilMs: Number(quoteProviderHealth.cooldownUntilMs || 0),
    cooldownRemainingMs: Math.max(Number(quoteProviderHealth.cooldownUntilMs || 0) - Date.now(), 0),
  };
}

function extractCookieHeader(setCookieHeader) {
  if (!Array.isArray(setCookieHeader) || setCookieHeader.length === 0) return null;
  const pairs = setCookieHeader
    .map((c) => String(c || '').split(';')[0].trim())
    .filter(Boolean);
  return pairs.length > 0 ? pairs.join('; ') : null;
}

function extractCrumbFromHtml(html) {
  const text = String(html || '');
  const match = text.match(/"CrumbStore"\s*:\s*\{"crumb":"([^"\\]*(?:\\.[^"\\]*)*)"\}/);
  if (!match || !match[1]) return null;
  const raw = match[1]
    .replace(/\\u002F/g, '/')
    .replace(/\\u0026/g, '&')
    .replace(/\\\\/g, '\\')
    .replace(/\\"/g, '"');
  return raw || null;
}

function httpGetRaw(url, headers = {}) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        resolve({
          statusCode: Number(res.statusCode || 0),
          headers: res.headers || {},
          body: data,
        });
      });
      res.on('error', reject);
    }).on('error', reject);
  });
}

async function ensureYahooQuoteAuth(forceRefresh = false) {
  if (!forceRefresh
      && quoteAuthState.cookieHeader
      && quoteAuthState.crumb
      && Date.now() < Number(quoteAuthState.expiresAtMs || 0)) {
    return { cookieHeader: quoteAuthState.cookieHeader, crumb: quoteAuthState.crumb };
  }

  const pageResp = await httpGetRaw('https://finance.yahoo.com/quote/MSFT?p=MSFT', {
    'User-Agent': YAHOO_USER_AGENT,
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
  });

  if (pageResp.statusCode < 200 || pageResp.statusCode >= 400) {
    logAppWarn('[PriceService][QuoteProvider] Auth bootstrap page request failed', {
      provider: 'yahoo_quote_v7',
      endpoint: 'https://finance.yahoo.com/quote/MSFT?p=MSFT',
      statusCode: Number(pageResp.statusCode || 0),
      forceRefresh,
      contentType: String(pageResp.headers?.['content-type'] || ''),
      bodySnippet: safeBodySnippet(pageResp.body),
    });
    throw new Error(`AUTH_BOOTSTRAP_HTTP_${pageResp.statusCode || 'UNKNOWN'}`);
  }

  const cookieHeader = extractCookieHeader(pageResp.headers['set-cookie']);
  let crumb = extractCrumbFromHtml(pageResp.body);

  if (!crumb) {
    const crumbResp = await httpGetRaw('https://query1.finance.yahoo.com/v1/test/getcrumb', {
      'User-Agent': YAHOO_USER_AGENT,
      'Accept': 'text/plain,*/*;q=0.8',
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      Referer: 'https://finance.yahoo.com/',
    });

    if (crumbResp.statusCode >= 200 && crumbResp.statusCode < 300) {
      const body = String(crumbResp.body || '').trim();
      if (body && !body.includes('{') && !body.includes('<')) {
        crumb = body;
      }
    }
  }

  if (!crumb) {
    logAppWarn('[PriceService][QuoteProvider] Missing crumb after auth bootstrap', {
      provider: 'yahoo_quote_v7',
      endpoint: 'https://query1.finance.yahoo.com/v1/test/getcrumb',
      forceRefresh,
      hasCookieHeader: Boolean(cookieHeader),
    });
    throw new Error('AUTH_CRUMB_MISSING');
  }

  quoteAuthState.cookieHeader = cookieHeader;
  quoteAuthState.crumb = crumb;
  quoteAuthState.expiresAtMs = Date.now() + QUOTE_AUTH_TTL_MS;

  return { cookieHeader: quoteAuthState.cookieHeader, crumb: quoteAuthState.crumb };
}

function shouldUseQuoteProvider() {
  return Date.now() >= Number(quoteProviderHealth.cooldownUntilMs || 0);
}

function markQuoteProviderSuccess() {
  quoteProviderHealth.consecutiveFailures = 0;
  quoteProviderHealth.cooldownUntilMs = 0;
  quoteProviderHealth.lastFailureCode = null;
}

function markQuoteProviderFailure(code) {
  const normalizedCode = String(code || 'UNKNOWN').toUpperCase();
  const hardFailure = normalizedCode === 'HTTP_401'
    || normalizedCode === 'HTTP_403'
    || normalizedCode === 'HTTP_429';
  quoteProviderHealth.lastFailureCode = normalizedCode;
  quoteProviderHealth.consecutiveFailures += 1;
  if (hardFailure || quoteProviderHealth.consecutiveFailures >= QUOTE_PROVIDER_MAX_CONSECUTIVE_FAILURES) {
    quoteProviderHealth.cooldownUntilMs = Date.now() + QUOTE_PROVIDER_COOLDOWN_MS;
  }
}

function parseForeignQuoteSession(symbol, quote) {
  if (!quote) return null;

  const regularMarketPrice = Number(quote.regularMarketPrice);
  const regularMarketTime = Number(quote.regularMarketTime);
  if (!Number.isFinite(regularMarketPrice) || regularMarketPrice <= 0 || !Number.isFinite(regularMarketTime) || regularMarketTime <= 0) {
    return null;
  }

  const marketState = String(quote.marketState || '').toUpperCase();
  const exchangeTimezoneName = String(quote.exchangeTimezoneName || '').trim();
  const preMarketPrice = Number(quote.preMarketPrice);
  const preMarketTime = Number(quote.preMarketTime);
  const postMarketPrice = Number(quote.postMarketPrice);
  const postMarketTime = Number(quote.postMarketTime);

  const hasValidPost = Number.isFinite(postMarketPrice)
    && postMarketPrice > 0
    && Number.isFinite(postMarketTime)
    && postMarketTime > 0;
  const hasValidPre = Number.isFinite(preMarketPrice)
    && preMarketPrice > 0
    && Number.isFinite(preMarketTime)
    && preMarketTime > 0;
  const hasPrePostMarketData = quote.hasPrePostMarketData === true;

  const candidates = [
    { phase: 'regular', price: regularMarketPrice, timestamp: regularMarketTime },
  ];

  // For quote payloads, use the freshest valid session timestamp when pre/post data exists.
  // This avoids misclassifying stale regular rows as LOCF when newer post-market data is present.
  if (hasPrePostMarketData) {
    if (hasValidPre) {
      candidates.push({ phase: 'pre', price: preMarketPrice, timestamp: preMarketTime });
    }
    if (hasValidPost) {
      candidates.push({ phase: 'post', price: postMarketPrice, timestamp: postMarketTime });
    }
  }

  let selected = candidates[0];
  for (const candidate of candidates) {
    if (!candidate || !Number.isFinite(candidate.timestamp) || candidate.timestamp <= 0) continue;
    if (!selected || candidate.timestamp > selected.timestamp) {
      selected = candidate;
    }
  }

  let sessionPhase = selected.phase;
  let price = selected.price;
  let providerTimestamp = selected.timestamp;

  // Keep explicit market-state hint for PRE when pre timestamp equals selected timestamp.
  // This helps during ambiguous quote windows where provider reports PRE state.
  if (hasPrePostMarketData && hasValidPre && marketState.startsWith('PRE') && preMarketTime === providerTimestamp) {
    sessionPhase = 'pre';
    price = preMarketPrice;
    providerTimestamp = preMarketTime;
  }

  if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(providerTimestamp) || providerTimestamp <= 0) {
    return null;
  }

  // Attribute the provider date using the exchange's local timezone (never IST/UTC),
  // so a session that closes 16:00 ET on 02-July stays 02-July.
  const providerDate = exchangeDateFromUnixSeconds(providerTimestamp, exchangeTimezoneName);
  // The canonical settled session date (used for market_price_cache) comes from the
  // regular market timestamp in exchange-local terms.
  const sessionDate = exchangeDateFromUnixSeconds(regularMarketTime, exchangeTimezoneName);
  if (!providerDate) return null;

  const previousCloseCandidate = Number(quote.regularMarketPreviousClose);
  const previousClose = Number.isFinite(previousCloseCandidate) && previousCloseCandidate > 0
    ? previousCloseCandidate
    : regularMarketPrice;

  const officialClose = regularMarketPrice;
  const change = Number.isFinite(Number(quote.regularMarketChange))
    ? Number(quote.regularMarketChange)
    : (price - previousClose);
  const changePercent = Number.isFinite(Number(quote.regularMarketChangePercent))
    ? Number(quote.regularMarketChangePercent)
    : (previousClose > 0 ? (change / previousClose) * 100 : 0);

  return {
    price,
    currency: quote.currency || 'USD',
    name: symbol || quote.shortName || quote.longName,
    change,
    changePercent,
    previousClose,
    officialClose,
    date: providerDate,
    sessionDateIst: sessionDate || providerDate,
    sessionPhase,
    exchangeTimezoneName: exchangeTimezoneName || null,
  };
}

async function fetchForeignStockPriceFromQuoteApi(symbol) {
  const fields = [
    'currency',
    'marketState',
    'regularMarketPrice',
    'regularMarketTime',
    'regularMarketPreviousClose',
    'regularMarketChange',
    'regularMarketChangePercent',
    'preMarketPrice',
    'preMarketTime',
    'postMarketPrice',
    'postMarketTime',
    'hasPrePostMarketData',
    'exchangeTimezoneName',
    'shortName',
    'longName',
  ].join(',');

  const doRequest = async (forceAuthRefresh = false) => {
    const auth = await ensureYahooQuoteAuth(forceAuthRefresh);
    const url = `https://query1.finance.yahoo.com/v7/finance/quote?symbols=${encodeURIComponent(symbol)}&fields=${encodeURIComponent(fields)}&crumb=${encodeURIComponent(auth.crumb)}&formatted=false&region=US&lang=en-US`;
    const resp = await httpGetRaw(url, {
      'User-Agent': YAHOO_USER_AGENT,
      'Accept': 'application/json,text/plain,*/*',
      ...(auth.cookieHeader ? { Cookie: auth.cookieHeader } : {}),
      Referer: `https://finance.yahoo.com/quote/${encodeURIComponent(symbol)}`,
      Origin: 'https://finance.yahoo.com',
    });

    if (resp.statusCode !== 200) {
      logAppWarn('[PriceService][QuoteProvider] Quote endpoint returned non-200', {
        provider: 'yahoo_quote_v7',
        symbol,
        endpoint: 'https://query1.finance.yahoo.com/v7/finance/quote',
        statusCode: Number(resp.statusCode || 0),
        forceAuthRefresh,
        hasCookieHeader: Boolean(auth?.cookieHeader),
        hasCrumb: Boolean(auth?.crumb),
        contentType: String(resp.headers?.['content-type'] || ''),
        bodySnippet: safeBodySnippet(resp.body),
      });
      throw new Error(`HTTP_${resp.statusCode || 'UNKNOWN'}`);
    }

    let json;
    try {
      json = JSON.parse(resp.body);
    } catch (_) {
      logAppWarn('[PriceService][QuoteProvider] Quote endpoint JSON parse failed', {
        provider: 'yahoo_quote_v7',
        symbol,
        endpoint: 'https://query1.finance.yahoo.com/v7/finance/quote',
        statusCode: Number(resp.statusCode || 0),
        forceAuthRefresh,
        bodySnippet: safeBodySnippet(resp.body),
      });
      throw new Error('QUOTE_PARSE_FAILED');
    }

    const quote = json?.quoteResponse?.result?.[0];
    const parsed = parseForeignQuoteSession(symbol, quote);
    if (!parsed) {
      logAppWarn('[PriceService][QuoteProvider] Quote payload shape invalid for session parsing', {
        provider: 'yahoo_quote_v7',
        symbol,
        endpoint: 'https://query1.finance.yahoo.com/v7/finance/quote',
        forceAuthRefresh,
        hasQuote: Boolean(quote),
        marketState: String(quote?.marketState || ''),
        regularMarketTime: Number(quote?.regularMarketTime || 0),
        regularMarketPrice: Number(quote?.regularMarketPrice || 0),
        preMarketTime: Number(quote?.preMarketTime || 0),
        preMarketPrice: Number(quote?.preMarketPrice || 0),
        postMarketTime: Number(quote?.postMarketTime || 0),
        postMarketPrice: Number(quote?.postMarketPrice || 0),
      });
      throw new Error('QUOTE_SHAPE_INVALID');
    }
    return parsed;
  };

  try {
    return await doRequest(false);
  } catch (err) {
    const code = String(err.message || '').toUpperCase();
    const shouldRetryWithFreshAuth = code === 'HTTP_401' || code === 'HTTP_403' || code === 'HTTP_429';
    logAppWarn('[PriceService][QuoteProvider] Quote request failed', {
      provider: 'yahoo_quote_v7',
      symbol,
      code,
      willRetryWithFreshAuth: shouldRetryWithFreshAuth,
    });
    if (!shouldRetryWithFreshAuth) throw err;
    return doRequest(true);
  }
}

async function getYahooFinance() {
  if (!yahooFinance) {
    const YahooFinance = await import('yahoo-finance2').then(m => m.default);
    yahooFinance = new YahooFinance();
  }
  return yahooFinance;
}

/**
 * Fetch current stock price using Yahoo Finance v8 API (direct HTTP, no crumb needed).
 * Falls back to yahoo-finance2 library if direct approach fails.
 * @param {string} symbol - Ticker symbol (e.g., 'RELIANCE.NS' for NSE, 'AAPL' for US)
 * @param {Object} [options]
 * @param {'1d'|'15m'} [options.interval='1d'] - Interval for chart lane. 1d for end-of-day lane, 15m for phase lane.
 * @returns {Promise<{price: number, currency: string, name: string, change: number, changePercent: number, officialClose?: number|null}>}
 */
async function fetchStockPrice(symbol, options = {}) {
  const instrumentType = inferStockInstrumentType(symbol);
  const requestedInterval = String(options.interval || '1d').toLowerCase();
  const shouldTryQuoteFirst = instrumentType === 'FOREIGN_STOCK' && requestedInterval === '15m';
  const quoteProviderAllowed = shouldUseQuoteProvider();

  if (shouldTryQuoteFirst && !quoteProviderAllowed) {
    logAppWarn('[PriceService][QuoteProvider] Quote path skipped due cooldown; using chart fallback', {
      provider: 'yahoo_quote_v7',
      symbol,
      interval: requestedInterval,
      quoteHealth: quoteHealthSnapshot(),
      fallbackProvider: 'yahoo_chart_v8',
    });
  }

  if (shouldTryQuoteFirst && quoteProviderAllowed) {
    try {
      const quoteData = await fetchForeignStockPriceFromQuoteApi(symbol);
      markQuoteProviderSuccess();
      return quoteData;
    } catch (quoteErr) {
      markQuoteProviderFailure(quoteErr.message);
      logAppWarn('[PriceService][QuoteProvider] Quote path failed; falling back to chart API', {
        provider: 'yahoo_quote_v7',
        symbol,
        interval: requestedInterval,
        errorCode: String(quoteErr?.message || 'UNKNOWN').toUpperCase(),
        quoteHealth: quoteHealthSnapshot(),
        fallbackProvider: 'yahoo_chart_v8',
      });
    }
  }

  // Try direct Yahoo Finance chart API first (no crumb needed)
  try {
    return await fetchStockPriceDirect(symbol, options);
  } catch (directErr) {
    // Fall back to yahoo-finance2 library
    try {
      const yf = await getYahooFinance();
      const quote = await yf.quote(symbol, {}, {
        fetchOptions: { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
      });
      return {
        price: quote.regularMarketPrice,
        currency: quote.currency,
        name: quote.shortName || quote.longName || symbol,
        change: quote.regularMarketChange || 0,
        changePercent: quote.regularMarketChangePercent || 0,
        previousClose: quote.regularMarketPreviousClose,
        officialClose: null,
        sessionPhase: 'regular',
        sessionDateIst: (() => {
          // Use session start for correct US date; fall back to UTC of close (safe for US markets)
          const tp = quote.currentTradingPeriod;
          const s = tp?.regular?.start;
          return s ? utcDateFromUnixSeconds(s) : utcDateFromUnixSeconds(quote.regularMarketTime);
        })(),
        date: utcDateFromUnixSeconds(quote.regularMarketTime),
      };
    } catch (libErr) {
      throw new Error(`Failed to fetch price for ${symbol}: ${directErr.message}`);
    }
  }
}

/**
 * Fetch stock price via Yahoo Finance v8 chart API (no crumb/auth needed).
 */
function fetchStockPriceDirect(symbol, options = {}) {
  return new Promise((resolve, reject) => {
    const requestedInterval = String(options.interval || '1d').toLowerCase();
    const interval = requestedInterval === '15m' ? '15m' : '1d';
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=1d&interval=${interval}`;
    https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          const result = json.chart?.result?.[0];
          const meta = result?.meta;
          if (meta && meta.regularMarketPrice) {
            const timestamps = Array.isArray(result?.timestamp) ? result.timestamp : [];
            const closes = Array.isArray(result?.indicators?.quote?.[0]?.close)
              ? result.indicators.quote[0].close
              : [];
            const instrumentType = inferStockInstrumentType(symbol);
            const sessionInfo = instrumentType === 'INDIAN_STOCK'
              ? detectIndianStockSession(meta, timestamps)
              : detectForeignStockSession(meta, timestamps, closes);
            if (!sessionInfo) {
              reject(new Error(`No price data for ${symbol}`));
              return;
            }
            resolve({
              price:          sessionInfo.price,
              currency:       meta.currency || 'USD',
              name:           meta.shortName || meta.longName || symbol,
              change:         sessionInfo.change,
              changePercent:  sessionInfo.changePercent,
              previousClose:  sessionInfo.previousClose,
              officialClose:  sessionInfo.officialClose,
              date:           sessionInfo.date,
              sessionDateIst: sessionInfo.sessionDateIst,
              sessionPhase:   sessionInfo.sessionPhase,
            });
          } else {
            reject(new Error(`No price data for ${symbol}`));
          }
        } catch (e) {
          reject(new Error(`Failed to parse chart for ${symbol}`));
        }
      });
      res.on('error', reject);
    }).on('error', reject);
  });
}

/**
 * Fetch stock price history
 * @param {string} symbol
 * @param {string} period - '1d', '5d', '1mo', '3mo', '6mo', '1y', '2y', '5y', 'max'
 */
async function fetchStockHistory(symbol, period = '1y') {
  const instrumentType = inferStockInstrumentType(symbol);
  const periodStart = isoDate(getStartDate(period));
  const today = isoDate(new Date());
  const cached = getSeries(instrumentType, symbol, periodStart, today);
  if (cached.length > 0) {
    const latestCachedDate = cached[cached.length - 1].date;
    if (latestCachedDate >= addDaysIso(today, -1)) {
      return cached
        .filter((q) => q.close != null)
        .map((q) => ({ date: q.date, price: Number(q.close) }));
    }
  }

  try {
    const yf = await getYahooFinance();
    const result = await yf.chart(symbol, { period1: getStartDate(period), period2: new Date() });
    if (result.quotes) {
      const rows = result.quotes
        .filter(q => q.close != null)
        .map(q => ({
          date: formatIstDate(new Date(q.date)),
          price: q.close,
        }));
      upsertPriceSeries(
        instrumentType,
        symbol,
        rows.map((r) => ({ date: r.date, close: r.price, source: 'YAHOO' })),
        'YAHOO'
      );
      return rows;
    }
    return [];
  } catch (e) {
    throw new Error(`Failed to fetch history for ${symbol}: ${e.message}`);
  }
}

/**
 * Fetch historical stock close for a specific date.
 * Uses Yahoo chart API over a narrow window and returns the nearest close on or before target date.
 * @param {string} symbol
 * @param {string} date - ISO date YYYY-MM-DD
 * @returns {Promise<number>}
 */
async function fetchHistoricalStockPrice(symbol, date) {
  if (!symbol || !date) throw new Error('symbol and date are required');

  const instrumentType = inferStockInstrumentType(symbol);
  const resolveCachedPrice = (row) => {
    if (!row) return null;
    if (instrumentType === 'INDIAN_STOCK') {
      const adjusted = row.adj_close ?? row.adjClose;
      if (adjusted != null) return Number(adjusted);
    }
    if (row.close != null) return Number(row.close);
    return null;
  };
  const cached = getNearestOnOrBefore(instrumentType, symbol, date);
  const cachedPrice = resolveCachedPrice(cached);
  if (cachedPrice != null) return cachedPrice;

  const target = new Date(date);
  const from = new Date(target);
  from.setDate(from.getDate() - 7);
  const to = new Date(target);
  to.setDate(to.getDate() + 1);

  const p1 = Math.floor(from.getTime() / 1000);
  const p2 = Math.floor(to.getTime() / 1000);
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?period1=${p1}&period2=${p2}&interval=1d`;

  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          const result = json.chart?.result?.[0];
          if (!result) {
            reject(new Error(`No Yahoo data for ${symbol}`));
            return;
          }

          const timestamps = result.timestamp || [];
          const closes = result.indicators?.quote?.[0]?.close || [];
          const isoTarget = date.split('T')[0];

          let bestPrice = null;
          let bestDate = null;
          const parsedRows = [];
          for (let i = 0; i < timestamps.length; i += 1) {
            const close = closes[i];
            if (close == null) continue;
            const pointDate = istDateFromUnixSeconds(timestamps[i]);
            if (!pointDate) continue;
            parsedRows.push({ date: pointDate, close, source: 'YAHOO' });
            if (pointDate <= isoTarget && (!bestDate || pointDate > bestDate)) {
              bestDate = pointDate;
              bestPrice = close;
            }
          }

          if (parsedRows.length > 0) {
            upsertPriceSeries(instrumentType, symbol, parsedRows, 'YAHOO');
          }

          const refreshed = getNearestOnOrBefore(instrumentType, symbol, date);
          const refreshedPrice = resolveCachedPrice(refreshed);
          if (refreshedPrice != null) resolve(refreshedPrice);
          else if (bestPrice != null) resolve(bestPrice);
          else reject(new Error(`No historical close found for ${symbol} on or before ${date}`));
        } catch (e) {
          reject(new Error(`Failed to parse historical chart for ${symbol}: ${e.message}`));
        }
      });
      res.on('error', reject);
    }).on('error', reject);
  });
}

/**
 * Fetch historical OHLC (Open, High, Low, Close) data for a given date.
 * Returns the OHLC for the exact date or the nearest trading date on or before.
 * @param {string} symbol - Stock ticker
 * @param {string} date - Date as YYYY-MM-DD
 * @returns {Promise<{open: number, high: number, low: number, close: number}|null>}
 */
async function fetchHistoricalOHLC(symbol, date) {
  if (!symbol || !date) throw new Error('symbol and date are required');

  const instrumentType = inferStockInstrumentType(symbol);
  const cached = getNearestOnOrBefore(instrumentType, symbol, date);
  if (cached && cached.open != null && cached.high != null && cached.low != null && cached.close != null) {
    return {
      open: Number(cached.open),
      high: Number(cached.high),
      low: Number(cached.low),
      close: Number(cached.close),
    };
  }

  const target = new Date(date);
  const from = new Date(target);
  from.setDate(from.getDate() - 7);
  const to = new Date(target);
  to.setDate(to.getDate() + 1);

  const p1 = Math.floor(from.getTime() / 1000);
  const p2 = Math.floor(to.getTime() / 1000);
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?period1=${p1}&period2=${p2}&interval=1d`;

  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          const result = json.chart?.result?.[0];
          if (!result) {
            reject(new Error(`No Yahoo data for ${symbol}`));
            return;
          }

          const timestamps = result.timestamp || [];
          const quote = result.indicators?.quote?.[0] || {};
          const opens = quote.open || [];
          const highs = quote.high || [];
          const lows = quote.low || [];
          const closes = quote.close || [];
          const isoTarget = date.split('T')[0];

          let bestOHLC = null;
          let bestDate = null;
          const parsedRows = [];
          for (let i = 0; i < timestamps.length; i += 1) {
            const o = opens[i];
            const h = highs[i];
            const l = lows[i];
            const c = closes[i];
            if (o == null || h == null || l == null || c == null) continue;

            const pointDate = istDateFromUnixSeconds(timestamps[i]);
            if (!pointDate) continue;
            parsedRows.push({ date: pointDate, open: o, high: h, low: l, close: c, source: 'YAHOO' });
            if (pointDate <= isoTarget && (!bestDate || pointDate > bestDate)) {
              bestDate = pointDate;
              bestOHLC = { open: o, high: h, low: l, close: c };
            }
          }

          if (parsedRows.length > 0) {
            upsertPriceSeries(instrumentType, symbol, parsedRows, 'YAHOO');
          }

          if (bestOHLC) resolve(bestOHLC);
          else resolve(null);
        } catch (e) {
          reject(new Error(`Failed to parse historical OHLC for ${symbol}: ${e.message}`));
        }
      });
      res.on('error', reject);
    }).on('error', reject);
  });
}

/**
 * Fetch historical OHLC rows for an inclusive date range in a single provider call.
 * @param {string} symbol - Stock ticker
 * @param {string} fromDate - Start date as YYYY-MM-DD
 * @param {string} toDate - End date as YYYY-MM-DD
 * @returns {Promise<Array<{date: string, open: number, high: number, low: number, close: number}>>}
 */
async function fetchHistoricalOHLCRange(symbol, fromDate, toDate) {
  if (!symbol || !fromDate || !toDate) {
    throw new Error('symbol, fromDate, and toDate are required');
  }

  const start = String(fromDate).split('T')[0];
  const end = String(toDate).split('T')[0];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) {
    throw new Error(`Invalid stock date range ${fromDate}..${toDate}`);
  }
  if (start > end) {
    throw new Error(`Invalid stock date range ordering ${start}..${end}`);
  }

  const instrumentType = inferStockInstrumentType(symbol);
  const cachedBefore = getSeries(instrumentType, symbol, start, end)
    .filter((row) => row.open != null && row.high != null && row.low != null && row.close != null)
    .map((row) => ({
      date: row.date,
      open: Number(row.open),
      high: Number(row.high),
      low: Number(row.low),
      close: Number(row.close),
    }));

  const from = new Date(`${start}T00:00:00.000Z`);
  from.setUTCDate(from.getUTCDate() - 7);
  const to = new Date(`${end}T00:00:00.000Z`);
  to.setUTCDate(to.getUTCDate() + 1);

  const p1 = Math.floor(from.getTime() / 1000);
  const p2 = Math.floor(to.getTime() / 1000);
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?period1=${p1}&period2=${p2}&interval=1d`;

  try {
    await new Promise((resolve, reject) => {
      https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
          try {
            const json = JSON.parse(data);
            const result = json.chart?.result?.[0];
            if (!result) {
              reject(new Error(`No Yahoo data for ${symbol}`));
              return;
            }

            const timestamps = result.timestamp || [];
            const quote = result.indicators?.quote?.[0] || {};
            const opens = quote.open || [];
            const highs = quote.high || [];
            const lows = quote.low || [];
            const closes = quote.close || [];

            const parsedRows = [];
            for (let i = 0; i < timestamps.length; i += 1) {
              const o = opens[i];
              const h = highs[i];
              const l = lows[i];
              const c = closes[i];
              if (o == null || h == null || l == null || c == null) continue;

              const pointDate = istDateFromUnixSeconds(timestamps[i]);
              if (!pointDate) continue;
              if (pointDate < start || pointDate > end) continue;
              parsedRows.push({ date: pointDate, open: o, high: h, low: l, close: c, source: 'YAHOO' });
            }

            if (parsedRows.length > 0) {
              upsertPriceSeries(instrumentType, symbol, parsedRows, 'YAHOO');
            }

            resolve();
          } catch (e) {
            reject(new Error(`Failed to parse historical OHLC range for ${symbol}: ${e.message}`));
          }
        });
        res.on('error', reject);
      }).on('error', reject);
    });
  } catch (error) {
    if (cachedBefore.length > 0) return cachedBefore;
    throw error;
  }

  const refreshed = getSeries(instrumentType, symbol, start, end)
    .filter((row) => row.open != null && row.high != null && row.low != null && row.close != null)
    .map((row) => ({
      date: row.date,
      open: Number(row.open),
      high: Number(row.high),
      low: Number(row.low),
      close: Number(row.close),
    }));

  return refreshed;
}

/**
 * Fetch USD to INR exchange rate (current)
 */
async function fetchUSDToINR() {
  try {
    const today = new Date().toISOString().split('T')[0];
    return await fetchHistoricalUSDToINR(today);
  } catch (e) {
    console.error('Failed to fetch USD/INR rate:', e.message);
    return 83.5; // fallback
  }
}

const SBI_TT_BUY_CSV_URL = 'https://raw.githubusercontent.com/sahilgupta/sbi-fx-ratekeeper/main/csv_files/SBI_REFERENCE_RATES_USD.csv';
const SBI_FOREX_CARD_PDF_URL = 'https://sbi.bank.in/documents/16012/1400784/FOREX_CARD_RATES.pdf';
const SBI_FOREX_PDF_CACHE_MS = 10 * 60 * 1000;

let sbiFxRatesByDateCache = null;
let sbiFxRatesByDatePromise = null;
let sbiForexPdfSnapshotCache = null;
let sbiForexPdfSnapshotPromise = null;

function parseCsvDate(raw) {
  const text = String(raw || '').trim();
  const isoMatch = text.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  if (isoMatch) return isoMatch[1];
  const dmyMatch = text.match(/\b(\d{2})[\/.-](\d{2})[\/.-](\d{4})\b/);
  if (dmyMatch) return `${dmyMatch[3]}-${dmyMatch[2]}-${dmyMatch[1]}`;
  return null;
}

function dmyToIso(raw) {
  const text = String(raw || '').trim();
  const m = text.match(/^(\d{2})[-\/](\d{2})[-\/](\d{4})$/);
  if (!m) return null;
  return `${m[3]}-${m[2]}-${m[1]}`;
}

function parseSbiForexPdfSnapshot(text) {
  const normalizedText = String(text || '');
  if (!normalizedText.trim()) return null;

  const dateMatches = normalizedText.match(/\b\d{2}[-\/]\d{2}[-\/]\d{4}\b/g) || [];
  const reportDateIso = dateMatches
    .map((d) => dmyToIso(d))
    .find((d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ''))) || null;
  if (!reportDateIso) return null;

  const lines = normalizedText
    .split(/\r?\n/)
    .map((line) => String(line || '').trim())
    .filter(Boolean);

  const usdIndex = lines.findIndex((line) => /UNITED\s+STATES\s+DOLLAR/i.test(line) && /USD\s*\/\s*INR/i.test(line));
  let usdLine = usdIndex >= 0 ? lines[usdIndex] : null;

  if (!usdLine) {
    const rowMatch = normalizedText.match(/UNITED\s+STATES\s+DOLLAR[\s\S]{0,120}USD\s*\/\s*INR[\s\S]{0,120}/i);
    usdLine = rowMatch ? String(rowMatch[0]).replace(/\s+/g, ' ') : null;
  }
  if (!usdLine) return null;

  const usdLineTail = String(usdLine).replace(/^.*?USD\s*\/\s*INR\s*/i, '');
  const numbers = usdLineTail.match(/\d+(?:\.\d+)?/g) || [];
  const ttBuy = Number(numbers[0]);
  if (!Number.isFinite(ttBuy) || ttBuy <= 0) return null;

  return {
    date: reportDateIso,
    ttBuyRate: ttBuy,
  };
}

async function fetchSbiForexCardPdfSnapshot() {
  const now = Date.now();
  if (
    sbiForexPdfSnapshotCache
    && Number.isFinite(Number(sbiForexPdfSnapshotCache.fetchedAtMs || 0))
    && now - Number(sbiForexPdfSnapshotCache.fetchedAtMs) < SBI_FOREX_PDF_CACHE_MS
  ) {
    return sbiForexPdfSnapshotCache.data;
  }

  if (sbiForexPdfSnapshotPromise) return sbiForexPdfSnapshotPromise;

  sbiForexPdfSnapshotPromise = (async () => {
    const response = await fetchWithTimeout(SBI_FOREX_CARD_PDF_URL);
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`SBI FOREX PDF returned HTTP ${response.status}`);
    }
    const parser = new PDFParse({ data: new Uint8Array(await response.arrayBuffer()) });
    try {
      const result = await parser.getText();
      const snapshot = parseSbiForexPdfSnapshot(result?.text || '');
      if (!snapshot) {
        throw new Error('Unable to parse date and USD/INR TT Buy from SBI FOREX PDF');
      }

      sbiForexPdfSnapshotCache = {
        fetchedAtMs: Date.now(),
        data: snapshot,
      };

      logAppInfo('[FXRange] Parsed SBI FOREX PDF snapshot', {
        url: SBI_FOREX_CARD_PDF_URL,
        date: snapshot.date,
        ttBuyRate: snapshot.ttBuyRate,
      });

      return snapshot;
    } finally {
      try { await parser.destroy(); } catch (_) {}
    }
  })().finally(() => {
    sbiForexPdfSnapshotPromise = null;
  });

  return sbiForexPdfSnapshotPromise;
}

async function loadSbiTTBuyRatesByDate() {
  if (sbiFxRatesByDateCache) return sbiFxRatesByDateCache;
  if (sbiFxRatesByDatePromise) return sbiFxRatesByDatePromise;

  const promise = new Promise((resolve, reject) => {
    https.get(SBI_TT_BUY_CSV_URL, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
      res.on('error', reject);
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`SBI TT Buy CSV returned ${res.statusCode}`));
        return;
      }

      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try {
          const byDate = new Map();
          const lines = String(data || '').trim().split(/\r?\n/).slice(1);
          for (const line of lines) {
            const parts = line.split(',');
            if (parts.length < 3) continue;
            const parsedDate = parseCsvDate(parts[0]);
            const rate = parseFloat(String(parts[2] || '').trim());
            if (!parsedDate || !Number.isFinite(rate) || rate <= 0) continue;
            byDate.set(parsedDate, rate);
          }
          resolve(byDate);
        } catch (err) {
          reject(err);
        }
      });
    }).on('error', reject);
  }).then((byDate) => {
    sbiFxRatesByDateCache = byDate;
    return byDate;
  }).finally(() => {
    sbiFxRatesByDatePromise = null;
  });

  sbiFxRatesByDatePromise = promise;
  return promise;
}

function getNearestFxOnOrBefore(date) {
  const normalizedDate = String(date || '').split('T')[0];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(normalizedDate)) return null;
  const row = getNearestOnOrBefore('FX', 'USDINR=X', normalizedDate);
  const rate = Number(row?.close);
  if (!Number.isFinite(rate) || rate <= 0) return null;
  return {
    date: row.date,
    close: rate,
    source: String(row?.source || '').trim() || null,
  };
}

async function fetchRbiReferenceUsdRatesByDate(fromDate, toDate) {
  const rows = await fetchUsdInrNseHistoricalRaw(fromDate, toDate, (level, message, meta) => {
    if (level === 'info') logAppInfo(message, meta);
    else logAppWarn(message, meta);
  });
  const byDate = new Map();
  for (const row of rows || []) {
    const dateIso = String(row?.date || '').split('T')[0];
    const rate = Number(row?.close);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateIso) || !Number.isFinite(rate) || rate <= 0) continue;
    byDate.set(dateIso, rate);
  }
  return byDate;
}

function getFxMissingWindows(rows, sessionDates) {
  const rowMap = new Map(
    (rows || [])
      .filter((row) => row?.date && row?.close != null && Number.isFinite(Number(row.close)) && Number(row.close) > 0)
      .map((row) => [row.date, row])
  );

  const windows = [];
  let windowStart = null;
  let previousDate = null;

  for (const date of sessionDates) {
    const covered = rowMap.has(date);
    if (!covered) {
      if (!windowStart) windowStart = date;
      previousDate = date;
      continue;
    }
    if (windowStart) {
      windows.push({ from: windowStart, to: previousDate || windowStart });
      windowStart = null;
      previousDate = null;
    }
  }

  if (windowStart) {
    windows.push({ from: windowStart, to: previousDate || windowStart });
  }

  return windows;
}

function summarizeDecisionSamples(decisions, source) {
  return decisions
    .filter((d) => d.source === source)
    .slice(0, 12)
    .map((d) => ({ date: d.date, reason: d.reason, rate: d.rate, carryFromDate: d.carryFromDate || null, carryFromSource: d.carryFromSource || null }));
}

const FX_SOURCE_PRIORITY = Object.freeze({
  LOCF: 1,
  RBI_REF: 2,
  SBI_TTBR: 3,
});

function normalizeFxSource(source) {
  const normalized = String(source || '').trim().toUpperCase();
  if (!normalized) return null;
  return normalized;
}

function getFxSourcePriority(source) {
  const normalized = normalizeFxSource(source);
  return FX_SOURCE_PRIORITY[normalized] || 0;
}

function buildRecentFxSessionWindow(runDate, minSessions, maxSessions) {
  const normalizedRunDate = String(runDate || '').split('T')[0];
  const maxWindowSessions = Math.max(Number(maxSessions || 0), Number(minSessions || 0), 1);
  const seedStart = addDaysIso(normalizedRunDate, -(maxWindowSessions * 3 + 7));
  const candidateSessions = getMarketSessionDates(seedStart, normalizedRunDate, 'FX');
  if (!candidateSessions.length) return { sessions: [], fromDate: null, toDate: normalizedRunDate };

  const recentSessions = candidateSessions.slice(-maxWindowSessions);
  const recentStart = recentSessions[Math.max(recentSessions.length - Math.max(Number(minSessions || 0), 1), 0)] || recentSessions[0];

  const recentRows = getSeries('FX', 'USDINR=X', recentSessions[0], normalizedRunDate);
  const latestSbiDate = recentRows
    .filter((row) => normalizeFxSource(row?.source) === 'SBI_TTBR')
    .map((row) => String(row.date || '').split('T')[0])
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
    .sort()
    .pop() || null;

  let sinceLastSbiStart = recentSessions[0];
  if (latestSbiDate) {
    const nextSession = recentSessions.find((d) => d > latestSbiDate);
    sinceLastSbiStart = nextSession || normalizedRunDate;
  }

  const fromDate = sinceLastSbiStart < recentStart ? sinceLastSbiStart : recentStart;
  const sessions = recentSessions.filter((d) => d >= fromDate && d <= normalizedRunDate);
  return {
    sessions,
    fromDate: sessions[0] || null,
    toDate: normalizedRunDate,
    latestSbiDate,
    recentStart,
    sinceLastSbiStart,
  };
}

/**
 * Upgrade recent fx_rate_cache rows with provider precedence without downgrades.
 *
 * Rules:
 *   - LOCF -> RBI/SBI allowed
 *   - RBI -> SBI allowed
 *   - SBI never downgraded
 *
 * Dynamic window:
 *   - all sessions since last SBI_TTBR OR last minSessions, whichever is wider,
 *     bounded by maxSessions for safety.
 */
async function upgradeRecentFxRatesForProviderPrecedence(options = {}) {
  const runDateRaw = String(options.runDate || isoDate(new Date())).split('T')[0];
  const runDate = /^\d{4}-\d{2}-\d{2}$/.test(runDateRaw) ? runDateRaw : isoDate(new Date());
  const minSessions = Math.max(Number(options.minSessions || 2), 1);
  const maxSessions = Math.max(Number(options.maxSessions || 10), minSessions);

  const window = buildRecentFxSessionWindow(runDate, minSessions, maxSessions);
  if (!window.sessions.length || !window.fromDate) {
    return {
      runDate,
      minSessions,
      maxSessions,
      sessionsScanned: 0,
      providerCalls: 0,
      skippedReason: 'no_sessions',
      upgradedCount: 0,
      earliestChangedDate: null,
      transitions: { locfToRbi: 0, locfToSbi: 0, rbiToSbi: 0, otherUpgrades: 0 },
    };
  }

  const existingRows = getSeries('FX', 'USDINR=X', window.fromDate, runDate)
    .filter((row) => row?.date && row?.close != null)
    .map((row) => ({
      date: String(row.date || '').split('T')[0],
      close: Number(row.close),
      source: normalizeFxSource(row.source),
    }))
    .filter((row) => /^\d{4}-\d{2}-\d{2}$/.test(row.date));

  const existingByDate = new Map(existingRows.map((row) => [row.date, row]));
  const allWindowRowsAreSbi = window.sessions.every((date) => normalizeFxSource(existingByDate.get(date)?.source) === 'SBI_TTBR');
  if (allWindowRowsAreSbi) {
    return {
      runDate,
      minSessions,
      maxSessions,
      sessionsScanned: window.sessions.length,
      providerCalls: 0,
      skippedReason: 'all_window_rows_already_sbi',
      upgradedCount: 0,
      earliestChangedDate: null,
      window,
      transitions: { locfToRbi: 0, locfToSbi: 0, rbiToSbi: 0, otherUpgrades: 0 },
    };
  }

  let sbiRatesByDate = new Map();
  let rbiRatesByDate = new Map();
  let pdfSnapshot = null;
  let sbiError = null;
  let rbiError = null;
  let pdfError = null;
  const providerCalls = 3;

  await Promise.all([
    fetchSbiForexCardPdfSnapshot().then((snapshot) => {
      pdfSnapshot = snapshot || null;
    }).catch((err) => {
      pdfError = err?.message || String(err);
      logAppWarn('[FXUpgradeSweep] SBI FOREX PDF fetch failed', {
        runDate,
        fromDate: window.fromDate,
        toDate: runDate,
        url: SBI_FOREX_CARD_PDF_URL,
        error: pdfError,
      });
    }),
    loadSbiTTBuyRatesByDate().then((map) => {
      sbiRatesByDate = map || new Map();
    }).catch((err) => {
      sbiError = err?.message || String(err);
      logAppWarn('[FXUpgradeSweep] SBI fetch failed', { runDate, fromDate: window.fromDate, toDate: runDate, error: sbiError });
    }),
    fetchRbiReferenceUsdRatesByDate(window.fromDate, runDate).then((map) => {
      rbiRatesByDate = map || new Map();
    }).catch((err) => {
      rbiError = err?.message || String(err);
      logAppWarn('[FXUpgradeSweep] RBI fetch failed', { runDate, fromDate: window.fromDate, toDate: runDate, error: rbiError });
    }),
  ]);

  const transitions = { locfToRbi: 0, locfToSbi: 0, rbiToSbi: 0, otherUpgrades: 0 };
  const upgradedDates = [];

  for (const date of window.sessions) {
    const existing = existingByDate.get(date) || null;
    const existingSource = normalizeFxSource(existing?.source);
    const existingPriority = getFxSourcePriority(existingSource);
    if (existingPriority >= FX_SOURCE_PRIORITY.SBI_TTBR) continue;

    const pdfRate = Number(pdfSnapshot?.date === date ? pdfSnapshot.ttBuyRate : NaN);
    const sbiRate = Number(sbiRatesByDate.get(date));
    const rbiRate = Number(rbiRatesByDate.get(date));

    let candidateSource = null;
    let candidateRate = null;
    if (Number.isFinite(pdfRate) && pdfRate > 0) {
      candidateSource = 'SBI_TTBR';
      candidateRate = pdfRate;
    } else if (Number.isFinite(sbiRate) && sbiRate > 0) {
      candidateSource = 'SBI_TTBR';
      candidateRate = sbiRate;
    } else if (Number.isFinite(rbiRate) && rbiRate > 0) {
      candidateSource = 'RBI_REF';
      candidateRate = rbiRate;
    }

    if (!candidateSource || !(Number.isFinite(candidateRate) && candidateRate > 0)) continue;

    const candidatePriority = getFxSourcePriority(candidateSource);
    if (candidatePriority <= existingPriority) continue;

    upsertPricePoint({ instrumentType: 'FX', symbol: 'USDINR=X', date, close: candidateRate, source: candidateSource });
    upgradedDates.push(date);

    if (existingSource === 'LOCF' && candidateSource === 'RBI_REF') transitions.locfToRbi += 1;
    else if (existingSource === 'LOCF' && candidateSource === 'SBI_TTBR') transitions.locfToSbi += 1;
    else if (existingSource === 'RBI_REF' && candidateSource === 'SBI_TTBR') transitions.rbiToSbi += 1;
    else transitions.otherUpgrades += 1;
  }

  const earliestChangedDate = upgradedDates.length ? upgradedDates.slice().sort()[0] : null;
  const result = {
    runDate,
    minSessions,
    maxSessions,
    sessionsScanned: window.sessions.length,
    providerCalls,
    skippedReason: null,
    upgradedCount: upgradedDates.length,
    earliestChangedDate,
    upgradedDates,
    window,
    providerErrors: {
      pdf: pdfError,
      sbi: sbiError,
      rbi: rbiError,
    },
    transitions,
  };

  logAppInfo('[FXUpgradeSweep] Completed', result);
  return result;
}

/**
 * Fetch historical USD/INR exchange rate for a specific date.
 *
 * Strategy:
 *   1. Try SBI TT Buy first.
 *   2. Fall back to RBI reference rate.
 *   3. If both are unavailable for a session date, use last known rate and
 *      persist as LOCF for traceable FX coverage.
 *
 * @param {string} date - ISO date string e.g. '2024-03-15'
 * @returns {Promise<number>} INR per USD
 */
async function fetchHistoricalUSDToINR(date) {
  if (!date) return fetchUSDToINR();

  const normalizedDate = String(date || '').split('T')[0];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(normalizedDate)) {
    throw new Error(`Invalid FX date ${date}`);
  }

  const exact = getSeries('FX', 'USDINR=X', normalizedDate, normalizedDate)
    .find((row) => row?.date === normalizedDate && row?.close != null);
  if (exact && exact.close != null) return Number(exact.close);

  await fetchHistoricalUSDToINRRange(normalizedDate, normalizedDate);

  const afterHydrate = getSeries('FX', 'USDINR=X', normalizedDate, normalizedDate)
    .find((row) => row?.date === normalizedDate && row?.close != null);
  if (afterHydrate && afterHydrate.close != null) return Number(afterHydrate.close);

  const nearestCached = getNearestFxOnOrBefore(normalizedDate);
  if (nearestCached && nearestCached.close != null) {
    logAppWarn('[FXRange] Using nearest cached FX fallback for unresolved date', {
      date: normalizedDate,
      fallbackDate: nearestCached.date,
      fallbackRate: nearestCached.close,
      fallbackSource: nearestCached.source,
      reason: 'no_exact_row_after_hydration',
    });
    return Number(nearestCached.close);
  }

  throw new Error(`No FX rate available for ${normalizedDate}`);
}

async function fetchHistoricalUSDToINRRange(fromDate, toDate) {
  const start = String(fromDate || '').split('T')[0];
  const end = String(toDate || '').split('T')[0];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) {
    throw new Error(`Invalid FX date range ${fromDate}..${toDate}`);
  }
  if (start > end) {
    throw new Error(`Invalid FX date range ordering ${start}..${end}`);
  }
  const today = isoDate(new Date());
  const effectiveEnd = end > today ? today : end;
  if (start > effectiveEnd) {
    return {
      attemptedDays: 0,
      resolvedDays: 0,
      unresolvedDays: 0,
      sourceCounts: { SBI_TTBR: 0, RBI_REF: 0, LOCF: 0 },
      providerCalls: 0,
      reason: 'range_after_today',
    };
  }

  const sessionDates = getMarketSessionDates(start, effectiveEnd, 'FX');
  const rows = getSeries('FX', 'USDINR=X', start, effectiveEnd);
  const missingWindows = getFxMissingWindows(rows, sessionDates);

  if (missingWindows.length === 0) {
    return {
      attemptedDays: sessionDates.length,
      resolvedDays: sessionDates.length,
      unresolvedDays: 0,
      sourceCounts: { SBI_TTBR: 0, RBI_REF: 0, LOCF: 0 },
      providerCalls: 0,
      reason: 'no_missing_sessions',
    };
  }

  const consolidatedFrom = missingWindows[0].from;
  const consolidatedTo = missingWindows[missingWindows.length - 1].to > effectiveEnd
    ? effectiveEnd
    : missingWindows[missingWindows.length - 1].to;

  const providerRangeSessions = sessionDates.filter((d) => d >= consolidatedFrom && d <= consolidatedTo);
  const coveredDates = new Set(
    rows
      .filter((row) => row?.date && row?.close != null && Number.isFinite(Number(row.close)) && Number(row.close) > 0)
      .map((row) => row.date)
  );
  const pendingDates = providerRangeSessions.filter((d) => !coveredDates.has(d));

  let sbiRatesByDate = new Map();
  let rbiRatesByDate = new Map();
  let pdfSnapshot = null;
  let sbiFetchError = null;
  let rbiFetchError = null;
  let pdfFetchError = null;
  const providerCalls = 3;

  await Promise.all([
    fetchSbiForexCardPdfSnapshot().then((snapshot) => {
      pdfSnapshot = snapshot || null;
    }).catch((err) => {
      pdfFetchError = err?.message || String(err);
      logAppWarn('[FXRange] SBI FOREX PDF fetch failed for consolidated range', {
        fromDate: consolidatedFrom,
        toDate: consolidatedTo,
        url: SBI_FOREX_CARD_PDF_URL,
        error: pdfFetchError,
      });
    }),
    loadSbiTTBuyRatesByDate().then((map) => {
      sbiRatesByDate = map || new Map();
    }).catch((err) => {
      sbiFetchError = err?.message || String(err);
      logAppWarn('[FXRange] SBI TT Buy fetch failed for consolidated range', {
        fromDate: consolidatedFrom,
        toDate: consolidatedTo,
        error: sbiFetchError,
      });
    }),
    fetchRbiReferenceUsdRatesByDate(consolidatedFrom, consolidatedTo).then((map) => {
      rbiRatesByDate = map || new Map();
    }).catch((err) => {
      rbiFetchError = err?.message || String(err);
      logAppWarn('[FXRange] RBI reference archive fetch failed for consolidated range', {
        fromDate: consolidatedFrom,
        toDate: consolidatedTo,
        error: rbiFetchError,
      });
    }),
  ]);

  const carrySeed = getNearestFxOnOrBefore(consolidatedFrom);
  let carryRate = Number(carrySeed?.close);
  let carryDate = carrySeed?.date || null;
  let carrySource = carrySeed?.source || null;

  const sourceCounts = { SBI_TTBR: 0, RBI_REF: 0, LOCF: 0 };
  let unresolvedDays = 0;
  const decisions = [];

  for (const date of pendingDates) {
    const pdfRate = Number(pdfSnapshot?.date === date ? pdfSnapshot.ttBuyRate : NaN);
    if (Number.isFinite(pdfRate) && pdfRate > 0) {
      upsertPricePoint({ instrumentType: 'FX', symbol: 'USDINR=X', date, close: pdfRate, source: 'SBI_TTBR' });
      sourceCounts.SBI_TTBR += 1;
      carryRate = pdfRate;
      carryDate = date;
      carrySource = 'SBI_TTBR';
      decisions.push({ date, source: 'SBI_TTBR', reason: 'sbi_pdf_exact', rate: pdfRate });
      continue;
    }

    const sbiRate = Number(sbiRatesByDate.get(date));
    if (Number.isFinite(sbiRate) && sbiRate > 0) {
      upsertPricePoint({ instrumentType: 'FX', symbol: 'USDINR=X', date, close: sbiRate, source: 'SBI_TTBR' });
      sourceCounts.SBI_TTBR += 1;
      carryRate = sbiRate;
      carryDate = date;
      carrySource = 'SBI_TTBR';
      decisions.push({ date, source: 'SBI_TTBR', reason: 'sbi_exact', rate: sbiRate });
      continue;
    }

    const rbiRate = Number(rbiRatesByDate.get(date));
    if (Number.isFinite(rbiRate) && rbiRate > 0) {
      upsertPricePoint({ instrumentType: 'FX', symbol: 'USDINR=X', date, close: rbiRate, source: 'RBI_REF' });
      sourceCounts.RBI_REF += 1;
      carryRate = rbiRate;
      carryDate = date;
      carrySource = 'RBI_REF';
      decisions.push({ date, source: 'RBI_REF', reason: 'sbi_missing_rbi_exact', rate: rbiRate });
      continue;
    }

    if (Number.isFinite(carryRate) && carryRate > 0) {
      upsertPricePoint({ instrumentType: 'FX', symbol: 'USDINR=X', date, close: carryRate, source: 'LOCF' });
      sourceCounts.LOCF += 1;
      decisions.push({
        date,
        source: 'LOCF',
        reason: 'sbi_missing_rbi_missing_locf_from_previous',
        rate: carryRate,
        carryFromDate: carryDate,
        carryFromSource: carrySource,
      });
      continue;
    }

    unresolvedDays += 1;
    decisions.push({ date, source: 'UNRESOLVED', reason: 'no_sbi_no_rbi_no_prior_rate', rate: null });
  }

  logAppInfo('[FXRange] Consolidated provider resolution completed', {
    requestedFrom: start,
    requestedTo: end,
    effectiveEnd,
    missingWindows,
    consolidatedWindow: { from: consolidatedFrom, to: consolidatedTo },
    pendingSessionDays: pendingDates.length,
    providerCalls,
    sourceCounts,
    unresolvedDays,
    providerErrors: {
      pdf: pdfFetchError,
      sbi: sbiFetchError,
      rbi: rbiFetchError,
    },
    samples: {
      sbi: summarizeDecisionSamples(decisions, 'SBI_TTBR'),
      rbi: summarizeDecisionSamples(decisions, 'RBI_REF'),
      locf: summarizeDecisionSamples(decisions, 'LOCF'),
      unresolved: decisions.filter((d) => d.source === 'UNRESOLVED').slice(0, 12),
    },
  });

  return {
    attemptedDays: sessionDates.length,
    resolvedDays: sessionDates.length - unresolvedDays,
    unresolvedDays,
    sourceCounts,
    providerCalls,
    missingWindows,
    consolidatedWindow: { from: consolidatedFrom, to: consolidatedTo },
  };
}

// ─── PPF/PF Calculation ───────────────────────────────────────────────────────

/**
 * Calculate PPF/PF current value based on contributions and interest rate
 * @param {Array} transactions - Array of {date, amount} deposits
 * @param {number} annualRate - Annual interest rate (e.g., 7.1)
 * @returns {number} Current value
 */
function calculatePPFValue(transactions, annualRateOrHistory) {
  const now = new Date();

  // Support both single rate (backward compat) and rate history array
  if (typeof annualRateOrHistory === 'number') {
    const rate = annualRateOrHistory / 100;
    let totalValue = 0;
    for (const txn of transactions) {
      const depositDate = new Date(txn.date);
      const yearsHeld = (now - depositDate) / (365.25 * 24 * 60 * 60 * 1000);
      totalValue += txn.amount * Math.pow(1 + rate, yearsHeld);
    }
    return Math.round(totalValue * 100) / 100;
  }

  // Historical rate mode: annualRateOrHistory is an array of { rate, effective_from, effective_to }
  // sorted by effective_from ascending
  const rates = annualRateOrHistory;
  if (!rates || rates.length === 0) return 0;

  let totalValue = 0;

  for (const txn of transactions) {
    const depositDate = new Date(txn.date);
    if (depositDate >= now) continue;

    // Compound across rate periods
    let value = txn.amount;
    let periodStart = depositDate;

    for (const r of rates) {
      const rateStart = new Date(r.effective_from);
      const rateEnd = r.effective_to ? new Date(r.effective_to) : now;

      // Find overlap between [periodStart, now] and [rateStart, rateEnd]
      const overlapStart = periodStart > rateStart ? periodStart : rateStart;
      const overlapEnd = now < rateEnd ? now : rateEnd;

      if (overlapStart >= overlapEnd) continue;
      if (overlapStart >= now) break;

      const yearsInPeriod = (overlapEnd - overlapStart) / (365.25 * 24 * 60 * 60 * 1000);
      value *= Math.pow(1 + r.rate / 100, yearsInPeriod);
    }

    totalValue += value;
  }

  return Math.round(totalValue * 100) / 100;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function getStartDate(period) {
  const now = new Date();
  switch (period) {
    case '1d': return new Date(now.setDate(now.getDate() - 2));
    case '5d': return new Date(now.setDate(now.getDate() - 7));
    case '1mo': return new Date(now.setMonth(now.getMonth() - 1));
    case '3mo': return new Date(now.setMonth(now.getMonth() - 3));
    case '6mo': return new Date(now.setMonth(now.getMonth() - 6));
    case '1y': return new Date(now.setFullYear(now.getFullYear() - 1));
    case '2y': return new Date(now.setFullYear(now.getFullYear() - 2));
    case '5y': return new Date(now.setFullYear(now.getFullYear() - 5));
    default: return new Date(now.setFullYear(now.getFullYear() - 1));
  }
}

/**
 * Get Indian stock ticker for Yahoo Finance
 * @param {string} symbol - NSE symbol (e.g., 'RELIANCE')
 * @returns {string} Yahoo Finance ticker (e.g., 'RELIANCE.NS')
 */
function toNSETicker(symbol) {
  if (symbol.endsWith('.NS') || symbol.endsWith('.BO')) return symbol;
  return `${symbol}.NS`;
}

/**
 * Search stocks/ETFs by name or ticker using Yahoo Finance search API.
 * @param {string} query - Search term (e.g., 'ICICI', 'Nifty ETF')
 * @param {string} [market] - Optional: 'NSE' to filter Indian stocks only
 * @returns {Promise<Array<{symbol: string, name: string, exchange: string, type: string}>>}
 */
function searchStocks(query, market) {
  return new Promise((resolve) => {
    const url = `https://query2.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(query)}&quotesCount=20&newsCount=0`;
    https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          const results = (json.quotes || [])
            .filter(q => ['EQUITY', 'ETF'].includes(q.quoteType))
            .filter(q => !market || market !== 'NSE' || q.symbol?.endsWith('.NS') || q.symbol?.endsWith('.BO'))
            // Filter out junk symbols (0P... are MF codes, not stocks/ETFs)
            .filter(q => !/^0P/.test(q.symbol))
            .map(q => ({
              symbol: q.symbol,
              name: q.longname || q.shortname || q.symbol,
              exchange: q.exchDisp || q.exchange || '',
              type: q.quoteType,
            }));
          resolve(results);
        } catch (e) {
          console.warn(`Stock search failed for "${query}":`, e.message);
          resolve([]);
        }
      });
      res.on('error', (err) => {
        console.error(`Stock search request stream error for "${query}":`, err?.message || err);
        resolve([]);
      });
    }).on('error', (err) => {
      console.error(`Stock search request failed for "${query}":`, err?.message || err);
      resolve([]);
    });
  });
}

/**
 * Look up NSE/BSE ticker symbol from an ISIN using Yahoo Finance search API.
 * @param {string} isin - ISIN code (e.g., 'INE296A01032')
 * @returns {Promise<string|null>} Full Yahoo Finance symbol (e.g., 'BAJFINANCE.NS', 'NSDL.BO') or null
 */
async function lookupTickerByISIN(isin) {
  return new Promise((resolve) => {
    const url = `https://query2.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(isin)}&quotesCount=5&newsCount=0`;
    https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          if (json.quotes && json.quotes.length > 0) {
            // Prefer NSE (.NS) over BSE (.BO) over others
            const nseQuote = json.quotes.find(q => q.symbol?.endsWith('.NS') && q.quoteType === 'EQUITY');
            const bseQuote = json.quotes.find(q => q.symbol?.endsWith('.BO') && q.quoteType === 'EQUITY');
            const anyEquity = json.quotes.find(q => q.quoteType === 'EQUITY');
            const match = nseQuote || bseQuote || anyEquity;
            if (match) {
              // Return the full symbol with exchange suffix for direct use
              resolve(match.symbol);
              return;
            }
          }
          resolve(null);
        } catch (e) {
          console.warn(`Failed to lookup ticker for ISIN ${isin}:`, e.message);
          resolve(null);
        }
      });
      res.on('error', (err) => {
        console.error(`ISIN lookup request stream error for ${isin}:`, err?.message || err);
        resolve(null);
      });
    }).on('error', (err) => {
      console.error(`ISIN lookup request failed for ${isin}:`, err?.message || err);
      resolve(null);
    });
  });
}

/**
 * Fetch corporate actions (dividends & splits) for a stock in a given year.
 * - FOREIGN_STOCK: NASDAQ dividends (record/payment dates), Yahoo splits
 * - Others: Yahoo dividends + splits
 * @param {string} symbol - Yahoo Finance symbol (e.g., 'RELIANCE.NS')
 * @param {number} year - Calendar year to fetch actions for
 * @param {{assetType?: string}} [options]
 * @returns {Promise<{dividends: Array, splits: Array, warnings?: Array<string>}>}
 */
async function fetchCorporateActions(symbol, year, options = {}) {
  const assetType = options.assetType || null;
  const period1 = Math.floor(new Date(`${year}-01-01`).getTime() / 1000);
  const period2 = Math.floor(new Date(`${year}-12-31T23:59:59`).getTime() / 1000);

  const { dividends: yahooDividends, splits } = await _fetchChartEvents(symbol, period1, period2);

  if (assetType === 'FOREIGN_STOCK') {
    const { dividends, warnings } = await _fetchNasdaqDividends(symbol, year);
    return { dividends, splits, warnings };
  }

  // Yahoo Finance returns split-adjusted dividend amounts for historical data.
  // If a stock paid ₹10/share and later had a 1:1 bonus, Yahoo reports ₹5/share.
  // We reverse this by fetching all splits from the dividend year to today and
  // computing a cumulative adjustment factor for each dividend.
  const dividends = yahooDividends;
  const currentYear = new Date().getFullYear();
  if (dividends.length > 0 && year < currentYear) {
    // Fetch splits from start of the requested year to today
    const splitStart = period1;
    const splitEnd = Math.floor(Date.now() / 1000);
    const futureSplitData = await _fetchChartEvents(symbol, splitStart, splitEnd, true);
    const allSplits = futureSplitData.splits;

    for (const div of dividends) {
      // Multiply by the ratio of every split that occurred AFTER this dividend date
      let adjustmentFactor = 1;
      for (const s of allSplits) {
        if (s.date > div.date) {
          adjustmentFactor *= s.numerator / s.denominator;
        }
      }
      if (adjustmentFactor !== 1) {
        div.amount = Math.round(div.amount * adjustmentFactor * 10000) / 10000;
      }
    }
  }

  return { dividends, splits, warnings: [] };
}

/**
 * Fetch dividend events in one range call.
 * - FOREIGN_STOCK: NASDAQ once, filtered by payment date range
 * - Others: Yahoo chart dividend events over the exact range
 * @param {string} symbol
 * @param {string} fromDate - ISO date YYYY-MM-DD
 * @param {string} toDate - ISO date YYYY-MM-DD
 * @param {{assetType?: string}} [options]
 * @returns {Promise<{dividends: Array, warnings?: Array<string>}>}
 */
async function fetchDividendEventsForRange(symbol, fromDate, toDate, options = {}) {
  const assetType = options.assetType || null;
  const startIso = String(fromDate || '').split('T')[0];
  const endIso = String(toDate || '').split('T')[0];
  if (!symbol || !startIso || !endIso || startIso > endIso) {
    return { dividends: [], warnings: [] };
  }

  if (assetType === 'FOREIGN_STOCK') {
    const { dividends, warnings } = await _fetchNasdaqDividendsAll(symbol);
    const filtered = dividends.filter((d) => {
      const paymentDate = d?.payment_date || d?.date;
      return paymentDate && paymentDate >= startIso && paymentDate <= endIso;
    });
    return { dividends: filtered, warnings };
  }

  const period1 = Math.floor(new Date(`${startIso}T00:00:00.000Z`).getTime() / 1000);
  const period2 = Math.floor(new Date(`${endIso}T23:59:59.000Z`).getTime() / 1000);
  const { dividends } = await _fetchChartEvents(symbol, period1, period2);
  return {
    dividends: (dividends || []).filter((d) => d?.date && d.date >= startIso && d.date <= endIso),
    warnings: [],
  };
}

/**
 * Fetch foreign-stock dividends from NASDAQ with record/payment dates.
 * Returns normalized rows with:
 * - date: payment date (for transaction posting)
 * - record_date: date used for entitlement units
 * - payment_date: payment date
 * - amount: dividend cash amount per share
 */
function _fetchNasdaqDividends(symbol, year) {
  const url = `https://api.nasdaq.com/api/quote/${encodeURIComponent(symbol)}/dividends?assetclass=stocks`;

  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          if (res.statusCode !== 200) {
            reject(new Error(`NASDAQ dividends API returned ${res.statusCode} for ${symbol}`));
            return;
          }

          const json = JSON.parse(data);
          const rows = json?.data?.dividends?.rows;
          if (!Array.isArray(rows)) {
            reject(new Error(`NASDAQ dividends data missing for ${symbol}`));
            return;
          }

          const dividends = [];
          const warnings = [];
          for (const row of rows) {
            const amount = _parseCurrencyAmount(row?.amount);
            const exDate = _parseNasdaqDate(row?.exOrEffDate);
            const recordDate = _parseNasdaqDate(row?.recordDate || row?.exOrEffDate);
            const paymentDate = _parseNasdaqDate(row?.paymentDate);
            const rowId = `ex=${row?.exOrEffDate || 'NA'}, record=${row?.recordDate || 'NA'}, pay=${row?.paymentDate || 'NA'}, amount=${row?.amount || 'NA'}`;
            const rowYears = [paymentDate, recordDate, exDate]
              .filter(Boolean)
              .map(d => Number(d.slice(0, 4)));
            const isRelevantYear = rowYears.includes(year);

            if (!(amount > 0)) {
              if (isRelevantYear) {
                warnings.push(`NASDAQ dividend row ignored due to non-cash/invalid amount (${rowId})`);
              }
              continue;
            }
            if (!paymentDate || !recordDate) {
              if (isRelevantYear) {
                warnings.push(`NASDAQ dividend row missing payment/record date (${rowId})`);
              }
              continue;
            }

            const paymentYear = Number(paymentDate.slice(0, 4));
            if (paymentYear !== year) continue;

            dividends.push({
              date: paymentDate,
              amount,
              record_date: recordDate,
              payment_date: paymentDate,
            });
          }

          if (dividends.length === 0 && warnings.length === 0) {
            warnings.push(`No NASDAQ dividend rows found for ${symbol} in ${year}`);
          }

          dividends.sort((a, b) => a.date.localeCompare(b.date));
          resolve({ dividends, warnings });
        } catch (e) {
          reject(new Error(`Failed to parse NASDAQ dividends for ${symbol}: ${e.message}`));
        }
      });
      res.on('error', reject);
    }).on('error', reject);
  });
}

function _fetchNasdaqDividendsAll(symbol) {
  const url = `https://api.nasdaq.com/api/quote/${encodeURIComponent(symbol)}/dividends?assetclass=stocks`;

  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          if (res.statusCode !== 200) {
            reject(new Error(`NASDAQ dividends API returned ${res.statusCode} for ${symbol}`));
            return;
          }

          const json = JSON.parse(data);
          const rows = json?.data?.dividends?.rows;
          if (!Array.isArray(rows)) {
            reject(new Error(`NASDAQ dividends data missing for ${symbol}`));
            return;
          }

          const dividends = [];
          const warnings = [];
          for (const row of rows) {
            const amount = _parseCurrencyAmount(row?.amount);
            const exDate = _parseNasdaqDate(row?.exOrEffDate);
            const recordDate = _parseNasdaqDate(row?.recordDate || row?.exOrEffDate);
            const paymentDate = _parseNasdaqDate(row?.paymentDate);
            const rowId = `ex=${row?.exOrEffDate || 'NA'}, record=${row?.recordDate || 'NA'}, pay=${row?.paymentDate || 'NA'}, amount=${row?.amount || 'NA'}`;

            if (!(amount > 0)) {
              warnings.push(`NASDAQ dividend row ignored due to non-cash/invalid amount (${rowId})`);
              continue;
            }
            if (!paymentDate || !recordDate) {
              warnings.push(`NASDAQ dividend row missing payment/record date (${rowId})`);
              continue;
            }

            dividends.push({
              date: paymentDate,
              amount,
              record_date: recordDate,
              payment_date: paymentDate,
              ex_date: exDate,
            });
          }

          dividends.sort((a, b) => a.date.localeCompare(b.date));
          resolve({ dividends, warnings });
        } catch (e) {
          reject(new Error(`Failed to parse NASDAQ dividends for ${symbol}: ${e.message}`));
        }
      });
      res.on('error', reject);
    }).on('error', reject);
  });
}

function _parseNasdaqDate(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const m = raw.trim().match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (!m) return null;
  return `${m[3]}-${m[1]}-${m[2]}`;
}

function _parseCurrencyAmount(raw) {
  if (raw == null) return null;
  const cleaned = String(raw).replace(/[^0-9.-]/g, '');
  const value = parseFloat(cleaned);
  return Number.isFinite(value) ? value : null;
}

/**
 * Internal helper: fetch dividend and split events from Yahoo Finance v8 chart API.
 * @param {string} symbol
 * @param {number} period1 - Unix timestamp start
 * @param {number} period2 - Unix timestamp end
 * @param {boolean} [splitsOnly] - When true, only request split events (saves bandwidth)
 * @returns {Promise<{dividends: Array, splits: Array}>}
 */
function _fetchChartEvents(symbol, period1, period2, splitsOnly) {
  const events = splitsOnly ? 'split' : 'div%2Csplit';
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?period1=${period1}&period2=${period2}&interval=1d&events=${events}`;

  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          const result = json.chart?.result?.[0];
          if (!result) {
            resolve({ dividends: [], splits: [] });
            return;
          }

          const evts = result.events || {};
          const dividends = [];
          const splits = [];

          if (evts.dividends) {
            for (const [ts, div] of Object.entries(evts.dividends)) {
              dividends.push({
                date: istDateFromUnixSeconds(parseInt(ts, 10)),
                amount: div.amount,
              });
            }
          }

          if (evts.splits) {
            for (const [ts, split] of Object.entries(evts.splits)) {
              splits.push({
                date: istDateFromUnixSeconds(parseInt(ts, 10)),
                numerator: split.numerator,
                denominator: split.denominator,
              });
            }
          }

          dividends.sort((a, b) => a.date.localeCompare(b.date));
          splits.sort((a, b) => a.date.localeCompare(b.date));

          resolve({ dividends, splits });
        } catch (e) {
          reject(new Error(`Failed to parse corporate actions for ${symbol}: ${e.message}`));
        }
      });
      res.on('error', reject);
    }).on('error', reject);
  });
}

// ─── Resolve AMFI Code by ISIN ───────────────────────────────────────────────

/**
 * Download the full AMFI NAV file and find scheme codes for multiple ISINs.
 * The file format has lines like:
 *   SchemeCode;ISIN Div Payout/ISIN Growth;ISIN Div Reinvestment;SchemeName;NAV;Date
 * @param {string[]} isins - Array of ISIN codes to look up
 * @returns {Promise<Map<string, {schemeCode: string, schemeName: string}>>} Map of ISIN → result
 */
function resolveAmfiCodeByISIN(isins) {
  const isinSet = new Set(Array.isArray(isins) ? isins : [isins]);

  function fetchWithRedirect(url, redirectsRemaining = 5) {
    return new Promise((resolve, reject) => {
      https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
        res.on('error', reject);
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          if (redirectsRemaining === 0) {
            reject(new Error('AMFI NAV download exceeded redirect limit'));
            return;
          }
          fetchWithRedirect(new URL(res.headers.location, url).href, redirectsRemaining - 1).then(resolve, reject);
          return;
        }
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => resolve(data));
      }).on('error', reject);
    });
  }

  return fetchWithRedirect('https://www.amfiindia.com/spages/NAVAll.txt').then(data => {
    const results = new Map();
    const lines = data.split('\n');
    for (const line of lines) {
      const parts = line.split(';');
      if (parts.length >= 4) {
        const isinGrowth = (parts[1] || '').trim();
        const isinReinvest = (parts[2] || '').trim();
        for (const isin of [isinGrowth, isinReinvest]) {
          if (isin && isinSet.has(isin)) {
            results.set(isin, {
              schemeCode: parts[0].trim(),
              schemeName: parts[3].trim(),
            });
          }
        }
      }
    }
    return results;
  });
}

// ─── SGB Price from NSE historical trade provider ────────────────────────────

/**
 * Fetch SGB price from NSE historical trade provider used by backfill.
 * @param {string} symbol - NSE symbol e.g. 'SGBSEP28VI' or 'SGBJAN29IX'
 * @returns {Promise<{price: number, change: number, changePercent: number, previousClose: number}>}
 */
async function fetchSGBPrice(symbol) {
  const cleanSymbol = String(symbol || '').trim();
  if (!cleanSymbol) throw new Error('SGB symbol is required');

  const { fetchSGBNseHistoricalRaw } = require('./sgbNseHistorical');

  const toDate = isoDate(new Date());
  const fromDate = addDaysIso(toDate, -10);
  const rows = await fetchSGBNseHistoricalRaw(cleanSymbol, fromDate, toDate);
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error(`No price data from NSE historical trade for ${cleanSymbol}`);
  }

  const validRows = rows
    .filter((row) => row?.date && Number.isFinite(Number(row.close)) && Number(row.close) > 0)
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));

  if (validRows.length === 0) {
    throw new Error(`No valid SGB price rows for ${cleanSymbol}`);
  }

  const latest = validRows[validRows.length - 1];
  const previous = validRows.length > 1 ? validRows[validRows.length - 2] : null;
  const price = Number(latest.close);
  const previousClose = previous ? Number(previous.close) : price;
  const change = price - previousClose;
  const changePercent = previousClose > 0 ? (change / previousClose) * 100 : 0;

  return {
    price,
    change: Math.round(change * 100) / 100,
    changePercent: Math.round(changePercent * 100) / 100,
    previousClose,
    date: normalizeProviderDate(latest.date),
  };
}

function parseNseDateTimeToIso(raw) {
  const value = String(raw || '').trim();
  if (!value) return null;
  const m = value.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})(?:\s+\d{2}:\d{2}:\d{2})?$/);
  if (!m) return null;
  const months = {
    jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
    jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12',
  };
  const mm = months[String(m[2] || '').toLowerCase()];
  if (!mm) return null;
  return `${m[3]}-${mm}-${String(m[1]).padStart(2, '0')}`;
}

/**
 * Fetch SGB live quote from NSE symbol data endpoint used during intraday runs.
 * @param {string} symbol - NSE symbol e.g. 'SGBSEP28VI' or 'SGBJAN29IX'
 * @returns {Promise<{price: number, change: number, changePercent: number, previousClose: number, date: string}>}
 */
async function fetchSGBLivePrice(symbol) {
  const cleanSymbol = String(symbol || '').trim();
  if (!cleanSymbol) throw new Error('SGB symbol is required');

  const url = (
    'https://www.nseindia.in/api/NextApi/apiClient/GetQuoteApi' +
    `?functionName=getSymbolData&marketType=N&series=GB&symbol=${encodeURIComponent(cleanSymbol)}`
  );

  const payload = await new Promise((resolve, reject) => {
    https.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124',
        Accept: 'application/json',
        Referer: `https://www.nseindia.in/get-quotes/bonds?symbol=${encodeURIComponent(cleanSymbol)}`,
      },
    }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`NSE getSymbolData failed (${res.statusCode}) for ${cleanSymbol}`));
        return;
      }
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch (e) {
          reject(new Error(`Failed to parse NSE getSymbolData for ${cleanSymbol}: ${e.message}`));
        }
      });
      res.on('error', reject);
    }).on('error', reject);
  });

  const rows = Array.isArray(payload?.equityResponse)
    ? payload.equityResponse
    : (payload?.equityResponse ? [payload.equityResponse] : []);
  const row = rows[0] || null;
  if (!row || typeof row !== 'object') {
    throw new Error(`No equityResponse row for ${cleanSymbol}`);
  }

  const tradeInfo = row.tradeInfo || {};
  const orderBook = row.orderBook || {};
  const metaData = row.metaData || {};

  const priceCandidates = [tradeInfo.lastPrice, orderBook.lastPrice, metaData.closePrice, metaData.averagePrice];
  const price = priceCandidates
    .map((v) => Number(v))
    .find((v) => Number.isFinite(v) && v > 0);
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error(`No valid live price in NSE getSymbolData for ${cleanSymbol}`);
  }

  const previousCloseCandidates = [metaData.previousClose, tradeInfo.basePrice, metaData.basePrice];
  const previousClose = previousCloseCandidates
    .map((v) => Number(v))
    .find((v) => Number.isFinite(v) && v > 0) || price;

  const changeRaw = Number(metaData.change);
  const change = Number.isFinite(changeRaw) ? changeRaw : (price - previousClose);

  const changePctRaw = Number(metaData.pChange);
  const changePercent = Number.isFinite(changePctRaw)
    ? changePctRaw
    : (previousClose > 0 ? (change / previousClose) * 100 : 0);

  const providerDate = (
    parseNseDateTimeToIso(tradeInfo.secwisedelposdate)
    || parseNseDateTimeToIso(row.lastUpdateTime)
    || parseNseDateTimeToIso(metaData.lastUpdateTime)
    || null
  );

  if (!providerDate) {
    throw new Error(`No provider date in NSE getSymbolData for ${cleanSymbol}`);
  }

  return {
    price,
    change: Math.round(change * 100) / 100,
    changePercent: Math.round(changePercent * 100) / 100,
    previousClose,
    date: providerDate,
  };
}

// ─── NPS NAV Fetching ─────────────────────────────────────────────────────────

function parseNpsDateToIso(dateStr) {
  const s = String(dateStr || '').trim();
  const m = s.match(/^(\d{2})-(\d{2})-(\d{4})$/);
  if (!m) return null;
  return `${m[3]}-${m[2]}-${m[1]}`;
}

async function fetchNpsJson(pathname) {
  const url = `https://npsnav.in${pathname}`;
  const res = await fetchWithTimeout(url, {
    headers: {
      Accept: 'application/json',
      'User-Agent': 'InvestmentTracker/1.0 (+https://localhost)',
    },
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`NPSNAV request failed (${res.status}) for ${pathname}`);
  }
  return res.json();
}

function safeNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * Fetch latest NAV for an NPS scheme from npsnav.in.
 * @param {string} schemeName - Name or identifier of NPS fund (e.g., "ICICI", "HDFC", etc.)
 * @param {string} fundCode - NPS scheme code (e.g., SM008001)
 * @param {number} lastPrice - Previous known NAV for day-change fallback
 * @returns {Promise<{nav: number, date: string, change: number, changePercent: number, schemeName: string}>}
 */
async function fetchNPSNAV(schemeName, fundCode, lastPrice) {
  const code = String(fundCode || '').trim().toUpperCase();
  if (!code) {
    throw new Error(`Missing nps_fund_code for ${schemeName || 'NPS investment'}`);
  }

  // Use detailed endpoint when available so we can preserve API-provided 1D change.
  const detailed = await fetchNpsJson(`/api/detailed/${encodeURIComponent(code)}`);
  const nav = safeNum(detailed?.NAV);
  const oneDay = safeNum(detailed?.['1D']);
  const updatedIso = parseNpsDateToIso(detailed?.['Last Updated']);

  if (nav == null || nav <= 0) {
    throw new Error(`Invalid NAV response for ${code}`);
  }

  let change = oneDay;
  if (change == null) {
    const prev = safeNum(lastPrice);
    change = prev != null ? nav - prev : 0;
  }
  const prevBase = nav - change;
  const changePercent = prevBase > 0 ? (change / prevBase) * 100 : 0;

  return {
    nav,
    date: updatedIso,
    change: Math.round(change * 10000) / 10000,
    changePercent: Math.round(changePercent * 100) / 100,
    schemeName: detailed?.['Scheme Name'] || schemeName || code,
  };
}

function normalizeNpsHistoryDate(value) {
  return String(value || '').trim().split('T')[0] || null;
}

/**
 * Fetch historical NAV for an NPS fund from npsnav.in.
 * @param {string} npsFundCode - Unique code for the NPS fund
 * @returns {Promise<Array<{date: string, nav: number}>>}
 */
async function fetchNPSHistory(npsFundCode, fromDate = null, toDate = null) {
  const code = String(npsFundCode || '').trim().toUpperCase();
  if (!code) throw new Error('npsFundCode is required');

  const from = normalizeNpsHistoryDate(fromDate) || '1900-01-01';
  const to = normalizeNpsHistoryDate(toDate) || isoDate(new Date());

  const json = await fetchNpsJson(`/api/historical/${encodeURIComponent(code)}`);
  const data = Array.isArray(json?.data) ? json.data : [];
  if (data.length === 0) {
    throw new Error(`No history for NPS fund ${code}`);
  }

  return data
    .map((r) => ({
      date: parseNpsDateToIso(r?.date),
      nav: safeNum(r?.nav),
    }))
    .filter((row) => row.date && row.nav != null && row.nav > 0)
    .filter((row) => row.date >= from && row.date <= to)
    .filter((row) => row.date && row.nav != null && row.nav > 0)
    .sort((a, b) => a.date.localeCompare(b.date));
}

module.exports = {
  fetchMutualFundNAV,
  searchMutualFunds,
  fetchMutualFundHistory,
  fetchStockPrice,
  fetchStockHistory,
  fetchHistoricalStockPrice,
  fetchHistoricalOHLC,
  fetchHistoricalOHLCRange,
  fetchCorporateActions,
  fetchDividendEventsForRange,
  fetchUSDToINR,
  fetchHistoricalUSDToINR,
  fetchHistoricalUSDToINRRange,
  upgradeRecentFxRatesForProviderPrecedence,
  calculatePPFValue,
  toNSETicker,
  lookupTickerByISIN,
  searchStocks,
  resolveAmfiCodeByISIN,
  fetchSGBPrice,
  fetchSGBLivePrice,
  fetchNPSNAV,
  fetchNPSHistory,
  getMarketDataSourceForNSE,
  resolvePriceSourceFromProviderDate,
};
