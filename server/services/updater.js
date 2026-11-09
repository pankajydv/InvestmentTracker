/**
 * Daily price update service.
 * Fetches latest prices for all active investments and stores daily snapshots.
 */

const {
  fetchMutualFundNAV,
  fetchStockPrice,
  fetchUSDToINR,
  fetchHistoricalUSDToINR,
  toNSETicker,
  resolveAmfiCodeByISIN,
  fetchSGBPrice,
  fetchSGBLivePrice,
  fetchNPSNAV,
  resolvePriceSourceFromProviderDate,
} = require('./priceService');
const { calculatePfInterestPreview, calculatePfValueAsOfDate, calculateSmallSavingsValueAsOfDate } = require('./pfInterestCalculator');
const { computeBondAccruedCoupon } = require('./bondAccrualService');
const { logAppInfo, logAppWarn, logAppError } = require('./appLogger');
const { getMarketHolidays, getWeekends } = require('./holidays/marketHolidayService');
const {
  INVESTED_AMOUNT_INFLOW_TYPES_SQL,
  REALIZED_CASHFLOW_TYPES,
  REALIZED_CASHFLOW_TYPES_REINVEST_ACCRUAL,
} = require('../constants/transactionTypes');
const { EXTERNAL_CASH_IN_TYPES, EXTERNAL_CASH_OUT_TYPES, toSqlInList } = require('./transactionEffectPolicy');
const {
  quantizeForStorage,
} = require('./numberPrecision');
const { upsertInvestmentPriceSeries, getInvestmentSeries } = require('./marketPriceCache');
const { markScopeDirty } = require('./dirtyBackfillService');
const { safeRebuildCanonicalProjections } = require('./canonicalProjectionEngine');
const { todayIso, normalizeProviderDate } = require('./dateUtils');
const { LOCF_STREAK_WARN_SESSIONS, FOREIGN_STOCK_LOCF_STREAK_WARN_SESSIONS } = require('./freshnessPolicy');
const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// Asset types covered by the generic LOCF-lag self-healing path.
// FOREIGN_STOCK is now included; its session boundaries are weekday-only (no holiday DB).
const LOCF_LAG_RECONCILE_ASSET_TYPES = new Set(['INDIAN_STOCK', 'MUTUAL_FUND', 'NPS', 'SGB', 'FOREIGN_STOCK']);
const ENABLE_ROW_WRITE_AUDIT = String(process.env.APP_ROW_WRITE_AUDIT_LOG || 'true').toLowerCase() === 'true';

const DAY_CHANGE_MAX_PREVIOUS_SESSIONS = 3;
const DAY_CHANGE_EPSILON_UNITS = 0.0001;

