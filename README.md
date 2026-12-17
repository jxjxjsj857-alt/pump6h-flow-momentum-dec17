# Pump.fun 6H Paper Sprint (Dec 17) — flow-momentum scalper

Deterministic paper-trading bot for make.fun's `pumpfun-replay/v2` harness
(10 SOL paper capital, 6-hour Pump.fun bonding-curve replay, ranked by net PnL).

## Strategy

- Watches every mint's recent trade flow (buy vs sell SOL, distinct buyers)
  and curve price momentum over a ~60-slot lookback.
- Buys only when buy flow dominates, several distinct buyers are active, price
  is rising but not yet parabolic, and the 1%-of-real-reserve order cap allows
  a stake safely above the 0.01 SOL round-trip floor.
- Exits on take-profit (+28%), stop-loss (-12%), a trailing give-back after
  +14%, a heavy sell-flow flip, or a ~650-slot time stop — whichever is first.
- One position per mint ever; the five position slots recycle into fresh coins.
- If distinct traded coins fall behind the pace needed for the 20-coin
  guardrail, entry thresholds relax in steps and the stake shrinks.

No clock, no randomness, no network: the bot is a pure function of the batches
the harness sends, so repeated executions produce identical action logs.

## Layout

- `main.ts` — the strategy (run by the grader as `node /bot/main.ts`).
- `vendor/makefun-bot.ts` — the kit's SDK shim, copied verbatim.

Paper money only; no real funds are traded.
