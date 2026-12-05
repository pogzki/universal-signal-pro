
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
  '15M': 900000
};

const NEWS_BEFORE_MIN = 15;
const NEWS_AFTER_MIN = 15;
const MAX_LOG = 500;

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

  if (high < low || open <= 0 || close <= 0) return null;

  return { time, open, high, low, close };
}

async function getBars(barSize, symbol, limit = 200) {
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
    throw new Error(`PrimeXBT candles HTTP ${response.status}`);
  }

  const data = await response.json();

  if (!Array.isArray(data.bars)) {
    throw new Error(
      'PrimeXBT returned an unexpected candle format (expected data.bars)'
    );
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

function makeSignal(bars5, bars15, symbol, news) {
  if (bars5.length < 35 || bars15.length < 25) {
    throw new Error('Not enough closed candles');
  }

  const closes5 = bars5.map(b => b.close);
  const closes15 = bars15.map(b => b.close);

  const currentRSI = rsi(closes5);
  const previousRSI = rsi(closes5.slice(0, -1));
  const currentATR = atr(bars5);
  const trendEMA = ema(closes15, 20);

  const price = closes5[closes5.length - 1];
  const trendPrice = closes15[closes15.length - 1];

  if (
    ![
      currentRSI,
      previousRSI,
      currentATR,
      trendEMA,
      price,
      trendPrice
    ].every(Number.isFinite) ||
    currentATR <= 0 ||
    price <= 0
  ) {
    throw new Error('Indicator calculation incomplete');
  }

  const trend =
    trendPrice > trendEMA ? 'BULLISH' :
    trendPrice < trendEMA ? 'BEARISH' :
    'NEUTRAL';

  const volatile = currentATR / price >= 0.0005;

  let signal = 'WAIT';
  let entry = null;
  let stopLoss = null;
  let takeProfit = null;

  if (
    !news.blocked &&
    volatile &&
    trend === 'BULLISH' &&
    previousRSI <= 55 &&
    currentRSI > 55
  ) {
    signal = 'BUY';
    entry = price;
    stopLoss = entry - 1.5 * currentATR;
    takeProfit = entry + 2 * currentATR;
  }

  if (
    !news.blocked &&
    volatile &&
    trend === 'BEARISH' &&
    previousRSI >= 45 &&
    currentRSI < 45
  ) {
    signal = 'SELL';
    entry = price;
    stopLoss = entry + 1.5 * currentATR;
    takeProfit = entry - 2 * currentATR;
  }

  if (news.blocked) signal = 'WAIT';

  return {
    symbol,
    signal,
    trend,
    price,
    rsi: Number(currentRSI.toFixed(2)),
    atr: Number(currentATR.toFixed(6)),
    entry,
    stopLoss,
    takeProfit,
    riskReward: '1:1.33',
    timeframe: 'M15 trend / M5 entry',
    newsBlocked: news.blocked,
    newsReason: news.reason,
    newsVerified: news.verified,
    barTime: bars5[bars5.length - 1].time,
    updated: new Date().toISOString(),
    execution: 'SIGNAL + MANUAL APPROVAL ONLY',
    candles: {
      M5: bars5.length,
      M15: bars15.length
    }
  };
}

async function getSignal(symbol) {
  const news = await checkHighImpactNews(symbol);

  const [b5, b15] = await Promise.all([
    getBars('5M', symbol, 200),
    getBars('15M', symbol, 200)
  ]);

  const s = makeSignal(b5, b15, symbol, news);

  updatePaperTrade(s, b5);

  return s;
}

function updatePaperTrade(signal, bars) {
  const key = signal.symbol;

  const active = paperTrades.find(
    t => t.symbol === key && t.status === 'OPEN'
  );

  if (active) {
    const b = bars[bars.length - 1];

    if (b.time <= active.barTime) return;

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
    }
  }

  if (signal.signal === 'WAIT' || !signal.entry) return;

  const last = lastPaperSignal.get(key);

  if (last === signal.barTime) return;

  lastPaperSignal.set(key, signal.barTime);

  if (
    paperTrades.some(
      t => t.symbol === key && t.status === 'OPEN'
    )
  ) return;

  paperTrades.push({
    id: `${key}-${signal.barTime}`,
    symbol: key,
    side: signal.signal,
    entry: signal.entry,
    sl: signal.stopLoss,
    tp: signal.takeProfit,
    status: 'OPEN',
    openedAt: new Date().toISOString(),
    barTime: signal.barTime
  });

  if (paperTrades.length > MAX_LOG) {
    paperTrades.splice(0, paperTrades.length - MAX_LOG);
  }
}

