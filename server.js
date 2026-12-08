
'use strict';

const express = require('express');
const app = express();
app.use(express.json({ limit: '32kb' }));

const PORT = Number(process.env.PORT || 3000);
const API = 'https://api.primexbt.com';
const TICKATLAS_API_KEY = process.env.TICKATLAS_API_KEY || '';

const SYMBOLS = [
  'BTC/USD', 'ETH/USD', 'XAU/USD',
  'EUR/USD', 'GBP/USD', 'USD/JPY',
  'AUD/USD', 'XAG/USD', 'US30'
];

const INTERVALS = {
  '5M': 300000,
  '15M': 900000,
  '1H': 3600000
};

const NEWS_BEFORE_MIN = 15;
const NEWS_AFTER_MIN = 15;
const MAX_LOG = 500;
const MIN_SCORE = 6;
const EMA_PERIOD = 200;

const decisions = [];
const paperTrades = [];
const lastPaperSignal = new Map();

function validSymbol(s) {
  return SYMBOLS.includes(String(s || ''));
}

function normalizeTime(t) {
  const n = Number(t);
  if (!Number.isFinite(n)) return NaN;
  return n < 1e12 ? n * 1000 : n;
}

function normalizeBar(b) {
  const time = normalizeTime(b.time ?? b.timestamp ?? b.t);
  const open = Number(b.open ?? b.o);
  const high = Number(b.high ?? b.h);
  const low = Number(b.low ?? b.l);
  const close = Number(b.close ?? b.c);

  if (![time, open, high, low, close].every(Number.isFinite)) {
    return null;
  }

  if (
    high < low ||
    open <= 0 ||
    close <= 0 ||
    high < open ||
    high < close ||
    low > open ||
    low > close
  ) return null;

  return { time, open, high, low, close };
}

async function getBars(barSize, symbol, limit = 300) {
  if (!INTERVALS[barSize] || !validSymbol(symbol)) {
    throw new Error('Invalid symbol or timeframe');
  }

  const params = new URLSearchParams({
    symbol,
    barSize,
    limit: String(Math.min(500, Math.max(30, limit)))
  });

  const response = await fetch(
    `${API}/v3/trading/bars?${params.toString()}`,
    { headers: { Accept: 'application/json' } }
  );

  if (!response.ok) {
    throw new Error(`PrimeXBT ${barSize} candles HTTP ${response.status}`);
  }

  const data = await response.json();

  if (!Array.isArray(data.bars)) {
    throw new Error(`Unexpected PrimeXBT ${barSize} candle format`);
  }

  const now = Date.now();

  const bars = data.bars
    .map(normalizeBar)
    .filter(Boolean)
    .filter(b => b.time + INTERVALS[barSize] <= now)
    .sort((a, b) => a.time - b.time);

  const unique = [];

  for (const b of bars) {
    if (!unique.length || unique[unique.length - 1].time !== b.time) {
      unique.push(b);
    }
  }

  return unique;
}

/* INDICATORS */

function ema(values, period) {
  if (!Array.isArray(values) || values.length < period) return null;

  const k = 2 / (period + 1);

  let v = values.slice(0, period)
    .reduce((a, b) => a + b, 0) / period;

  for (let i = period; i < values.length; i++) {
    v = values[i] * k + v * (1 - k);
  }

  return v;
}

function rsi(values, period = 14) {
  if (!Array.isArray(values) || values.length <= period) return null;

  let gain = 0;
  let loss = 0;

  for (let i = 1; i <= period; i++) {
    const d = values[i] - values[i - 1];
    gain += Math.max(d, 0);
    loss += Math.max(-d, 0);
  }

  let ag = gain / period;
  let al = loss / period;

  for (let i = period + 1; i < values.length; i++) {
    const d = values[i] - values[i - 1];

    ag = (ag * (period - 1) + Math.max(d, 0)) / period;
    al = (al * (period - 1) + Math.max(-d, 0)) / period;
  }

  if (al === 0) return ag === 0 ? 50 : 100;

  return 100 - 100 / (1 + ag / al);
}

function atr(bars, period = 14) {
  if (!Array.isArray(bars) || bars.length <= period) return null;

  const ranges = [];

  for (let i = 1; i < bars.length; i++) {
    const b = bars[i];
    const p = bars[i - 1];

    ranges.push(
      Math.max(
        b.high - b.low,
        Math.abs(b.high - p.close),
        Math.abs(b.low - p.close)
      )
    );
  }

  let v = ranges.slice(0, period)
    .reduce((a, b) => a + b, 0) / period;

  for (let i = period; i < ranges.length; i++) {
    v = (v * (period - 1) + ranges[i]) / period;
  }

  return v;
}

/* NEWS PROTECTION */

const CURRENCY_MAP = {
  'BTC/USD': ['USD'],
  'ETH/USD': ['USD'],
  'XAU/USD': ['USD'],
  'XAG/USD': ['USD'],
  'EUR/USD': ['EUR', 'USD'],
  'GBP/USD': ['GBP', 'USD'],
  'USD/JPY': ['USD', 'JPY'],
  'AUD/USD': ['AUD', 'USD'],
  'US30': ['USD']
};

async function checkHighImpactNews(symbol) {
  if (!TICKATLAS_API_KEY) {
    return {
      blocked: true,
      reason: 'TickAtlas API key missing',
      verified: false
    };
  }

  try {
    const url =
      'https://tickatlas.com/v1/calendar?impact=high&prev_hours=2&next_hours=72&limit=500';

    const response = await fetch(url, {
      headers: {
        'X-API-Key': TICKATLAS_API_KEY,
        Accept: 'application/json'
      }
    });

    if (!response.ok) {
      return {
        blocked: true,
        reason: `TickAtlas HTTP ${response.status}`,
        verified: false
      };
    }

    const json = await response.json();
    const events = json?.data?.events;

    if (!Array.isArray(events)) {
      return {
        blocked: true,
        reason: 'Invalid TickAtlas response',
        verified: false
      };
    }

    const currencies = CURRENCY_MAP[symbol] || [];
    const now = Date.now();

    const event = events.find(e => {
      if (!currencies.includes(
        String(e.currency || '').toUpperCase()
      )) return false;

      if (
        String(e.impact || '').toLowerCase() !== 'high'
      ) return false;

      const t = Date.parse(e.datetime);

      if (!Number.isFinite(t)) return true;

      const delta = (t - now) / 60000;

      return (
        delta >= -NEWS_AFTER_MIN &&
        delta <= NEWS_BEFORE_MIN
      );
    });

    return {
      blocked: Boolean(event),
      reason: event?.event || null,
      verified: true
    };

  } catch (_) {
    return {
      blocked: true,
      reason: 'TickAtlas request failed',
      verified: false
    };
  }
}

/* MARKET STRUCTURE */

function findPivots(bars, endIndex = bars.length - 1, strength = 2) {
  const highs = [];
  const lows = [];
  const end = Math.min(endIndex, bars.length - 1);

  for (let i = strength; i <= end - strength; i++) {
    let isHigh = true;
    let isLow = true;

    for (let j = 1; j <= strength; j++) {
      if (
        bars[i].high <= bars[i - j].high ||
        bars[i].high <= bars[i + j].high
      ) isHigh = false;

      if (
        bars[i].low >= bars[i - j].low ||
        bars[i].low >= bars[i + j].low
      ) isLow = false;
    }

    if (isHigh) highs.push({ index: i, price: bars[i].high });
    if (isLow) lows.push({ index: i, price: bars[i].low });
  }

  return { highs, lows };
}

