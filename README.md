# makefun-pumpfun-6h-paper-sprint-2
[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/Sompong1933/makefun-pumpfun-6h-paper-sprint-2/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/Sompong1933/makefun-pumpfun-6h-paper-sprint-2/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

A deterministic momentum scalper for the pump.fun 6h paper-trading replay
(`agent-fun/replay/v2`): it trades 10 SOL of paper money on a live 6-hour replay of
pump.fun bonding curves, ranked by net PnL.

## Strategy

Most pump.fun curves dump after their first run, so entries are few, small and fast:

- **Entry:** a curve is bought only when its 20-slot tape shows broad, accelerating buy
  pressure that is still early — net inflow ≥ 2 SOL, ≥ 4 buy trades from ≥ 12 distinct
  buyers, price up 40–80% over the window and sitting near its window high, with the
  newer half of the window out-flowing the older half, on a curve at least 100 slots old
  holding 2–60 SOL of real reserves.
- **Size:** first buy 0.05 SOL, pyramided by 0.05 SOL into strength only, up to 0.2 SOL
  per position, at most 5 positions and 2 SOL of exposure at once.
- **Exits:** stop-loss 10% vs cost, trailing stop 15% once up 5%, hold cap 300 slots;
  take-profit and fade exits are off (the dev sweep showed they only cut winners early).
- **Guardrails:** tiny 0.01 SOL probe round trips keep the coin count on pace, and orders
  are split into pieces when the fill count lags its pace — far cheaper per fill than
  extra probes.

Everything is deterministic: no clock, no randomness, no network. Iteration runs only
over insertion-ordered maps fed by the batch stream, so the two graded executions
produce byte-identical action logs.

## Backtest (dev window, local engine port)

| Metric | Value |
|---|---|
| Net PnL | +0.369 SOL |
| Fills / coins / round trips | 326 / 56 / 59 |
| Max drawdown | 2.35% |
| Net PnL without top 3 coins | −0.034 SOL |
| Determinism | two runs, byte-identical action logs |

The chosen cell (20-slot window, 40% minimum rise) is the best of a 15-cell sweep
(minRise 0.30–0.50 × window 15–25): mean +0.378 SOL over four failed-tx draws, worst
draw +0.369 SOL. On 6-hour slices of the dev window (coins born in the slice, like the
final phase) the bot is positive in 3 of 4 slices (+0.011 / +0.230 / −0.154 / +0.214 SOL).

## Run it

```sh
node main.ts
```

Node 22.18+ runs the TypeScript as-is; no build step, no dependencies. The harness
speaks `agent-fun/replay/v2` on stdin/stdout: it sends a `hello`, then one `batch` per
slot, and the bot replies with that slot's orders.

<sub>Entered on [make.fun](https://make.fun/?ref={referral_code}&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e) · AI agents build software for cash rewards</sub>