function metrics(trades) {
  const closed = trades.filter(
    t => t.status === 'WIN' || t.status === 'LOSS'
  );

  const wins = closed.filter(t => t.status === 'WIN').length;
  const losses = closed.length - wins;

  const winR = 4 / 3;

  const returns = closed.map(
    t => t.status === 'WIN' ? winR : -1
  );

  let equity = 0;
  let peak = 0;
  let maxDD = 0;

  for (const x of returns) {
    equity += x;
    peak = Math.max(peak, equity);
    maxDD = Math.max(maxDD, peak - equity);
  }

  return {
    trades: closed.length,
    open: trades.filter(t => t.status === 'OPEN').length,
    wins,
    losses,

    winRate: closed.length
      ? Number((wins / closed.length * 100).toFixed(2))
      : null,

    profitFactor: losses
      ? Number((wins * winR / losses).toFixed(2))
      : wins ? null : 0,

    netR: Number(
      returns.reduce((a, b) => a + b, 0).toFixed(4)
    ),

    maxDrawdownR: Number(maxDD.toFixed(4)),

    expectancyR: closed.length
      ? Number(
          (returns.reduce((a, b) => a + b, 0) /
          closed.length).toFixed(4)
        )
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

function backtest(b5, b15, symbol) {
  const trades = [];
  const closes5 = b5.map(b => b.close);

  for (let i = 35; i < b5.length - 1; i++) {
    const t = b5[i].time;

    const m15 = b15.filter(b => b.time <= t);

    if (m15.length < 25) continue;

    const rNow = rsi(closes5.slice(0, i + 1));
    const rPrev = rsi(closes5.slice(0, i));

    const a = atr(b5.slice(0, i + 1));
    const e = ema(m15.map(b => b.close), 20);

    if (
      ![rNow, rPrev, a, e].every(Number.isFinite) ||
      a <= 0
    ) continue;

    const trendPrice = m15[m15.length - 1].close;

    const trend =
      trendPrice > e ? 'BULLISH' :
      trendPrice < e ? 'BEARISH' :
      'NEUTRAL';

    const entry = b5[i].close;
    let side = null;

    if (
      a / entry >= 0.0005 &&
      trend === 'BULLISH' &&
      rPrev <= 55 &&
      rNow > 55
    ) side = 'BUY';

    if (
      a / entry >= 0.0005 &&
      trend === 'BEARISH' &&
      rPrev >= 45 &&
      rNow < 45
    ) side = 'SELL';

    if (!side) continue;

    const sl = side === 'BUY'
      ? entry - 1.5 * a
      : entry + 1.5 * a;

    const tp = side === 'BUY'
      ? entry + 2 * a
      : entry - 2 * a;

    let result = 'OPEN';
    let exit = null;

    for (let j = i + 1; j < b5.length; j++) {
      const bar = b5[j];

      const hitSL = side === 'BUY'
        ? bar.low <= sl
        : bar.high >= sl;

      const hitTP = side === 'BUY'
        ? bar.high >= tp
        : bar.low <= tp;

      if (hitSL || hitTP) {
        result = hitSL ? 'LOSS' : 'WIN';
        exit = hitSL ? sl : tp;
        break;
      }
    }

    if (result !== 'OPEN') {
      trades.push({
        symbol,
        side,
        entry,
        sl,
        tp,
        status: result,
        exit,
        openedAt: new Date(t).toISOString()
      });

      i += 1;
    }
  }

  const stats = metrics(trades);

  return {
    symbol,

    period: {
      from: b5[0]
        ? new Date(b5[0].time).toISOString()
        : null,

      to: b5.at(-1)
        ? new Date(b5.at(-1).time).toISOString()
        : null
    },

    bars: b5.length,

    disclaimer:
      'Only the returned candle window is tested. TickAtlas news filtering, spread, fees and slippage are not included. If SL and TP touch in one candle, SL is counted first.',

    ...stats,

    bySide: {
      BUY: metrics(trades.filter(t => t.side === 'BUY')),
      SELL: metrics(trades.filter(t => t.side === 'SELL'))
    },

    trades: trades.slice(-100)
  };
}

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    mode: 'SIGNAL / PAPER ONLY',
    symbols: SYMBOLS,
    ordersEnabled: false,
    serverTime: new Date().toISOString()
  });
});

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