function analyzeStructure(bars, endIndex = bars.length - 1) {
  const pivots = findPivots(bars, endIndex, 2);
  const highs = pivots.highs;
  const lows = pivots.lows;
  const last = bars[endIndex];

  if (!last || highs.length < 2 || lows.length < 2) {
    return {
      trend: 'UNKNOWN',
      bos: 'NONE',
      choch: 'NONE',
      lastHigh: null,
      lastLow: null,
      equalHighs: false,
      equalLows: false,
      sweepHigh: false,
      sweepLow: false,
      support: null,
      resistance: null
    };
  }

  const h1 = highs[highs.length - 1];
  const h0 = highs[highs.length - 2];
  const l1 = lows[lows.length - 1];
  const l0 = lows[lows.length - 2];

  const higherHigh = h1.price > h0.price;
  const higherLow = l1.price > l0.price;
  const lowerHigh = h1.price < h0.price;
  const lowerLow = l1.price < l0.price;

  const trend =
    higherHigh && higherLow ? 'BULLISH' :
    lowerHigh && lowerLow ? 'BEARISH' :
    'RANGING';

  const bos =
    last.close > h1.price ? 'BULLISH' :
    last.close < l1.price ? 'BEARISH' :
    'NONE';

  let choch = 'NONE';

  if (trend === 'BULLISH' && last.close < l1.price) {
    choch = 'BEARISH';
  }

  if (trend === 'BEARISH' && last.close > h1.price) {
    choch = 'BULLISH';
  }

  const equalTolerance = Math.max(
    Math.abs(last.close) * 0.0005,
    0.00000001
  );

  const equalHighs =
    Math.abs(h1.price - h0.price) <= equalTolerance;

  const equalLows =
    Math.abs(l1.price - l0.price) <= equalTolerance;

  return {
    trend,
    bos,
    choch,
    higherHigh,
    higherLow,
    lowerHigh,
    lowerLow,
    lastHigh: h1.price,
    lastLow: l1.price,
    equalHighs,
    equalLows,
    sweepHigh: last.high > h1.price && last.close < h1.price,
    sweepLow: last.low < l1.price && last.close > l1.price,
    support: l1.price,
    resistance: h1.price
  };
}

/* CANDLE CONFIRMATION */

function candleAnalysis(bars) {
  if (bars.length < 3) {
    return {
      pattern: 'NONE',
      bullish: false,
      bearish: false,
      displacement: 'NONE'
    };
  }

  const p = bars[bars.length - 2];
  const c = bars[bars.length - 1];

  const body = Math.abs(c.close - c.open);
  const range = Math.max(c.high - c.low, 0.00000001);
  const upperWick = c.high - Math.max(c.open, c.close);
  const lowerWick = Math.min(c.open, c.close) - c.low;

  const bullishEngulfing =
    p.close < p.open &&
    c.close > c.open &&
    c.open <= p.close &&
    c.close >= p.open;

  const bearishEngulfing =
    p.close > p.open &&
    c.close < c.open &&
    c.open >= p.close &&
    c.close <= p.open;

  const bullishRejection =
    lowerWick > body * 2 &&
    lowerWick > upperWick * 1.5 &&
    c.close > c.open;

  const bearishRejection =
    upperWick > body * 2 &&
    upperWick > lowerWick * 1.5 &&
    c.close < c.open;

  const bullish = bullishEngulfing || bullishRejection;
  const bearish = bearishEngulfing || bearishRejection;

  let pattern = 'NONE';

  if (bullishEngulfing) pattern = 'BULLISH ENGULFING';
  else if (bearishEngulfing) pattern = 'BEARISH ENGULFING';
  else if (bullishRejection) pattern = 'BULLISH REJECTION';
  else if (bearishRejection) pattern = 'BEARISH REJECTION';

  const previous = bars.slice(-15, -1);
  const averageRange = previous.reduce(
    (sum, b) => sum + b.high - b.low,
    0
  ) / Math.max(1, previous.length);

  const displacement =
    body > averageRange * 1.2 && body / range >= 0.65
      ? (c.close > c.open ? 'BULLISH' : 'BEARISH')
      : 'NONE';

  return { pattern, bullish, bearish, displacement };
}

/* FAIR VALUE GAP
   A gap must form before the latest candle.
   The latest candle must return to the previously formed gap
   before it can be called a retest.
*/

function analyzeFVG(bars, lookback = 30) {
  const n = bars.length;

  if (n < 4) {
    return {
      direction: 'NONE',
      retest: false,
      low: null,
      high: null,
      middleDisplacement: false
    };
  }

  const latest = bars[n - 1];

  // Search previously formed gaps, never treating the
  // formation candle itself as a retest.
  const start = Math.max(2, n - lookback);

  for (let i = n - 2; i >= start; i--) {
    const left = bars[i - 2];
    const middle = bars[i];
    const formation = bars[i];

    if (formation.low > left.high) {
      const low = left.high;
      const high = formation.low;

      // A later candle must overlap the gap.
      const retest =
        latest.low <= high &&
        latest.high >= low;

      if (retest) {
        return {
          direction: 'BULLISH',
          low,
          high,
          retest: true,
          formedAt: formation.time,
          middleDisplacement: middle.close > middle.open
        };
      }
    }

    if (formation.high < left.low) {
      const low = formation.high;
      const high = left.low;

      const retest =
        latest.high >= low &&
        latest.low <= high;

      if (retest) {
        return {
          direction: 'BEARISH',
          low,
          high,
          retest: true,
          formedAt: formation.time,
          middleDisplacement: middle.close < middle.open
        };
      }
    }
  }

  // Check whether the latest candle itself has just formed
  // a new gap. It is not a retest.
  const a = bars[n - 3];
  const b = bars[n - 2];
  const c = bars[n - 1];

  if (c.low > a.high) {
    return {
      direction: 'BULLISH',
      low: a.high,
      high: c.low,
      retest: false,
      formedAt: c.time,
      middleDisplacement: b.close > b.open
    };
  }

  if (c.high < a.low) {
    return {
      direction: 'BEARISH',
      low: c.high,
      high: a.low,
      retest: false,
      formedAt: c.time,
      middleDisplacement: b.close < b.open
    };
  }

  return {
    direction: 'NONE',
    retest: false,
    low: null,
    high: null,
    middleDisplacement: false
  };
}

/* SIGNAL SCORING */

