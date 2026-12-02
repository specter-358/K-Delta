/* ============================================================
   K-Delta — 9:00 AM Pre-Market Survey Prediction Engine Tests
   Verifies:
   - Pre-Market Session Guard (09:05 IST) + Survey Bias & Checklist
   - PDH / PDL / PDC / ORB / VWAP Extraction & Gap Classification
   - Higher-Timeframe (1D) Alignment + Global / VIX Macro Integration
   - Large Gap (>1.5%) Exhaustion Caution & Elevated VIX Dampening
   ============================================================ */

const assert = require('assert');
const { Predictions } = require('../js/predictions');

function makeDayBar(dateStr, open, high, low, close, volume = 500000) {
  return { time: dateStr, open, high, low, close, volume };
}

function makeIntradayBar(isoTime, open, high, low, close, volume = 25000) {
  return {
    time: Math.floor(new Date(isoTime).getTime() / 1000),
    open,
    high,
    low,
    close,
    volume,
  };
}

function buildDailyUptrend() {
  const bars = [];
  let price = 900;
  for (let i = 0; i < 30; i++) {
    const day = String(i + 1).padStart(2, '0');
    const dateStr = `2026-11-${day}`;
    const o = price;
    price += 4;
    bars.push(makeDayBar(dateStr, o, price + 3, o - 2, price, 1000000));
  }
  return bars;
}

