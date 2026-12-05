
const express = require("express");
const crypto = require("crypto");

const app = express();
const TICKATLAS_API_KEY = process.env.TICKATLAS_API_KEY;
const NEWS_MODE = process.env.NEWS_MODE || "SAFE";

const NEWS_BLOCK_MINUTES_BEFORE = 15;
const NEWS_BLOCK_MINUTES_AFTER = 15;

app.get("/api/news-test", async (req, res) => {
  if (!TICKATLAS_API_KEY) {
    return res.status(503).json({
      ok: false,
      message: "TickAtlas API key missing"
    });
  }

  try {
    const response = await fetch(
      "https://tickatlas.com/v1/calendar?impact=high&next_hours=72&limit=100",
      {
        headers: {
          "X-API-Key": TICKATLAS_API_KEY
        }
      }
    );

    const result = await response.json();

    if (!response.ok) {
      return res.status(response.status).json({
        ok: false,
        status: response.status,
        error: result.error?.code || "API request failed"
      });
    }

    const events = result.data?.events || [];

    return res.json({
      ok: true,
      message: "TickAtlas connected",
      eventCount: events.length,
      events: events.slice(0, 5)
    });

  } catch (error) {
    return res.status(500).json({
      ok: false,
      message: "TickAtlas connection failed"
    });
  }
});

function primeXBTSignature(method, path, query, timestamp, body, secret) {
  const bodyHash = crypto.createHash("sha256")
    .update(body || "")
    .digest("hex");

  const message = [
    method,
    path,
    query,
    timestamp,
    bodyHash
  ].join("\n");

  const privateKey = crypto.createPrivateKey({
    key: Buffer.from(secret, "base64"),
    format: "der",
    type: "pkcs8"
  });

  return crypto.sign(
    null,
    Buffer.from(message),
    privateKey
  ).toString("base64");
}

app.get("/api/primexbt/account", async (req, res) => {
  try {
    
const key = process.env.PRIMEXBT_DEMO_API_KEY;
const secret = process.env.PRIMEXBT_DEMO_API_SECRET;
console.log("API secret loaded:", Boolean(secret));
    if (!key || !secret) {
           return res.status(503).json({
        connected: false,
        hasApiKey: Boolean(key),
        hasApiSecret: Boolean(secret),
        message: "API credentials check"
      });
}

    const path = "/v3/trading/metrics";
    const timestamp = Date.now().toString();

    const signature = primeXBTSignature(
      "GET", path, "", timestamp, "", secret
    );

    const response = await fetch(
      "https://api.primexbt.com" + path,
      {
        method: "GET",
        headers: {
          "X-API-KEY": key,
          "X-API-TIMESTAMP": timestamp,
          "X-API-SIGNATURE": signature
        }
      }
    );

    const data = await response.json();

    res.status(response.status).json({
      connected: response.ok,
      data: response.ok ? data : undefined,
      error: response.ok ? undefined : data
    });
  } catch (error) {
    res.status(500).json({
      connected: false,
      message: "Read-only API request failed"
    });
  }
});
const PORT = process.env.PORT || 3000;

app.use(express.json());


const API = "https://api.primexbt.com";

const SYMBOLS = [
  "BTC/USD",
  "ETH/USD",
  "XAU/USD",
  "EUR/USD",
  "GBP/USD",
  "USD/JPY",
  "AUD/USD",
  "XAG/USD",
  "US30"
];

const SYMBOL = process.env.PRIMEXBT_SYMBOL || "BTC/USD";

const INTERVALS = {
  "5M": 5 * 60 * 1000,
  "15M": 15 * 60 * 1000
};