function calculateScore(
  side,
  h1Trend,
  structure,
  candle,
  fvg,
  rsiValue,
  price,
  atrValue
) {
  const reasons = [];
  let score = 0;

  if (h1Trend === side) {
    score += 1;
    reasons.push('H1 EMA200 direction agrees');
  }

  if (
    structure.bos === side ||
    structure.choch === side
  ) {
    score += 2;
    reasons.push('M15 BOS / CHoCH confirms direction');
  } else if (structure.trend === side) {
    score += 1;
    reasons.push('M15 swing structure agrees');
  }

  if (
    (side === 'BULLISH' && structure.sweepLow) ||
    (side === 'BEARISH' && structure.sweepHigh)
  ) {
    score += 2;
    reasons.push('Liquidity sweep and rejection');
  }

  const nearSupport =
    structure.support !== null &&
    Math.abs(price - structure.support) <= atrValue * 0.5;

  const nearResistance =
    structure.resistance !== null &&
    Math.abs(price - structure.resistance) <= atrValue * 0.5;

  if (
    (side === 'BULLISH' && nearSupport) ||
    (side === 'BEARISH' && nearResistance)
  ) {
    score += 1;
    reasons.push('Price near aligned support / resistance');
  }

  if (candle.displacement === side) {
    score += 1;
    reasons.push('M5 displacement');
  }

  if (fvg.direction === side && fvg.retest) {
    score += 1;
    reasons.push('M5 fair-value gap retest');
  }

  if (
    (side === 'BULLISH' && candle.bullish) ||
    (side === 'BEARISH' && candle.bearish)
  ) {
    score += 1;
    reasons.push('M5 candlestick confirmation');
  }

  if (
    (side === 'BULLISH' && rsiValue > 50 && rsiValue < 75) ||
    (side === 'BEARISH' && rsiValue < 50 && rsiValue > 25)
  ) {
    score += 1;
    reasons.push('RSI 14 confirms momentum');
  }

  return { score, maximumScore: 10, reasons };
}

/* SIGNAL GENERATOR */

function makeSignal(bars5, bars15, bars1h, symbol, news) {
  const lastBar = bars5.at(-1);

  const base = {
    symbol,
    signal: 'WAIT',
    trend: 'UNKNOWN',
    h1Trend: 'UNKNOWN',
    structure: null,
    liquidity: null,
    candlePattern: 'NONE',
    fvg: null,
    score: 0,
    maximumScore: 10,
    minimumScore: MIN_SCORE,
    reasons: [],
    price: lastBar?.close ?? null,
    rsi: null,
    atr: null,
    entry: null,
    stopLoss: null,
    takeProfit: null,
    riskReward: '1:1.33',
    timeframe: 'H1 trend / M15 structure / M5 entry',
    newsBlocked: news.blocked,
    newsReason: news.reason,
    newsVerified: news.verified,
    barTime: lastBar?.time ?? null,
    updated: new Date().toISOString(),
    execution: 'SIGNAL + MANUAL APPROVAL ONLY',
    candles: {
      M5: bars5.length,
      M15: bars15.length,
      H1: bars1h.length
    }
  };

  if (bars5.length < 35 || bars15.length < 30) {
    return {
      ...base,
      reasons: ['Insufficient M5/M15 candles']
    };
  }

  if (bars1h.length < EMA_PERIOD) {
    return {
      ...base,
      reasons: [
        `Insufficient closed H1 candles for EMA ${EMA_PERIOD}`,
        'Signal remains WAIT until enough H1 history is available'
      ]
    };
  }

  const closes5 = bars5.map(b => b.close);
  const closes1h = bars1h.map(b => b.close);

  const currentRSI = rsi(closes5);
  const currentATR = atr(bars5);
  const h1EMA = ema(closes1h, EMA_PERIOD);
  const price = closes5.at(-1);

  if (
    ![currentRSI, currentATR, h1EMA, price].every(Number.isFinite) ||
    currentATR <= 0
  ) {
    return {
      ...base,
      reasons: ['Indicator calculation incomplete']
    };
  }

  const h1Close = bars1h.at(-1).close;

  const h1Trend =
    h1Close > h1EMA ? 'BULLISH' :
    h1Close < h1EMA ? 'BEARISH' :
    'NEUTRAL';

  const structure = analyzeStructure(bars15);
  const candle = candleAnalysis(bars5);
  const fvg = analyzeFVG(bars5);

  const buyScore = calculateScore(
    'BULLISH',
    h1Trend,
    structure,
    candle,
    fvg,
    currentRSI,
    price,
    currentATR
  );

  const sellScore = calculateScore(
    'BEARISH',
    h1Trend,
    structure,
    candle,
    fvg,
    currentRSI,
    price,
    currentATR
  );

  const volatile = currentATR / price >= 0.0005;

  let signal = 'WAIT';
  let chosen = null;

  if (!news.blocked && news.verified && volatile) {
    if (h1Trend === 'BULLISH' && buyScore.score >= MIN_SCORE) {
      signal = 'BUY';
      chosen = buyScore;
    } else if (
      h1Trend === 'BEARISH' &&
      sellScore.score >= MIN_SCORE
    ) {
      signal = 'SELL';
      chosen = sellScore;
    }
  }

  let entry = null;
  let stopLoss = null;
  let takeProfit = null;

  if (signal === 'BUY') {
    entry = price;
    stopLoss = entry - 1.5 * currentATR;
    takeProfit = entry + 2 * currentATR;
  }

  if (signal === 'SELL') {
    entry = price;
    stopLoss = entry + 1.5 * currentATR;
    takeProfit = entry - 2 * currentATR;
  }

  let reasons;

  if (chosen) {
    reasons = chosen.reasons;
  } else if (!news.verified || news.blocked) {
    reasons = ['News protection: trading blocked or not verified'];
  } else if (!volatile) {
    reasons = ['ATR volatility filter not satisfied'];
  } else if (h1Trend === 'NEUTRAL') {
    reasons = ['H1 trend is neutral'];
  } else {
    reasons = [`Confirmation score below ${MIN_SCORE}/10`];
  }

  if (!news.verified) {
    reasons.push('News could not be verified: fail-closed WAIT');
  }

  return {
    ...base,
    signal,
    trend: structure.trend,
    h1Trend,
    h1EMA200: Number(h1EMA.toFixed(6)),
    structure,
    liquidity: {
      equalHighs: structure.equalHighs,
      equalLows: structure.equalLows,
      sweepHigh: structure.sweepHigh,
      sweepLow: structure.sweepLow
    },
    candlePattern: candle.pattern,
    displacement: candle.displacement,
    fvg,
    score: chosen
      ? chosen.score
      : Math.max(buyScore.score, sellScore.score),
    reasons,
    price,
    rsi: Number(currentRSI.toFixed(2)),
    atr: Number(currentATR.toFixed(6)),
    entry,
    stopLoss,
    takeProfit,
    barTime: lastBar.time
  };
}

async function getSignal(symbol) {
  const [news, b5, b15, b1h] = await Promise.all([
    checkHighImpactNews(symbol),
    getBars('5M', symbol, 300),
    getBars('15M', symbol, 300),
    getBars('1H', symbol, 300)
  ]);

  const signal = makeSignal(b5, b15, b1h, symbol, news);

  updatePaperTrade(signal, b5);

  return signal;
}

/* PAPER TRADE TRACKER */

