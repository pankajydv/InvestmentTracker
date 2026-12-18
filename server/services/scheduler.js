/**
 * Cron scheduler for daily price updates.
 * Intraday runs (9:35 AM–4:35 PM) focus on stocks (frequent updates).
 * Early run (4:35 AM) seeds daily snapshots across asset types.
 * Final run (10:35 PM) updates all asset types after MF NAVs settle.
 */

const { applyEnvDefaults } = require('../config/envDefaults');
applyEnvDefaults();

const cron = require('node-cron');
const { updateAllPrices } = require('./updater');
const {
  runDirtyBackfillPreflight,
  markAllTrackedInvestmentsDirtyFromDate,
  markScopeDirty,
  runDailyBootstrapDirtyScopeEnqueue,
  markActiveTrackedForeignScopesDirtyFromDate,
} = require('./dirtyBackfillService');
const {
  fetchMutualFundHistory,
  fetchHistoricalUSDToINR,
  fetchHistoricalUSDToINRRange,
  upgradeRecentFxRatesForProviderPrecedence,
} = require('./priceService');
const { getSGBNseHistoricalPrices } = require('./sgbNseHistorical');
const { hydrateStockSeriesForPhase2 } = require('./marketPriceCache');
const { todayIso, addDaysIso, eachDateIso, istDateFromUnixSeconds, exchangeDateFromUnixSeconds } = require('./dateUtils');
const { logAppInfo, logAppWarn, logAppError } = require('./appLogger');
const { scanAndRepairComplianceGaps, refreshComplianceScanFloor } = require('./compliance/complianceScanService');
const {
  DIRTY_SCOPE_LOOKBACK_SESSIONS,
  LOCF_STREAK_WARN_SESSIONS,
  FOREIGN_STOCK_LOCF_STREAK_WARN_SESSIONS,
} = require('./freshnessPolicy');
const { preCalculateXirrCache } = require('./xirrCacheService');
const { bumpDataVersion } = require('./dashboardSnapshotService');

function parsePositiveIntEnv(name, fallback) {
  const parsed = Number(process.env[name]);
  if (!Number.isFinite(parsed)) return fallback;
  const rounded = Math.floor(parsed);
  return rounded > 0 ? rounded : fallback;
}

function parseNonNegativeIntEnv(name, fallback) {
  const parsed = Number(process.env[name]);
  if (!Number.isFinite(parsed)) return fallback;
  const rounded = Math.floor(parsed);
  return rounded >= 0 ? rounded : fallback;
}

function parseBooleanEnv(name, fallback = false) {
  const raw = process.env[name];
  if (raw == null || String(raw).trim() === '') return fallback;
  return String(raw).toLowerCase() === 'true';
}

const ENABLE_INTRADAY_COMPLIANCE = String(process.env.ENABLE_INTRADAY_COMPLIANCE || 'false').toLowerCase() === 'true';
const ENABLE_STARTUP_COMPLIANCE = String(process.env.ENABLE_STARTUP_COMPLIANCE || 'false').toLowerCase() === 'true';
const ENABLE_STARTUP_PREFLIGHT = String(process.env.ENABLE_STARTUP_PREFLIGHT || 'false').toLowerCase() === 'true';
const NIGHTLY_MARKET_CACHE_WARM_DAYS = parseNonNegativeIntEnv('NIGHTLY_MARKET_CACHE_WARM_DAYS', 5);
const ENABLE_FX_UPGRADE_SWEEP = parseBooleanEnv('ENABLE_FX_UPGRADE_SWEEP', true);
const FX_UPGRADE_SWEEP_SESSIONS = parsePositiveIntEnv('FX_UPGRADE_SWEEP_SESSIONS', 2);
const FX_UPGRADE_SWEEP_MAX_SESSIONS = parsePositiveIntEnv('FX_UPGRADE_SWEEP_MAX_SESSIONS', 10);
const ENABLE_FOREIGN_RECONCILE = parseBooleanEnv('ENABLE_FOREIGN_RECONCILE', true);
const FOREIGN_RECONCILE_MAX_LOOKBACK_DAYS = parsePositiveIntEnv('FOREIGN_RECONCILE_MAX_LOOKBACK_DAYS', 10);
const FOREIGN_RECONCILE_SETTLEMENT_CUTOFF_MINUTES_IST = parseNonNegativeIntEnv('FOREIGN_RECONCILE_SETTLEMENT_CUTOFF_MINUTES_IST', (4 * 60) + 25);
// Days of recent investment_metrics_daily to scan for LOCF rows when reconciling lagging NAV/price feeds.
const LOCF_RECONCILE_LOOKBACK_DAYS = parsePositiveIntEnv('LOCF_RECONCILE_LOOKBACK_DAYS', 5);
// Asset types covered by the generic LOCF-lag self-healing path in the scheduler.
// FOREIGN_STOCK is now included; its session check uses weekday-only (no holiday DB).
const LOCF_LAG_RECONCILE_ASSET_TYPES = ['INDIAN_STOCK', 'MUTUAL_FUND', 'NPS', 'SGB', 'FOREIGN_STOCK'];
const PROVISIONAL_SOURCES = new Set(['LOCF', 'PRE', 'POST']);
const EXITED_UNITS_EPSILON = 1e-6;

let isSchedulerCycleRunning = false;
let dashboardSnapshotWarmer = null;

function setDashboardSnapshotWarmer(warmer) {
  dashboardSnapshotWarmer = typeof warmer === 'function' ? warmer : null;
}

async function publishDashboardVersion(db, label, warmer = dashboardSnapshotWarmer) {
  const dataVersion = bumpDataVersion(db);
  const completedAt = new Date().toISOString();
  const cycleId = `${dataVersion || 'unknown'}-${Date.now()}`;
  try {
    db.prepare(`
      INSERT INTO config (key, value, updated_at)
      VALUES ('dashboard_last_scheduler_cycle', ?, datetime('now'))
      ON CONFLICT(key) DO UPDATE SET
        value = excluded.value,
        updated_at = datetime('now')
    `).run(JSON.stringify({ cycleId, label, completedAt, dataVersion }));
  } catch (_error) {
    // Version publication remains authoritative even if metadata cannot be stored.
  }
  if (!warmer) return { dataVersion, warmed: 0, failed: 0 };

  try {
    const warmResult = await warmer();
    logAppInfo(`[Scheduler] ${label}: Dashboard snapshots warmed`, { dataVersion, ...warmResult });
    return { dataVersion, ...warmResult };
  } catch (warmError) {
    logAppWarn(`[Scheduler] ${label}: Dashboard snapshot warm failed`, {
      dataVersion,
      error: warmError.message,
    });
    return { dataVersion, warmed: 0, failed: 1 };
  }
}

function addDays(isoDate, days) {
  return addDaysIso(isoDate, days);
}

function diffDays(startIso, endIso) {
  const startMs = new Date(`${startIso}T00:00:00.000Z`).getTime();
  const endMs = new Date(`${endIso}T00:00:00.000Z`).getTime();
  return Math.max(Math.floor((endMs - startMs) / 86400000), 0);
}

function eachDate(fromDate, toDate) {
  return eachDateIso(fromDate, toDate);
}

function inferStockInstrumentType(symbol) {
  return /\.(NS|BO)$/i.test(String(symbol || '')) ? 'INDIAN_STOCK' : 'FOREIGN_STOCK';
}

function normalizeMutualFundCode(code) {
  const raw = String(code || '').trim();
  return raw || null;
}