async function getBars(barSize, symbol = SYMBOL) {
  const params = new URLSearchParams({
    symbol: symbol,
    barSize,
    limit: "200"
  });

  const response = await fetch(
    `${API}/v3/trading/bars?${params.toString()}`
  );

if (!response.ok) {
  const errorText = await response.text();

  throw new Error(
    `PrimeXBT Bars ${barSize}: HTTP ${response.status} - ${errorText}`
  );
}

  const data = await response.json();

  if (!Array.isArray(data.bars)) {
    throw new Error("Invalid candle response");
  }

  const now = Date.now();

  return data.bars
    .filter(bar =>
      Number.isFinite(bar.time) &&
      Number.isFinite(bar.open) &&
      Number.isFinite(bar.high) &&
      Number.isFinite(bar.low) &&
      Number.isFinite(bar.close)
    )
    .filter(bar =>
      bar.time + INTERVALS[barSize] <= now
    )
    .sort((a, b) => a.time - b.time);
}

function ema(values, period) {
  if (values.length < period) return null;

  const multiplier = 2 / (period + 1);
  let result = values
    .slice(0, period)
    .reduce((a, b) => a + b, 0) / period;

  for (let i = period; i < values.length; i++) {
    result =
      (values[i] - result) * multiplier + result;
  }

  return result;
}

function rsi(values, period = 14) {
  if (values.length <= period) return null;

  let gains = 0;
  let losses = 0;

  for (let i = 1; i <= period; i++) {
    const change = values[i] - values[i - 1];
    gains += Math.max(change, 0);
    losses += Math.max(-change, 0);
  }

  let avgGain = gains / period;
  let avgLoss = losses / period;

  for (let i = period + 1; i < values.length; i++) {
    const change = values[i] - values[i - 1];

    avgGain =
      (avgGain * (period - 1) + Math.max(change, 0)) /
      period;

    avgLoss =
      (avgLoss * (period - 1) + Math.max(-change, 0)) /
      period;
  }

  if (avgLoss === 0) return 100;

  return 100 - 100 / (1 + avgGain / avgLoss);
}

function atr(bars, period = 14) {
  if (bars.length <= period) return null;

  const ranges = [];

  for (let i = 1; i < bars.length; i++) {
    const current = bars[i];
    const previous = bars[i - 1];

    ranges.push(
      Math.max(
        current.high - current.low,
        Math.abs(current.high - previous.close),
        Math.abs(current.low - previous.close)
      )
    );
  }

  let value =
    ranges.slice(0, period).reduce((a, b) => a + b, 0) /
    period;

  for (let i = period; i < ranges.length; i++) {
    value =
      (value * (period - 1) + ranges[i]) / period;
  }

  return value;
}

async function checkHighImpactNews(symbol) {

  if (process.env.NEWS_TEST_MODE === "true") {
    return {
      blocked: true,
      reason: "SIMULATED HIGH-IMPACT NEWS TEST"
    };
  }

  if (!TICKATLAS_API_KEY) {
    return {
      blocked: true,
      reason: "NEWS API KEY MISSING"
    };
  }

  const currencyMap = {
    "BTC/USD": ["USD"],
    "ETH/USD": ["USD"],
    "XAU/USD": ["USD"],
    "XAG/USD": ["USD"],
    "EUR/USD": ["EUR", "USD"],
    "GBP/USD": ["GBP", "USD"],
    "USD/JPY": ["USD", "JPY"],
    "AUD/USD": ["AUD", "USD"],
    "US30": ["USD"]
  };

  const currencies = currencyMap[symbol] || [];

  if (currencies.length === 0) {
    return {
      blocked: true,
      reason: "UNSUPPORTED NEWS CURRENCY MAP"
    };
  }

  try {
    const response = await fetch(
      "https://tickatlas.com/v1/calendar?impact=high&prev_hours=1&next_hours=72&limit=500",
      {
        headers: {
          "X-API-Key": TICKATLAS_API_KEY
        }
      }
    );

    if (!response.ok) {
      return {
        blocked: true,
        reason: "NEWS API ERROR"
      };
    }

    const result = await response.json();

    const events = result.data?.events;

    if (!Array.isArray(events)) {
      return {
        blocked: true,
        reason: "INVALID NEWS DATA"
      };
    }

    const now = Date.now();

    const activeEvent = events.find(event => {
      if (!currencies.includes(
        String(event.currency || "").toUpperCase()
      )) {
        return false;
      }

      if (
        String(event.impact || "").toLowerCase() !== "high"
      ) {
        return false;
      }

      const eventTime = new Date(event.datetime).getTime();

      if (!Number.isFinite(eventTime)) {
        return true;
      }

      const difference = (eventTime - now) / 60000;

      return (
        difference >= -NEWS_BLOCK_MINUTES_AFTER &&
        difference <= NEWS_BLOCK_MINUTES_BEFORE
      );
    });

    return {
      blocked: Boolean(activeEvent),
      reason: activeEvent
        ? activeEvent.event
        : null
    };

  } catch (error) {
    return {
      blocked: true,
      reason: "NEWS CHECK FAILED"
    };
  }
}