function updatePaperTrade(signal, bars) {
  const key = signal.symbol;

  const active = paperTrades.find(
    t => t.symbol === key && t.status === 'OPEN'
  );

  if (active) {
    const unseen = bars.filter(
      b => b.time > active.lastCheckedBarTime
    );

    for (const b of unseen) {
      const hitSL = active.side === 'BUY'
        ? b.low <= active.sl
        : b.high >= active.sl;

      const hitTP = active.side === 'BUY'
        ? b.high >= active.tp
        : b.low <= active.tp;

      if (hitSL || hitTP) {
        const outcome = hitSL ? 'LOSS' : 'WIN';

        active.status = outcome;
        active.exit = hitSL ? active.sl : active.tp;
        active.closedAt = new Date().toISOString();
        active.exitBarTime = b.time;
        active.lastCheckedBarTime = b.time;
        break;
      }

      active.lastCheckedBarTime = b.time;
    }
  }

  if (signal.signal === 'WAIT' || !signal.entry) return;

  if (
    paperTrades.some(
      t => t.symbol === key && t.status === 'OPEN'
    )
  ) return;

  const last = lastPaperSignal.get(key);

  if (last === signal.barTime) return;

  lastPaperSignal.set(key, signal.barTime);

  paperTrades.push({
    id: `${key}-${signal.barTime}`,
    symbol: key,
    side: signal.signal,
    entry: signal.entry,
    sl: signal.stopLoss,
    tp: signal.takeProfit,
    score: signal.score,
    status: 'OPEN',
    openedAt: new Date().toISOString(),
    barTime: signal.barTime,
    lastCheckedBarTime: signal.barTime
  });

  if (paperTrades.length > MAX_LOG) {
    paperTrades.splice(0, paperTrades.length - MAX_LOG);
  }
}

/* PERFORMANCE METRICS
   Uses each trade's actual entry, SL and TP to calculate R.
   Open trades are excluded from closed-trade performance.
*/

function tradeR(t) {
  const risk = Math.abs(t.entry - t.sl);

  if (!Number.isFinite(risk) || risk <= 0) return 0;

  if (t.status === 'LOSS') return -1;

  if (t.status === 'WIN') {
    const reward = Math.abs(t.tp - t.entry);
    return reward / risk;
  }

  return 0;
}

function metrics(trades) {
  const closed = trades.filter(
    t => t.status === 'WIN' || t.status === 'LOSS'
  );

  const open = trades.filter(t => t.status === 'OPEN').length;

  const wins = closed.filter(t => t.status === 'WIN').length;
  const losses = closed.filter(t => t.status === 'LOSS').length;

  const returns = closed.map(tradeR);

  let equity = 0;
  let peak = 0;
  let maxDD = 0;

  for (const value of returns) {
    equity += value;
    peak = Math.max(peak, equity);
    maxDD = Math.max(maxDD, peak - equity);
  }

  const grossProfit = returns
    .filter(v => v > 0)
    .reduce((a, b) => a + b, 0);

  const grossLoss = Math.abs(
    returns.filter(v => v < 0)
      .reduce((a, b) => a + b, 0)
  );

  const netR = returns.reduce((a, b) => a + b, 0);

  return {
    trades: closed.length,
    open,
    wins,
    losses,

    winRate: closed.length
      ? Number((wins / closed.length * 100).toFixed(2))
      : null,

    profitFactor: grossLoss > 0
      ? Number((grossProfit / grossLoss).toFixed(3))
      : grossProfit > 0 ? null : 0,

    grossProfitR: Number(grossProfit.toFixed(4)),
    grossLossR: Number(grossLoss.toFixed(4)),
    netR: Number(netR.toFixed(4)),
    maxDrawdownR: Number(maxDD.toFixed(4)),

    expectancyR: closed.length
      ? Number((netR / closed.length).toFixed(4))
      : null
  };
}

function metricsBySymbol(trades) {
  return Object.fromEntries(
    SYMBOLS.map(symbol => [
      symbol,
      metrics(trades.filter(t => t.symbol === symbol))
    ])
  );
}

/* HISTORICAL BACKTEST
   1. Signal is calculated after the M5 candle closes.
   2. M15/H1 history includes only candles closed by that time.
   3. Entry is the NEXT M5 candle OPEN.
   4. SL and TP use ATR from the signal candle.
   5. SL wins if SL and TP are touched in the same candle.
   6. No overlapping positions are counted.
   7. Unfinished positions are reported as OPEN.
*/

function backtest(b5, b15, b1h, symbol) {
  const trades = [];
  let signalsFound = 0;
  let skippedWhileInTrade = 0;

  for (let i = 35; i < b5.length - 1; i++) {
    const signalBar = b5[i];
    const signalCloseTime =
      signalBar.time + INTERVALS['5M'];

    const hist5 = b5.slice(0, i + 1);

    const hist15 = b15.filter(
      b => b.time + INTERVALS['15M'] <= signalCloseTime
    );

    const hist1h = b1h.filter(
      b => b.time + INTERVALS['1H'] <= signalCloseTime
    );

    if (
      hist15.length < 30 ||
      hist1h.length < EMA_PERIOD
    ) continue;

    // Historical news is deliberately not simulated.
    // This is disclosed in the backtest report.
    const historicalNews = {
      blocked: false,
      verified: true,
      reason: 'Historical news filter not simulated'
    };

    const s = makeSignal(
      hist5,
      hist15,
      hist1h,
      symbol,
      historicalNews
    );

    if (!['BUY', 'SELL'].includes(s.signal)) continue;

    signalsFound++;

    const side = s.signal;

    // The next M5 candle's OPEN is the simulated entry.
    const entryBar = b5[i + 1];
    const entry = entryBar.open;

    const riskDistance = 1.5 * s.atr;
    const rewardDistance = 2 * s.atr;

    if (
      !Number.isFinite(entry) ||
      !Number.isFinite(riskDistance) ||
      !Number.isFinite(rewardDistance) ||
      riskDistance <= 0
    ) continue;

    const sl = side === 'BUY'
      ? entry - riskDistance
      : entry + riskDistance;

    const tp = side === 'BUY'
      ? entry + rewardDistance
      : entry - rewardDistance;

    let result = 'OPEN';
    let exit = null;
    let exitTime = null;
    let exitIndex = b5.length - 1;

    // Start checking from the entry candle itself.
    for (let j = i + 1; j < b5.length; j++) {
      const bar = b5[j];

      const hitSL = side === 'BUY'
        ? bar.low <= sl
        : bar.high >= sl;

      const hitTP = side === 'BUY'
        ? bar.high >= tp
        : bar.low <= tp;

      if (hitSL || hitTP) {
        // Conservative rule when both are touched.
        result = hitSL ? 'LOSS' : 'WIN';
        exit = hitSL ? sl : tp;
        exitTime = bar.time;
        exitIndex = j;
        break;
      }
    }

    trades.push({
      symbol,
      side,
      score: s.score,
      entry,
      sl,
      tp,
      riskDistance,
      rewardDistance,
      status: result,
      exit,
      openedAt: new Date(entryBar.time).toISOString(),
      signalAt: new Date(signalBar.time).toISOString(),
      closedAt: exitTime
        ? new Date(exitTime).toISOString()
        : null,
      exitBarTime: exitTime,
      rMultiple: result === 'OPEN'
        ? null
        : result === 'WIN'
          ? rewardDistance / riskDistance
          : -1
    });

    if (result === 'OPEN') {
      // The remaining historical window cannot close this trade.
      // No later trades are counted after this unfinished position.
      break;
    }

    // Do not allow another signal while this position was open.
    const skipped = Math.max(0, exitIndex - i - 1);
    skippedWhileInTrade += skipped;

    // The next iteration begins after the exit candle.
    i = exitIndex;
  }

  const stats = metrics(trades);

  const closedTrades = trades.filter(
    t => t.status !== 'OPEN'
  );

  return {
    strategy:
      'H1 EMA200 + M15 STRUCTURE/LIQUIDITY + M5 CONFIRMATION',

    symbol,

    period: {
      from: b5[0]
        ? new Date(b5[0].time).toISOString()
        : null,
      to: b5.at(-1)
        ? new Date(b5.at(-1).time).toISOString()
        : null
    },

    bars: {
      M5: b5.length,
      M15: b15.length,
      H1: b1h.length
    },

    minimumScore: MIN_SCORE,
    emaPeriod: EMA_PERIOD,

    executionModel: {
      signal: 'After M5 candle close',
      entry: 'Next M5 candle open',
      stopLoss: '1.5 x signal ATR',
      takeProfit: '2.0 x signal ATR',
      sameCandleSLTP: 'SL counted first',
      overlappingTrades: 'Prevented',
      unfinishedTrades: 'Reported as OPEN'
    },

    signalsFound,
    skippedWhileInTrade,

    historicalNewsTested: false,

    disclaimer:
      'This tests only the returned candle window. Historical TickAtlas news events, spread, commissions, funding, fees and slippage are not included. Entry is simulated at the next M5 candle open. If SL and TP touch in one candle, SL is counted first. A short sample is not proof of profitability.',

    sampleWarning:
      closedTrades.length < 30
        ? 'Fewer than 30 closed trades: sample is too small for a reliable performance conclusion.'
        : closedTrades.length < 100
          ? 'Fewer than 100 closed trades: results remain preliminary.'
          : 'Evaluate out-of-sample and forward paper results before considering live use.',

    ...stats,

    bySide: {
      BUY: metrics(trades.filter(t => t.side === 'BUY')),
      SELL: metrics(trades.filter(t => t.side === 'SELL'))
    },

    trades: trades.slice(-100)
  };
}

