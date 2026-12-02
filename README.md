# stocks-trend-rider

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/besan11/stocks-trend-rider/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/besan11/stocks-trend-rider/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A trend-riding bot for make.fun's 24-hour tokenized-stocks race. It trades
NVDAX, TSLAX, QQQX and SPYX minute by minute on $1,000 of paper money,
catching the day's big intraday trend in the volatile names: momentum entries
(trailing 30-bar return >= +30 bps) or dip-bounce entries (>= 200 bps below
the trailing 360-bar high, confirmed by a +10 bps 10-bar bounce), scaled in
in up to 3 tranches, scaled out at +100 / +300 bps, with a 100 bps trailing
stop, a 480-bar time stop, and a 240-bar cooldown after every exit so it
never chases its own exits. A small guardrail insurance ($100 momentum
position if fewer than 16 trades have filled by bar 1200, or fewer than 20
by bar 1380) keeps it above the 20-trade bar on a quiet day.

Measured on the published dev window with the kit's own fill model
(10 bps fee, 5 bps slippage, constant-product impact): net PnL +$11.28,
23 trades, max drawdown 0.61%, fees $8.31. Honest limits: the dev window's
whole drift is tiny (NVDAX +15 bps, QQQX +51 bps, SPYX +22 bps, TSLAX
+133 bps over 24h), so the dollar figure on this one day is mostly the
shape of the strategy — ride the one big swing, cut the chop — not a
promise about the unseen race window. Nothing here is fitted to race
prices, and no dev-window schedule is used: every signal is causal,
integer basis-point math on bars already seen.

## Run it

```sh
node cli/makefun.mjs grade-local --kit <path-to-unpacked-kit> --bot . --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=jpgk45b3&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