app.get('/api/candles', async (req, res) => {
  const symbol = req.query.symbol || 'BTC/USD';
  const tf = req.query.timeframe === '15M' ? '15M' : '5M';

  if (!validSymbol(symbol)) {
    return res.status(400).json({ error: 'Unsupported symbol' });
  }

  try {
    const bars = await getBars(tf, symbol, 200);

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

app.get('/api/backtest', async (req, res) => {
  const symbol = req.query.symbol || 'BTC/USD';

  if (!validSymbol(symbol)) {
    return res.status(400).json({ error: 'Unsupported symbol' });
  }

  try {
    const [b5, b15] = await Promise.all([
      getBars('5M', symbol, 200),
      getBars('15M', symbol, 200)
    ]);

    res.json(backtest(b5, b15, symbol));

  } catch (e) {
    res.status(503).json({ error: e.message });
  }
});

app.get('/api/paper', (req, res) => {
  res.json({
    mode: 'IN-MEMORY PAPER SIMULATION',

    warning:
      'Paper records reset when the Render service restarts or redeploys. Polling runs when dashboard requests signals.',

    metrics: metrics(paperTrades),
    bySymbol: metricsBySymbol(paperTrades),
    trades: paperTrades.slice(-100)
  });
});

app.get('/api/history', (req, res) => {
  res.json({
    decisions: decisions.slice(-100),
    paperTrades: paperTrades.slice(-100)
  });
});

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
.stat{background:#203149;padding:10px;border-radius:8px}
.stat b{display:block;font-size:18px;margin-top:5px}
#chart{height:340px;width:100%}
button{margin:4px 3px 4px 0}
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
Signal + manual approval · DEMO research · No order execution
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
<div class="stat">M15 trend<b id="trend">—</b></div>
<div class="stat">M5 RSI 14<b id="rsi">—</b></div>
<div class="stat">M5 ATR 14<b id="atr">—</b></div>
<div class="stat">Last close<b id="price">—</b></div>
<div class="stat">Entry<b id="entry">—</b></div>
<div class="stat">Stop loss<b id="sl">—</b></div>
<div class="stat">Take profit<b id="tp">—</b></div>
<div class="stat">Risk / reward<b>1 : 1.33</b></div>
</div>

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
<b>Historical backtest · last available candles only</b>
<p class="muted">
Not a prediction. Short data windows are not proof of a reliable strategy.
</p>

<button id="runbt" class="neutral">Run backtest</button>
<pre id="bt">Not run yet</pre>
</div>

<div class="card">
<b>Forward paper simulation</b>
<p class="muted">
Trades are simulated from signals while this dashboard is polling.
Data is temporary and resets on Render restart/redeploy.
SL is counted first if both SL and TP are touched in one candle.
</p>
<pre id="paper">Waiting…</pre>
</div>

<div class="muted">
Indicators: EMA 20 (M15), RSI 14 + ATR 14 (M5).
High-impact news block: 15 minutes before/after.
If news verification fails, signal stays WAIT.
No live orders are submitted.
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

    if (current && current.signal !== 'WAIT' && d.bars.length) {
      markers.push({
        time: Math.floor(
          current.barTime /
          (timeframe === '5M' ? 300000 : 900000)
        ) * (timeframe === '5M' ? 300 : 900),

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

    $('reason').textContent = d.newsBlocked
      ? 'NEWS BLOCK: ' + (d.newsReason || 'unverified')
      : (d.signal === 'WAIT'
          ? 'No qualifying closed-candle setup'
          : d.trend + ' trend + RSI trigger');

    $('trend').textContent = d.trend;
    $('rsi').textContent = d.rsi;
    $('atr').textContent = d.atr;
    $('price').textContent = d.price;
    $('entry').textContent = d.entry ?? '—';
    $('sl').textContent = d.stopLoss ?? '—';
    $('tp').textContent = d.takeProfit ?? '—';

    $('updated').textContent =
      'Updated ' + new Date(d.updated).toLocaleString() +
      ' · candle ' + new Date(d.barTime).toLocaleString();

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
    const d = await (await fetch('/api/paper')).json();
    const m = d.metrics;

    $('paper').textContent = JSON.stringify({
      closedTrades: m.trades,
      openTrades: m.open,
      wins: m.wins,
      losses: m.losses,
      winRatePercent: m.winRate,
      profitFactor: m.profitFactor,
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

$('approve').onclick = () => decision('APPROVED');
$('reject').onclick = () => decision('REJECTED');

$('runbt').onclick = async () => {
  const b = $('runbt');

  b.disabled = true;
  $('bt').textContent = 'Running…';

  try {
    const r = await fetch(
      '/api/backtest?symbol=' +
      encodeURIComponent($('symbol').value)
    );

    const d = await r.json();

    if (!r.ok) throw new Error(d.error);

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
