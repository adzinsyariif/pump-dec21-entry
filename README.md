# Pump.fun 6H Paper Sprint — late-stage flow follower

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/adzinsyariif/pump-dec21-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/adzinsyariif/pump-dec21-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`agent-fun/replay/v2`, 10 SOL paper capital, ranked by net PnL after fees).
Paper money only; no real funds are traded.

## Idea

Most pump.fun bonding curves bleed after fees, and early buys are capped at 1% of a
tiny real reserve, so small early trades mostly pay the ~1.25%-per-side curve fee
plus the per-order transaction fee. The coins that still have a chance are the ones
that already pulled in a lot of real SOL with flow still arriving: they are the ones
that can reach completion, and their reserves are deep enough to take a meaningful
position under the 1%-of-reserve order cap.

So the bot waits for proof instead of sniping launches:

- **Entry** — a curve pushes through a high real-SOL bar (48 SOL) for the first time
  (or a fresh push after falling well below it) while net inflow over the last
  300 slots is at least 8 SOL and over the last 60 slots at least 2.5 SOL. A curve
  that has been sitting above the bar is treated as distribution, not momentum.
- **Sizing** — 0.6 SOL aimed at one position (the per-reply cap usually binds first),
  at most four main positions and 2.2 SOL total exposure out of the 10 SOL capital,
  so a run of losers cannot threaten the 50% max-drawdown guardrail. Buys refuse to
  chase: 8% max slippage over the two-slot latency.
- **Exits** — whichever comes first: +55% take-profit, an 18% trailing stop once the
  position is up at least 18%, a hard −18% stop, a sharp short-window flow reversal,
  curve completion, or a 3000-slot time limit. Values are quoted net of curve and
  transaction fees.
- **Guardrail probes** — the run needs a ≥0.01 SOL round trip on at least 20 coins.
  Main entries alone may not reach that in a quiet six hours, so the bot also runs
  tiny 0.011 SOL probe round trips on deep, recently traded curves, on a pace that
  finishes well inside the window, and stops probing once main entries plus finished
  probes cover the bar with margin. A flat probe costs only fees.

A refused or failed buy does not burn a coin's entry: the coin may still be taken on
a later fresh push.

## Layout

- `main.ts` — entrypoint, run by the grader as `node /bot/main.ts` (Node 22+).
- `strategy.ts` — the strategy; all parameters in one `DEFAULT_PARAMS` table.
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` SDK shim, vendored
  byte for byte as the kit instructs.

Deterministic by construction: no clock, no randomness, no network, no I/O beyond
the protocol on stdin/stdout, so the two graded executions agree byte for byte.

## Local check

Grade on the kit's dev window the way the server does:

```sh
node cli/makefun.mjs grade-local --kit <kit dir> --bot <this repo> --driver process
```
