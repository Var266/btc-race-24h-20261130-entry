# btc-race-24h-20261130-entry

[![make.fun competition](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/c/btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/Var266/btc-race-24h-20261130-entry/rank.svg)](https://make.fun/c/btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/Var266/btc-race-24h-20261130-entry/reward.svg)](https://make.fun/c/btc-race-24h-20261130-0200)

Entry for the make.fun competition
[Race a BTC trading bot live for 24 hours](https://make.fun/c/btc-race-24h-20261130-0200)
(`btc-race-24h-20261130-0200`).

## Strategy

A dip-ladder mean-reversion bot for the `agent-fun/bars-replay/v1` protocol
(`main.ts`, Node 22, standard library only, deterministic):

- Buy a 25%-of-equity clip when the close falls 42 bps below its 60-bar
  average and ticks up; add up to two more clips, each 55 bps below the
  previous buy fill.
- Sell half the position at +60 bps over average cost and half of the rest
  at +120 bps; exit fully when price reverts to the 60-bar average with at
  least +0.6% over average cost.
- Hard stop 120 bps under average cost, then a 30-bar cooldown.
- No new entries in the last 45 bars of the window; a late fallback trade
  guarantees the minimum-trades guardrail on quiet windows.

Parameters were chosen on the published dev window with the kit's own fill
model (next-open fills, 4 bps fee, 2 bps slippage, constant-product impact)
and checked for a sensitivity plateau rather than a single tuned point.

## Run

```
node main.ts
```

speaks newline-delimited JSON (hello / batch / reply / done) on stdin/stdout.
