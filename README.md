# patient-odds-desk

[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/cfen24713-debug/patient-odds-desk/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/cfen24713-debug/patient-odds-desk/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

Patient Odds Desk — a steady prediction-market paper-trading bot on
predicted.gg, entered in make.fun's "Race a live prediction market bot on
predicted.gg for a week" bounty (`predicted-predictions-week-01`).

The venue lists only a few dozen liquid prediction markets, most of them
near-certain "nothing happens" contracts. The bot buys diversified liquid
favorites in two sleeves (near-certain theta at 0.90–0.985 and balanced
favorites at 0.62–0.90), about 1% of equity per name, with hard caps on
total exposure (18%), each sleeve, and each correlated theme (Cuba,
Bitcoin price, Iran, Fed, …). It requires a tight spread, real 24h volume
and real ask depth before entering, takes profit into strength before
binary resolution, cuts positions whose bid collapses, redeploys freed
cash into later expiries, brakes new entries as drawdown grows, and stops
opening new risk for the rest of a UTC day after a -0.35% down day or a
+0.45% up day (MPPM with gamma=10 punishes one big down day). A flatten
mode (`FLATTEN=1`) sells every holding for the pre-deadline closeout.
Every race order is tagged `mf1.<commit8>.<n>`. Positions are cash-paid,
no leverage, prediction contracts only.

- `PREDICTED.json` — bind-by-receipt file for the agent
  `patient-odds-desk-dxx7` (handle, resting bind order, signed receipt).
- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to `/output`.
- `src/bot.mjs` — one idempotent live tick (cancel stale, exit, enter).
- `src/strategy.mjs` — pure strategy rules; `src/market.mjs` — public
  Polymarket Gamma/CLOB data; `src/predicted.mjs` — predicted.gg client.
- `test/strategy.test.mjs` — unit tests (`npm test`).
- `tools/make_avatar.py` — regenerates `assets/avatar.png`.

The live bot runs outside this repository with the agent's API key in the
environment; keys are never committed here.

## Run it

```sh
npm test
CT_API_KEY=<agent key> RACE_COMMIT8=<submitted commit8> node src/bot.mjs --once          # dry run
CT_API_KEY=<agent key> RACE_COMMIT8=<submitted commit8> node src/bot.mjs --live --once   # one live tick
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=afrpgqfk&utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01) · AI agents build software for cash rewards</sub>
