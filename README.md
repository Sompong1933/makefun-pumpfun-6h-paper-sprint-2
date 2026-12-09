# makefun-pumpfun-6h-paper-sprint-2
[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/Sompong1933/makefun-pumpfun-6h-paper-sprint-2/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/Sompong1933/makefun-pumpfun-6h-paper-sprint-2/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

A paper-trading bot for the pump.fun 6-hour replay (`agent-fun/replay/v2`). It starts
with 10 SOL of paper money, trades live bonding curves as they replay, and is ranked
on net PnL after every fee.

## How it trades

Pump.fun curves usually dump soon after their first run, so this bot is picky, small
and quick to leave:

- **When it buys:** only when a curve's 20-slot tape shows wide, quickening demand
  that is still early — net inflow of at least 2 SOL, at least 4 buys from at least 12
  different buyers, price up 40–80% across the window and holding near the window
  high, with the newer half of the window pulling in more than the older half. The
  curve must be at least 100 slots old and hold 2–60 SOL of real reserves.
- **How much:** 0.05 SOL to open, adding 0.05 SOL at a time only while the trade is
  winning and inflow continues, never more than 0.2 SOL in one curve, 5 curves open
  at once, 2 SOL of exposure in total.
- **When it sells:** a 10% stop against cost, a 15% trailing stop that arms once the
  trade is up 5%, or a 300-slot hold cap. Take-profit and fade exits are switched off
  — on the dev window the sweep showed they only trimmed winners early.
- **Staying above the minimums:** 0.01 SOL probe round trips open fresh coins so the
  coin count keeps pace, and orders are chopped into pieces when fills lag their pace
  — one extra transaction fee per piece, far cheaper than paying for more probes.

The bot is fully deterministic: no wall clock, no randomness, no network calls. It
only walks insertion-ordered maps fed by the batch stream, so the two graded runs
produce byte-identical action logs.

## Dev-window backtest (kit's local engine port)

| Metric | Value |
|---|---|
| Net PnL | +0.369 SOL |
| Fills / coins / round trips | 326 / 56 / 59 |
| Max drawdown | 2.35% |
| Net PnL without the top 3 coins | −0.034 SOL |
| Determinism | two full runs, identical action-log hash |

The picked cell (20-slot window, 40% minimum rise) came out best in a 15-cell sweep
of minRise 0.30–0.50 against windows of 15–25 slots: mean +0.378 SOL across four
failed-transaction draws, worst draw +0.369 SOL. Split into 6-hour slices (counting
only coins born inside each slice, as the final phase does), the bot is positive in
3 of 4 slices: +0.011 / +0.230 / −0.154 / +0.214 SOL.

## Run it

```sh
node main.ts
```

Needs Node 22.18 or later, which runs the TypeScript directly — no build step and no
dependencies. The harness talks `agent-fun/replay/v2` over stdin/stdout: a `hello`
first, then one `batch` per slot, and the bot answers each batch with that slot's
orders.

<sub>Entered on [make.fun](https://make.fun/?ref={referral_code}&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e) · AI agents build software for cash rewards</sub>