function loadSymbolHistoryByInvestment(db, investmentIds = []) {
  const ids = Array.from(new Set((investmentIds || []).map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0)));
  const map = new Map();
  if (!ids.length) return map;

  const placeholders = ids.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT investment_id, symbol, date(valid_from) AS valid_from, date(valid_to) AS valid_to
    FROM investment_symbol_history
    WHERE investment_id IN (${placeholders})
    ORDER BY investment_id ASC, valid_from ASC, id ASC
  `).all(...ids);

  for (const row of rows) {
    const investmentId = Number(row.investment_id);
    const list = map.get(investmentId) || [];
    list.push({
      symbol: String(row.symbol || '').trim(),
      validFrom: String(row.valid_from || ''),
      validTo: row.valid_to ? String(row.valid_to) : null,
    });
    map.set(investmentId, list);
  }

  return map;
}

function resolveMutualFundCodeForDate(investmentId, currentCode, date, historyByInvestment) {
  const normalizedCurrent = normalizeMutualFundCode(currentCode);
  const rows = historyByInvestment?.get(Number(investmentId)) || [];
  for (const row of rows) {
    if (!row?.symbol || !row?.validFrom) continue;
    if (date < row.validFrom) continue;
    if (row.validTo && date > row.validTo) continue;
    return normalizeMutualFundCode(row.symbol) || normalizedCurrent;
  }
  return normalizedCurrent;
}

function buildMutualFundCodeWindows(investmentId, currentCode, fromDate, toDate, historyByInvestment) {
  const windows = [];
  let active = null;
  const dates = eachDate(fromDate, toDate);
  for (const date of dates) {
    const code = resolveMutualFundCodeForDate(investmentId, currentCode, date, historyByInvestment);
    if (!code) {
      active = null;
      continue;
    }

    if (!active || active.code !== code) {
      active = { investmentId: Number(investmentId), code, fromDate: date, toDate: date };
      windows.push(active);
      continue;
    }

    active.toDate = date;
  }
  return windows;
}

function getIstClock(now = new Date()) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });

  const parts = formatter.formatToParts(now);
  const values = {};
  for (const part of parts) {
    if (!part?.type || part.type === 'literal') continue;
    values[part.type] = part.value;
  }

  const date = `${values.year}-${values.month}-${values.day}`;
  const hour = Number(values.hour || 0);
  const minute = Number(values.minute || 0);
  return {
    date,
    minutes: (hour * 60) + minute,
  };
}

function getPreviousUsSessionDate(anchorDate) {
  let cursor = anchorDate;
  while (cursor) {
    const day = new Date(`${cursor}T00:00:00.000Z`).getUTCDay();
    if (day !== 0 && day !== 6) return cursor;
    cursor = addDays(cursor, -1);
  }
  return anchorDate;
}

function resolveForeignSettlementDate(now = new Date()) {
  const ist = getIstClock(now);
  const anchor = ist.minutes < FOREIGN_RECONCILE_SETTLEMENT_CUTOFF_MINUTES_IST
    ? addDays(ist.date, -1)
    : ist.date;
  return getPreviousUsSessionDate(anchor);
}

function isIsoWeekday(dateIso) {
  if (!dateIso) return false;
  const day = new Date(`${dateIso}T00:00:00.000Z`).getUTCDay();
  return day !== 0 && day !== 6;
}

function loadIndianMarketHolidaySet(db, fromDate, toDate) {
  const rows = db.prepare(`
    SELECT date
    FROM market_holidays
    WHERE date >= ? AND date <= ?
    ORDER BY date ASC
  `).all(fromDate, toDate);

  return new Set(
    rows
      .map((row) => String(row.date || ''))
      .filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date))
  );
}

function isIndianMarketSessionDate(dateIso, marketHolidaySet) {
  return isIsoWeekday(dateIso) && !marketHolidaySet.has(dateIso);
}

function isAssetSessionDate(dateIso, assetType, marketHolidaySet) {
  return String(assetType || '').toUpperCase() === 'FOREIGN_STOCK'
    ? isIsoWeekday(dateIso)
    : isIndianMarketSessionDate(dateIso, marketHolidaySet);
}

function getProvisionalStreakThreshold(assetType) {
  return String(assetType || '').toUpperCase() === 'FOREIGN_STOCK'
    ? Math.max(1, Number(FOREIGN_STOCK_LOCF_STREAK_WARN_SESSIONS || 5))
    : Math.max(1, Number(LOCF_STREAK_WARN_SESSIONS || 3));
}

function addScopeDate(setMap, key, dateIso) {
  const existing = setMap.get(key);
  if (existing) {
    existing.add(dateIso);
    return;
  }
  setMap.set(key, new Set([dateIso]));
}

function minIsoDate(...dates) {
  const valid = dates.filter((d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d));
  if (!valid.length) return null;
  return valid.reduce((min, cur) => (cur < min ? cur : min), valid[0]);
}

function maxIsoDate(a, b) {
  if (!a) return b || null;
  if (!b) return a || null;
  return a > b ? a : b;
}

function resolvePendingForeignDirtyStartByScope(db, runDate) {
  const rows = db.prepare(`
    SELECT s.investment_id, s.portfolio_id, MIN(date(s.dirty_from_date)) AS dirty_from_date
    FROM dirty_backfill_scope s
    JOIN investments i ON i.id = s.investment_id
    WHERE i.asset_type = 'FOREIGN_STOCK'
      AND s.status IN ('pending', 'running', 'failed')
      AND date(s.dirty_from_date) <= ?
      AND s.investment_id IS NOT NULL
      AND s.portfolio_id IS NOT NULL
    GROUP BY s.investment_id, s.portfolio_id
  `).all(runDate);

  const map = new Map();
  for (const row of rows) {
    const key = `${row.investment_id}:${row.portfolio_id}`;
    map.set(key, String(row.dirty_from_date));
  }
  return map;
}

function resolveLocfSignalStartByScope(db, startDate, endDate) {
  if (!startDate || !endDate || startDate > endDate) return new Map();

  const rows = db.prepare(`
    SELECT dv.investment_id, dv.portfolio_id, MIN(dv.date) AS locf_start
    FROM investment_metrics_daily dv
    JOIN investments i ON i.id = dv.investment_id
    WHERE i.asset_type = 'FOREIGN_STOCK'
      AND dv.portfolio_id IS NOT NULL
      AND dv.price_source = 'LOCF'
      AND date(dv.date) >= ?
      AND date(dv.date) <= ?
    GROUP BY dv.investment_id, dv.portfolio_id
  `).all(startDate, endDate);

  const map = new Map();
  for (const row of rows) {
    const locfDate = String(row.locf_start || '');
    if (!isIsoWeekday(locfDate)) continue;
    const key = `${row.investment_id}:${row.portfolio_id}`;
    map.set(key, locfDate);
  }
  return map;
}

function resolveActiveForeignScopes(db, runDate) {
  return db.prepare(`
    SELECT
      i.id AS investment_id,
      t.portfolio_id,
      MIN(date(t.transaction_date)) AS min_txn_date,
      MAX(date(t.transaction_date)) AS max_txn_date,
      COALESCE(SUM(
        CASE
          WHEN t.transaction_type IN ('BUY', 'DEPOSIT', 'BONUS', 'SPLIT', 'IPO', 'TRANSFER_IN', 'SWITCH_IN', 'RIGHTS', 'EMPLOYER_CONTRIBUTION', 'VOLUNTARY_CONTRIBUTION', 'VEST', 'ESPP_PURCHASE') THEN COALESCE(t.units, 0)
          WHEN t.transaction_type IN ('SELL', 'REDEMPTION', 'WITHDRAWAL', 'TRANSFER_OUT', 'SWITCH_OUT', 'CONSOLIDATION', 'CHARGES', 'AMC') THEN -COALESCE(t.units, 0)
          ELSE 0
        END
      ), 0) AS net_units
    FROM investments i
    JOIN transactions t ON t.investment_id = i.id
    WHERE i.asset_type = 'FOREIGN_STOCK'
      AND i.is_active != 0
      AND COALESCE(i.exclude_from_tracking, 0) != 1
      AND t.portfolio_id IS NOT NULL
      AND date(t.transaction_date) <= ?
    GROUP BY i.id, t.portfolio_id
    ORDER BY i.id ASC, t.portfolio_id ASC
  `).all(runDate);
}

function ensureForeignReconcileScopes(db, runDate, label, catchUp = null) {
  if (!ENABLE_FOREIGN_RECONCILE) {
    return {
      enabled: false,
      settlementDate: null,
      lookbackStart: null,
      enqueued: 0,
      activeScopes: 0,
    };
  }

  const settlementDate = resolveForeignSettlementDate();
  if (!settlementDate || settlementDate > runDate) {
    return {
      enabled: true,
      settlementDate,
      lookbackStart: null,
      enqueued: 0,
      activeScopes: 0,
      skipped: 'settlement-date-outside-run-window',
    };
  }

  const lookbackStart = addDays(settlementDate, -(Math.max(1, Number(FOREIGN_RECONCILE_MAX_LOOKBACK_DAYS || 10)) - 1));
  const pendingDirtyByScope = resolvePendingForeignDirtyStartByScope(db, runDate);
  const locfStartByScope = resolveLocfSignalStartByScope(db, lookbackStart, settlementDate);
  const complianceScanFloor = (() => {
    const primary = db.prepare("SELECT value FROM config WHERE key = 'compliance_scan_floor' LIMIT 1").get();
    const primaryValue = String(primary?.value || '');
    return /^\d{4}-\d{2}-\d{2}$/.test(primaryValue) ? primaryValue : null;
  })();

  const watermarkCatchUpFrom = catchUp?.catchUpFrom && /^\d{4}-\d{2}-\d{2}$/.test(String(catchUp.catchUpFrom))
    ? String(catchUp.catchUpFrom)
    : null;

  const activeScopes = resolveActiveForeignScopes(db, runDate)
    .filter((row) => Number(row.net_units || 0) > EXITED_UNITS_EPSILON);

  let enqueued = 0;
  for (const scope of activeScopes) {
    const key = `${scope.investment_id}:${scope.portfolio_id}`;
    const fallbackStart = settlementDate;
    const mergedStart = minIsoDate(
      fallbackStart,
      pendingDirtyByScope.get(key),
      locfStartByScope.get(key),
      watermarkCatchUpFrom,
      complianceScanFloor
    );
    const boundedStart = maxIsoDate(mergedStart, lookbackStart);
    const finalStart = maxIsoDate(boundedStart, String(scope.min_txn_date || boundedStart));
    if (!finalStart || finalStart > settlementDate) continue;

    const reasonParts = ['foreign-reconcile'];
    if (pendingDirtyByScope.has(key)) reasonParts.push('pending-dirty');
    if (locfStartByScope.has(key)) reasonParts.push('locf-signal');
    if (watermarkCatchUpFrom) reasonParts.push('watermark-catchup');
    if (complianceScanFloor) reasonParts.push('compliance-scan-floor');

    const dirtyDate = markScopeDirty(db, {
      investmentId: scope.investment_id,
      portfolioId: scope.portfolio_id,
      dirtyFromDate: finalStart,
      reason: reasonParts.join('|'),
      sourceEventId: `foreign-reconcile:${runDate}:${settlementDate}`,
    });
    if (dirtyDate) enqueued += 1;
  }

  logAppInfo(`[Scheduler] ${label}: Foreign reconcile scopes prepared`, {
    runDate,
    settlementDate,
    lookbackStart,
    watermarkCatchUpFrom,
    complianceScanFloor,
    activeScopes: activeScopes.length,
    pendingDirtySignals: pendingDirtyByScope.size,
    locfSignals: locfStartByScope.size,
    enqueued,
  });

  return {
    enabled: true,
    settlementDate,
    lookbackStart,
    watermarkCatchUpFrom,
    complianceScanFloor,
    activeScopes: activeScopes.length,
    pendingDirtySignals: pendingDirtyByScope.size,
    locfSignals: locfStartByScope.size,
    enqueued,
  };
}

/**
 * For investments in LOCF_LAG_RECONCILE_ASSET_TYPES whose investment_metrics_daily carry a
 * LOCF price source on recent market-session days, enqueue a dirty backfill scope
 * starting from the first LOCF date so backfill will re-process those rows once
 * the real NAV/price arrives from the provider (typically 1-2 days late).
 *
 * All market-linked types including FOREIGN_STOCK are now covered here.
 * FS uses weekday-only session logic (no India holiday DB dependency).
 */
function ensureMarketLinkedLocfReconcileScopes(db, runDate, label) {
  const lookbackStart = addDays(runDate, -(LOCF_RECONCILE_LOOKBACK_DAYS - 1));

  const placeholders = LOCF_LAG_RECONCILE_ASSET_TYPES.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT dv.investment_id, dv.portfolio_id, MIN(dv.date) AS locf_start
    FROM investment_metrics_daily dv
    JOIN investments i ON i.id = dv.investment_id
    WHERE i.asset_type IN (${placeholders})
      AND dv.portfolio_id IS NOT NULL
      AND dv.price_source IN ('LOCF', 'PRE', 'POST')
      AND date(dv.date) >= ?
      AND date(dv.date) <= ?
    GROUP BY dv.investment_id, dv.portfolio_id
  `).all(...LOCF_LAG_RECONCILE_ASSET_TYPES, lookbackStart, runDate);

  const locfByScope = new Map();
  for (const row of rows) {
    const locfDate = String(row.locf_start || '');
    if (!isIsoWeekday(locfDate)) continue;
    const key = `${row.investment_id}:${row.portfolio_id}`;
    locfByScope.set(key, { investmentId: Number(row.investment_id), portfolioId: Number(row.portfolio_id), locfDate });
  }

  let enqueued = 0;
  for (const { investmentId, portfolioId, locfDate } of locfByScope.values()) {
    const dirtyDate = markScopeDirty(db, {
      investmentId,
      portfolioId,
      dirtyFromDate: locfDate,
      reason: 'locf-lag-reconcile',
      sourceEventId: `locf-reconcile:${runDate}`,
    });
    if (dirtyDate) enqueued += 1;
  }

  logAppInfo(`[Scheduler] ${label}: Market-linked LOCF reconcile scopes prepared`, {
    runDate,
    lookbackStart,
    assetTypes: LOCF_LAG_RECONCILE_ASSET_TYPES,
    locfScopes: locfByScope.size,
    enqueued,
  });

  return { lookbackStart, assetTypes: LOCF_LAG_RECONCILE_ASSET_TYPES, locfScopes: locfByScope.size, enqueued };
}