function addDaysIso(isoDate, days) {
  const d = new Date(`${isoDate}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + Number(days || 0));
  return d.toISOString().slice(0, 10);
}

function getMarketClosedSetForYear(year, db, cache) {
  if (!cache.has(year)) {
    const holidays = getMarketHolidays(year, db).map((h) => h.date);
    const weekends = getWeekends(year).map((w) => w.date);
    cache.set(year, new Set([...holidays, ...weekends]));
  }
  return cache.get(year);
}

function isMarketSessionDate(dateIso, db, cache) {
  const d = new Date(`${dateIso}T00:00:00.000Z`);
  const day = d.getUTCDay();
  if (day === 0 || day === 6) return false;
  const closed = getMarketClosedSetForYear(d.getUTCFullYear(), db, cache);
  return !closed.has(dateIso);
}

function isMarketLinkedAssetType(assetType) {
  return ['INDIAN_STOCK', 'FOREIGN_STOCK', 'MUTUAL_FUND', 'NPS', 'SGB'].includes(String(assetType || ''));
}

// FOREIGN_STOCK uses weekday-only market sessions (US holidays are not in our holiday DB).
function isIsoWeekday(dateIso) {
  if (!dateIso) return false;
  const day = new Date(`${dateIso}T00:00:00.000Z`).getUTCDay();
  return day !== 0 && day !== 6;
}

function isWithinPreviousMarketSessions(candidateIso, anchorIso, db, holidayCache, maxSessions = DAY_CHANGE_MAX_PREVIOUS_SESSIONS, assetType = null) {
  if (!candidateIso || !anchorIso || candidateIso >= anchorIso) return false;
  // FOREIGN_STOCK: weekday-only (US holidays not in our holiday DB).
  const isForeign = String(assetType || '').toUpperCase() === 'FOREIGN_STOCK';
  if (isForeign) {
    if (!isIsoWeekday(candidateIso)) return false;
  } else {
    if (!isMarketSessionDate(candidateIso, db, holidayCache)) return false;
  }

  let cursor = addDaysIso(anchorIso, -1);
  let seenSessions = 0;
  while (cursor >= candidateIso) {
    const isSession = isForeign
      ? isIsoWeekday(cursor)
      : isMarketSessionDate(cursor, db, holidayCache);
    if (isSession) {
      seenSessions += 1;
      if (seenSessions > maxSessions) return false;
    }
    if (cursor === candidateIso) {
      return seenSessions <= maxSessions;
    }
    cursor = addDaysIso(cursor, -1);
  }
  return false;
}

function getPriorMarketSessionLocfStreak(db, investmentId, portfolioId, asOfDate, holidayCache, assetType = null) {
  const fromDate = addDaysIso(asOfDate, -90);
  const isForeign = String(assetType || '').toUpperCase() === 'FOREIGN_STOCK';
  const rows = db.prepare(`
    SELECT date, price_source
    FROM investment_metrics_daily
    WHERE investment_id = ?
      AND portfolio_id = ?
      AND date >= ?
      AND date < ?
    ORDER BY date ASC
  `).all(investmentId, portfolioId, fromDate, asOfDate);

  const byDate = new Map(rows.map((r) => [r.date, String(r.price_source || '')]));
  let cursor = addDaysIso(asOfDate, -1);
  let streak = 0;
  while (cursor >= fromDate) {
    const isSession = isForeign
      ? isIsoWeekday(cursor)
      : isMarketSessionDate(cursor, db, holidayCache);
    if (isSession) {
      const source = byDate.get(cursor);
      if (source === 'LOCF' || source === 'PRE' || source === 'POST') {
        streak += 1;
      } else {
        break;
      }
    }
    cursor = addDaysIso(cursor, -1);
  }
  return streak;
}

// ─── Cancellation support ──────────────────────────────────────────────────
let _cancelled = false;

function cancelUpdate() {
  _cancelled = true;
}

function getProvidentValueAsOfDate(db, inv, date, portfolioId = null) {
  const portfolioFilter = portfolioId != null ? ' AND portfolio_id = ?' : '';
  const params = portfolioId != null ? [inv.id, date, portfolioId] : [inv.id, date];
  const txns = db.prepare(`
    SELECT date(transaction_date) AS transaction_date, transaction_type, amount
    FROM transactions
    WHERE investment_id = ? AND date(transaction_date) <= ?${portfolioFilter}
    ORDER BY transaction_date ASC, id ASC
  `).all(...params);

  if (!txns.length && !(Number(inv.opening_balance) > 0)) return 0;

  const fromDate = txns.length ? txns[0].transaction_date : date;
  const rateRows = db.prepare(
    'SELECT rate, effective_from, effective_to FROM interest_rates WHERE rate_type = ? ORDER BY effective_from ASC'
  ).all(inv.asset_type);

  if (inv.asset_type === 'PF') {
    return Number(calculatePfValueAsOfDate({
      openingBalance: Number(inv.opening_balance || 0),
      transactions: txns,
      rateRows,
      fromDate,
      asOfDate: date,
      ignoreExistingInterest: true,
      includeTransferTransactions: true,
    }) || 0);
  }

  return Number(calculateSmallSavingsValueAsOfDate({
    openingBalance: Number(inv.opening_balance || 0),
    transactions: txns,
    rateRows,
    fromDate,
    asOfDate: date,
    includeTransferTransactions: true,
    interestBaseMethod: inv.asset_type === 'SSY' ? 'month_end_balance' : 'min_balance_between_5th_and_month_end',
    annualRounding: true,
  }) || 0);
}

/**
 * Update prices for active investments, optionally filtered by asset type.
 * @param {import('better-sqlite3').Database} db
 * @param {Object} [options]
 * @param {string[]} [options.assetTypes] - If provided, only update these asset types (e.g. ['MUTUAL_FUND'])
 * @param {boolean} [options.sessionOnlyForMarketLinked] - Skip market-linked assets on non-market-session days
 * @param {string} [options.runTag] - Optional label for logs/diagnostics
 */
async function updateAllPrices(db, options = {}) {
  _cancelled = false;
  const today = todayIso();
  const typeFilter = options.assetTypes;
  const sessionOnlyForMarketLinked = options.sessionOnlyForMarketLinked === true;
  const reuseLiveTodayAssetTypes = new Set(Array.isArray(options.reuseLiveTodayAssetTypes) ? options.reuseLiveTodayAssetTypes : []);
  const runTag = String(options.runTag || '').trim() || null;
  const label = typeFilter ? typeFilter.join(', ') : 'ALL';
  const runStartedAt = Date.now();
  console.log(`[${new Date().toISOString()}] Starting price update (${label}) for ${today}...`);

  let investments = db.prepare('SELECT * FROM investments').all();
  if (typeFilter && typeFilter.length > 0) {
    investments = investments.filter(i => typeFilter.includes(i.asset_type));
  }
  // Skip inactive investments (delisted, etc.)
  investments = investments.filter(i => i.is_active !== 0);
  // Skip investments excluded from tracking (derived/synthetic)
  investments = investments.filter(i => i.exclude_from_tracking !== 1);

  // Skip fully-sold investments (net units <= 0). Only provident/small-savings
  // products are balance-based and should always be included.
  const BALANCE_BASED_TYPES = new Set(['PPF', 'SSY', 'PF']);
  const openInvestmentIds = new Set(
    db.prepare(`
      SELECT investment_id FROM transactions
      WHERE transaction_date <= ?
      GROUP BY investment_id
      HAVING SUM(CASE
        WHEN transaction_type IN ('BUY', 'DEPOSIT', 'BONUS', 'SPLIT', 'IPO', 'TRANSFER_IN', 'SWITCH_IN', 'RIGHTS', 'EMPLOYER_CONTRIBUTION', 'VOLUNTARY_CONTRIBUTION', 'VEST', 'ESPP_PURCHASE') THEN COALESCE(units, 0)
        WHEN transaction_type IN ('SELL', 'REDEMPTION', 'WITHDRAWAL', 'TRANSFER_OUT', 'SWITCH_OUT', 'CONSOLIDATION', 'CHARGES', 'AMC') THEN -COALESCE(units, 0)
        ELSE 0
      END) > 0.0001
    `).all(today).map(r => r.investment_id)
  );

  const exitedUnitBasedIds = investments
    .filter(i => !BALANCE_BASED_TYPES.has(i.asset_type) && !openInvestmentIds.has(i.id))
    .map(i => i.id);

  investments = investments.filter(i => BALANCE_BASED_TYPES.has(i.asset_type) || openInvestmentIds.has(i.id));

  const getOpenUnitsBeforeScopeDate = db.prepare(`
    SELECT COALESCE(
      SUM(CASE
        WHEN transaction_type IN ('BUY', 'DEPOSIT', 'BONUS', 'SPLIT', 'IPO', 'TRANSFER_IN', 'SWITCH_IN', 'RIGHTS', 'EMPLOYER_CONTRIBUTION', 'VOLUNTARY_CONTRIBUTION', 'VEST', 'ESPP_PURCHASE') THEN COALESCE(units, 0)
        WHEN transaction_type IN ('SELL', 'REDEMPTION', 'WITHDRAWAL', 'TRANSFER_OUT', 'SWITCH_OUT', 'CONSOLIDATION', 'CHARGES', 'AMC') THEN -COALESCE(units, 0)
        ELSE 0
      END), 0
    ) AS total
    FROM transactions
    WHERE investment_id = ?
      AND portfolio_id = ?
      AND date(transaction_date) < ?
  `);
  const wasScopeOpenBeforeDate = (investmentId, portfolioId, date) => (
    Number(getOpenUnitsBeforeScopeDate.get(investmentId, portfolioId, date)?.total || 0) > 0.0001
  );

  // Remove same-day rows for holdings that exited before today, while retaining
  // today's zero-unit liquidation row when the position closed today.
  if (exitedUnitBasedIds.length > 0) {
    const exitedNameById = new Map(
      db.prepare(`SELECT id, name FROM investments WHERE id IN (${exitedUnitBasedIds.map(() => '?').join(',')})`)
        .all(...exitedUnitBasedIds)
        .map((i) => [Number(i.id), i.name])
    );
    const deleteExitedSnapshot = db.prepare(`
      DELETE FROM investment_metrics_daily
      WHERE investment_id = ? AND portfolio_id = ? AND date = ?
    `);
    const CHUNK = 400;
    for (let i = 0; i < exitedUnitBasedIds.length; i += CHUNK) {
      const chunk = exitedUnitBasedIds.slice(i, i + CHUNK);
      const placeholders = chunk.map(() => '?').join(',');
      const cleanupCandidates = db.prepare(`
        SELECT investment_id, portfolio_id
        FROM investment_metrics_daily
        WHERE date = ?
          AND investment_id IN (${placeholders})
      `).all(today, ...chunk);
      const toDeleteRows = cleanupCandidates.filter((row) => (
        !wasScopeOpenBeforeDate(row.investment_id, row.portfolio_id, today)
      ));

      for (const row of toDeleteRows) {
        deleteExitedSnapshot.run(row.investment_id, row.portfolio_id, today);
      }

      if (ENABLE_ROW_WRITE_AUDIT && toDeleteRows.length > 0) {
        for (const row of toDeleteRows) {
          logAppInfo('[Audit] dv.delete', {
            investmentId: Number(row.investment_id),
            investmentName: exitedNameById.get(Number(row.investment_id)) || null,
            portfolioId: row.portfolio_id == null ? null : Number(row.portfolio_id),
            date: today,
            reasonCode: 'exited-holding-cleanup',
            runTag,
            phase: 'updater',
          });
        }
      }
    }
  }

  logAppInfo('[UpdatePrices] Step 1/3 prepared investment universe', {
    date: today,
    assetFilter: typeFilter || null,
    totalInvestmentsToProcess: investments.length,
  });

  // Auto-resolve missing AMFI codes for mutual funds using ISIN (single download)
  const mfsWithoutAmfi = investments.filter(i => i.asset_type === 'MUTUAL_FUND' && !i.amfi_code && i.isin_code);
  if (mfsWithoutAmfi.length > 0) {
    console.log(`  Resolving AMFI codes for ${mfsWithoutAmfi.length} mutual fund(s)...`);
    logAppInfo('[UpdatePrices] Resolving AMFI codes for missing mappings', {
      count: mfsWithoutAmfi.length,
    });
    try {
      const isinList = mfsWithoutAmfi.map(mf => mf.isin_code);
      const amfiMap = await resolveAmfiCodeByISIN(isinList);
      const updateAmfi = db.prepare('UPDATE investments SET amfi_code = ? WHERE id = ?');
      for (const mf of mfsWithoutAmfi) {
        const result = amfiMap.get(mf.isin_code);
        if (result) {
          updateAmfi.run(result.schemeCode, mf.id);
          mf.amfi_code = result.schemeCode;
          console.log(`    ✓ ${mf.name} → AMFI ${result.schemeCode}`);
        } else {
          console.warn(`    ✗ ${mf.name}: No AMFI match for ISIN ${mf.isin_code}`);
        }
      }
    } catch (e) {
      console.warn(`  AMFI bulk lookup failed: ${e.message}`);
      logAppError('[UpdatePrices] AMFI bulk lookup failed', { error: e.message });
    }
  }

  const hasForeignInScope = investments.some((inv) => inv.asset_type === 'FOREIGN_STOCK');

  // Fetch USD/INR rate for foreign stocks and persist per-day FX cache when needed.
  let usdToInr = parseFloat(db.prepare("SELECT value FROM config WHERE key = 'usd_to_inr'").get()?.value || '83.5');
  if (hasForeignInScope) {
    try {
      usdToInr = await fetchHistoricalUSDToINR(today);
      db.prepare("UPDATE config SET value = ?, updated_at = datetime('now') WHERE key = 'usd_to_inr'").run(String(usdToInr));
      logAppInfo('[UpdatePrices] USD/INR rate refreshed', { usdToInr, source: 'historical_fx_cache' });
    } catch (e) {
      console.warn('Could not update USD/INR historical rate, trying live rate. Using cached value if needed:', usdToInr);
      logAppError('[UpdatePrices] USD/INR historical refresh failed', { error: e.message, usdToInr });
      try {
        usdToInr = await fetchUSDToINR();
        db.prepare("UPDATE config SET value = ?, updated_at = datetime('now') WHERE key = 'usd_to_inr'").run(String(usdToInr));
      } catch (e2) {
        logAppError('[UpdatePrices] USD/INR live refresh failed, using cached value', {
          error: e2.message,
          usdToInr,
        });
      }
    }
  }

  const upsertDaily = db.prepare(`
    INSERT INTO investment_metrics_daily (investment_id, portfolio_id, date, price_per_unit, total_units, current_value, invested_amount, realized_proceeds, profit_loss, price_source, day_change, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(investment_id, portfolio_id, date) DO UPDATE SET
      price_per_unit = excluded.price_per_unit,
      total_units = excluded.total_units,
      current_value = excluded.current_value,
      invested_amount = excluded.invested_amount,
      realized_proceeds = excluded.realized_proceeds,
      profit_loss = excluded.profit_loss,
      price_source = excluded.price_source,
      day_change = excluded.day_change,
      updated_at = datetime('now')
  `);

  const getInvestedAmountPortfolio = db.prepare(`
    SELECT COALESCE(SUM(amount + COALESCE(fees, 0)), 0) as total
    FROM transactions WHERE investment_id = ? AND portfolio_id = ? AND transaction_date <= ? AND transaction_type IN (${INVESTED_AMOUNT_INFLOW_TYPES_SQL})
  `);

  function getRealizedCashflowPortfolio(investment, portfolioId, asOfDate) {
    let types = REALIZED_CASHFLOW_TYPES;
    if (investment.asset_type === 'PF' || investment.asset_type === 'PPF' || investment.asset_type === 'SSY') {
      // Provident interest/reconcile are internal accrual adjustments, not external cashflow.
      types = REALIZED_CASHFLOW_TYPES_REINVEST_ACCRUAL;
    }

    const placeholders = types.map(() => '?').join(',');
    const row = db.prepare(`
      SELECT COALESCE(SUM(amount - COALESCE(fees, 0)), 0) as total
      FROM transactions
      WHERE investment_id = ? AND portfolio_id = ? AND transaction_date <= ?
        AND transaction_type IN (${placeholders})
    `).get(investment.id, portfolioId, asOfDate, ...types);
    return Number(row?.total || 0);
  }

  const getTotalUnitsPortfolio = db.prepare(`
    SELECT COALESCE(
      SUM(CASE
        WHEN transaction_type IN ('BUY', 'DEPOSIT', 'BONUS', 'SPLIT', 'IPO', 'TRANSFER_IN', 'SWITCH_IN', 'RIGHTS', 'EMPLOYER_CONTRIBUTION', 'VOLUNTARY_CONTRIBUTION', 'VEST', 'ESPP_PURCHASE') THEN COALESCE(units, 0)
        WHEN transaction_type IN ('SELL', 'REDEMPTION', 'WITHDRAWAL', 'TRANSFER_OUT', 'SWITCH_OUT', 'CONSOLIDATION', 'CHARGES', 'AMC') THEN -COALESCE(units, 0)
        ELSE 0
      END), 0
    ) as total
    FROM transactions WHERE investment_id = ? AND portfolio_id = ? AND transaction_date <= ?
  `);

  const getPrevRowsPortfolio = db.prepare(`
    SELECT date, price_per_unit, current_value, total_units, price_source
    FROM investment_metrics_daily
    WHERE investment_id = ? AND portfolio_id = ? AND date < ?
    ORDER BY date DESC
    LIMIT 120
  `);

  const getNetFlowSinceBaselinePortfolio = db.prepare(`
    SELECT COALESCE(SUM(CASE
      WHEN transaction_type IN (${toSqlInList(EXTERNAL_CASH_IN_TYPES)}) THEN COALESCE(amount, 0)
      WHEN transaction_type IN (${toSqlInList(EXTERNAL_CASH_OUT_TYPES)}) THEN -COALESCE(amount, 0)
      WHEN transaction_type = 'TDS' THEN -ABS(COALESCE(amount, 0))
      ELSE 0
    END), 0) AS net_flow
    FROM transactions
    WHERE investment_id = ? AND portfolio_id = ?
      AND date(transaction_date) > ? AND date(transaction_date) <= ?
  `);

  const getDistinctPortfolios = db.prepare(`
    SELECT DISTINCT portfolio_id FROM transactions WHERE investment_id = ? AND portfolio_id IS NOT NULL AND transaction_date <= ?
  `);

  const getBondTransactionsPortfolio = db.prepare(`
    SELECT
      date(transaction_date) AS tx_date,
      UPPER(transaction_type) AS transaction_type,
      COALESCE(units, 0) AS units,
      COALESCE(amount, 0) AS amount
    FROM transactions
    WHERE investment_id = ?
      AND portfolio_id = ?
      AND date(transaction_date) <= ?
    ORDER BY date(transaction_date) ASC, id ASC
  `);

  const getBondIncomeSinceBaseline = db.prepare(`
    SELECT COALESCE(SUM(COALESCE(amount, 0)), 0) AS income
    FROM transactions
    WHERE investment_id = ? AND portfolio_id = ?
      AND date(transaction_date) > ? AND date(transaction_date) <= ?
      AND transaction_type = 'INTEREST'
  `);

  const getOpenUnitsPortfolio = db.prepare(`
    SELECT COALESCE(
      SUM(CASE
        WHEN transaction_type IN ('BUY', 'DEPOSIT', 'BONUS', 'SPLIT', 'IPO', 'TRANSFER_IN', 'SWITCH_IN', 'RIGHTS', 'EMPLOYER_CONTRIBUTION', 'VOLUNTARY_CONTRIBUTION', 'VEST', 'ESPP_PURCHASE') THEN COALESCE(units, 0)
        WHEN transaction_type IN ('SELL', 'REDEMPTION', 'WITHDRAWAL', 'TRANSFER_OUT', 'SWITCH_OUT', 'CONSOLIDATION', 'CHARGES', 'AMC') THEN -COALESCE(units, 0)
        ELSE 0
      END), 0
    ) as total
    FROM transactions WHERE investment_id = ? AND portfolio_id = ? AND transaction_date <= ?
  `);

  const deleteTodaySnapshotForScope = db.prepare(`
    DELETE FROM investment_metrics_daily
    WHERE investment_id = ? AND portfolio_id = ? AND date = ?
  `);
  const getExistingDailyRowByScopeDate = db.prepare(`
    SELECT price_per_unit, total_units, current_value, invested_amount, realized_proceeds, profit_loss, price_source, day_change
    FROM investment_metrics_daily
    WHERE investment_id = ? AND portfolio_id = ? AND date = ?
    LIMIT 1
  `);
  const getPortfolioIdsForInvestment = db.prepare(`
    SELECT DISTINCT portfolio_id
    FROM transactions
    WHERE investment_id = ?
      AND portfolio_id IS NOT NULL
    ORDER BY portfolio_id ASC
  `);

  let successCount = 0;
  let errorCount = 0;
  let skippedCount = 0;
  const totalCount = investments.length;
  let heartbeatAt = Date.now();
  const marketHolidayCache = new Map();
  const warnedUnexpectedLocf = new Set();
  const isMarketSessionToday = isMarketSessionDate(today, db, marketHolidayCache);
  const touchedDates = new Set([today]);
  const fxRateByDate = new Map([[today, usdToInr]]);

  logAppInfo('[UpdatePrices] Run context', {
    date: today,
    runTag,
    sessionOnlyForMarketLinked,
    isMarketSessionToday,
    assetFilter: typeFilter || null,
    reuseLiveTodayAssetTypes: Array.from(reuseLiveTodayAssetTypes),
  });

  const getLivePriceForDate = db.prepare(`
    SELECT price_per_unit
    FROM investment_metrics_daily
    WHERE investment_id = ?
      AND date = ?
      AND price_source = 'LIVE'
    ORDER BY updated_at DESC
    LIMIT 1
  `);

  const getMostRecentPostRowBeforeDate = db.prepare(`
    SELECT date
    FROM investment_metrics_daily
    WHERE investment_id = ?
      AND date < ?
      AND price_source = 'POST'
    ORDER BY date DESC
    LIMIT 1
  `);

  const getMostRecentLiveRowOnOrBeforeDate = db.prepare(`
    SELECT date, price_per_unit
    FROM investment_metrics_daily
    WHERE investment_id = ?
      AND date <= ?
      AND price_source = 'LIVE'
      AND price_per_unit > 0
    ORDER BY date DESC
    LIMIT 1
  `);

  const getMostRecentPriceOnOrBeforeDate = db.prepare(`
    SELECT date, price_per_unit
    FROM investment_metrics_daily
    WHERE investment_id = ?
      AND date <= ?
      AND price_per_unit > 0
    ORDER BY date DESC
    LIMIT 1
  `);

  async function getFxRateForDate(date) {
    if (fxRateByDate.has(date)) return fxRateByDate.get(date);
    try {
      const fx = await fetchHistoricalUSDToINR(date);
      fxRateByDate.set(date, fx);
      return fx;
    } catch (e) {
      logAppWarn('[UpdatePrices] FX lookup fallback used for foreign snapshot backfill', {
        date,
        error: e?.message || String(e),
        fallbackDate: today,
        fallbackFx: usdToInr,
      });
      fxRateByDate.set(date, usdToInr);
      return usdToInr;
    }
  }

  function emitDailyWriteAudit({ action, inv, portfolioId, asOfDate, priceSource, sourceOrigin, providerDate, pricePerUnit, currentValue, previousSource }) {
    if (!ENABLE_ROW_WRITE_AUDIT) return;
    logAppInfo('[Audit] dv.write', {
      action,
      investmentId: inv.id,
      investmentName: inv.name,
      portfolioId,
      date: asOfDate,
      source: priceSource,
      sourceOrigin,
      providerDate: providerDate || null,
      pricePerUnit: quantizeForStorage(pricePerUnit),
      currentValue: quantizeForStorage(currentValue),
      previousSource: previousSource || null,
      runTag,
      phase: 'updater',
    });
  }

  function emitDailyDeleteAudit({ inv, portfolioId, asOfDate, reasonCode }) {
    if (!ENABLE_ROW_WRITE_AUDIT) return;
    logAppInfo('[Audit] dv.delete', {
      investmentId: inv.id,
      investmentName: inv.name,
      portfolioId,
      date: asOfDate,
      reasonCode,
      runTag,
      phase: 'updater',
    });
  }

  function hasRealCachePointChange(existingPoint, incomingClose, incomingSource) {
    if (!existingPoint) return true;

    const existingClose = Number(existingPoint.close);
    const nextClose = Number(incomingClose);
    const closeChanged = !Number.isFinite(existingClose)
      || !Number.isFinite(nextClose)
      || Math.abs(existingClose - nextClose) > 0.000001;

    const normalizeSource = (value) => {
      const text = String(value || '').trim().toUpperCase();
      return text || null;
    };
    const sourceChanged = normalizeSource(existingPoint.source) !== normalizeSource(incomingSource);

    return closeChanged || sourceChanged;
  }

  function enqueueLaggedProviderDateRecompute(inv, providerDate, reasonCode) {
    const normalizedProviderDate = normalizeProviderDate(providerDate);
    if (!normalizedProviderDate || normalizedProviderDate >= today) return 0;

    const portfolioRows = getPortfolioIdsForInvestment.all(inv.id);
    let marked = 0;

    if (!portfolioRows.length) {
      const dirtyDate = markScopeDirty(db, {
        investmentId: inv.id,
        portfolioId: null,
        dirtyFromDate: normalizedProviderDate,
        reason: `lagged-provider-cache-change:${reasonCode}`,
        sourceEventId: `update-prices-lagged-cache:${today}:${inv.id}:${normalizedProviderDate}:${reasonCode}`,
      });
      if (dirtyDate) marked += 1;
      return marked;
    }

    for (const row of portfolioRows) {
      const dirtyDate = markScopeDirty(db, {
        investmentId: inv.id,
        portfolioId: row.portfolio_id,
        dirtyFromDate: normalizedProviderDate,
        reason: `lagged-provider-cache-change:${reasonCode}`,
        sourceEventId: `update-prices-lagged-cache:${today}:${inv.id}:${row.portfolio_id}:${normalizedProviderDate}:${reasonCode}`,
      });
      if (dirtyDate) marked += 1;
    }

    return marked;
  }

  function maybeUpsertProviderCachePoint(inv, {
    instrumentType,
    symbol,
    providerDate,
    close,
    source,
    reasonCode,
  }) {
    const normalizedProviderDate = normalizeProviderDate(providerDate);
    const normalizedSymbol = String(symbol || '').trim();
    const normalizedInstrumentType = String(instrumentType || '').trim().toUpperCase();
    const closeValue = Number(close);
    if (!normalizedProviderDate || !normalizedSymbol || !normalizedInstrumentType || !Number.isFinite(closeValue) || closeValue <= 0) {
      return { wrote: false, changed: false, lagged: false, enqueuedScopes: 0 };
    }

    const laggedProviderDate = normalizedProviderDate < today;
    const existingPoint = (getInvestmentSeries(inv.id, normalizedProviderDate, normalizedProviderDate) || []).find((row) => {
      return String(row?.date || '') === normalizedProviderDate
        && String(row?.instrument_type || '').toUpperCase() === normalizedInstrumentType
        && String(row?.symbol || '').trim() === normalizedSymbol;
    }) || null;
    const changed = hasRealCachePointChange(existingPoint, closeValue, source);

    if (laggedProviderDate && !changed) {
      logAppInfo('[UpdatePrices] Skipped unchanged lagged provider cache point', {
        investmentId: inv.id,
        investmentName: inv.name,
        assetType: inv.asset_type,
        instrumentType: normalizedInstrumentType,
        symbol: normalizedSymbol,
        providerDate: normalizedProviderDate,
        close: closeValue,
        source: source || null,
        reasonCode,
        runTag,
      });
      return { wrote: false, changed: false, lagged: true, enqueuedScopes: 0 };
    }

    upsertInvestmentPriceSeries(inv.id, normalizedInstrumentType, normalizedSymbol, [{
      date: normalizedProviderDate,
      close: closeValue,
      source,
    }], null);

    if (!laggedProviderDate || !changed) {
      return { wrote: true, changed, lagged: laggedProviderDate, enqueuedScopes: 0 };
    }

    const enqueuedScopes = enqueueLaggedProviderDateRecompute(inv, normalizedProviderDate, reasonCode);
    if (enqueuedScopes > 0) {
      logAppInfo('[UpdatePrices] Enqueued lagged provider-date dirty scopes after cache change', {
        investmentId: inv.id,
        investmentName: inv.name,
        assetType: inv.asset_type,
        providerDate: normalizedProviderDate,
        reasonCode,
        enqueuedScopes,
        runTag,
      });
    }

    return { wrote: true, changed: true, lagged: true, enqueuedScopes };
  }

  function writeInvestmentSnapshotForDate(inv, asOfDate, resolvedPricePerUnit, resolvedPriceSource, fxRateForDate = usdToInr, sourceProviderDate = null, sourceOrigin = 'local_compute') {
    const portfolioIds = getDistinctPortfolios.all(inv.id, asOfDate).map((r) => r.portfolio_id);
    let wroteRows = 0;

    for (const pid of portfolioIds) {
      let totalUnits;
      let investedAmount;
      let realizedCashflow;
      let currentValue;

      if (inv.asset_type === 'PPF' || inv.asset_type === 'SSY' || inv.asset_type === 'PF') {
        currentValue = getProvidentValueAsOfDate(db, inv, asOfDate, pid);
        totalUnits = 1;
        investedAmount = getInvestedAmountPortfolio.get(inv.id, pid, asOfDate).total;
        realizedCashflow = getRealizedCashflowPortfolio(inv, pid, asOfDate);
      } else {
        const scopeOpenUnits = Number(getOpenUnitsPortfolio.get(inv.id, pid, asOfDate)?.total || 0);
        const isExitDate = scopeOpenUnits <= 0.0001 && wasScopeOpenBeforeDate(inv.id, pid, asOfDate);
        if (scopeOpenUnits <= 0.0001 && !isExitDate) {
          const existing = getExistingDailyRowByScopeDate.get(inv.id, pid, asOfDate);
          deleteTodaySnapshotForScope.run(inv.id, pid, asOfDate);
          if (existing) {
            emitDailyDeleteAudit({
              inv,
              portfolioId: pid,
              asOfDate,
              reasonCode: 'zero-open-units',
            });
          }
          continue;
        }

        totalUnits = getTotalUnitsPortfolio.get(inv.id, pid, asOfDate).total;
        investedAmount = getInvestedAmountPortfolio.get(inv.id, pid, asOfDate).total;
        realizedCashflow = getRealizedCashflowPortfolio(inv, pid, asOfDate);
        if (inv.asset_type === 'FOREIGN_STOCK') {
          currentValue = totalUnits * resolvedPricePerUnit * fxRateForDate;
        } else if (inv.asset_type === 'BOND') {
          const bondTransactions = getBondTransactionsPortfolio.all(inv.id, pid, asOfDate);
          const accrual = computeBondAccruedCoupon({
            investment: inv,
            transactions: bondTransactions,
            asOfDate,
            dayCount: 365,
          });

          currentValue = totalUnits * resolvedPricePerUnit + Number(accrual?.accruedCoupon || 0);

          if (accrual?.meta?.missingExpectedCouponPayment) {
            logAppWarn('[UpdatePrices][BondAccrual] Expected coupon transaction missing on scheduled date', {
              investmentId: inv.id,
              investmentName: inv.name,
              portfolioId: pid,
              date: asOfDate,
              couponFrequency: accrual?.meta?.couponFrequency || null,
              expectedCouponDate: accrual?.meta?.expectedCouponDate || null,
              lastCouponDate: accrual?.meta?.lastCouponDate || null,
            });
          }
        } else {
          currentValue = totalUnits * resolvedPricePerUnit;
        }
      }

      const reinvestedType = inv.asset_type === 'PPF' || inv.asset_type === 'SSY' || inv.asset_type === 'PF';
      const realizedGain = inv.asset_type === 'PF'
        ? realizedCashflow
        : (reinvestedType ? 0 : realizedCashflow);
      const profitLoss = reinvestedType
        ? (currentValue - investedAmount)
        : (currentValue + realizedGain - investedAmount);
      const prevRows = getPrevRowsPortfolio.all(inv.id, pid, asOfDate);
      const previousRow = prevRows.find((row) => {
        const rowUnits = Number(row?.total_units || 0);
        if (Math.abs(rowUnits) <= DAY_CHANGE_EPSILON_UNITS) return false;

        if (!isMarketLinkedAssetType(inv.asset_type)) {
          return true;
        }

        // Exclude carry-forward and preliminary FS session-phase rows from day-change baseline.
        // PRE/POST will be upgraded to LIVE by a later regular-session run.
        const src = String(row?.price_source || '');
        if (src === 'LOCF' || src === 'PRE' || src === 'POST') return false;
        return isWithinPreviousMarketSessions(row.date, asOfDate, db, marketHolidayCache, DAY_CHANGE_MAX_PREVIOUS_SESSIONS, inv.asset_type);
      });

      const prevValue = Number(previousRow?.current_value || 0);
      const netFlowSinceBaseline = previousRow
        ? Number(getNetFlowSinceBaselinePortfolio.get(inv.id, pid, previousRow.date, asOfDate)?.net_flow || 0)
        : 0;
      const bondIncomeSinceBaseline = previousRow && inv.asset_type === 'BOND'
        ? Number(getBondIncomeSinceBaseline.get(inv.id, pid, previousRow.date, asOfDate)?.income || 0)
        : 0;
      const dayChange = previousRow
        ? (currentValue - prevValue - netFlowSinceBaseline + bondIncomeSinceBaseline)
        : 0;

      const existingRow = getExistingDailyRowByScopeDate.get(inv.id, pid, asOfDate);
      let effectivePriceSource = resolvedPriceSource;
      
      // ─── Session Source Persistence ───────────────────────────────────
      // Prevent downgrading explicit session sources (PRE/POST/LIVE) to LOCF.
      // Session sources represent data from a known market session and are
      // more authoritative than LOCF. Downgrading when market phase transitions
      // is a degradation (e.g., POST → LOCF when regular session begins).
      const existingSource = String(existingRow?.price_source || '').toUpperCase();
      const isSessionSource = ['PRE', 'POST', 'LIVE'].includes(existingSource);
      const attemptedDowngrade = isSessionSource && String(resolvedPriceSource || '').toUpperCase() === 'LOCF';
      const attemptedLiveToPre = existingSource === 'LIVE' && String(resolvedPriceSource || '').toUpperCase() === 'PRE';
      
      if (attemptedDowngrade || attemptedLiveToPre) {
        effectivePriceSource = existingRow.price_source;
        logAppWarn('[UpdatePrices][SourceGuard] Prevented session source downgrade', {
          investmentId: inv.id,
          investmentName: inv.name,
          portfolioId: pid,
          date: asOfDate,
          previousSource: existingRow?.price_source || null,
          attemptedSource: resolvedPriceSource,
          persistedSource: effectivePriceSource,
          sourceOrigin,
          providerDate: sourceProviderDate || null,
          existingPricePerUnit: Number(existingRow?.price_per_unit || 0),
          attemptedPricePerUnit: quantizeForStorage(resolvedPricePerUnit),
          runTag,
          phase: 'updater',
        });
      }

      upsertDaily.run(
        inv.id, pid, asOfDate,
        quantizeForStorage(resolvedPricePerUnit),
        quantizeForStorage(totalUnits),
        quantizeForStorage(currentValue),
        quantizeForStorage(investedAmount),
        quantizeForStorage(realizedGain),
        quantizeForStorage(profitLoss),
        effectivePriceSource,
        quantizeForStorage(dayChange)
      );

      if (ENABLE_ROW_WRITE_AUDIT) {
        emitDailyWriteAudit({
          action: existingRow ? 'update' : 'insert',
          inv,
          portfolioId: pid,
          asOfDate,
          priceSource: effectivePriceSource,
          sourceOrigin,
          providerDate: sourceProviderDate,
          pricePerUnit: resolvedPricePerUnit,
          currentValue,
          previousSource: existingRow?.price_source || null,
        });
      }

      const assetType = String(inv.asset_type || '');
      const isForeignStock = assetType === 'FOREIGN_STOCK';
      // FOREIGN_STOCK session check: weekday-only (no India holiday DB).
      const isTodaySession = isForeignStock
        ? isIsoWeekday(today)
        : isMarketSessionDate(today, db, marketHolidayCache);
      // LOCF streak threshold differs: FS allows up to 5 (after-hours attribution means 1
      // structural LOCF per day boundary is expected).
      const locfWarnThreshold = isForeignStock
        ? FOREIGN_STOCK_LOCF_STREAK_WARN_SESSIONS
        : LOCF_STREAK_WARN_SESSIONS;
      if (
        asOfDate === today
        && effectivePriceSource === 'LOCF'
        && LOCF_LAG_RECONCILE_ASSET_TYPES.has(assetType)
        && isTodaySession
      ) {
        const priorStreak = getPriorMarketSessionLocfStreak(db, inv.id, pid, today, marketHolidayCache, assetType);
        const currentStreak = priorStreak + 1;
        const warnKey = `${inv.id}:${pid}:${today}`;
        if (currentStreak >= locfWarnThreshold && !warnedUnexpectedLocf.has(warnKey)) {
          warnedUnexpectedLocf.add(warnKey);
          logAppWarn('[UpdatePrices][LOCF] Unexpected LOCF streak reached threshold', {
            investmentId: inv.id,
            investmentName: inv.name,
            portfolioId: pid,
            assetType,
            date: today,
            streak: currentStreak,
          });
        }

        if (LOCF_LAG_RECONCILE_ASSET_TYPES.has(assetType)) {
          const normalizedProviderDate = normalizeProviderDate(sourceProviderDate);
          const reconcileFromDate = normalizedProviderDate && normalizedProviderDate < today
            ? normalizedProviderDate
            : today;
          markScopeDirty(db, {
            investmentId: inv.id,
            portfolioId: pid,
            dirtyFromDate: reconcileFromDate,
            reason: 'locf-lag-signal',
            sourceEventId: `update-prices-locf:${today}:${reconcileFromDate}`,
          });
        }
      }

      wroteRows += 1;
    }

    return wroteRows;
  }

  async function reclassifyPreviousPostRowAsLocf(inv, newPostDate) {
    const prevPost = getMostRecentPostRowBeforeDate.get(inv.id, newPostDate);
    if (!prevPost?.date) return;

    const previousPostDate = String(prevPost.date);
    const liveBaseline = getMostRecentLiveRowOnOrBeforeDate.get(inv.id, previousPostDate);
    const fallbackBaseline = getMostRecentPriceOnOrBeforeDate.get(inv.id, previousPostDate);
    const baselinePrice = Number(liveBaseline?.price_per_unit || fallbackBaseline?.price_per_unit || 0);

    if (!(baselinePrice > 0)) {
      logAppWarn('[UpdatePrices][FOREIGN_STOCK] Rolling POST reclassification skipped (missing baseline price)', {
        investmentId: inv.id,
        investmentName: inv.name,
        previousPostDate,
        newPostDate,
      });
      return;
    }

    const previousDateFx = await getFxRateForDate(previousPostDate);
    const baselineProviderDate = liveBaseline?.date || fallbackBaseline?.date || previousPostDate;
    const rows = writeInvestmentSnapshotForDate(
      inv,
      previousPostDate,
      baselinePrice,
      'LOCF',
      previousDateFx,
      baselineProviderDate
    );

    if (rows > 0) {
      touchedDates.add(previousPostDate);
      logAppInfo('[UpdatePrices][FOREIGN_STOCK] Rolled previous POST row to LOCF', {
        investmentId: inv.id,
        investmentName: inv.name,
        previousPostDate,
        newPostDate,
        baselinePrice,
        baselineProviderDate,
      });
    }
  }


  for (const inv of investments) {
    if (_cancelled) {
      console.log('  ⏹ Update cancelled by user.');
      logAppInfo('[UpdatePrices] Cancellation requested; stopping iteration', {
        processed: successCount + errorCount + skippedCount,
        total: totalCount,
      });
      break;
    }

    try {
      if (sessionOnlyForMarketLinked && !isMarketSessionToday && isMarketLinkedAssetType(inv.asset_type)) {
        skippedCount += 1;
        logAppInfo('[UpdatePrices] Skipped market-linked asset on non-session day', {
          investmentId: inv.id,
          investmentName: inv.name,
          assetType: inv.asset_type,
          date: today,
          runTag,
        });
        continue;
      }

      let pricePerUnit = 0;
      let priceSource = 'COMPUTED';
      let providerDateForSource = null;
      let sourceOrigin = 'local_compute';
      let apiChange = null;
      let apiChangePct = null;

      switch (inv.asset_type) {
        case 'MUTUAL_FUND': {
          const reusedLivePrice = reuseLiveTodayAssetTypes.has(inv.asset_type)
            ? Number(getLivePriceForDate.get(inv.id, today)?.price_per_unit || 0)
            : 0;
          if (reusedLivePrice > 0) {
            pricePerUnit = reusedLivePrice;
            priceSource = 'LIVE';
            sourceOrigin = 'reused_live_today';
            logAppInfo('[UpdatePrices] Reused existing LIVE price; skipped provider call', {
              investmentId: inv.id,
              investmentName: inv.name,
              assetType: inv.asset_type,
              date: today,
              runTag,
            });
          } else if (inv.amfi_code) {
            const navData = await fetchMutualFundNAV(inv.amfi_code);
            const sourceDecision = resolvePriceSourceFromProviderDate({
              providerDate: navData.date,
              runDate: today,
              assetType: inv.asset_type,
              investmentId: inv.id,
              investmentName: inv.name,
            });
            console.log(`  ${inv.name} (id=${inv.id}): MF NAV fetch returned nav=${navData.nav}, providerDate=${sourceDecision.providerDate}, priceSource=${sourceDecision.priceSource}`);
            pricePerUnit = navData.nav;
            providerDateForSource = sourceDecision.providerDate;
            apiChange = navData.change;
            apiChangePct = navData.changePercent;
            priceSource = sourceDecision.priceSource;
            sourceOrigin = 'provider';
            if (sourceDecision.providerDate && Number.isFinite(Number(navData.nav)) && Number(navData.nav) > 0) {
              maybeUpsertProviderCachePoint(inv, {
                instrumentType: 'MUTUAL_FUND',
                symbol: String(inv.amfi_code || '').trim(),
                providerDate: sourceDecision.providerDate,
                close: Number(navData.nav),
                source: 'AMFI',
                reasonCode: 'mf_nav',
              });
            }
          } else {
            console.warn(`  ${inv.name}: No AMFI code, computing from transactions only`);
          }
          break;
        }
        case 'INDIAN_STOCK': {
          if (!inv.ticker_symbol) {
            console.warn(`  Skipping ${inv.name}: No ticker symbol`);
            continue;
          }
          await delay(500);
          const stockTicker = inv.ticker_symbol.includes('.') ? inv.ticker_symbol : toNSETicker(inv.ticker_symbol);
          const stockData = await fetchStockPrice(stockTicker);
          const sourceDecision = resolvePriceSourceFromProviderDate({
            providerDate: stockData.date,
            runDate: today,
            assetType: inv.asset_type,
            investmentId: inv.id,
            investmentName: inv.name,
          });
          const staleProviderDate = sourceDecision.providerDate && sourceDecision.providerDate < today;
          if (staleProviderDate) {
            const officialClose = Number(stockData.officialClose);
            if (Number.isFinite(officialClose) && officialClose > 0) {
              pricePerUnit = officialClose;
            } else {
              const carriedForward = db.prepare(`
                SELECT price_per_unit
                FROM investment_metrics_daily
                WHERE investment_id = ?
                  AND date <= ?
                ORDER BY date DESC
                LIMIT 1
              `).get(inv.id, sourceDecision.providerDate);
              if (Number(carriedForward?.price_per_unit) > 0) {
                pricePerUnit = Number(carriedForward.price_per_unit);
                sourceOrigin = 'prior_daily_value';
              } else {
                pricePerUnit = stockData.price;
                sourceOrigin = 'provider_quote_fallback';
              }
              logAppWarn('[UpdatePrices][INDIAN_STOCK] Missing provider-date official close; falling back to carry-forward/quote price', {
                investmentId: inv.id,
                investmentName: inv.name,
                runDate: today,
                providerDate: sourceDecision.providerDate,
                fallbackPrice: pricePerUnit,
              });
            }
          } else {
            pricePerUnit = stockData.price;
            sourceOrigin = 'provider';
          }
          apiChange = stockData.change;
          apiChangePct = stockData.changePercent;
          priceSource = sourceDecision.priceSource;
          providerDateForSource = sourceDecision.providerDate;
          if (
            priceSource === 'LIVE'
            && providerDateForSource
            && providerDateForSource === today
            && Number.isFinite(Number(pricePerUnit))
            && Number(pricePerUnit) > 0
          ) {
            maybeUpsertProviderCachePoint(inv, {
              instrumentType: 'INDIAN_STOCK',
              symbol: stockTicker,
              providerDate: providerDateForSource,
              close: Number(pricePerUnit),
              source: 'YAHOO',
              reasonCode: 'indian_stock_live',
            });
          }
          console.log(`  ${inv.name} (id=${inv.id}): INDIAN_STOCK price fetch returned price=${stockData.price}, effectivePrice=${pricePerUnit}, providerDate=${sourceDecision.providerDate}, priceSource=${priceSource}`);
          break;
        }
        case 'FOREIGN_STOCK': {
          if (!inv.ticker_symbol) {
            console.warn(`  Skipping ${inv.name}: No ticker symbol`);
            continue;
          }
          await delay(500);
          console.log(`  ${inv.name} (id=${inv.id}): FOREIGN_STOCK using phase lane (15m)`);
          break;
        }
        case 'BOND': {
          pricePerUnit = inv.face_value || 1000;
          break;
        }
        case 'SGB': {
          if (inv.ticker_symbol) {
            try {
              let sgbData = null;
              let fetchMode = 'historical';

              // Always try live quote first (like Indian Stock / Yahoo Finance).
              // fetchSGBLivePrice returns providerDate from NSE; resolvePriceSourceFromProviderDate
              // classifies it as LIVE (market open) or LOCF (market closed/pre-open) automatically.
              try {
                sgbData = await fetchSGBLivePrice(inv.ticker_symbol);
                fetchMode = 'live';
              } catch (liveError) {
                logAppWarn('[UpdatePrices] SGB live fetch failed; falling back to historical', {
                  investmentId: inv.id,
                  investmentName: inv.name,
                  symbol: inv.ticker_symbol,
                  runTag,
                  error: liveError.message,
                });
              }

              if (!sgbData) {
                sgbData = await fetchSGBPrice(inv.ticker_symbol);
                fetchMode = fetchMode === 'live' ? 'live_fallback_historical' : 'historical';
              }

              const sourceDecision = resolvePriceSourceFromProviderDate({
                providerDate: sgbData.date,
                runDate: today,
                assetType: inv.asset_type,
                investmentId: inv.id,
                investmentName: inv.name,
              });
              pricePerUnit = sgbData.price;
              apiChange = sgbData.change;
              apiChangePct = sgbData.changePercent;
              priceSource = sourceDecision.priceSource;
              providerDateForSource = sourceDecision.providerDate;
              sourceOrigin = fetchMode === 'live' ? 'provider_live' : 'provider_historical';
              if (
                priceSource === 'LIVE'
                && providerDateForSource
                && providerDateForSource === today
                && Number.isFinite(Number(pricePerUnit))
                && Number(pricePerUnit) > 0
              ) {
                maybeUpsertProviderCachePoint(inv, {
                  instrumentType: 'SGB',
                  symbol: String(inv.ticker_symbol || '').trim(),
                  providerDate: providerDateForSource,
                  close: Number(pricePerUnit),
                  source: fetchMode === 'live' ? 'NSE_LIVE' : 'NSE_HISTORICAL_TRADE',
                  reasonCode: fetchMode === 'live' ? 'sgb_live' : 'sgb_historical',
                });
              }
              console.log(`  ${inv.name} (id=${inv.id}): SGB ${fetchMode} fetch returned price=${sgbData.price}, providerDate=${sourceDecision.providerDate}, priceSource=${priceSource}`);
              logAppInfo('[UpdatePrices] SGB provider decision', {
                investmentId: inv.id,
                investmentName: inv.name,
                symbol: inv.ticker_symbol,
                runTag,
                fetchMode,
                providerDate: sourceDecision.providerDate,
                priceSource,
              });
            } catch (e) {
              console.warn(`  ${inv.name}: NSE price fetch failed (${e.message}), falling back to last known price`);
            }
          }
          if (!pricePerUnit) {
            const lastKnown = db.prepare(
              'SELECT price_per_unit FROM investment_metrics_daily WHERE investment_id = ? ORDER BY date DESC LIMIT 1'
            ).get(inv.id);
            if (lastKnown) pricePerUnit = lastKnown.price_per_unit;
            if (lastKnown) priceSource = 'LOCF';
            if (lastKnown) sourceOrigin = 'prior_daily_value';
          }
          if (!pricePerUnit) {
            pricePerUnit = inv.face_value || 5000;
          }
          break;
        }
        case 'PPF':
        case 'SSY':
        case 'PF': {
          const rateRow = db.prepare(
            'SELECT rate FROM interest_rates WHERE rate_type = ? ORDER BY effective_from DESC LIMIT 1'
          ).get(inv.asset_type);
          pricePerUnit = rateRow ? rateRow.rate : (inv.asset_type === 'PPF' ? 7.1 : inv.asset_type === 'SSY' ? 8.2 : 8.25);
          const rateHistory = db.prepare(
            'SELECT rate, effective_from, effective_to FROM interest_rates WHERE rate_type = ? ORDER BY effective_from ASC'
          ).all(inv.asset_type);
          inv._rateHistory = rateHistory.length > 0 ? rateHistory : null;
          break;
        }
        case 'NPS': {
          try {
            const reusedLivePrice = reuseLiveTodayAssetTypes.has(inv.asset_type)
              ? Number(getLivePriceForDate.get(inv.id, today)?.price_per_unit || 0)
              : 0;
            if (reusedLivePrice > 0) {
              pricePerUnit = reusedLivePrice;
              priceSource = 'LIVE';
              sourceOrigin = 'reused_live_today';
              logAppInfo('[UpdatePrices] Reused existing LIVE price; skipped provider call', {
                investmentId: inv.id,
                investmentName: inv.name,
                assetType: inv.asset_type,
                date: today,
                runTag,
              });
              break;
            }

            // Get last known NAV for realistic variation
            const lastKnownPrice = db.prepare(
              'SELECT price_per_unit FROM investment_metrics_daily WHERE investment_id = ? ORDER BY date DESC LIMIT 1'
            ).get(inv.id)?.price_per_unit;
            
            await delay(300); // Rate limiting for API calls
            const npsData = await fetchNPSNAV(inv.name, inv.nps_fund_code, lastKnownPrice);
            const sourceDecision = resolvePriceSourceFromProviderDate({
              providerDate: npsData.date,
              runDate: today,
              assetType: inv.asset_type,
              investmentId: inv.id,
              investmentName: inv.name,
            });
            console.log(`  ${inv.name} (id=${inv.id}): NPS NAV fetch returned nav=${npsData.nav}, providerDate=${sourceDecision.providerDate}, previousPrice=${lastKnownPrice}, change=${npsData.change}, priceSource=${sourceDecision.priceSource}`);
            pricePerUnit = npsData.nav;
            providerDateForSource = sourceDecision.providerDate;
            apiChange = npsData.change;
            apiChangePct = npsData.changePercent;
            priceSource = sourceDecision.priceSource;
            sourceOrigin = 'provider';
            if (sourceDecision.providerDate && Number.isFinite(Number(npsData.nav)) && Number(npsData.nav) > 0) {
              maybeUpsertProviderCachePoint(inv, {
                instrumentType: 'NPS',
                symbol: String(inv.nps_fund_code || '').trim(),
                providerDate: sourceDecision.providerDate,
                close: Number(npsData.nav),
                source: 'NPS',
                reasonCode: 'nps_nav',
              });
            }
          } catch (e) {
            console.warn(`  ${inv.name}: NPS NAV fetch failed (${e.message}), falling back to last known price`);
            // Fallback 1: use last valid stored daily value (exclude placeholder 99.99)
            const lastStored = db.prepare(
              `SELECT price_per_unit
               FROM investment_metrics_daily
               WHERE investment_id = ?
                 AND date <= ?
                 AND price_per_unit > 0
                 AND ABS(price_per_unit - 99.99) > 0.000001
               ORDER BY date DESC
               LIMIT 1`
            ).get(inv.id, today);
            if (lastStored?.price_per_unit) {
              pricePerUnit = Number(lastStored.price_per_unit);
              priceSource = 'LOCF';
              sourceOrigin = 'prior_daily_value';
            }

            // Fallback 2: use last valid transaction price
            if (!pricePerUnit) {
              const lastTxn = db.prepare(
                `SELECT price_per_unit
                 FROM transactions
                 WHERE investment_id = ?
                   AND transaction_date <= ?
                   AND price_per_unit > 0
                   AND ABS(price_per_unit - 99.99) > 0.000001
                 ORDER BY transaction_date DESC, id DESC
                 LIMIT 1`
              ).get(inv.id, today);
              if (lastTxn?.price_per_unit) {
                pricePerUnit = Number(lastTxn.price_per_unit);
                priceSource = 'COMPUTED';
                sourceOrigin = 'transaction_compute';
              }
            }
          }
          break;
        }
      }

      let skipDefaultTodayWrite = false;
      if (inv.asset_type === 'FOREIGN_STOCK') {
        const phaseLaneData = await fetchStockPrice(inv.ticker_symbol, { interval: '15m' });
        const phaseSessionDate = normalizeProviderDate(phaseLaneData.sessionDateIst);
        const phaseSessionClose = Number(phaseLaneData.officialClose || phaseLaneData.previousClose || phaseLaneData.price || 0);
        if (phaseSessionDate && phaseSessionDate < today && phaseSessionClose > 0) {
          const phaseSessionFx = await getFxRateForDate(phaseSessionDate);
          const phaseSessionRows = writeInvestmentSnapshotForDate(inv, phaseSessionDate, phaseSessionClose, 'LIVE', phaseSessionFx, phaseSessionDate, 'provider_phase_session');
          if (phaseSessionRows > 0) touchedDates.add(phaseSessionDate);
        }

        let runDatePrice = Number(phaseLaneData.price || 0);
        const phaseDecision = resolvePriceSourceFromProviderDate({
          providerDate: phaseLaneData.date,
          rowDate: today,
          assetType: inv.asset_type,
          sessionPhase: phaseLaneData.sessionPhase || null,
          allowRollingPost: true,
          investmentId: inv.id,
          investmentName: inv.name,
        });
        let runDateSource = phaseDecision.priceSource;

        if (!(runDatePrice > 0)) {
          const fallback = getMostRecentPriceOnOrBeforeDate.get(inv.id, today);
          if (Number(fallback?.price_per_unit) > 0) {
            runDatePrice = Number(fallback.price_per_unit);
          }
          runDateSource = 'LOCF';
        }

        if (runDatePrice > 0) {
          writeInvestmentSnapshotForDate(inv, today, runDatePrice, runDateSource, usdToInr, phaseDecision.providerDate, 'provider_phase_run_date');
          touchedDates.add(today);

          logAppInfo('[UpdatePrices][FOREIGN_STOCK] Run-date source decision', {
            investmentId: inv.id,
            investmentName: inv.name,
            runDate: today,
            providerDate: phaseDecision.providerDate,
            sessionDate: phaseSessionDate,
            sessionPhase: phaseLaneData.sessionPhase || null,
            runDateSource,
            runDatePrice,
            rolledPost: runDateSource === 'POST' && Boolean(phaseDecision.providerDate && phaseDecision.providerDate < today),
          });

          if (runDateSource === 'POST') {
            await reclassifyPreviousPostRowAsLocf(inv, today);
          }
        }
        skipDefaultTodayWrite = true;
      }

      if (!skipDefaultTodayWrite) {
        writeInvestmentSnapshotForDate(inv, today, pricePerUnit, priceSource, usdToInr, providerDateForSource, sourceOrigin);
      }
      successCount++;
      const processed = successCount + errorCount + skippedCount;

      const now = Date.now();
      if (processed === totalCount || now - heartbeatAt >= 30000) {
        const elapsedSec = Math.max(Math.floor((now - runStartedAt) / 1000), 1);
        const avgSecPerItem = processed > 0 ? (elapsedSec / processed) : 0;
        const remaining = Math.max(totalCount - processed, 0);
        const etaSec = Math.max(Math.round(remaining * avgSecPerItem), 0);
        const progressPct = totalCount > 0 ? Number(((processed / totalCount) * 100).toFixed(2)) : 100;

        logAppInfo('[UpdatePrices][Step-2][Heartbeat] Iterating investments', {
          processed,
          total: totalCount,
          remaining,
          successCount,
          errorCount,
          skippedCount,
          progressPct,
          etaSec,
          currentInvestmentId: inv.id,
          currentInvestmentName: inv.name,
        });
        heartbeatAt = now;
      }
      await new Promise(r => setTimeout(r, 300));
    } catch (e) {
      console.error(`  ✗ ${inv.name}: ${e.message}`);
      errorCount++;
      const processed = successCount + errorCount + skippedCount;
      logAppError('[UpdatePrices][Step-2] Investment update failed', {
        investmentId: inv.id,
        investmentName: inv.name,
        assetType: inv.asset_type,
        error: e.message,
        processed,
        total: totalCount,
      });
    }
  }

  // Update portfolio daily snapshots (per-portfolio + combined)
  logAppInfo('[UpdatePrices] Step 3/3 refreshing aggregate snapshots', {
    date: today,
    touchedDates: Array.from(touchedDates).sort(),
    processed: successCount + errorCount + skippedCount,
    total: totalCount,
  });
  // Rebuild the canonical V2 projections from investment_metrics_daily. Never let a V2 failure
  // break the price-update pipeline. (Legacy portfolio_daily/asset_type_daily writes retired.)
  safeRebuildCanonicalProjections(db, { info: (m, meta) => logAppInfo(m, meta), warn: (m, meta) => logAppWarn(m, meta) });

  // Update last price update time
  db.prepare("UPDATE config SET value = ?, updated_at = datetime('now') WHERE key = 'last_price_update'")
    .run(new Date().toISOString());

  // Persist daily watermark only for fully successful, non-cancelled runs.
  let watermarkUpdated = false;
  if (!_cancelled && errorCount === 0) {
    db.prepare(`
      INSERT INTO config (key, value, updated_at)
      VALUES ('price_update_watermark', ?, datetime('now'))
      ON CONFLICT(key) DO UPDATE SET
        value = excluded.value,
        updated_at = datetime('now')
    `).run(today);
    watermarkUpdated = true;
  }

  const cancelled = _cancelled;
  _cancelled = false;
  console.log(`[${new Date().toISOString()}] Price update ${cancelled ? 'cancelled' : 'done'}. Success: ${successCount}, Errors: ${errorCount}`);
  logAppInfo('[UpdatePrices] Completed', {
    date: today,
    cancelled,
    successCount,
    errorCount,
    skippedCount,
    totalProcessed: successCount + errorCount + skippedCount,
    totalCount,
    watermarkUpdated,
    elapsedSec: Math.max(Math.round((Date.now() - runStartedAt) / 1000), 0),
  });
  return {
    successCount,
    errorCount,
    cancelled,
    date: today,
    watermarkUpdated,
    processed: successCount,
    errors: errorCount,
  };
}

function buildDateRange(fromDate, toDate) {
  const out = [];
  let d = fromDate;
  while (d <= toDate) {
    out.push(d);
    d = addDaysIso(d, 1);
  }
  return out;
}

function updateAggregateDailyRange(db, fromDate, toDate, options = {}) {
  if (!fromDate || !toDate || fromDate > toDate) return;

  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
  const dates = buildDateRange(fromDate, toDate);

  // Legacy per-date rollup writes (portfolio_daily / asset_type_daily) are retired; the caller
  // rebuilds the canonical rollups from investment_metrics_daily in one pass (safeRebuildCanonicalProjections).
  // This per-date loop is kept only to drive the existing progress/resume callback.
  for (let i = 0; i < dates.length; i += 1) {
    if (onProgress) onProgress(i + 1, dates.length, dates[i]);
  }
}

module.exports = {
  updateAllPrices,
  updateAggregateDailyRange,
  cancelUpdate,
};