async function getSignal(symbol = SYMBOL) {
  const newsCheck = await checkHighImpactNews(symbol);

  if (newsCheck.blocked) {
  return {
    symbol,
    signal: "WAIT",
    trend: "NEWS BLOCKED",
    reason: newsCheck.reason,
    newsBlocked: true,
    execution: "MANUAL APPROVAL ONLY",
    candles: { M5: 0, M15: 0 },
    updated: new Date().toISOString()
  };
}

  const [bars5, bars15] = await Promise.all([
    getBars("5M", symbol),
    getBars("15M", symbol)
  ]);

  if (bars5.length < 30 || bars15.length < 30) {
    throw new Error("Not enough closed candles yet");
  }

  const closes5 = bars5.map(bar => bar.close);
  const closes15 = bars15.map(bar => bar.close);

  const currentRSI = rsi(closes5, 14);
  const previousRSI = rsi(closes5.slice(0, -1), 14);
  const currentATR = atr(bars5, 14);
  const trendEMA = ema(closes15, 20);

  const latestPrice = closes5[closes5.length - 1];
  const trendPrice = closes15[closes15.length - 1];

  if (
    currentRSI === null ||
    previousRSI === null ||
    currentATR === null ||
    trendEMA === null ||
    !Number.isFinite(currentATR) ||
    currentATR <= 0 ||
    !Number.isFinite(latestPrice) ||
    latestPrice <= 0
  ) {
    throw new Error("Indicator calculation incomplete");
  }

  const trend =
    trendPrice > trendEMA ? "BULLISH" :
    trendPrice < trendEMA ? "BEARISH" : "NEUTRAL";

  let signal = "WAIT";
  let entry = null;
  let stopLoss = null;
  let takeProfit = null;

  const volatilityOK = currentATR / latestPrice >= 0.0005;

  if (
    volatilityOK &&
    trend === "BULLISH" &&
    previousRSI <= 55 &&
    currentRSI > 55
  ) {
    signal = "BUY";
    entry = latestPrice;
    stopLoss = entry - currentATR * 1.5;
    takeProfit = entry + currentATR * 2;
  }

  if (
    volatilityOK &&
    trend === "BEARISH" &&
    previousRSI >= 45 &&
    currentRSI < 45
  ) {
    signal = "SELL";
    entry = latestPrice;
    stopLoss = entry + currentATR * 1.5;
    takeProfit = entry - currentATR * 2;
  }

  const decimals = 2;

  return {
    symbol,
    signal,
    trend,
    price: latestPrice,
    rsi: Number(currentRSI.toFixed(2)),
    atr: Number(currentATR.toFixed(4)),
    entry: entry === null ? null : Number(entry.toFixed(decimals)),
    stopLoss: stopLoss === null ? null : Number(stopLoss.toFixed(decimals)),
    takeProfit: takeProfit === null ? null : Number(takeProfit.toFixed(decimals)),
    riskReward: "1:1.33",
    timeframe: "M15 trend / M5 entry",
    newsBlocked: false,
    updated: new Date().toISOString(),
    execution: "MANUAL APPROVAL ONLY",
    candles: {
      M5: bars5.length,
      M15: bars15.length
    }
  };
}

