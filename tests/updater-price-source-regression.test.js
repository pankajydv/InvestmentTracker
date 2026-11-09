const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');

const Database = require('better-sqlite3');
const { initializeDb } = require('../server/db/schema');
const priceService = require('../server/services/priceService');
const marketPriceCache = require('../server/services/marketPriceCache');

function addDaysIso(dateIso, days) {
  const d = new Date(`${dateIso}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + Number(days || 0));
  return d.toISOString().slice(0, 10);
}

describe('Updater price source regressions', () => {
  let db;
  let tmpDir;
  let updateAllPrices;
  let originalFetchStockPrice;
  let originalFetchUSDToINR;
  let stockPriceMock;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'invtrack-updater-reg-'));
    const dbPath = path.join(tmpDir, 'test.db');
    db = new Database(dbPath);
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    initializeDb(db);

    originalFetchStockPrice = priceService.fetchStockPrice;
    originalFetchUSDToINR = priceService.fetchUSDToINR;
    stockPriceMock = async () => {
      throw new Error('stockPriceMock not configured');
    };
    priceService.fetchStockPrice = (...args) => stockPriceMock(...args);
    priceService.fetchUSDToINR = async () => 83.5;

    delete require.cache[require.resolve('../server/services/updater')];
    ({ updateAllPrices } = require('../server/services/updater'));
  });

  afterEach(() => {
    if (db) db.close();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });

    priceService.fetchStockPrice = originalFetchStockPrice;
    priceService.fetchUSDToINR = originalFetchUSDToINR;
    delete require.cache[require.resolve('../server/services/updater')];
  });

  function seedInvestment({ name, assetType, ticker, buyDate = null }) {
    const portfolio = db.prepare('INSERT INTO portfolios (name) VALUES (?)').run('P1');
    const inv = db.prepare(
      `INSERT INTO investments (name, asset_type, ticker_symbol, is_active, exclude_from_tracking)
       VALUES (?, ?, ?, 1, 0)`
    ).run(name, assetType, ticker || null);

    db.prepare(
      `INSERT INTO transactions
       (investment_id, portfolio_id, transaction_type, transaction_date, units, amount, price_per_unit, fees)
       VALUES (?, ?, 'BUY', COALESCE(?, date('now','-10 day')), 10, 10000, 1000, 0)`
     ).run(inv.lastInsertRowid, portfolio.lastInsertRowid, buyDate);

    return {
      investmentId: Number(inv.lastInsertRowid),
      portfolioId: Number(portfolio.lastInsertRowid),
    };
  }

  it('preserves a same-day liquidation row while deleting post-exit snapshots', async () => {
    const portfolioId = Number(db.prepare('INSERT INTO portfolios (name) VALUES (?)').run('Exit Portfolio').lastInsertRowid);
    const today = new Date().toISOString().slice(0, 10);
    const yesterday = addDaysIso(today, -1);
    const buyDate = addDaysIso(today, -10);
    const insertInvestment = db.prepare(`
      INSERT INTO investments (name, asset_type, ticker_symbol, is_active, exclude_from_tracking)
      VALUES (?, 'INDIAN_STOCK', ?, 1, 0)
    `);
    const exitTodayId = Number(insertInvestment.run('Exit Today', 'EXIT-TODAY.NS').lastInsertRowid);
    const exitedYesterdayId = Number(insertInvestment.run('Exited Yesterday', 'EXITED-YESTERDAY.NS').lastInsertRowid);
    const insertTxn = db.prepare(`
      INSERT INTO transactions
        (investment_id, portfolio_id, transaction_type, transaction_date, units, amount, price_per_unit, fees)
      VALUES (?, ?, ?, ?, 10, 1000, 100, 0)
    `);
    insertTxn.run(exitTodayId, portfolioId, 'BUY', buyDate);
    insertTxn.run(exitTodayId, portfolioId, 'SELL', today);
    insertTxn.run(exitedYesterdayId, portfolioId, 'BUY', buyDate);
    insertTxn.run(exitedYesterdayId, portfolioId, 'SELL', yesterday);

    const insertDaily = db.prepare(`
      INSERT INTO investment_metrics_daily
        (investment_id, portfolio_id, date, price_per_unit, total_units, current_value,
         invested_amount, realized_proceeds, profit_loss, price_source, day_change)
      VALUES (?, ?, ?, 100, 0, 0, 1000, 1000, 0, 'LIVE', 0)
    `);
    insertDaily.run(exitTodayId, portfolioId, today);
    insertDaily.run(exitedYesterdayId, portfolioId, today);

    const result = await updateAllPrices(db, { assetTypes: ['INDIAN_STOCK'] });
    assert.equal(Number(result.errorCount || 0), 0);

    const exitTodayRow = db.prepare(`
      SELECT total_units, current_value, realized_proceeds
      FROM investment_metrics_daily
      WHERE investment_id = ? AND portfolio_id = ? AND date = ?
    `).get(exitTodayId, portfolioId, today);
    assert.ok(exitTodayRow, 'the liquidation-day row should remain');
    assert.equal(Number(exitTodayRow.total_units), 0);
    assert.equal(Number(exitTodayRow.current_value), 0);
    assert.equal(Number(exitTodayRow.realized_proceeds), 1000);

    const staleRow = db.prepare(`
      SELECT 1
      FROM investment_metrics_daily
      WHERE investment_id = ? AND portfolio_id = ? AND date = ?
    `).get(exitedYesterdayId, portfolioId, today);
    assert.equal(staleRow, undefined, 'a post-exit snapshot should still be deleted');
  });

  it('writes the liquidation-day row for one portfolio when another remains open', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const buyDate = addDaysIso(today, -10);
    const investmentId = Number(db.prepare(`
      INSERT INTO investments (name, asset_type, ticker_symbol, is_active, exclude_from_tracking)
      VALUES ('Portfolio Exit', 'INDIAN_STOCK', 'PORTFOLIO-EXIT.NS', 1, 0)
    `).run().lastInsertRowid);
    const exitingPortfolioId = Number(db.prepare('INSERT INTO portfolios (name) VALUES (?)').run('Exiting').lastInsertRowid);
    const openPortfolioId = Number(db.prepare('INSERT INTO portfolios (name) VALUES (?)').run('Open').lastInsertRowid);
    const insertTxn = db.prepare(`
      INSERT INTO transactions
        (investment_id, portfolio_id, transaction_type, transaction_date, units, amount, price_per_unit, fees)
      VALUES (?, ?, ?, ?, 10, 1000, 100, 0)
    `);
    insertTxn.run(investmentId, exitingPortfolioId, 'BUY', buyDate);
    insertTxn.run(investmentId, exitingPortfolioId, 'SELL', today);
    insertTxn.run(investmentId, openPortfolioId, 'BUY', buyDate);
    stockPriceMock = async () => ({
      price: 105,
      officialClose: 105,
      change: 0,
      changePercent: 0,
      date: today,
    });

    const result = await updateAllPrices(db, { assetTypes: ['INDIAN_STOCK'] });
    assert.equal(Number(result.errorCount || 0), 0);

    const rows = db.prepare(`
      SELECT portfolio_id, total_units, current_value, realized_proceeds
      FROM investment_metrics_daily
      WHERE investment_id = ? AND date = ?
      ORDER BY portfolio_id
    `).all(investmentId, today);
    assert.deepEqual(rows.map((row) => ({
      portfolio_id: Number(row.portfolio_id),
      total_units: Number(row.total_units),
      current_value: Number(row.current_value),
      realized_proceeds: Number(row.realized_proceeds),
    })), [
      { portfolio_id: exitingPortfolioId, total_units: 0, current_value: 0, realized_proceeds: 1000 },
      { portfolio_id: openPortfolioId, total_units: 10, current_value: 1050, realized_proceeds: 0 },
    ]);
  });

  const cashFlowGapScenarios = [
    {
      name: 'weekend across the UTC/IST date boundary',
      clock: '2026-11-08T20:00:00.000Z',
      runDate: '2026-11-09',
      baselineDate: '2026-11-06',
      transactionDate: '2026-11-08',
      source: 'LOCF',
    },
    {
      name: 'market holiday with a LIVE-labelled row',
      clock: '2026-11-06T06:00:00.000Z',
      runDate: '2026-11-06',
      baselineDate: '2026-11-04',
      transactionDate: '2026-11-05',
      source: 'LIVE',
      holiday: true,
    },
    {
      name: 'trading-day LOCF gap',
      clock: '2026-11-06T06:00:00.000Z',
      runDate: '2026-11-06',
      baselineDate: '2026-11-04',
      transactionDate: '2026-11-05',
      source: 'LOCF',
    },
  ];

  const cashFlowGapCases = cashFlowGapScenarios.flatMap((scenario) =>
    ['SELL', 'BUY'].map((transactionType) => ({ ...scenario, transactionType }))
  );

  for (const scenario of cashFlowGapCases) {
    const { transactionType } = scenario;
    it(`offsets a ${transactionType} over a ${scenario.name}`, async (context) => {
      context.mock.timers.enable({ apis: ['Date'], now: new Date(scenario.clock) });
      context.mock.method(marketPriceCache, 'upsertInvestmentPriceSeries', () => {});
      context.mock.method(marketPriceCache, 'getInvestmentSeries', () => []);
      delete require.cache[require.resolve('../server/services/updater')];
      ({ updateAllPrices } = require('../server/services/updater'));
      const { investmentId, portfolioId } = seedInvestment({
        name: 'Cash flow gap',
        assetType: 'INDIAN_STOCK',
        ticker: 'CASH-GAP.NS',
        buyDate: '2026-10-01',
      });
      const { runDate, transactionDate, baselineDate } = scenario;
      if (scenario.holiday) {
        db.prepare(`
          INSERT OR REPLACE INTO market_holidays (date, description, year)
          VALUES (?, 'Regression test holiday', 2026)
        `).run(transactionDate);
      }
      const remainingUnits = transactionType === 'SELL' ? 6 : 14;
      db.prepare(`
        INSERT INTO transactions
          (investment_id, portfolio_id, transaction_type, transaction_date, units, amount, price_per_unit, fees)
        VALUES (?, ?, ?, ?, 4, 4000, 1000, 10)
      `).run(investmentId, portfolioId, transactionType, transactionDate);
      const insertDaily = db.prepare(`
        INSERT INTO investment_metrics_daily
          (investment_id, portfolio_id, date, price_per_unit, total_units, current_value,
           invested_amount, profit_loss, price_source)
        VALUES (?, ?, ?, 1000, ?, ?, 10000, 0, ?)
      `);
      insertDaily.run(investmentId, portfolioId, baselineDate, 10, 10000, 'LIVE');
      insertDaily.run(investmentId, portfolioId, transactionDate, remainingUnits, remainingUnits * 1000, scenario.source);
      stockPriceMock = async () => ({
        price: 1001,
        officialClose: 1001,
        change: 1,
        changePercent: 0.1,
        date: runDate,
      });

      const result = await updateAllPrices(db, { assetTypes: ['INDIAN_STOCK'] });
      assert.equal(Number(result.errorCount || 0), 0);
      const row = db.prepare(`
        SELECT current_value, day_change FROM investment_metrics_daily
        WHERE investment_id = ? AND portfolio_id = ? AND date = ?
      `).get(investmentId, portfolioId, runDate);
      assert.ok(row);
      assert.equal(Number(row.current_value), remainingUnits * 1001);
      assert.equal(Number(row.day_change), remainingUnits);
    });
  }

  it('does not fabricate stale provider-date LIVE rows for Indian stocks', async () => {
    const { investmentId, portfolioId } = seedInvestment({
      name: 'Angel One',
      assetType: 'INDIAN_STOCK',
      ticker: 'ANGELONE.NS',
    });

    const today = new Date().toISOString().slice(0, 10);
    const staleProviderDate = addDaysIso(today, -2);

    stockPriceMock = async () => ({
      price: 335.25,
      officialClose: 335.25,
      change: 0,
      changePercent: 0,
      date: staleProviderDate,
    });

    const result = await updateAllPrices(db, { assetTypes: ['INDIAN_STOCK'] });
    assert.equal(Number(result.errorCount || 0), 0);

    const todayRow = db.prepare(
      `SELECT date, price_per_unit, price_source
       FROM investment_metrics_daily
       WHERE investment_id = ? AND portfolio_id = ? AND date = ?
       ORDER BY id DESC LIMIT 1`
    ).get(investmentId, portfolioId, today);

    assert.ok(todayRow, 'Expected updater to write today row');
    assert.equal(todayRow.price_source, 'LOCF');
    assert.ok(Number(todayRow.price_per_unit) > 0);

    const staleLiveRow = db.prepare(
      `SELECT COUNT(*) AS n
       FROM investment_metrics_daily
       WHERE investment_id = ? AND portfolio_id = ? AND date = ? AND price_source = 'LIVE'`
    ).get(investmentId, portfolioId, staleProviderDate);

    assert.equal(Number(staleLiveRow?.n || 0), 0);
  });

  it('uses foreign close lane for session close and prevents random phase-lane LOCF drift', async () => {
    const { investmentId, portfolioId } = seedInvestment({
      name: 'MSFT',
      assetType: 'FOREIGN_STOCK',
      ticker: 'MSFT',
    });

    const today = new Date().toISOString().slice(0, 10);
    const sessionDate = addDaysIso(today, -1);

    stockPriceMock = async (_symbol, options = {}) => {
      if (options.interval === '1m') {
        return {
          price: 370.33,
          change: 0,
          changePercent: 0,
          date: sessionDate,
          sessionPhase: 'regular',
          sessionDateIst: sessionDate,
          officialClose: null,
        };
      }

      return {
        price: 372.97,
        change: 0,
        changePercent: 0,
        date: sessionDate,
        sessionPhase: 'regular',
        sessionDateIst: sessionDate,
        officialClose: 372.97,
      };
    };

    const result = await updateAllPrices(db, { assetTypes: ['FOREIGN_STOCK'] });
    assert.equal(Number(result.errorCount || 0), 0);

    const closeRow = db.prepare(
      `SELECT price_per_unit, price_source
       FROM investment_metrics_daily
       WHERE investment_id = ? AND portfolio_id = ? AND date = ?
       ORDER BY id DESC LIMIT 1`
    ).get(investmentId, portfolioId, sessionDate);

    assert.ok(closeRow, 'Expected session-date close row');
    assert.equal(closeRow.price_source, 'LIVE');
    assert.equal(Number(closeRow.price_per_unit), 372.97);

    const todayRow = db.prepare(
      `SELECT price_per_unit, price_source
       FROM investment_metrics_daily
       WHERE investment_id = ? AND portfolio_id = ? AND date = ?
       ORDER BY id DESC LIMIT 1`
    ).get(investmentId, portfolioId, today);

    assert.ok(todayRow, 'Expected today row');
    assert.equal(todayRow.price_source, 'LOCF');
    assert.equal(Number(todayRow.price_per_unit), 372.97);
  });

  it('preserves POST source across phase transitions (no LIVE->LOCF downgrade)', async () => {
    const { investmentId, portfolioId } = seedInvestment({
      name: 'MSFT',
      assetType: 'FOREIGN_STOCK',
      ticker: 'MSFT',
    });

    const today = new Date().toISOString().slice(0, 10);
    const sessionDate = addDaysIso(today, -1);

    // Step 1: First call writes POST (post-market session)
    stockPriceMock = async (_symbol, options = {}) => {
      if (options.interval === '15m') {
        return {
          price: 388.3,
          change: 0,
          changePercent: 0,
          date: sessionDate,
          sessionPhase: 'post',  // POST market phase
          sessionDateIst: sessionDate,
          officialClose: null,
        };
      }
      return {
        price: 388.3,
        change: 0,
        changePercent: 0,
        date: sessionDate,
        sessionPhase: 'post',
        sessionDateIst: sessionDate,
        officialClose: 388.3,
      };
    };

    let result = await updateAllPrices(db, { assetTypes: ['FOREIGN_STOCK'] });
    assert.equal(Number(result.errorCount || 0), 0);

    let firstRow = db.prepare(
      `SELECT price_per_unit, price_source
       FROM investment_metrics_daily
       WHERE investment_id = ? AND portfolio_id = ? AND date = ?
       ORDER BY id DESC LIMIT 1`
    ).get(investmentId, portfolioId, today);

    assert.ok(firstRow, 'Expected first run to write today row');
    assert.equal(firstRow.price_source, 'POST', 'First run should write POST (from post-market session)');

    // Step 2: Second call tries to write LOCF (regular session phase)
    stockPriceMock = async (_symbol, options = {}) => {
      if (options.interval === '15m') {
        return {
          price: 388.84,
          change: 0,
          changePercent: 0,
          date: sessionDate,
          sessionPhase: 'regular',  // Market transitioned to REGULAR session
          sessionDateIst: sessionDate,
          officialClose: null,
        };
      }
      return {
        price: 388.84,
        change: 0,
        changePercent: 0,
        date: sessionDate,
        sessionPhase: 'regular',
        sessionDateIst: sessionDate,
        officialClose: 388.84,
      };
    };

    result = await updateAllPrices(db, { assetTypes: ['FOREIGN_STOCK'] });
    assert.equal(Number(result.errorCount || 0), 0);

    let secondRow = db.prepare(
      `SELECT price_per_unit, price_source
       FROM investment_metrics_daily
       WHERE investment_id = ? AND portfolio_id = ? AND date = ?
       ORDER BY id DESC LIMIT 1`
    ).get(investmentId, portfolioId, today);

    assert.ok(secondRow, 'Expected second run to maintain today row');
    assert.equal(
      secondRow.price_source,
      'POST',
      'Second run should preserve POST (not downgrade to LOCF despite regular phase)'
    );
  });
});