/* HEALTH */

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    mode: 'SIGNAL / PAPER ONLY',
    strategy: 'H1 EMA200 + M15 STRUCTURE + M5 ENTRY',
    symbols: SYMBOLS,
    ordersEnabled: false,
    serverTime: new Date().toISOString()
  });
});

/* NEWS TEST */

app.get('/api/news-test', async (req, res) => {
  const s = validSymbol(req.query.symbol)
    ? req.query.symbol
    : 'BTC/USD';

  const n = await checkHighImpactNews(s);

  res.status(n.verified ? 200 : 503).json({
    ok: n.verified,
    symbol: s,
    ...n
  });
});

app.get('/api/news-check-test', async (req, res) => {
  const s = validSymbol(req.query.symbol)
    ? req.query.symbol
    : 'BTC/USD';

  const n = await checkHighImpactNews(s);

  res.status(n.verified ? 200 : 503).json({
    ok: n.verified,
    symbol: s,
    newsBlocked: n.blocked,
    reason: n.reason,
    execution: 'NO ORDERS PLACED'
  });
});

/* SIGNAL */

app.get('/api/signal', async (req, res) => {
  const symbol = req.query.symbol || 'BTC/USD';

  if (!validSymbol(symbol)) {
    return res.status(400).json({
      connected: false,
      signal: 'WAIT',
      error: 'Unsupported symbol'
    });
  }

  try {
    res.json({
      connected: true,
      ...await getSignal(symbol)
    });
  } catch (e) {
    res.status(503).json({
      connected: false,
      signal: 'WAIT',
      error: e.message
    });
  }
});

/* CANDLES */

app.get('/api/candles', async (req, res) => {
  const symbol = req.query.symbol || 'BTC/USD';

  const tf = ['5M', '15M', '1H'].includes(req.query.timeframe)
    ? req.query.timeframe
    : '5M';

  if (!validSymbol(symbol)) {
    return res.status(400).json({
      error: 'Unsupported symbol'
    });
  }

  try {
    const bars = await getBars(tf, symbol, 300);

    res.json({
      symbol,
      timeframe: tf,
      bars: bars.map(b => ({
        time: Math.floor(b.time / 1000),
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close
      }))
    });

  } catch (e) {
    res.status(503).json({
      error: e.message,
      bars: []
    });
  }
});

/* BACKTEST */

app.get('/api/backtest', async (req, res) => {
  const symbol = req.query.symbol || 'BTC/USD';

  if (!validSymbol(symbol)) {
    return res.status(400).json({
      error: 'Unsupported symbol'
    });
  }

  try {
    const [b5, b15, b1h] = await Promise.all([
      getBars('5M', symbol, 500),
      getBars('15M', symbol, 500),
      getBars('1H', symbol, 500)
    ]);

    res.json(backtest(b5, b15, b1h, symbol));

  } catch (e) {
    res.status(503).json({
      error: e.message,
      signal: 'WAIT'
    });
  }
});

/* PAPER STATISTICS */

app.get('/api/paper', (req, res) => {
  res.json({
    mode: 'IN-MEMORY PAPER SIMULATION',

    warning:
      'Paper records reset when Render restarts or redeploys. Polling runs when dashboard requests signals. Paper entries are simulated at the signal candle close and are not the historical backtest.',

    metrics: metrics(paperTrades),
    bySymbol: metricsBySymbol(paperTrades),
    trades: paperTrades.slice(-100)
  });
});

/* HISTORY */

app.get('/api/history', (req, res) => {
  res.json({
    decisions: decisions.slice(-100),
    paperTrades: paperTrades.slice(-100)
  });
});

/* MANUAL DECISION LOG ONLY */

app.post('/api/decision', (req, res) => {
  const { symbol, decision, signal, barTime } = req.body || {};

  if (
    !validSymbol(symbol) ||
    !['APPROVED', 'REJECTED'].includes(decision) ||
    !['BUY', 'SELL', 'WAIT'].includes(signal)
  ) {
    return res.status(400).json({
      ok: false,
      error: 'Invalid decision'
    });
  }

  const item = {
    symbol,
    decision,
    signal,
    barTime: Number(barTime) || null,
    at: new Date().toISOString(),
    execution: 'LOG ONLY - NO ORDER PLACED'
  };

  decisions.push(item);

  if (decisions.length > MAX_LOG) decisions.shift();

  res.json({ ok: true, item });
});

/* =========================================================
   UNIVERSAL SIGNAL PRO — ONE-PASTE MULTI-INSTRUMENT ALERTS
   Scans all registered symbols.
   BUY / SELL alerts only. No automatic trading.
========================================================= */

const ALERT_SCAN_INTERVAL = 30000;
const ALERT_CACHE_MS = 20000;
const ALERT_MAX_CANDLE_AGE_MS = 10 * 60 * 1000;

let alertScanCache = null;
let alertScanTime = 0;
let alertScanRunning = null;

/* Scan every registered instrument in small batches. */

