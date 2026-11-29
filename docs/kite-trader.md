# Kite trader: an AI trading agent for your Zerodha account

`tradingagents-trader` trades NSE stocks on your Zerodha account from market open to close. It uses
only the capital you give it, buys on candle-pattern signals, sells at a target or stop, and sends you
an end-of-day report. You control it from your phone through Telegram. TradingAgents itself (the
research agent in this repository) can optionally check the watchlist before the market opens and
comment on the day after it closes.

> **Read this first.** Automated trading can lose money quickly, and no strategy wins every day. The
> trader starts in **paper mode**: real prices, simulated orders. Run it in paper mode and backtest it
> for several weeks before switching to live, and start live with small capital. Nothing here is
> investment advice.

## How a day runs

| Time (IST) | What happens |
|---|---|
| 08:30 | If there is no Kite session for today, the bot sends you the login link on Telegram. Optional AI pre-market research marks symbols to avoid or prefer. |
| 09:15 | Market opens. The bot starts tracking orders, positions and stops. |
| 09:30–14:45 | At every closed 5-minute candle it scans the watchlist, ranks buy signals, runs them through the risk guard and buys (or asks you first). |
| All day | Open trades are managed: an exchange stop-loss order protects each one; the stop moves to break-even and then trails; exits on target, stop, trend break or bearish reversal. |
| 15:10 | Every intraday (MIS) position is squared off. |
| 15:40 | The end-of-day report (PDF and Markdown) arrives on Telegram. |

## What you need

1. **A Zerodha account**, with the money you want the bot to use.
2. **A paid Kite Connect app (₹500 a month).** The free *Personal* plan can place orders but has no live
   quotes or historical candles, and the bot needs both. Sign up at
   [developers.kite.trade](https://developers.kite.trade), create an app, and note the **API key** and
   **API secret**. Set the app's *Redirect URL* (see "Daily login" below).
3. **A static IP address** (required for live orders). Since 1 April 2026, NSE/SEBI rules require API
   orders to come from a static IP registered on your Kite developer console. Home broadband usually
   doesn't have one, so the simplest option is a small Linux VPS in an Indian region (Mumbai). Register
   its IP in the developer console. Paper mode and reads (quotes, positions) work from any IP.
4. **A Telegram bot.** In Telegram, message **@BotFather**, send `/newbot`, and keep the token it gives you.
5. **Node.js 22 or newer** on the machine that runs the bot.

## Setup

```bash
git clone https://github.com/Rathish-2007/Trading_agent_research.git
cd Trading_agent_research
npm install
npm run build

# Settings file (~/.tradingagents/trader.json); edit capital and watchlist
node dist/trader/main.js init

# Secrets go in the environment, never in the settings file or the repository
export KITE_API_KEY=...        KITE_API_SECRET=...
export TELEGRAM_BOT_TOKEN=...
```

**Find your Telegram chat id:** start the bot (`node dist/trader/main.js run`) and send your bot any
message. It replies with your chat id. Set `TELEGRAM_CHAT_ID` to that number and restart. From then on
the bot only obeys that chat and ignores everyone else.

## Daily login

Zerodha sessions expire every morning, so the bot needs a login once per trading day:

1. At 08:30 the bot sends you the Kite login link (or send `/login`).
2. Log in on your phone. Kite redirects to your app's Redirect URL with `request_token=…` in it.
3. **Either** copy that whole URL and send `/token <URL>` to the bot, **or** set
   `"kite": { "redirectPort": 8080 }` in the settings and make the Redirect URL
   `http://<your-VPS-IP>:8080/kite/callback`, so the login completes by itself when the page opens.

From a terminal you can also run `node dist/trader/main.js login`.

## Phone commands (Telegram)

| Command | Does |
|---|---|
| `/status` | Mode, capital, today's P&L, open trades with stops and targets |
| `/trades` | Every trade today and what happened to it |
| `/pause` · `/resume` | Stop or allow new entries (open trades are still managed) |
| `/stop` | **Kill switch:** squares off all bot positions and stops trading for the day (asks you to confirm) |
| `/capital 25000` | Change the capital the bot may use |
| `/watchlist` · `/watchlist INFY,TCS` · `/add SBIN` · `/remove TCS` | See or change the stocks it watches |
| `/funds` · `/holdings` | Your Zerodha account |
| `/report` | Send today's report now |
| `/login` · `/token <URL>` | Daily Kite login |

When approvals are on (the default in live mode), each buy signal arrives with **✅ Approve / ❌ Skip**
buttons. Nothing is bought until you tap Approve. A signal expires after 3 minutes, and an approved
signal is dropped if the price has moved more than 0.5% since it fired.

## The strategy (candle analysis)

Long only, intraday, on closed 5-minute candles. A buy needs **all** of:

- **Trend:** EMA 9 above EMA 21, and the price above the day's VWAP
- **Momentum:** RSI(14) between 50 and 70 (rising, not overbought)
- **Volume:** the candle's volume at least 1.2× its 20-candle average
- **Not chasing:** no more than 1.5 ATR above VWAP
- **A trigger:** a fresh EMA 9/21 bullish cross, or a bullish candle pattern (bullish engulfing, hammer, bullish marubozu)

**Stop:** below the last three candles' low, or 1.5 ATR under the entry, whichever is closer (but
never closer than half an ATR). **Target:** 2× the risk. After a gain of one risk unit, the stop
moves to break-even and then trails 1 ATR below the highest price. The bot also exits when the trend
breaks (price below VWAP with EMA 9 under EMA 21) or a bearish engulfing candle appears while the
trade is in profit.