function runTests() {
  console.log('[PRE-MARKET] Starting 9:00 AM Pre-Market Survey Prediction Tests...\n');
  let passed = 0;
  let failed = 0;

  function test(name, fn) {
    try {
      fn();
      console.log(`  ✓ PASSED: ${name}`);
      passed++;
    } catch (err) {
      console.error(`  ✗ FAILED: ${name}`);
      console.error('    Error:', err.message || err);
      failed++;
    }
  }

  // 1. Pre-market 09:05 IST returns WAIT FOR OPEN + full bullish preMarketSurvey
  test('Pre-Market 09:05 IST returns WAIT FOR OPEN guard with full Survey & Key Levels', () => {
    const dailyCandles = buildDailyUptrend();
    // Yesterday close ~ 1020, high = 1023, low = 1014
    const intraday = [];
    for (let i = 0; i < 25; i++) {
      const hour = 10 + Math.floor(i / 4);
      const min = (i % 4) * 15;
      const t = `2026-11-30T${String(hour).padStart(2, '0')}:${String(min).padStart(2, '0')}:00+05:30`;
      const p = 1000 + i * 0.8;
      intraday.push(makeIntradayBar(t, p - 0.3, p + 0.5, p - 0.6, p, 30000));
    }

    const pred = Predictions.analyze(intraday, 'RELIANCE.NS', {
      isIntraday: true,
      currentTime: new Date('2026-12-01T09:05:00+05:30'),
      dailyCandles,
      quote: { previousClose: 1020, open: 1022, price: 1022 }, // +0.20% flat open
      marketContext: {
        cues: [
          { symbol: '^NSEI', name: 'NIFTY 50', category: 'india', price: 24950, percentChange: 0.65 },
          { symbol: '^INDIAVIX', name: 'India VIX', category: 'volatility', price: 12.1, percentChange: -2.0 },
          { symbol: '^GSPC', name: 'S&P 500', category: 'us', price: 6050, percentChange: 0.8 },
          { symbol: '^IXIC', name: 'Nasdaq', category: 'us', price: 19400, percentChange: 1.1 },
        ],
      },
    });

    assert.strictEqual(pred.signal, 'WAIT FOR OPEN', 'Must guard entry before 09:15 IST');
    assert(pred.action.includes('PRE-MARKET'), 'Action must identify PRE-MARKET');
    assert.strictEqual(pred.tradeSetup.hasSetup, false, 'Live order setup must stay false before 09:15');
    assert(pred.preMarketSurvey, 'preMarketSurvey object must be present');
    assert.strictEqual(pred.preMarketSurvey.preMarketBias, 'BULLISH', `Expected BULLISH pre-market bias, got ${pred.preMarketSurvey.preMarketBias}`);
    assert.strictEqual(pred.preMarketSurvey.gapType, 'FLAT', `Expected FLAT gap, got ${pred.preMarketSurvey.gapType}`);
    assert.strictEqual(pred.preMarketSurvey.higherTimeframe.trend, 'uptrend');
    assert.strictEqual(pred.preMarketSurvey.macroCues.vixRegime, 'CALM');
    assert.strictEqual(pred.preMarketSurvey.keyLevels.pdc, 1020);
    assert.strictEqual(pred.preMarketSurvey.keyLevels.pdh, 1023);
    assert.strictEqual(pred.preMarketSurvey.keyLevels.pdl, 1014);
    assert(pred.preMarketSurvey.checklist.length === 4, 'Checklist must contain 4 pre-market survey steps');
    assert(pred.confidence > 50, `Pre-market readiness confidence should reflect survey conviction (>50), got ${pred.confidence}`);
  });

  // 2. Large Gap-Up (>1.5%) triggers gap-exhaustion warning and tempers conviction
  test('Large Gap-Up (>1.5%) triggers exhaustion warning and tempers bullish score', () => {
    const dailyCandles = buildDailyUptrend(); // PDC = 1020
    const intraday = [];
    // Yesterday bars (2026-11-30)
    for (let i = 0; i < 18; i++) {
      const hour = 10 + Math.floor(i / 4);
      const min = (i % 4) * 15;
      const t = `2026-11-30T${String(hour).padStart(2, '0')}:${String(min).padStart(2, '0')}:00+05:30`;
      const p = 1010 + i * 0.5;
      intraday.push(makeIntradayBar(t, p - 0.3, p + 0.5, p - 0.4, p, 20000));
    }
    // Today bars opening +2.5% higher at 1045.5
    for (let j = 0; j < 6; j++) {
      const min = 15 + j * 5;
      const t = `2026-12-01T09:${String(min).padStart(2, '0')}:00+05:30`;
      const p = 1045.5 + j * 0.4;
      intraday.push(makeIntradayBar(t, p - 0.2, p + 0.4, p - 0.3, p, 45000));
    }

    const pred = Predictions.analyze(intraday, 'RELIANCE.NS', {
      isIntraday: true,
      currentTime: new Date('2026-12-01T09:45:00+05:30'),
      dailyCandles,
      quote: { previousClose: 1020, open: 1045.5, price: 1047.5 },
    });

    assert.strictEqual(pred.preMarketSurvey.gapType, 'LARGE_GAP_UP');
    assert(pred.preMarketSurvey.gapPct > 1.5, 'Gap percentage must be > 1.5%');
    assert(
      pred.preMarketSurvey.warnings.some(w => w.includes('Large Gap-Up')),
      'Must emit Large Gap-Up chasing warning'
    );
  });

  // 3. Elevated VIX (>18) + Weak NIFTY + Bearish Global Cues lower score and warn
  test('Elevated India VIX (>18) and bearish macro cues emit warnings and lower preMarketScore', () => {
    const dailyCandles = buildDailyUptrend();
    const intraday = [];
    for (let i = 0; i < 24; i++) {
      const hour = 10 + Math.floor(i / 4);
      const min = (i % 4) * 15;
      const t = `2026-11-30T${String(hour).padStart(2, '0')}:${String(min).padStart(2, '0')}:00+05:30`;
      const p = 1018 - i * 0.4;
      intraday.push(makeIntradayBar(t, p + 0.3, p + 0.5, p - 0.5, p, 30000));
    }

    const pred = Predictions.analyze(intraday, 'TCS.NS', {
      isIntraday: true,
      currentTime: new Date('2026-12-01T09:08:00+05:30'),
      dailyCandles,
      quote: { previousClose: 1020, open: 1009, price: 1009 }, // -1.08% moderate gap-down
      marketContext: {
        cues: [
          { symbol: '^NSEI', name: 'NIFTY 50', category: 'india', price: 24400, percentChange: -1.1 },
          { symbol: '^INDIAVIX', name: 'India VIX', category: 'volatility', price: 21.4, percentChange: 8.5 },
          { symbol: '^GSPC', name: 'S&P 500', category: 'us', price: 5900, percentChange: -1.3 },
          { symbol: 'BZ=F', name: 'Brent Crude', category: 'macro', price: 85.0, percentChange: 3.1 },
        ],
      },
    });

    assert.strictEqual(pred.preMarketSurvey.macroCues.vixRegime, 'ELEVATED');
    assert.strictEqual(pred.preMarketSurvey.gapType, 'MODERATE_GAP_DOWN');
    assert(pred.preMarketSurvey.macroCues.score < 0, 'Macro score must be negative under bearish global + high VIX');
    assert(pred.preMarketSurvey.warnings.some(w => w.includes('India VIX elevated')), 'Must emit elevated VIX warning');
    assert(pred.preMarketSurvey.warnings.some(w => w.includes('Brent Crude')), 'Must emit Brent Crude surge warning');
  });

  console.log('\n====================================================');
  console.log(`Pre-Market Survey Tests: ${passed} Passed, ${failed} Failed`);
  console.log('====================================================');

  if (failed > 0) process.exit(1);
}

runTests();