async function runUniversalAlertScan() {
  const signals = [];
  const errors = [];

  for (let i = 0; i < SYMBOLS.length; i += 3) {
    const batch = SYMBOLS.slice(i, i + 3);

    const results = await Promise.allSettled(
      batch.map(symbol => getSignal(symbol))
    );

    results.forEach((result, index) => {
      if (result.status === 'fulfilled') {
        const s = result.value;

        const candleCloseTime =
          Number(s.barTime) + INTERVALS['5M'];

        const candleAge =
          Date.now() - candleCloseTime;

        const fresh =
          Number.isFinite(candleAge) &&
          candleAge >= 0 &&
          candleAge <= ALERT_MAX_CANDLE_AGE_MS;

        const validPrices = [
          s.entry,
          s.stopLoss,
          s.takeProfit
        ].every(v => Number.isFinite(Number(v)));

        const eligible =
          fresh &&
          ['BUY', 'SELL'].includes(s.signal) &&
          Number(s.score) >= MIN_SCORE &&
          s.newsVerified === true &&
          s.newsBlocked === false &&
          validPrices &&
          Number.isFinite(Number(s.barTime));

        signals.push({
          ...s,
          alertEligible: eligible,
          alertFresh: fresh,
          alertReason: !fresh
            ? 'Stale or unavailable M5 candle'
            : !s.newsVerified || s.newsBlocked
              ? 'News protection not cleared'
              : !validPrices
                ? 'Invalid entry or risk levels'
                : !['BUY', 'SELL'].includes(s.signal)
                  ? 'No qualifying signal'
                  : Number(s.score) < MIN_SCORE
                    ? 'Score below minimum'
                    : 'Qualified'
        });

      } else {
        errors.push({
          symbol: batch[index],
          error: result.reason?.message || 'Scan failed'
        });
      }
    });
  }

  return {
    updated: new Date().toISOString(),
    totalSymbols: SYMBOLS.length,
    symbolsScanned: signals.length,
    signals,
    errors
  };
}

/* Scanner API with cache and overlapping-request protection. */

app.get('/api/signals', async (req, res) => {
  try {
    if (
      alertScanCache &&
      Date.now() - alertScanTime < ALERT_CACHE_MS
    ) {
      return res.json({
        connected: true,
        cached: true,
        ...alertScanCache
      });
    }

    if (!alertScanRunning) {
      alertScanRunning = runUniversalAlertScan()
        .then(result => {
          alertScanCache = result;
          alertScanTime = Date.now();
          return result;
        })
        .finally(() => {
          alertScanRunning = null;
        });
    }

    const result = await alertScanRunning;

    res.json({
      connected: true,
      cached: false,
      ...result
    });

  } catch (e) {
    res.status(503).json({
      connected: false,
      error: e.message,
      signals: [],
      symbolsScanned: 0,
      totalSymbols: SYMBOLS.length
    });
  }
});

/* Automatically inject the alert panel and browser code
   into the existing dashboard. No other HTML edits needed. */

const ALERT_PANEL_HTML = `
<div class="card" id="universalAlertCard">
  <b>ALL-INSTRUMENT BUY / SELL ALERTS</b>

  <p class="muted">
    Monitoring all registered instruments.
    Minimum score: ${MIN_SCORE}/10.
    News verification and candle freshness required.
  </p>

  <button id="universalEnableAlerts" class="buy">
    ENABLE PHONE ALERTS + SOUND
  </button>

  <div id="universalAlertStatus" class="muted">
    Scanner starting...
  </div>

  <div id="universalAlertList" class="muted">
    No new qualifying signals.
  </div>
</div>
`;

const ALERT_CLIENT_SCRIPT = String.raw`
(function () {
  'use strict';

  const alertButton =
    document.getElementById('universalEnableAlerts');

  const alertStatus =
    document.getElementById('universalAlertStatus');

  const alertList =
    document.getElementById('universalAlertList');

  if (!alertButton || !alertStatus || !alertList) return;

  let enabled = false;
  let audioContext = null;
  let scanning = false;

  let notified = new Set();

  try {
    notified = new Set(JSON.parse(
      localStorage.getItem('universalProAlertHistory') || '[]'
    ));
  } catch (e) {
    notified = new Set();
  }

  function signalKey(s) {
    return [
      s.symbol,
      s.signal,
      s.barTime
    ].join('|');
  }

  function saveHistory() {
    try {
      localStorage.setItem(
        'universalProAlertHistory',
        JSON.stringify(Array.from(notified).slice(-300))
      );
    } catch (e) {}
  }

  function playSound() {
    if (!enabled || !audioContext) return;
    if (audioContext.state !== 'running') return;

    const oscillator = audioContext.createOscillator();
    const gain = audioContext.createGain();

    oscillator.type = 'sine';
    oscillator.frequency.value = 850;

    gain.gain.setValueAtTime(
      0.18,
      audioContext.currentTime
    );

    gain.gain.exponentialRampToValueAtTime(
      0.001,
      audioContext.currentTime + 0.7
    );

    oscillator.connect(gain);
    gain.connect(audioContext.destination);

    oscillator.start();
    oscillator.stop(audioContext.currentTime + 0.7);
  }

  function displayAlert(s) {
    const message =
      s.symbol + ' — ' + s.signal +
      ' | Entry: ' + s.entry +
      ' | SL: ' + s.stopLoss +
      ' | TP: ' + s.takeProfit +
      ' | Score: ' + s.score + '/10';

    const item = document.createElement('div');
    item.className = 'stat';
    item.style.marginTop = '8px';
    item.textContent =
      new Date().toLocaleTimeString() + ' — ' + message;

    alertList.prepend(item);

    while (alertList.children.length > 10) {
      alertList.removeChild(alertList.lastChild);
    }

    playSound();

    if (
      'Notification' in window &&
      Notification.permission === 'granted'
    ) {
      try {
        new Notification(
          'UNIVERSAL SIGNAL PRO — ' + s.signal,
          {
            body: message,
            tag: signalKey(s),
            requireInteraction: true
          }
        );
      } catch (e) {}
    }
  }

  async function enableAlerts() {
    try {
      const AudioClass =
        window.AudioContext || window.webkitAudioContext;

      if (AudioClass && !audioContext) {
        audioContext = new AudioClass();
      }

      if (
        audioContext &&
        audioContext.state === 'suspended'
      ) {
        await audioContext.resume();
      }

      let permission = 'unsupported';

      if ('Notification' in window) {
        permission = Notification.permission;

        if (permission === 'default') {
          permission = await Notification.requestPermission();
        }
      }

      enabled = true;

      if (permission === 'granted') {
        alertStatus.textContent =
          'ACTIVE — phone notifications and sound enabled.';
      } else {
        alertStatus.textContent =
          'ACTIVE — sound enabled; phone notifications not permitted.';
      }

      playSound();
      scanSignals();

    } catch (e) {
      alertStatus.textContent =
        'Activation error: ' + e.message;
    }
  }

  async function scanSignals() {
    if (scanning) return;

    scanning = true;

    try {
      const response = await fetch('/api/signals', {
        cache: 'no-store'
      });

      const data = await response.json();

      if (!response.ok || !data.connected) {
        throw new Error(data.error || 'Scanner unavailable');
      }

      alertStatus.textContent =
        'SCANNING ' + data.symbolsScanned +
        '/' + data.totalSymbols +
        ' instruments · ' +
        new Date(data.updated).toLocaleTimeString() +
        (enabled ? ' · ALERTS ACTIVE' : ' · TAP TO ENABLE ALERTS');

      const qualified = (data.signals || []).filter(
        s => s.alertEligible === true
      );

      if (!enabled) {
        if (!qualified.length && !alertList.children.length) {
          alertList.textContent =
            'Monitoring. No qualifying BUY/SELL signals yet.';
        }
        return;
      }

      for (const s of qualified) {
        const key = signalKey(s);

        if (notified.has(key)) continue;

        notified.add(key);
        saveHistory();
        displayAlert(s);
      }

      if (!qualified.length && !alertList.children.length) {
        alertList.textContent =
          'No qualifying BUY/SELL signals. Monitoring continues.';
      }

    } catch (e) {
      alertStatus.textContent =
        'SCANNER ERROR — ' + e.message;

    } finally {
      scanning = false;
    }
  }

  alertButton.addEventListener('click', enableAlerts);

  scanSignals();
  setInterval(scanSignals, 30000);

})();
`;