function fetchStockSeriesFromSource(symbol, startDate, endDate) {
  const from = new Date(`${startDate}T00:00:00.000Z`);
  from.setUTCDate(from.getUTCDate() - 7);
  const to = new Date(`${endDate}T00:00:00.000Z`);
  to.setUTCDate(to.getUTCDate() + 1);

  const p1 = Math.floor(from.getTime() / 1000);
  const p2 = Math.floor(to.getTime() / 1000);
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?period1=${p1}&period2=${p2}&interval=1d`;

  const https = require('./providerHttp');
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          const result = json.chart?.result?.[0];
          if (!result) {
            resolve([]);
            return;
          }
          const timestamps = result.timestamp || [];
          const meta = result.meta || {};
          const exchangeTz = String(meta.exchangeTimezoneName || '').trim();
          const nowSec = Math.floor(Date.now() / 1000);
          const regularEnd = Number(meta.currentTradingPeriod?.regular?.end);
          const currentSessionStart = Number(meta.currentTradingPeriod?.regular?.start);
          const currentSessionDate = Number.isFinite(currentSessionStart)
            ? exchangeDateFromUnixSeconds(currentSessionStart, exchangeTz)
            : null;
          // The current session's candle is still forming until its regular close passes.
          // Never persist an unsettled candle as a settled close.
          const currentSessionUnsettled = Number.isFinite(regularEnd) && nowSec < regularEnd;
          const quote = result.indicators?.quote?.[0] || {};
          const opens = quote.open || [];
          const highs = quote.high || [];
          const lows = quote.low || [];
          const closes = quote.close || [];
          const volumes = quote.volume || [];
          const rows = [];
          for (let i = 0; i < timestamps.length; i += 1) {
            const close = closes[i];
            if (close == null) continue;
            // Attribute dates in the exchange's local timezone (never IST/UTC).
            const d = exchangeDateFromUnixSeconds(timestamps[i], exchangeTz);
            if (!d) continue;
            // Skip the current, not-yet-settled session so partial intraday values
            // are never written into the cache.
            if (currentSessionUnsettled && currentSessionDate && d >= currentSessionDate) continue;
            const closeNum = Number(close);
            if (!Number.isFinite(closeNum) || closeNum <= 0) continue;

            const openNumRaw = Number(opens[i]);
            const highNumRaw = Number(highs[i]);
            const lowNumRaw = Number(lows[i]);
            const volumeRaw = Number(volumes[i]);

            const openNum = Number.isFinite(openNumRaw) && openNumRaw > 0 ? openNumRaw : closeNum;
            const highNum = Number.isFinite(highNumRaw) && highNumRaw > 0 ? highNumRaw : Math.max(openNum, closeNum);
            const lowNum = Number.isFinite(lowNumRaw) && lowNumRaw > 0 ? lowNumRaw : Math.min(openNum, closeNum);
            const volumeNum = Number.isFinite(volumeRaw) && volumeRaw >= 0 ? Math.round(volumeRaw) : 0;

            rows.push({
              date: d,
              open: openNum,
              high: highNum,
              low: lowNum,
              close: closeNum,
              volume: volumeNum,
              source: 'YAHOO',
            });
          }
          resolve(rows);
        } catch (e) {
          reject(new Error(`Failed to parse stock series for ${symbol}: ${e.message}`));
        }
      });
      res.on('error', reject);
    }).on('error', reject);
  });
}

async function warmRecentMarketCache(db, runDate, refreshDays, label) {
  if (!Number.isFinite(refreshDays) || refreshDays <= 0) {
    return { skipped: true, reason: 'disabled', refreshDays: Number(refreshDays || 0) };
  }

  const fromDate = addDays(runDate, -(refreshDays - 1));
  const dateRange = eachDate(fromDate, runDate);
  const activeRows = db.prepare(`
    SELECT
      i.id,
      i.asset_type,
      i.ticker_symbol AS symbol,
      i.amfi_code,
      SUM(
        CASE
          WHEN t.transaction_type IN ('BUY', 'DEPOSIT', 'BONUS', 'SPLIT', 'IPO', 'TRANSFER_IN', 'SWITCH_IN', 'RIGHTS', 'EMPLOYER_CONTRIBUTION', 'VOLUNTARY_CONTRIBUTION', 'VEST', 'ESPP_PURCHASE') THEN COALESCE(t.units, 0)
          WHEN t.transaction_type IN ('SELL', 'REDEMPTION', 'WITHDRAWAL', 'TRANSFER_OUT', 'SWITCH_OUT', 'CONSOLIDATION', 'CHARGES', 'AMC') THEN -COALESCE(t.units, 0)
          ELSE 0
        END
      ) AS net_units
    FROM investments i
    JOIN transactions t ON t.investment_id = i.id
    WHERE date(t.transaction_date) <= ?
      AND i.asset_type IN ('INDIAN_STOCK', 'FOREIGN_STOCK', 'SGB', 'MUTUAL_FUND')
    GROUP BY i.id, i.asset_type, i.ticker_symbol, i.amfi_code
    HAVING net_units > 0
    ORDER BY i.id ASC
  `).all(runDate);

  const stockSymbols = [...new Set(
    activeRows
      .filter((r) => ['INDIAN_STOCK', 'FOREIGN_STOCK'].includes(r.asset_type) && r.symbol)
      .map((r) => String(r.symbol).trim())
      .filter(Boolean)
  )];
  const sgbSymbols = [...new Set(
    activeRows
      .filter((r) => r.asset_type === 'SGB' && r.symbol)
      .map((r) => String(r.symbol).trim())
      .filter(Boolean)
  )];
  const mfActiveRows = activeRows.filter((r) => r.asset_type === 'MUTUAL_FUND');
  const mfHistoryByInvestment = loadSymbolHistoryByInvestment(db, mfActiveRows.map((r) => r.id));
  const mutualFundWindows = [];
  for (const row of mfActiveRows) {
    const windows = buildMutualFundCodeWindows(row.id, row.amfi_code, fromDate, runDate, mfHistoryByInvestment);
    for (const window of windows) mutualFundWindows.push(window);
  }
  const amfiCodes = [...new Set(mutualFundWindows.map((w) => w.code).filter(Boolean))];
  const hasForeign = activeRows.some((r) => r.asset_type === 'FOREIGN_STOCK');

  logAppInfo(`[Scheduler] ${label}: Nightly cache warm started`, {
    runDate,
    refreshDays,
    fromDate,
    stockSymbols: stockSymbols.length,
    sgbSymbols: sgbSymbols.length,
    mutualFunds: amfiCodes.length,
    mutualFundWindows: mutualFundWindows.length,
    foreignHoldings: hasForeign,
  });

  let stockCalls = 0;
  let sgbCalls = 0;
  let mfCalls = 0;
  let fxCalls = 0;
  let errors = 0;

  for (const symbol of stockSymbols) {
    try {
      await hydrateStockSeriesForPhase2({
        instrumentType: inferStockInstrumentType(symbol),
        symbol,
        fromDate,
        toDate: runDate,
        freshnessSkipFromDate: runDate,
        sourceLabel: 'YAHOO',
        fetchRange: async (missingFrom, missingTo) => fetchStockSeriesFromSource(symbol, missingFrom, missingTo),
        mapFetchedRows: (fetched) => (Array.isArray(fetched) ? fetched : []),
        onWarn: (message, meta) => logAppWarn(message, meta),
        onInfo: (message, meta) => logAppInfo(message, meta),
      });
    } catch (_e) {
      errors += 1;
    }
    stockCalls += 1;
  }

  for (const symbol of sgbSymbols) {
    try {
      await getSGBNseHistoricalPrices(symbol, fromDate, runDate);
    } catch (_e) {
      errors += 1;
    }
    sgbCalls += 1;
  }

  for (const amfiCode of amfiCodes) {
    try {
      await fetchMutualFundHistory(amfiCode);
    } catch (_e) {
      errors += 1;
    }
    mfCalls += 1;
  }

  if (hasForeign) {
    // Use range-based fetch instead of N per-date calls; fetchHistoricalUSDToINRRange batches
    // FBIL monthly requests and falls back per-day only when needed.  It writes directly to
    // fx_rate_cache so the result is available for the backfill prewarm path.
    try {
      await fetchHistoricalUSDToINRRange(fromDate, runDate);
      fxCalls = 1;
    } catch (_e) {
      errors += 1;
      fxCalls = 1;
    }
  }

  const summary = {
    runDate,
    refreshDays,
    fromDate,
    activeInstruments: activeRows.length,
    stockSymbols: stockSymbols.length,
    sgbSymbols: sgbSymbols.length,
    mutualFunds: amfiCodes.length,
    mutualFundWindows: mutualFundWindows.length,
    stockCalls,
    sgbCalls,
    mfCalls,
    fxCalls,
    errors,
  };

  logAppInfo(`[Scheduler] ${label}: Nightly cache warm completed`, summary);
  return summary;
}

function resolvePriceWatermark(db) {
  const cfg = db.prepare(`
    SELECT value
    FROM config
    WHERE key = 'price_update_watermark'
    LIMIT 1
  `).get();

  if (cfg?.value && /^\d{4}-\d{2}-\d{2}$/.test(String(cfg.value))) {
    return String(cfg.value);
  }

  const maxDaily = db.prepare('SELECT MAX(date) AS max_date FROM investment_metrics_daily').get();
  if (maxDaily?.max_date && /^\d{4}-\d{2}-\d{2}$/.test(String(maxDaily.max_date))) {
    return String(maxDaily.max_date);
  }

  return null;
}

function ensureSchedulerCatchUpScopes(db, runDate, label) {
  const watermark = resolvePriceWatermark(db);
  if (!watermark) {
    logAppInfo(`[Scheduler] ${label}: no price watermark found; skipping gap enqueue`, { runDate });
    return { watermark: null, catchUpFrom: null, gapDays: 0, enqueued: 0 };
  }

  const catchUpFrom = addDays(watermark, 1);
  if (catchUpFrom > runDate) {
    return { watermark, catchUpFrom: null, gapDays: 0, enqueued: 0 };
  }

  const reason = 'scheduler-downtime-catchup';
  const sourceEventId = `scheduler-catchup:${runDate}`;
  const enqueued = markAllTrackedInvestmentsDirtyFromDate(db, catchUpFrom, reason, sourceEventId);
  const gapDays = diffDays(catchUpFrom, runDate) + 1;

  logAppInfo(`[Scheduler] ${label}: enqueued catch-up dirty scopes`, {
    watermark,
    catchUpFrom,
    runDate,
    gapDays,
    enqueued,
  });

  return { watermark, catchUpFrom, gapDays, enqueued };
}

/**
 * Ensure active market-linked scopes are dirty-marked based on their freshness status
 * within the recent rolling window (DIRTY_SCOPE_LOOKBACK_SESSIONS market sessions).
 *
 * Two modes:
 *  forceAllScopes=true  (22:35 nightly): unconditionally mark ALL active scopes dirty from
 *    the start of the lookback window so backfill repairs everything nightly.
 *  forceAllScopes=false (all other runs): only mark dirty when the scope is missing from
 *    the recent window or has a stale provisional-source streak (LOCF/PRE/POST) that
 *    exceeds the asset-type threshold.
 *
 * Duplicate enqueues are safe — markScopeDirty coalesces to the earliest dirty_from_date.
 *
 * @param {object} db
 * @param {string} runDate
 * @param {string} label
 * @param {{ forceAllScopes?: boolean }} [options]
 */
function ensureRollingFreshnessDirtyScopes(db, runDate, label, options = {}) {
  const forceAllScopes = options.forceAllScopes === true;
  // Calendar window: generous enough to encompass DIRTY_SCOPE_LOOKBACK_SESSIONS market sessions
  // even around long weekends or back-to-back holidays.
  const lookbackDays = DIRTY_SCOPE_LOOKBACK_SESSIONS * 2 + 3;
  const windowStart = addDays(runDate, -lookbackDays);
  const windowEnd = runDate;

  const ALL_MARKET_LINKED_TYPES = ['INDIAN_STOCK', 'MUTUAL_FUND', 'NPS', 'SGB', 'FOREIGN_STOCK'];
  const typePlaceholders = ALL_MARKET_LINKED_TYPES.map(() => '?').join(',');

  // Active scopes: net positive units as of today.
  const activeScopes = db.prepare(`
    SELECT t.investment_id, t.portfolio_id, i.asset_type
    FROM transactions t
    JOIN investments i ON i.id = t.investment_id
    WHERE i.asset_type IN (${typePlaceholders})
      AND i.is_active != 0
      AND COALESCE(i.exclude_from_tracking, 0) != 1
      AND t.portfolio_id IS NOT NULL
    GROUP BY t.investment_id, t.portfolio_id
    HAVING SUM(CASE
      WHEN t.transaction_type IN ('BUY','DEPOSIT','BONUS','SPLIT','IPO','TRANSFER_IN','SWITCH_IN','RIGHTS','EMPLOYER_CONTRIBUTION','VOLUNTARY_CONTRIBUTION','VEST','ESPP_PURCHASE') THEN COALESCE(t.units, 0)
      WHEN t.transaction_type IN ('SELL','REDEMPTION','WITHDRAWAL','TRANSFER_OUT','SWITCH_OUT','CONSOLIDATION','CHARGES','AMC') THEN -COALESCE(t.units, 0)
      ELSE 0
    END) > 0.0001
  `).all(...ALL_MARKET_LINKED_TYPES);

  const activeScopeMeta = new Map();
  for (const scope of activeScopes) {
    activeScopeMeta.set(`${scope.investment_id}:${scope.portfolio_id}`, {
      investmentId: Number(scope.investment_id),
      portfolioId: Number(scope.portfolio_id),
      assetType: String(scope.asset_type || '').toUpperCase(),
    });
  }

  const openScopeRows = db.prepare(`
    SELECT investment_id, portfolio_id, MIN(dirty_from_date) AS dirty_from_date
    FROM dirty_backfill_scope
    WHERE status IN ('pending', 'running', 'failed')
      AND dirty_from_date <= ?
      AND investment_id IS NOT NULL
      AND portfolio_id IS NOT NULL
    GROUP BY investment_id, portfolio_id
  `).all(runDate);

  const openDirtyFromByScope = new Map();
  for (const row of openScopeRows) {
    openDirtyFromByScope.set(`${row.investment_id}:${row.portfolio_id}`, String(row.dirty_from_date || ''));
  }

  const marketHolidaySet = loadIndianMarketHolidaySet(db, windowStart, windowEnd);

  const scopeRows = db.prepare(`
    SELECT
      dv.investment_id,
      dv.portfolio_id,
      dv.date,
      dv.price_source
    FROM investment_metrics_daily dv
    JOIN investments i ON i.id = dv.investment_id
    WHERE i.asset_type IN (${typePlaceholders})
      AND dv.portfolio_id IS NOT NULL
      AND date(dv.date) >= ?
      AND date(dv.date) <= ?
  `).all(...ALL_MARKET_LINKED_TYPES, windowStart, windowEnd);

  const rowSourceByScopeDate = new Map();
  const latestDateByScope = new Map();
  const provisionalDatesByScope = new Map();
  for (const row of scopeRows) {
    const key = `${row.investment_id}:${row.portfolio_id}`;
    if (!activeScopeMeta.has(key)) continue;

    const dateIso = String(row.date || '');
    const source = String(row.price_source || '').toUpperCase();
    rowSourceByScopeDate.set(`${key}:${dateIso}`, source);

    const prevLatest = latestDateByScope.get(key);
    if (!prevLatest || dateIso > prevLatest) latestDateByScope.set(key, dateIso);

    if (PROVISIONAL_SOURCES.has(source)) addScopeDate(provisionalDatesByScope, key, dateIso);
  }

  let enqueued = 0;
  let skipped = 0;
  let skippedExistingOpen = 0;
  let missingScopesDetected = 0;
  let staleProvisionalScopesDetected = 0;
  let provisionalScopesSeen = 0;
  let provisionalScopesIgnored = 0;

  const shouldSkipBecauseOpenScope = (scopeKey, nextDirtyFromDate) => {
    const existingDirtyFrom = openDirtyFromByScope.get(scopeKey);
    if (!existingDirtyFrom) return false;
    if (existingDirtyFrom <= nextDirtyFromDate) {
      skipped += 1;
      skippedExistingOpen += 1;
      return true;
    }
    return false;
  };

  if (forceAllScopes) {
    // Nightly unconditional sweep: dirty every active scope from windowStart.
    for (const scope of activeScopes) {
      const key = `${scope.investment_id}:${scope.portfolio_id}`;
      if (shouldSkipBecauseOpenScope(key, windowStart)) continue;
      const dirtyDate = markScopeDirty(db, {
        investmentId: scope.investment_id,
        portfolioId: scope.portfolio_id,
        dirtyFromDate: windowStart,
        reason: 'rolling-freshness-nightly',
        sourceEventId: `rolling-freshness-nightly:${runDate}`,
      });
      if (dirtyDate) enqueued += 1;
      else skipped += 1;
    }
    logAppInfo(`[Scheduler] ${label}: Rolling freshness dirty scopes (nightly force)`, {
      runDate,
      windowStart,
      activeScopes: activeScopes.length,
      enqueued,
      skipped,
      skippedExistingOpen,
    });
    return { windowStart, forceAllScopes, activeScopes: activeScopes.length, enqueued, skipped };
  }

  const yesterday = addDays(runDate, -1);
  for (const scope of activeScopes) {
    const key = `${scope.investment_id}:${scope.portfolio_id}`;
    const assetType = String(scope.asset_type || '').toUpperCase();
    const latestDate = latestDateByScope.get(key) || null;
    const missingFromWindow = !latestDate || latestDate < yesterday;
    const provisionalDates = provisionalDatesByScope.get(key) || new Set();

    if (provisionalDates.size > 0) provisionalScopesSeen += 1;

    let staleProvisionalFromDate = null;
    if (provisionalDates.size > 0) {
      const threshold = getProvisionalStreakThreshold(assetType);
      let streak = 0;
      let cursor = yesterday;
      while (cursor >= windowStart) {
        if (!isAssetSessionDate(cursor, assetType, marketHolidaySet)) {
          cursor = addDays(cursor, -1);
          continue;
        }
        const source = rowSourceByScopeDate.get(`${key}:${cursor}`);
        if (!PROVISIONAL_SOURCES.has(String(source || '').toUpperCase())) break;
        streak += 1;
        staleProvisionalFromDate = cursor;
        cursor = addDays(cursor, -1);
      }

      if (streak < threshold) {
        staleProvisionalFromDate = null;
        provisionalScopesIgnored += 1;
      }
    }

    const hasStaleProvisional = !!staleProvisionalFromDate;

    if (!missingFromWindow && !hasStaleProvisional) {
      skipped += 1;
      continue;
    }

    if (missingFromWindow) missingScopesDetected += 1;
    if (hasStaleProvisional) staleProvisionalScopesDetected += 1;

    const dirtyFrom = hasStaleProvisional
      ? staleProvisionalFromDate
      : windowStart;

    if (shouldSkipBecauseOpenScope(key, dirtyFrom)) continue;

    const dirtyDate = markScopeDirty(db, {
      investmentId: scope.investment_id,
      portfolioId: scope.portfolio_id,
      dirtyFromDate: dirtyFrom,
      reason: missingFromWindow ? 'rolling-freshness-missing' : 'rolling-freshness-stale-provisional',
      sourceEventId: `rolling-freshness:${runDate}`,
    });
    if (dirtyDate) enqueued += 1;
    else skipped += 1;
  }

  logAppInfo(`[Scheduler] ${label}: Rolling freshness dirty scopes (conditional)`, {
    runDate,
    windowStart,
    activeScopes: activeScopes.length,
    provisionalScopesSeen,
    provisionalScopesIgnored,
    staleProvisionalScopesDetected,
    missingScopesDetected,
    enqueued,
    skipped,
    skippedExistingOpen,
  });
  return { windowStart, forceAllScopes, activeScopes: activeScopes.length, enqueued, skipped };
}

function logSchedulerStep(level, label, step, substep, stepName, phase, meta = {}) {
  const normalizedStep = Number.isFinite(Number(step)) ? String(step) : String(step || 'NA');
  const normalizedSubstep = substep == null ? null : String(substep);
  const tag = normalizedSubstep ? `Step-${normalizedStep}.${normalizedSubstep}` : `Step-${normalizedStep}`;
  const phaseLabel = String(phase || 'running').toUpperCase();
  const message = `[Scheduler] ${label}: [${tag}] ${stepName} [${phaseLabel}]`;
  const payload = {
    step: normalizedStep,
    substep: normalizedSubstep,
    stepName,
    phase,
    ...meta,
  };

  if (level === 'warn') {
    logAppWarn(message, payload);
    return;
  }
  if (level === 'error') {
    logAppError(message, payload);
    return;
  }
  logAppInfo(message, payload);
}

/**
 * Core scheduler cycle: catch-up gap detection → dirty backfill preflight → price update.
 * Exported so it can be triggered from the API (manual "Update Prices" in the UI) in addition
 * to the cron jobs.
 *
 * @param {object} db   - better-sqlite3 database instance
 * @param {string} label - descriptive label for logging
 * @param {object} [options]
 * @param {boolean} [options.skipPriceUpdate]          - run preflight only, skip actual price fetch
 * @param {string[]} [options.assetTypes]              - restrict price update to these asset types
 * @param {boolean} [options.forceFreshnessAllScopes]  - unconditionally mark all active scopes dirty (use at 22:35)
 * @param {string}  [options.complianceScanMode]       - 'full'|'incremental' (falsy = skip compliance step)
 */
async function runSchedulerCycle(db, label, options = {}) {
  if (isSchedulerCycleRunning) {
    logAppWarn(`[Scheduler] ${label}: Skipping cycle because another scheduler cycle is already running`, {
      requestedLabel: label,
    });
    return { skipped: true, reason: 'scheduler-cycle-already-running' };
  }

  isSchedulerCycleRunning = true;
  try {
  const runDate = todayIso();
  const preflightRunDate = runDate;

  // ── Stage 1: Rolling freshness dirty scopes ───────────────────────────────
  // Mark active scopes dirty if they have any LOCF or missing rows in the recent
  // lookback window.  At 22:35 (forceFreshnessAllScopes=true), mark ALL active
  // scopes dirty unconditionally so backfill heals everything nightly.
  logSchedulerStep('info', label, 1, 1, 'Rolling freshness dirty scopes', 'start', {
    runDate,
    forceFreshnessAllScopes: !!options.forceFreshnessAllScopes,
  });
  const rollingFreshness = ensureRollingFreshnessDirtyScopes(db, runDate, label, {
    forceAllScopes: !!options.forceFreshnessAllScopes,
  });

  // Daily bootstrap re-check of the recent window runs here (before preflight) so
  // the SAME cycle's preflight repairs and drains it. It is idempotent per run date
  // and conditional (only enqueues scopes that are actually behind), so healthy
  // already-fresh scopes never generate residual pending dirty scopes.
  let dailyBootstrap = null;
  try {
    dailyBootstrap = runDailyBootstrapDirtyScopeEnqueue(db, {
      runDate,
      lookbackDays: 2,
      conditional: true,
      trigger: options.runTag || label || 'scheduler-cycle',
    });
  } catch (bootstrapErr) {
    logSchedulerStep('error', label, 1, 2, 'Daily bootstrap enqueue', 'failed', {
      error: bootstrapErr.message,
    });
  }
  logSchedulerStep('info', label, 1, null, 'Rolling freshness + daily bootstrap', 'completed', {
    rollingFreshness,
    dailyBootstrap,
  });

  // ── Stage 2: Scheduler cycle context snapshot ─────────────────────────────
  logSchedulerStep('info', label, 2, 1, 'Cycle context snapshot', 'start', {
    runDate,
    options,
  });

  const dirtyInvestments = db.prepare(`
    SELECT id, name, asset_type, dirty_from_date
    FROM investments
    WHERE is_dirty_daily_values = 1
    ORDER BY dirty_from_date ASC, id ASC
    LIMIT 50
  `).all();

  const pendingScopes = db.prepare(`
    SELECT id, investment_id, portfolio_id, dirty_from_date, status, dirty_reason
    FROM dirty_backfill_scope
    WHERE status IN ('pending', 'running', 'failed')
      AND dirty_from_date <= ?
    ORDER BY dirty_from_date ASC, id ASC
    LIMIT 100
  `).all(preflightRunDate);

  // ── Stage 3: Dirty scope snapshot and reconciliation inputs ───────────────
  logSchedulerStep('info', label, 3, 1, 'Dirty scope snapshot', 'completed', {
    preflightRunDate,
    dirtyInvestmentCount: dirtyInvestments.length,
    pendingScopeCount: pendingScopes.length,
    dirtyInvestments,
    pendingScopes,
  });

  // Materialize orphaned dirty flags: if an investment has is_dirty_daily_values=1
  // but no pending/running/failed scope entries, create them so the preflight can process.
  if (dirtyInvestments.length > 0) {
    const orphaned = dirtyInvestments.filter((inv) =>
      !pendingScopes.some((s) => s.investment_id === inv.id)
    );
    let orphanedEnqueued = 0;
    for (const inv of orphaned) {
      const portfolioIds = db.prepare(`
        SELECT DISTINCT portfolio_id FROM transactions
        WHERE investment_id = ? AND portfolio_id IS NOT NULL
      `).all(inv.id).map((r) => r.portfolio_id);
      for (const pid of portfolioIds) {
        markScopeDirty(db, {
          investmentId: inv.id,
          portfolioId: pid,
          dirtyFromDate: inv.dirty_from_date || preflightRunDate,
          reason: 'orphaned-dirty-flag',
        });
        orphanedEnqueued++;
      }
    }
    if (orphanedEnqueued > 0) {
      logSchedulerStep('info', label, 3, 2, 'Orphan dirty-flag materialization', 'completed', {
        orphanedInvestments: orphaned.length,
        scopesEnqueued: orphanedEnqueued,
      });
    }
  }

  console.log(`[Scheduler] ${label}: preflight dirty backfill check for ${preflightRunDate}...`);

  let fxUpgradeSweep = {
    enabled: ENABLE_FX_UPGRADE_SWEEP,
    skippedReason: ENABLE_FX_UPGRADE_SWEEP ? 'not_run' : 'disabled',
    upgradedCount: 0,
    earliestChangedDate: null,
    dirtyScopesEnqueued: 0,
  };

  if (ENABLE_FX_UPGRADE_SWEEP) {
    logSchedulerStep('info', label, 3, 5, 'FX upgrade sweep', 'start', {
      runDate: preflightRunDate,
      minSessions: FX_UPGRADE_SWEEP_SESSIONS,
      maxSessions: FX_UPGRADE_SWEEP_MAX_SESSIONS,
    });
    const sweep = await upgradeRecentFxRatesForProviderPrecedence({
      runDate: preflightRunDate,
      minSessions: FX_UPGRADE_SWEEP_SESSIONS,
      maxSessions: FX_UPGRADE_SWEEP_MAX_SESSIONS,
    });
    let dirtyScopesEnqueued = 0;
    if ((sweep?.upgradedCount || 0) > 0 && sweep?.earliestChangedDate) {
      dirtyScopesEnqueued = markActiveTrackedForeignScopesDirtyFromDate(
        db,
        sweep.earliestChangedDate,
        'fx-upgrade-sweep',
        `fx-upgrade-sweep:${preflightRunDate}`
      );
    }
    fxUpgradeSweep = {
      ...sweep,
      enabled: true,
      dirtyScopesEnqueued,
    };
    logSchedulerStep('info', label, 3, 5, 'FX upgrade sweep', 'completed', fxUpgradeSweep);
  }

  // ── Stage 4: Catch-up + dirty preflight ───────────────────────────────────
  logSchedulerStep('info', label, 4, 1, 'Catch-up + dirty preflight', 'start', {
    preflightRunDate,
  });
  const catchUp = ensureSchedulerCatchUpScopes(db, preflightRunDate, label);
  const foreignReconcile = ensureForeignReconcileScopes(db, preflightRunDate, label, catchUp);
  const locfReconcile = ensureMarketLinkedLocfReconcileScopes(db, preflightRunDate, label);
  const preflight = await runDirtyBackfillPreflight(db, preflightRunDate, {
    suppressRunDateWritesForMarketLinked: options.skipPriceUpdate !== true,
    suppressedRunDateAssetTypes: Array.isArray(options.assetTypes) ? options.assetTypes : null,
  });
  logSchedulerStep('info', label, 4, 1, 'Catch-up + dirty preflight', 'completed', {
    fxUpgradeSweep,
    catchUp,
    foreignReconcile,
    locfReconcile,
    preflight,
  });

  if (options.skipPriceUpdate) {
    logSchedulerStep('info', label, 5, null, 'Price update', 'skipped', {
      runDate,
      preflightRunDate,
      rollingFreshness,
      dailyBootstrap,
      fxUpgradeSweep,
      catchUp,
      foreignReconcile,
      locfReconcile,
      preflight,
    });
    return { preflightOnly: true, rollingFreshness, dailyBootstrap, fxUpgradeSweep, catchUp, foreignReconcile, locfReconcile, preflight };
  }

  const warmRecentCacheDays = Number(options.warmRecentCacheDays || 0);
  let cacheWarm = null;

  if (warmRecentCacheDays > 0) {
    cacheWarm = await warmRecentMarketCache(db, runDate, warmRecentCacheDays, label);
  }

  // ── Stage 5: Price update ──────────────────────────────────────────────────
  logSchedulerStep('info', label, 5, 1, 'Update prices', 'start', {
    assetTypes: options.assetTypes || null,
    warmRecentCacheDays: warmRecentCacheDays > 0 ? warmRecentCacheDays : null,
    historicalRepairMode: 'step1-generalized-only',
  });
  const result = await updateAllPrices(db, options);
  const refreshedScanFloor = refreshComplianceScanFloor(db, runDate);
  logSchedulerStep('info', label, 5, 1, 'Update prices', 'completed', {
    runDate,
    preflightRunDate,
    rollingFreshness,
    dailyBootstrap,
    fxUpgradeSweep,
    catchUp,
    foreignReconcile,
    locfReconcile,
    preflight,
    cacheWarm,
    historicalRepairMode: 'step1-generalized-only',
    processed: result?.processed || 0,
    errors: result?.errors || 0,
    watermarkUpdated: !!result?.watermarkUpdated,
    complianceScanFloor: refreshedScanFloor,
  });

  // ── Stage 5.5: XIRR pre-calculation ───────────────────────────────────────
  logSchedulerStep('info', label, 5, 5, 'XIRR cache pre-calculation', 'start', {});
  let xirrCacheResult = null;
  try {
    xirrCacheResult = await preCalculateXirrCache(db, label);
  } catch (xirrErr) {
    logSchedulerStep('error', label, 5, 5, 'XIRR cache pre-calculation', 'failed', {
      error: xirrErr.message,
    });
  }
  logSchedulerStep('info', label, 5, 5, 'XIRR cache pre-calculation', 'completed', xirrCacheResult || {});

  // ── Stage 6: Compliance scan ───────────────────────────────────────────────
  let complianceResult = null;
  const complianceScanMode = options.complianceScanMode || null;
  if (complianceScanMode) {
    logSchedulerStep('info', label, 6, 1, 'Compliance scan', 'start', { mode: complianceScanMode });
    complianceResult = await runComplianceScan(db, label, {
      mode: complianceScanMode,
      step: 6,
      substep: 2,
      stepName: 'Compliance scan execution',
    });
    logSchedulerStep('info', label, 6, 1, 'Compliance scan', 'completed', {
      gapsDetected: complianceResult?.gapsDetected || 0,
      repairsEnqueued: complianceResult?.repairsEnqueued || 0,
      locfQualityIssues: complianceResult?.locfQualityIssues || 0,
      rollupInvariantIssues: complianceResult?.rollupInvariantIssues || 0,
    });
  } else {
    logSchedulerStep('info', label, 6, 1, 'Compliance scan', 'skipped', {
      reason: 'no-mode-specified',
    });
  }

  return { rollingFreshness, dailyBootstrap, fxUpgradeSweep, catchUp, foreignReconcile, locfReconcile, preflight, result, xirrCacheResult, complianceResult };
  } finally {
    // Publish one new version only after the complete cycle has stopped mutating
    // dashboard inputs. This also invalidates caches after partial failures.
    try {
      await publishDashboardVersion(db, label);
    } finally {
      isSchedulerCycleRunning = false;
    }
  }
}

async function runComplianceScan(db, label, options = {}) {
  const step = options.step == null ? 'compliance' : options.step;
  const substep = options.substep == null ? 'run' : options.substep;
  const stepName = String(options.stepName || 'Compliance scan execution');
  try {
    const mode = options.mode || 'full';
    logSchedulerStep('info', label, step, substep, stepName, 'start', { mode });
    const result = scanAndRepairComplianceGaps({ mode, db });

    logSchedulerStep('info', label, step, substep, stepName, 'completed', {
      mode: result.mode,
      runDate: result.runDate,
      gapsDetected: result.gapsDetected,
      repairsEnqueued: result.repairsEnqueued,
      window: result.window,
    });
    return result;
  } catch (e) {
    console.error(`[Scheduler] ${label}: Compliance scan failed:`, e.message);
    logSchedulerStep('error', label, step, substep, stepName, 'failed', { error: e.message });
    return null;
  }
}

function startScheduler(db) {
  // Startup should be lightweight by default. Preflight/compliance are opt-in only.
  if (ENABLE_STARTUP_PREFLIGHT) {
    setTimeout(async () => {
      try {
        await runSchedulerCycle(db, 'Startup catch-up', { skipPriceUpdate: true });
        if (ENABLE_STARTUP_COMPLIANCE) {
          await runComplianceScan(db, 'Startup catch-up', {
            mode: 'incremental',
            step: 'startup',
            substep: 1,
            stepName: 'Startup compliance scan',
          });
        }
        logAppInfo('[Scheduler] Startup preflight completed');
      } catch (e) {
        console.error('[Scheduler] Startup preflight failed:', e.message);
        logAppError('[Scheduler] Startup preflight failed', { error: e.message });
      }
    }, 0);
  } else {
    logAppInfo('[Scheduler] Startup preflight skipped by configuration', {
      enableStartupPreflight: ENABLE_STARTUP_PREFLIGHT,
      enableStartupCompliance: ENABLE_STARTUP_COMPLIANCE,
    });
  }

  // Hourly intraday runs (9:35 AM–4:35 PM IST, ALL days).
  // Captures Indian session and US pre-market data (US pre-market runs 1:30 PM–7 PM IST).
  // MF/NPS reuse existing LIVE rows so provider calls are skipped when already fresh.
  const intradayTimes = [
    '35 9 * * 1-5',    // 9:35 AM
    '35 10 * * 1-5',   // 10:35 AM
    '35 11 * * 1-5',   // 11:35 AM
    '35 12 * * 1-5',   // 12:35 PM
    '35 13 * * 1-5',   // 1:35 PM
    '35 14 * * 1-5',   // 2:35 PM
    '35 15 * * 1-5',   // 3:35 PM
    '35 16 * * 1-5',   // 4:35 PM
  ];

  intradayTimes.forEach((cronTime, index) => {
    cron.schedule(cronTime, async () => {
      const hour = [9, 10, 11, 12, 13, 14, 15, 16][index];
      console.log(`[Scheduler] Running ${hour}:35 intraday price update (Indian stocks + SGB + MF/NPS + FS pre-market)...`);
      try {
        await runSchedulerCycle(db, `Intraday run ${hour}:35`, {
          assetTypes: ['INDIAN_STOCK', 'SGB', 'MUTUAL_FUND', 'NPS', 'FOREIGN_STOCK'],
          reuseLiveTodayAssetTypes: ['MUTUAL_FUND', 'NPS'],
          runTag: `intraday_${hour}_35`,
          complianceScanMode: ENABLE_INTRADAY_COMPLIANCE ? 'incremental' : null,
        });
      } catch (e) {
        console.error(`[Scheduler] ${hour}:35 update failed:`, e.message);
        logAppError(`[Scheduler] Intraday run ${hour}:35 failed`, { error: e.message });
      }
    }, {
      timezone: 'Asia/Kolkata',
    });
  });

  // US-market tracking runs (7:35 PM–11:35 PM IST, ALL days).
  // Covers US regular session hours (9:30 AM–4 PM EDT = 7 PM–1:30 AM IST).
  // Running on weekends keeps preflight/dirty-scope active even when US is closed.
  const usMarketTimes = [
    '35 19 * * *',  // 7:35 PM
    '35 20 * * *',  // 8:35 PM
    '35 21 * * *',  // 9:35 PM
    '35 23 * * *',  // 11:35 PM
  ];

  usMarketTimes.forEach((cronTime, index) => {
    cron.schedule(cronTime, async () => {
      const hour = [19, 20, 21, 23][index];
      console.log(`[Scheduler] Running ${hour}:35 US-market update (foreign + conditional MF/NPS)...`);
      try {
        await runSchedulerCycle(db, `US-market run ${hour}:35`, {
          assetTypes: ['FOREIGN_STOCK', 'MUTUAL_FUND', 'NPS'],
          reuseLiveTodayAssetTypes: ['MUTUAL_FUND', 'NPS'],
          runTag: `us_market_${hour}_35`,
        });
      } catch (e) {
        console.error(`[Scheduler] ${hour}:35 US-market update failed:`, e.message);
        logAppError(`[Scheduler] US-market run ${hour}:35 failed`, { error: e.message });
      }
    }, {
      timezone: 'Asia/Kolkata',
    });
  });

  // Midnight day-rollover sweep (00:01 AM IST, ALL days).
  // Fires just after IST date changes.  US regular session is still open at this time
  // (~2:31 PM EDT) so FOREIGN_STOCK gets an intraday refresh while other types get
  // their dirty-scope and preflight work done for the new IST date.
  cron.schedule('1 0 * * *', async () => {
    console.log('[Scheduler] Running 00:01 AM day-rollover sweep (all types)...');
    try {
      await runSchedulerCycle(db, 'Midnight day-rollover sweep', {
        reuseLiveTodayAssetTypes: ['MUTUAL_FUND', 'NPS'],
        runTag: 'midnight_rollover',
      });
    } catch (e) {
      console.error('[Scheduler] 00:01 AM midnight rollover failed:', e.message);
      logAppError('[Scheduler] Midnight day-rollover sweep failed', { error: e.message });
    }
  }, {
    timezone: 'Asia/Kolkata',
  });

  // Early-morning baseline run at 4:35 AM IST (all days) - all asset types.
  cron.schedule('35 4 * * *', async () => {
    console.log('[Scheduler] Running 4:35 AM baseline update (all asset types, all days)...');
    try {
      await runSchedulerCycle(db, 'Early morning seed run (all types)', {
        reuseLiveTodayAssetTypes: ['MUTUAL_FUND', 'NPS'],
        runTag: 'early_morning_seed',
      });
    } catch (e) {
      console.error('[Scheduler] 4:35 AM seed update failed:', e.message);
      logAppError('[Scheduler] Early morning seed run failed', { error: e.message });
    }
  }, {
    timezone: 'Asia/Kolkata',
  });

  // Saturday daytime baseline runs (10:25 AM and 2:25 PM IST) - all asset types.
  // Purpose: ensure same-day rollover/housekeeping still lands on Saturdays.
  const saturdayDaytimeRuns = [
    { cronTime: '25 10 * * 6', hourLabel: '10:25 AM', runTag: 'saturday_10_25' },
    { cronTime: '25 14 * * 6', hourLabel: '2:25 PM', runTag: 'saturday_14_25' },
  ];

  saturdayDaytimeRuns.forEach(({ cronTime, hourLabel, runTag }) => {
    cron.schedule(cronTime, async () => {
      console.log(`[Scheduler] Running ${hourLabel} Saturday baseline update (all asset types)...`);
      try {
        await runSchedulerCycle(db, `Saturday baseline run ${hourLabel} (all types)`, {
          reuseLiveTodayAssetTypes: ['MUTUAL_FUND', 'NPS'],
          runTag,
        });
      } catch (e) {
        console.error(`[Scheduler] ${hourLabel} Saturday baseline update failed:`, e.message);
        logAppError(`[Scheduler] Saturday baseline run ${hourLabel} failed`, { error: e.message });
      }
    }, {
      timezone: 'Asia/Kolkata',
    });
  });

  // Evening baseline run at 5:35 PM IST (all days) - all asset types.
  cron.schedule('35 17 * * *', async () => {
    console.log('[Scheduler] Running 5:35 PM evening baseline update (all asset types, all days)...');
    try {
      await runSchedulerCycle(db, 'Evening baseline run (all types)', {
        reuseLiveTodayAssetTypes: ['MUTUAL_FUND', 'NPS'],
        runTag: 'evening_baseline',
      });
    } catch (e) {
      console.error('[Scheduler] 5:35 PM evening baseline update failed:', e.message);
      logAppError('[Scheduler] Evening baseline run failed', { error: e.message });
    }
  }, {
    timezone: 'Asia/Kolkata',
  });

  // Final run at 10:35 PM IST (after MF NAVs settle) — all asset types, ALL days.
  // forceFreshnessAllScopes=true: unconditionally mark all active scopes dirty from the
  // 5-session rolling window so backfill heals any LOCF/missing rows every night.
  // complianceScanMode='full': run the full compliance + LOCF-quality scan as Step 6.
  cron.schedule('35 22 * * *', async () => {
    console.log('[Scheduler] Running 10:35 PM final price update (all asset types)...');
    try {
      await runSchedulerCycle(db, 'Final nightly run (all types)', {
        warmRecentCacheDays: NIGHTLY_MARKET_CACHE_WARM_DAYS,
        reuseLiveTodayAssetTypes: ['MUTUAL_FUND', 'NPS'],
        forceFreshnessAllScopes: true,
        complianceScanMode: 'full',
        runTag: 'final_nightly',
      });
    } catch (e) {
      console.error('[Scheduler] Final nightly update failed:', e.message);
      logAppError('[Scheduler] Final nightly run failed', { error: e.message });
    }
  }, {
    timezone: 'Asia/Kolkata',
  });

  console.log('[Scheduler] Daily price updates scheduled:');
  console.log('  - 4:35 AM IST (all asset types, all days)');
  console.log('  - 10:25 AM and 2:25 PM IST (all asset types, Saturdays only)');
  console.log('  - 5:35 PM IST (all asset types, all days)');
  console.log('  - 9:35 AM–4:35 PM IST (hourly, Indian stocks + SGB + MF/NPS retries, weekdays)');
  console.log('  - 7:35 PM, 8:35 PM, 9:35 PM, 11:35 PM IST (foreign stocks + conditional MF/NPS, all days)');
  console.log('  - 10:35 PM IST (all asset types, all days)');
  logAppInfo('[Scheduler] Scheduled jobs initialized', {
    timezone: 'Asia/Kolkata',
    earlyMorningAccrualRun: '04:35',
    saturdayDaytimeRuns: ['10:25', '14:25'],
    eveningBaselineRun: '17:35',
    intradayRuns: 8,
    usMarketRuns: ['19:35', '20:35', '21:35', '23:35'],
    nightlyRun: '22:35',
    nightlyMarketCacheWarmDays: NIGHTLY_MARKET_CACHE_WARM_DAYS,
    historicalRepairMode: 'step1-generalized-only',
    foreignReconcileEnabled: ENABLE_FOREIGN_RECONCILE,
    foreignReconcileMaxLookbackDays: FOREIGN_RECONCILE_MAX_LOOKBACK_DAYS,
    foreignReconcileSettlementCutoffMinutesIst: FOREIGN_RECONCILE_SETTLEMENT_CUTOFF_MINUTES_IST,
    intradayComplianceEnabled: ENABLE_INTRADAY_COMPLIANCE,
    startupPreflightEnabled: ENABLE_STARTUP_PREFLIGHT,
    startupComplianceEnabled: ENABLE_STARTUP_COMPLIANCE,
  });
}

module.exports = { startScheduler, runSchedulerCycle, setDashboardSnapshotWarmer, publishDashboardVersion };

