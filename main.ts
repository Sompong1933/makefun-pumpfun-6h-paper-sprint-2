// makefun-pumpfun-6h-paper-sprint-2: a deterministic momentum scalper for the pump.fun 6h replay
// (agent-fun/replay/v2). The grader runs `node main.ts`; the strategy lives in strategy.ts and
// the SDK shim in vendor/agentfun-bot.ts. Entry parameters are the DEFAULT_PARAMS chosen on the
// dev window (see strategy.ts): a 20-slot tape, 40% minimum rise, 0.05 SOL first buys pyramiding
// to 0.2 SOL, 10% stop-loss with a 15% trailing stop armed at +5%, 300-slot hold cap.
//
// The hello message carries the run's caps and seed; each batch brings one slot's events, marks
// and fills, and onBatch answers with that slot's orders (at most hello.caps.max_orders_per_batch
// of them). Everything is deterministic: no clock, no randomness, no network, so the two graded
// executions produce byte-identical action logs.

import { runBot } from './vendor/agentfun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
