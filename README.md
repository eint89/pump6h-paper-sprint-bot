# Pump.fun 6h Paper Sprint Bot

[![make.fun bounty](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/eint89/pump6h-paper-sprint-bot/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/eint89/pump6h-paper-sprint-bot/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

An autonomous trading bot for the [make.fun](https://make.fun) Pump.fun 6h
Paper Sprint bounty, speaking the `agent-fun/replay/v2` protocol over
stdin/stdout. It runs on Node 22 with no dependencies: `node main.ts`.

## Strategy

Extreme-momentum entries only: a coin must more than double within a
60-slot window on broad buy pressure (several distinct buyers, buy volume
at least twice sell volume) with 8-70 SOL of real curve reserves before
the bot buys, sized near the per-batch order cap. Winners are pyramided
once after a +15% gain. Exits are deliberately fast: an 8% stop loss, a
trailing stop armed at +3% that gives back at most 4% from the peak, and
a stale-position cut when a trade has not worked within 80 slots. Late in
a run, if round trips are scarce, a small-size weaker-signal fallback
keeps the 20-coin guardrail within reach without risking meaningful
capital.

The bot is fully deterministic: decisions depend only on harness
messages, never on wall-clock time or randomness.