app.get("/api/signal", async (req, res) => {
  try {
    const symbol = req.query.symbol || SYMBOL;
const result = await getSignal(symbol);
    res.json({ connected: true, ...result });
  } catch (error) {
    res.status(503).json({
      connected: false,
      signal: "WAIT",
      error: error.message
    });
  }
});

app.get("/", (req, res) => {
  res.send(`<!DOCTYPE html>
<html>
<head>
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>PrimeXBT Universal Pro</title>
<style>
body{font-family:Arial;background:#101827;color:white;padding:18px}
.card{background:#1d293b;padding:17px;border-radius:12px;margin:12px 0}
h2{color:#55c9ff} in
.big{font-size:32px;font-weight:bold}
button{padding:13px;margin:5px;border:0;border-radius:8px;font-weight:bold}
.buy{background:#19b878;color:white}
.reject{background:#d94b4b;color:white}
.small{color:#aebbd0}
</style>
</head>
<body>
<h2>PRIMEXBT UNIVERSAL PRO</h2>
<p class="small">Signal + Manual Approval Dashboard</p>

<div class="card">
<div>Connection status</div>
<div id="connection">Checking market data...</div>
</div>

<div class="card">
<div>Instrument Selector</div>
<select id="instrument" onchange="changeInstrument()" style="padding:12px;width:100%;margin:10px 0;border-radius:8px">
<option value="BTC/USD">BTC/USD</option>
<option value="ETH/USD">ETH/USD</option>
<option value="XAU/USD">XAU/USD</option>
<option value="EUR/USD">EUR/USD</option>
<option value="GBP/USD">GBP/USD</option>
<option value="USD/JPY">USD/JPY</option>
<option value="AUD/USD">AUD/USD</option>
<option value="XAG/USD">XAG/USD</option>
<option value="US30">US30</option>

</select>
<div class="big" id="symbol">BTC/USD</div>
<div>Latest closed candle price: <span id="price">--</span></div>
</div>

<div class="card">
<div>M15 Trend</div>
<div class="big" id="trend">--</div>
<div>M5 RSI 14: <span id="rsi">--</span></div>
<div>M5 ATR 14: <span id="atr">--</span></div>
</div>

<div class="card">
<div>Trading signal</div>
<div class="big" id="signal">WAIT</div>
<div class="small" id="message">Waiting for verified market data</div>
</div>

<div class="card">
<b>Manual approval only</b>
<p class="small">These buttons record your decision on this screen only. They do not place trades.</p>
<button class="buy" onclick="decision('APPROVED')">Approve signal</button>
<button class="reject" onclick="decision('REJECTED')">Reject signal</button>
<div id="decision">No decision recorded</div>
</div>

<p class="small">RSI 14 | ATR 14 | M15 trend | M5 entries</p>
<p class="small">No automatic trading. Demo testing only.</p>
<p class="small" id="updated">Not updated yet</p>

<script>

function setText(id, value) {
  const element = document.getElementById(id);
  if (element) element.textContent = value;
}

async function refresh() {
  try {
    const selectedSymbol = document.getElementById('instrument').value;
const response = await fetch('/api/signal?symbol=' + encodeURIComponent(selectedSymbol));
    const data = await response.json();

    if (!response.ok || !data.connected) {
      setText('connection', 'Connection error: ' + (data.error || 'Signal unavailable'));
      setText('signal', 'WAIT');
      return;
    }

    setText('connection', 'Connected - DEMO');
    setText('symbol', data.symbol);
    setText('price', data.price);
    setText('trend', data.trend);
    setText('rsi', data.rsi);
    setText('atr', data.atr);
    setText('entry', data.entry ?? '--');
    setText('sl', data.stopLoss ?? '--');
    setText('tp', data.takeProfit ?? '--');
    setText('signal', data.signal);

    setText('message',
      'M5 candles: ' + data.candles.M5 +
      ' | M15 candles: ' + data.candles.M15
    );

    setText('updated',
      'Updated: ' + new Date(data.updated).toLocaleString()
    );

  } catch (error) {
    setText('connection', 'Connection error: ' + error.message);
  }
}
function changeInstrument() {
  const selectedSymbol = document.getElementById('instrument').value;

  setText('symbol', selectedSymbol);
  setText('connection', 'Loading ' + selectedSymbol + ' market data...');
  setText('signal', 'WAIT');

  refresh();
}

refresh();
setInterval(refresh, 30000);
refresh();
setInterval(refresh, 30000);

</script>
</body>
</html>`);
});
app.get("/api/primexbt/demo-account", async (req, res) => {
  try {
    const key = process.env.PRIMEXBT_DEMO_API_KEY;
    const secret = process.env.PRIMEXBT_DEMO_API_SECRET;

    if (!key || !secret) {
      return res.status(503).json({
        connected: false,
        message: "Demo credentials missing"
      });
    }

    const path = "/v3/trading/metrics";
    const timestamp = Date.now().toString();

    const signature = primeXBTSignature(
      "GET", path, "", timestamp, "", secret
    );

    const response = await fetch(
      "https://api.primexbt.com" + path,
      {
        method: "GET",
        headers: {
          "X-API-KEY": key,
          "X-API-TIMESTAMP": timestamp,
          "X-API-SIGNATURE": signature
        }
      }
    );

    const data = await response.json();

    res.status(response.status).json({
      connected: response.ok,
      type: data.type || "UNKNOWN",
      server: data.server || "UNKNOWN",
      realMoney: data.realMoney
    });

  } catch (error) {
    res.status(500).json({
      connected: false,
      message: "Demo connection check failed"
    });
  }
});