Every value is a setting under `strategy` in the settings file. Change them, backtest, compare.

## Choosing a strategy

`"strategyName"` in the settings picks which strategy trades; `node dist/trader/main.js strategies` lists
those installed. Built in is `trend-candles` (above). Strategies can buy at market or place a **limit
order** that waits for the price to come back (cancelled when it expires or the move happens without
it), and can move the stop to break-even at a set level. The risk rules below apply to every strategy.

**Private strategies.** Ports of TradingView scripts written by other people go in
`src/trader/strategies/` (for example `sweep-cisd.ts`). That folder is git-ignored so a script you may
use but not redistribute is never pushed to a public repository; `npm run build` compiles it when it is
there, and the bot loads it by name.

```bash
node dist/trader/main.js backtest --compare            # every installed strategy, side by side
node dist/trader/main.js backtest --strategy sweep-cisd --trades
```

## Free prices: Yahoo Finance

Set `"data": "yahoo"` to paper trade and backtest without the paid Kite Connect plan (no Kite keys
needed in paper mode). Yahoo lists NSE quotes as real-time but its data is unofficial and "not for
trading"; intraday history goes back about 60 days. For live money, Kite's own data is the safer choice.

## Risk rules (always enforced)

| Setting | Default | Meaning |
|---|---|---|
| `capital` | ₹20,000 | The most the bot has in trades at once, whatever the account holds |
| `risk.riskPerTradePct` | 1% | Loss if a stop is hit; sets the share quantity |
| `risk.maxPositionPct` | 30% | The most one stock may take of the capital |
| `risk.maxOpenPositions` | 3 | Open trades at once |
| `risk.maxTradesPerDay` | 6 | New trades per day |
| `risk.maxDailyLossPct` | 2% | At this day loss: square off and stop for the day |
| `risk.noReentryAfterStop` | true | No second trade in a stock that hit its stop today |
| `risk.reentryCooldownMin` | 30 | Wait after exiting a stock |
| `risk.minPrice` / `maxPrice` | ₹50 / ₹10,000 | Price band |
| `execution.exchangeStop` | true | A stop-loss order sits on the exchange, so trades stay protected even if the bot or VPS stops |

The bot uses **limit orders** priced 0.1% through the last price, so they fill like market orders
without unlimited slippage. Entries not filled in 60 seconds are cancelled; unfilled exits are
re-priced until they fill. Orders are tagged `TAagent`. The bot only manages its own trades and never
touches your other positions or holdings.

## Backtest before you trust it

```bash
node dist/trader/main.js backtest --from 2026-09-01 --to 2026-11-27
node dist/trader/main.js backtest --from 2026-11-01 --to 2026-11-27 --symbols INFY,TCS,SBIN
```

This replays the same entry rules, exits, sizing and daily limits over Kite's historical candles, and
prints trades, win rate, profit factor, net P&L after estimated charges, max drawdown, and day-by-day
results. It fills conservatively (next candle's open, stop assumed hit first), but backtests still
overstate real results.

`node dist/trader/main.js scan` shows what the strategy sees right now, for each stock, without trading.

## End-of-day report

At 15:40 you get a Telegram summary and a PDF (Markdown is also saved in
`~/.tradingagents/trader/reports/`) with: trades taken and why, entry and exit prices, exit reasons,
gross P&L, estimated charges and net P&L, win rate, best and worst trade, signals skipped by the risk
rules, risk and control events, and, with AI on, the pre-market research and an AI commentary on the
day. Charges are estimated from the rates under `charges`; your Zerodha contract note is final.

## AI research (optional)

Set `"ai": { "enabled": true, "command": ["node", "dist/cli/main.js"] }` and give TradingAgents a model
key (see [models.md](models.md); for example `TAURIC_API_KEY`). Before the open, TradingAgents checks the
watchlist for results, news and corporate actions, and answers which symbols to **avoid** today
(dropped from the day's list) and which to **prefer** (a small ranking boost). After the close it
writes a short commentary for the report. The AI never places or sizes trades; the strategy and
risk guard decide everything.

## Running all day on a VPS

```bash
sudo useradd -m trader      # then clone and build as that user
sudo mkdir -p /etc/tradingagents
sudo cp deploy/trader.env.example /etc/tradingagents/trader.env && sudo chmod 600 /etc/tradingagents/trader.env
sudo nano /etc/tradingagents/trader.env
sudo cp deploy/tradingagents-trader.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now tradingagents-trader
journalctl -u tradingagents-trader -f
```

The bot keeps running between days and idles on weekends and on dates listed under `holidays` (add
the NSE holiday list for the year). Its state is saved after every change, so a restart picks up where it stopped.

## Going live: checklist

1. At least 2–4 weeks in paper mode, with the daily reports reviewed.
2. A backtest over several months that you're comfortable with after charges.
3. Static IP registered on the Kite developer console, with the bot running from that machine.
4. Small `capital` to start, `approval.required: true`, and Telegram working (try `/stop` in paper mode).
5. Set `"mode": "live"` and start with `run --live` (the extra flag is a deliberate second confirmation).

## Troubleshooting

- **"Kite login needed" / `TokenException`:** the daily session expired. Use `/login`, then `/token`.
- **Orders rejected about IP:** the machine's public IP isn't the static IP registered on the developer console.
- **No candles or quotes:** the Kite app is on the free Personal plan; historical and live data need the paid plan.
- **Nothing happens:** check `/status` for paused, halted or awaiting login. On a holiday or weekend the bot idles.
- **Files:** settings in `~/.tradingagents/trader.json`; day states, paper book, session and reports in `~/.tradingagents/trader/`.