/* Middleware inserts the alert interface into the existing
   dashboard response without changing its original source. */

app.use((req, res, next) => {
  if (req.path !== '/') return next();

  const originalSend = res.send;

  res.send = function (body) {
    if (
      typeof body === 'string' &&
      body.includes('</main>') &&
      body.includes('</body>')
    ) {
      body = body.replace(
        '</main>',
        ALERT_PANEL_HTML + '</main>'
      );

      body = body.replace(
        '</body>',
        '<script>' + ALERT_CLIENT_SCRIPT +
        '</script></body>'
      );
    }

    return originalSend.call(this, body);
  };

  next();
});

/* MOBILE DASHBOARD */

app.get('/', (req, res) => {
  res.type('html').send(`<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Universal Signal Pro</title>

<script src="https://unpkg.com/lightweight-charts@4.2.2/dist/lightweight-charts.standalone.production.js"></script>

<style>
*{box-sizing:border-box}
body{margin:0;padding:14px;background:#0d1523;color:#edf3ff;font:14px Arial,sans-serif}
.wrap{max-width:1000px;margin:auto}
h2{color:#62c9ff;margin:5px 0}
.muted{color:#9eabc0}
.card{background:#172438;border:1px solid #263850;border-radius:12px;padding:14px;margin:12px 0}
select,button{padding:11px;border:0;border-radius:8px;font-weight:bold}
select{width:100%;background:#263850;color:white;margin:8px 0}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.row>*{flex:1}
.big{font-size:28px;font-weight:bold;margin:7px 0}
.buy{background:#159b68;color:white}
.sell{background:#c94752;color:white}
.neutral{background:#354a65;color:white}
.stats{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
.stat{background:#203149;padding:10px;border-radius:8px;overflow-wrap:anywhere}
.stat b{display:block;font-size:17px;margin-top:5px}
#chart{height:340px;width:100%}
button{margin:4px 3px 4px 0}
button:disabled{opacity:.5}
pre{white-space:pre-wrap;overflow-wrap:anywhere;color:#c5d3e8}
@media(min-width:650px){
.stats{grid-template-columns:repeat(4,minmax(0,1fr))}
}
</style>
</head>

<body>
<main class="wrap">

<h2>PRIMEXBT UNIVERSAL PRO</h2>
<div class="muted">
Market structure + liquidity · Signal + manual approval · DEMO research
</div>

<div class="card">
<div class="muted">Market data connection</div>
<div id="conn" class="big">Checking…</div>

<label>Instrument</label>
<select id="symbol">
${SYMBOLS.map(s => `<option>${s}</option>`).join('')}
</select>

<div class="row">
<button id="m5" class="neutral">M5 Chart</button>
<button id="m15" class="neutral">M15 Chart</button>
<button id="h1" class="neutral">H1 Chart</button>
</div>

<div id="chart"></div>
<div class="muted" id="chartmsg">Loading candles…</div>
</div>

<div class="card">
<div class="muted">Current signal</div>
<div id="sig" class="big">WAIT</div>
<div id="reason" class="muted">
Waiting for closed candles and verified news data
</div>

<div class="stats">
<div class="stat">H1 direction<b id="h1trend">—</b></div>
<div class="stat">M15 structure<b id="trend">—</b></div>
<div class="stat">Confirmation score<b id="score">—</b></div>
<div class="stat">M5 RSI 14<b id="rsi">—</b></div>
<div class="stat">M5 ATR 14<b id="atr">—</b></div>
<div class="stat">Last close<b id="price">—</b></div>
<div class="stat">Candlestick<b id="pattern">—</b></div>
<div class="stat">Displacement<b id="displacement">—</b></div>
<div class="stat">Liquidity sweep<b id="sweep">—</b></div>
<div class="stat">FVG<b id="fvg">—</b></div>
<div class="stat">Entry<b id="entry">—</b></div>
<div class="stat">Stop loss<b id="sl">—</b></div>
<div class="stat">Take profit<b id="tp">—</b></div>
<div class="stat">Risk / reward<b>1 : 1.33</b></div>
</div>

<p class="muted" id="reasons"></p>
<p class="muted" id="updated">Not updated</p>

<button id="approve" class="buy">
Approve signal (log only)
</button>

<button id="reject" class="sell">
Reject signal (log only)
</button>

<div id="decisionmsg" class="muted"></div>
</div>

<div class="card">
<b>Historical backtest · last available candles</b>
<p class="muted">
H1 EMA200 + M15 structure/liquidity + M5 entry confirmation.
Entries use the next M5 candle open. Overlapping trades are prevented.
Historical news and trading costs are not included.
</p>

<button id="runbt" class="neutral">Run backtest</button>
<pre id="bt">Not run yet</pre>
</div>

<div class="card">
<b>Forward paper simulation</b>
<p class="muted">
Trades are simulated from signals while this dashboard is polling.
Records reset when Render restarts or redeploys.
SL is counted first if both SL and TP are touched in one candle.
</p>
<pre id="paper">Waiting…</pre>
</div>

<div class="muted">
H1 EMA 200 · M15 swing structure, BOS/CHoCH and liquidity ·
M5 candlesticks, displacement, FVG, RSI 14 and ATR 14.
High-impact news block: 15 minutes before/after.
News verification failure means WAIT. No live orders.
</div>

</main>

<script>
const $ = id => document.getElementById(id);

let timeframe = '5M';
let chart;
let candleSeries;
let current = null;
let busy = false;
let priceLines = [];

function initChart() {
  if (!window.LightweightCharts) {
    $('chartmsg').textContent =
      'Chart library did not load. Check internet connection.';
    return;
  }

  chart = LightweightCharts.createChart($('chart'), {
    width: $('chart').clientWidth,
    height: 340,
    layout: {
      background: { color: '#172438' },
      textColor: '#d8e4f4'
    },
    grid: {
      vertLines: { color: '#263850' },
      horzLines: { color: '#263850' }
    },
    rightPriceScale: { borderColor: '#42536b' },
    timeScale: {
      borderColor: '#42536b',
      timeVisible: true
    }
  });

  candleSeries = chart.addCandlestickSeries({
    upColor: '#18b77b',
    downColor: '#e05260',
    borderVisible: false,
    wickUpColor: '#18b77b',
    wickDownColor: '#e05260'
  });

  window.addEventListener('resize', () => {
    chart.applyOptions({
      width: $('chart').clientWidth
    });
  });
}

async function loadChart() {
  if (!chart) return;

  const symbol = $('symbol').value;

  try {
    const r = await fetch(
      '/api/candles?symbol=' +
      encodeURIComponent(symbol) +
      '&timeframe=' + timeframe
    );

    const d = await r.json();

    if (!r.ok) {
      throw new Error(d.error || 'Candle request failed');
    }

    candleSeries.setData(d.bars);

    priceLines.forEach(line => {
      candleSeries.removePriceLine(line);
    });

    priceLines = [];

    const markers = [];

    if (
      current &&
      current.signal !== 'WAIT' &&
      d.bars.length &&
      current.barTime
    ) {
      const seconds = timeframe === '5M'
        ? 300
        : timeframe === '15M'
          ? 900
          : 3600;

      markers.push({
        time: Math.floor(current.barTime / (seconds * 1000)) * seconds,
        position: current.signal === 'BUY'
          ? 'belowBar'
          : 'aboveBar',
        color: current.signal === 'BUY'
          ? '#18c987'
          : '#ef5965',
        shape: current.signal === 'BUY'
          ? 'arrowUp'
          : 'arrowDown',
        text: current.signal
      });
    }

    candleSeries.setMarkers(markers);

    $('chartmsg').textContent =
      d.bars.length + ' closed candles · ' + timeframe;

    if (current && current.entry !== null) {
      const lines = [
        ['entry', '#62c9ff'],
        ['stopLoss', '#e05260'],
        ['takeProfit', '#18b77b']
      ];

      for (const [k, color] of lines) {
        if (current[k] !== null && current[k] !== undefined) {
          priceLines.push(
            candleSeries.createPriceLine({
              price: current[k],
              color,
              lineWidth: 1,
              lineStyle: 2,
              axisLabelVisible: true,
              title:
                k === 'stopLoss' ? 'SL' :
                k === 'takeProfit' ? 'TP' :
                'ENTRY'
            })
          );
        }
      }
    }

  } catch (e) {
    $('chartmsg').textContent =
      'Chart unavailable: ' + e.message;
  }
}

async function refresh() {
  if (busy) return;

  busy = true;

  try {
    const symbol = $('symbol').value;

    const r = await fetch(
      '/api/signal?symbol=' + encodeURIComponent(symbol)
    );

    const d = await r.json();
    current = d;

    if (!r.ok || !d.connected) {
      throw new Error(d.error || 'Signal unavailable');
    }

    $('conn').textContent =
      'Market candles responding · DEMO research';

    $('sig').textContent = d.signal;

    $('sig').style.color =
      d.signal === 'BUY' ? '#24d18b' :
      d.signal === 'SELL' ? '#ff6974' :
      '#edf3ff';

    $('reason').textContent =
      d.newsBlocked
        ? 'NEWS BLOCK: ' + (d.newsReason || 'unverified')
        : d.signal === 'WAIT'
          ? 'No qualifying setup. See confirmation reasons below.'
          : 'Qualifying setup detected. Manual review required.';

    $('h1trend').textContent = d.h1Trend || '—';
    $('trend').textContent = d.trend || '—';
    $('score').textContent =
      d.score + ' / ' + d.maximumScore +
      ' (minimum ' + d.minimumScore + ')';

    $('rsi').textContent = d.rsi ?? '—';
    $('atr').textContent = d.atr ?? '—';
    $('price').textContent = d.price ?? '—';
    $('pattern').textContent = d.candlePattern || '—';
    $('displacement').textContent = d.displacement || '—';

    $('sweep').textContent =
      d.liquidity
        ? d.liquidity.sweepLow
          ? 'LOW SWEEP'
          : d.liquidity.sweepHigh
            ? 'HIGH SWEEP'
            : 'NONE'
        : '—';

    $('fvg').textContent =
      d.fvg
        ? d.fvg.direction + (d.fvg.retest ? ' RETEST' : '')
        : '—';

    $('entry').textContent = d.entry ?? '—';
    $('sl').textContent = d.stopLoss ?? '—';
    $('tp').textContent = d.takeProfit ?? '—';

    $('reasons').textContent =
      'Confirmation: ' + (d.reasons || []).join(' · ');

    $('updated').textContent =
      'Updated ' + new Date(d.updated).toLocaleString() +
      ' · candle ' +
      (d.barTime ? new Date(d.barTime).toLocaleString() : '—');

    await loadChart();
    await loadPaper();

  } catch (e) {
    $('conn').textContent = 'DATA ERROR';
    $('sig').textContent = 'WAIT';
    $('reason').textContent = e.message;

  } finally {
    busy = false;
  }
}

async function loadPaper() {
  try {
    const r = await fetch('/api/paper');
    const d = await r.json();
    const m = d.metrics;

    $('paper').textContent = JSON.stringify({
      closedTrades: m.trades,
      openTrades: m.open,
      wins: m.wins,
      losses: m.losses,
      winRatePercent: m.winRate,
      profitFactor: m.profitFactor,
      netR: m.netR,
      expectancyR: m.expectancyR,
      maxDrawdownR: m.maxDrawdownR,
      bySymbol: d.bySymbol,
      warning: d.warning
    }, null, 2);

  } catch (e) {
    $('paper').textContent = e.message;
  }
}

async function decision(choice) {
  if (!current || !['BUY', 'SELL'].includes(current.signal)) {
    $('decisionmsg').textContent =
      'No BUY/SELL signal to approve or reject.';
    return;
  }

  try {
    const r = await fetch('/api/decision', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        symbol: current.symbol,
        decision: choice,
        signal: current.signal,
        barTime: current.barTime
      })
    });

    const d = await r.json();

    if (!r.ok) throw new Error(d.error);

    $('decisionmsg').textContent =
      choice + ' recorded · no order placed';

  } catch (e) {
    $('decisionmsg').textContent =
      'Could not record: ' + e.message;
  }
}

$('symbol').addEventListener('change', () => {
  current = null;
  refresh();
});

$('m5').onclick = () => {
  timeframe = '5M';
  loadChart();
};

$('m15').onclick = () => {
  timeframe = '15M';
  loadChart();
};

$('h1').onclick = () => {
  timeframe = '1H';
  loadChart();
};

$('approve').onclick = () => decision('APPROVED');
$('reject').onclick = () => decision('REJECTED');

$('runbt').onclick = async () => {
  const b = $('runbt');

  b.disabled = true;
  $('bt').textContent = 'Running backtest…';

  try {
    const r = await fetch(
      '/api/backtest?symbol=' +
      encodeURIComponent($('symbol').value)
    );

    const d = await r.json();

    if (!r.ok) throw new Error(d.error || 'Backtest failed');

    $('bt').textContent = JSON.stringify(d, null, 2);

  } catch (e) {
    $('bt').textContent =
      'Backtest unavailable: ' + e.message;

  } finally {
    b.disabled = false;
  }
};

initChart();
refresh();
setInterval(refresh, 30000);
</script>

</body>
</html>`);
});

app.listen(PORT, () => {
  console.log(`Universal Signal Pro listening on ${PORT}`);
});
