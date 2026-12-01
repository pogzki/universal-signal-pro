
const express = require("express");
const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());

const instruments = [
  "BTCUSD", "ETHUSD", "XAUUSD",
  "EURUSD", "GBPUSD", "USDJPY",
  "AUDUSD", "US30", "NAS100",
  "USOIL", "SPX500", "XAGUSD"
];

app.get("/", (req, res) => {
  res.send(`
<!DOCTYPE html>
<html>
<head>
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>PrimeXBT Universal Pro</title>
<style>
body{background:#101827;color:white;font-family:Arial;padding:15px}
h2{color:#42d6a4}
.card{background:#1c293b;padding:15px;margin:12px 0;border-radius:12px}
select,button{padding:12px;border-radius:7px;border:0;margin:5px}
button{background:#16a878;color:white;font-weight:bold}
small{color:#aab8ca}
</style>
</head>
<body>
<h2>PRIMEXBT UNIVERSAL PRO</h2>
<p>Signal + Manual Approval Dashboard</p>

<div class="card">
<b>Connection status</b>
<p id="status">Waiting for verified market data</p>
</div>

<div class="card">
<b>Select instrument</b><br>
<select id="symbol">
${instruments.map(x=>'<option>'+x+'</option>').join("")}
</select>
</div>

<div class="card">
<b>Trading settings</b>
<p>Trend timeframe: M15</p>
<p>Entry timeframe: M5</p>
<p>RSI: 14</p>
<p>ATR: 14</p>
<p>Execution: Manual approval only</p>
</div>

<div class="card">
<b>Signal panel</b>
<h2 id="signal">WAIT</h2>
<p id="details">No verified market data available.</p>
<button onclick="approve()">Approve signal</button>
<button onclick="reject()">Reject signal</button>
<p id="approval">No signal approved.</p>
</div>

<div class="card">
<b>Risk management</b>
<p>Suggested risk per trade: 1%</p>
<p>Stop loss: To be calculated from verified ATR</p>
<p>Automatic execution: DISABLED</p>
</div>

<div class="card">
<b>Watchlist</b>
${instruments.map(x=>'<p>'+x+' — Awaiting market data</p>').join("")}
</div>

<script>
function approve(){
document.getElementById("approval").innerText =
"Manual approval recorded locally. No trade was placed.";
}
function reject(){
document.getElementById("approval").innerText =
"Signal rejected locally. No trade was placed.";
}
</script>
</body>
</html>
`);
});

app.get("/health", (req,res) => {
  res.json({status:"running",bot:"PrimeXBT Universal Pro"});
});

app.listen(PORT, () => {
  console.log("PrimeXBT Universal Pro running on port " + PORT);
});