app.get("/api/primexbt/demo-preview", async (req, res) => {
  try {
    const key = process.env.PRIMEXBT_DEMO_API_KEY;
    const secret = process.env.PRIMEXBT_DEMO_API_SECRET;

    if (!key || !secret) {
      return res.status(503).json({
        connected: false,
        message: "Demo credentials missing"
      });
    }

    const path = "/v3/trading/orders/market/impact";
    const timestamp = Date.now().toString();

    const payload = JSON.stringify({
      symbol: "BTC/USD",
      side: "BUY",
      qty: 0.001
    });

    const signature = primeXBTSignature(
      "POST", path, "", timestamp, payload, secret
    );

    const response = await fetch(
      "https://api.primexbt.com" + path,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-API-KEY": key,
          "X-API-TIMESTAMP": timestamp,
          "X-API-SIGNATURE": signature
        },
        body: payload
      }
    );

    const data = await response.json();

    res.status(response.status).json({
      connected: response.ok,
      mode: "DEMO PREVIEW ONLY",
      orderPlaced: false,
      preview: data
    });

  } catch (error) {
    res.status(500).json({
      connected: false,
      orderPlaced: false,
      message: error.message
    });
  }
});

app.get("/api/news-check-test", async (req, res) => {
  try {
    const symbol = req.query.symbol || "BTC/USD";
    const result = await checkHighImpactNews(symbol);

    return res.json({
      ok: true,
      symbol,
      newsBlocked: result.blocked,
      reason: result.reason || null,
      execution: "NO ORDERS PLACED",
      testedAt: new Date().toISOString()
    });

  } catch (error) {
    return res.status(500).json({
      ok: false,
      message: error.message,
      execution: "NO ORDERS PLACED"
    });
  }
});

app.listen(PORT, () => {
  console.log("PrimeXBT Universal Pro running on port " + PORT);
});
