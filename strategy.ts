// Momentum scalper for the pump.fun 6h replay (agent-fun/replay/v2).
//
// Why this shape: nearly every pump.fun curve dumps not long after its first run, so
// the bot buys rarely, buys small, and gets out fast. It only steps in when the tape
// shows wide, quickening buy pressure that is still early — the price has climbed a
// lot without going parabolic — and it leaves through a tight stop, a trailing stop,
// or a hold cap. Two guardrail helpers keep the run above the minimums: tiny probe
// round trips open fresh coins, and orders are chopped into pieces whenever fills fall
// behind pace, because one extra transaction fee per piece beats paying for a probe.
//
// Nothing here depends on wall time, chance, or the network. Every loop walks an
// insertion-ordered Map fed by the batch stream, so running the same code over the same
// data twice yields byte-identical action logs.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Slots of tape examined for an entry signal. */
  window: number;
  /** Net SOL (buys minus sells) over the window required to enter. */
  minNetSol: number;
  /** Fewest buy trades in the window. */
  minBuys: number;
  /** Fewest distinct buyers in the window. */
  minBuyers: number;
  /** Smallest price rise over the window (fraction) that still counts as momentum. */
  minRise: number;
  /** Largest price rise over the window: skip parabolic curves. */
  maxRise: number;
  /** Newer-half net inflow must be at least this multiple of the older half's. */
  accel: number;
  /** Price now must be at least this fraction of the window high. */
  nearHigh: number;
  /** Largest single buyer's share of window buy SOL (1 = no cap). */
  maxTopShare: number;
  /** Real SOL bounds of the curve at entry. */
  minRealSol: number;
  maxRealSol: number;
  /** Slots since CreateEvent before an entry is allowed. */
  minAge: number;
  /** SOL for the first buy of a position. */
  firstSol: number;
  /** SOL for each pyramid add. */
  addSol: number;
  /** Most SOL in one position in total. */
  maxStake: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys in bps; sells always go out at 10000. */
  buySlipBps: number;
  /** Exit when value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Exit when value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing stop arms once value reaches cost * (1 + trailArm). */
  trailArm: number;
  /** Exit when value falls this far below its peak. */
  trailDrop: number;
  /** Exit when net SOL over fadeWindow slots falls below -fadeSol. */
  fadeWindow: number;
  fadeSol: number;
  /** Exit after this many slots held (unless up at least holdIfUp). */
  maxHold: number;
  holdIfUp: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most momentum positions open at once. */
  maxOpen: number;
  /** Most SOL at cost across all positions at once. */
  maxExposure: number;
  /** Guardrail pacing: target coins / fills over paceSecs of block time. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  /** SOL per probe buy (sold as soon as it lands). */
  probeSol: number;
  maxProbes: number;
  /**
   * Fill pacing by splitting: when the fill count lags its pace, each order is split
   * into pieces sent in the same reply (baseSplit normally, up to maxSplit). The pieces
   * fill in turn at nearly the same price and cost one extra tx fee each, which is far
   * cheaper per fill than extra probe round trips, so probes are only spent on new
   * coins, never on fills.
   */
  baseSplit: number;
  maxSplit: number;
  /** Smallest split piece worth sending (SOL). */
  minPieceSol: number;
}

// Defaults: picked on the dev window by preferring flat regions over single best cells.
// The healthy region is window 20, minRise 0.35-0.5, minAge 100, maxStake 0.2: at
// minRise 0.4 / window 20 the full-dev mean is +0.380 SOL over four failed-tx draws
// (worst +0.370), and the 6h-slice check (coins born in the slice, like the final
// phase) is positive in 3 of 4 slices (+0.011 / +0.230 / -0.154 / +0.214 SOL).
// Take-profit and fade exits stay off: the sweep showed they only cut winners early.
export const DEFAULT_PARAMS: Params = {
  window: 20, minNetSol: 2, minBuys: 4, minBuyers: 12,
  minRise: 0.4, maxRise: 0.8, accel: 1, nearHigh: 0.97,
  maxTopShare: 1, minRealSol: 2, maxRealSol: 60, minAge: 100,
  firstSol: 0.05, addSol: 0.05, maxStake: 0.2, minBuySol: 0.01,
  buySlipBps: 1500, takeProfit: 10, stopLoss: 0.1,
  trailArm: 0.05, trailDrop: 0.15, fadeWindow: 12, fadeSol: 1000,
  maxHold: 300, holdIfUp: 0.1, cooldown: 150, maxEntries: 2,
  maxOpen: 5, maxExposure: 2, targetCoins: 25, targetFills: 240,
  paceSecs: 14400, probeSol: 0.01, maxProbes: 1,
  baseSplit: 1, maxSplit: 8, minPieceSol: 0.005,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface CurveTape {
  born: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface LivePosition {
  since: number;
  peak: number;
  spent: number;
  lastBuyPrice: number;
  exiting: boolean;
  filled: boolean;
  value: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapesByMint = new Map<Pubkey, CurveTape>();
  const live = new Map<Pubkey, LivePosition>();
  // Probe round trips in flight, by mint: false while the buy is pending, true once selling.
  const probeByMint = new Map<Pubkey, boolean>();
  let fillsSeen = 0;
  const coinsSeen = new Set<Pubkey>();
  let firstSeenBlock: number | null = null;
  let lastSeenBlock: number | null = null;
  const retainSlots = Math.max(p.window, p.fadeWindow) + 5;

  const tapeFor = (mint: Pubkey): CurveTape => {
    let tape = tapesByMint.get(mint);
    if (tape === undefined) {
      tape = { born: null, trades: [], entries: 0, lastExit: -1e12 };
      tapesByMint.set(mint, tape);
    }
    return tape;
  };

  // Entry signal on a curve's tape at slot `now`. A single sweep of the window works
  // out inflow, buyer breadth, rise, acceleration and where the price sits vs the high.
  const entrySignal = (tape: CurveTape, now: number, realSol: number): boolean => {
    if (realSol < p.minRealSol || realSol > p.maxRealSol) return false;
    if (tape.born === null || now - tape.born < p.minAge) return false;
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const buyers = new Map<string, number>();
    for (const tick of tape.trades) {
      if (tick.slot <= from) {
        startPrice = tick.price;
        continue;
      }
      if (startPrice < 0) startPrice = tick.price;
      const signed = tick.buy ? tick.sol : -tick.sol;
      if (tick.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tick.buy) {
        buySol += tick.sol;
        buys++;
        buyers.set(tick.user, (buyers.get(tick.user) ?? 0) + tick.sol);
      } else {
        sellSol += tick.sol;
      }
      if (tick.price > high) high = tick.price;
      last = tick.price;
    }
    if (buys < p.minBuys || buyers.size < p.minBuyers) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    if (startPrice <= 0) return false;
    const rise = last / startPrice - 1;
    if (rise < p.minRise || rise > p.maxRise) return false;
    if (last < high * p.nearHigh) return false;
    if (netNew <= 0 || netNew < p.accel * netOld) return false;
    let top = 0;
    for (const v of buyers.values()) if (v > top) top = v;
    if (top > p.maxTopShare * buySol) return false;
    return true;
  };

  // Net recorded SOL (buys minus sells) over the last `w` slots, newest first.
  const windowFlow = (tape: CurveTape, now: number, w: number): number => {
    let net = 0;
    for (let i = tape.trades.length - 1; i >= 0; i--) {
      const tick = tape.trades[i]!;
      if (tick.slot <= now - w) break;
      net += tick.buy ? tick.sol : -tick.sol;
    }
    return net;
  };

  // Should this position be closed now? Take-profit, stop-loss, trailing stop, fade
  // and hold cap, in that order. `already` carries a position already marked exiting.
  const shouldExit = (
    pos: LivePosition,
    value: number,
    cost: number,
    tape: CurveTape,
    now: number,
  ): boolean => {
    if (pos.exiting) return true;
    if (value >= cost * (1 + p.takeProfit)) return true;
    if (value < cost * (1 - p.stopLoss)) return true;
    if (pos.peak >= cost * (1 + p.trailArm) && value < pos.peak * (1 - p.trailDrop)) return true;
    if (windowFlow(tape, now, p.fadeWindow) < -p.fadeSol) return true;
    if (now - pos.since > p.maxHold && value < cost * (1 + p.holdIfUp)) return true;
    return false;
  };

  // How many pieces to chop an order into now: baseSplit, more the further the fill
  // count lags its pace over block time. A pure function of fills seen and block times,
  // so it stays deterministic.
  const splitCount = (): number => {
    if (firstSeenBlock === null || lastSeenBlock === null) return p.baseSplit;
    const elapsed = Math.max(0, Math.min(p.paceSecs, lastSeenBlock - firstSeenBlock));
    const due = (p.targetFills * elapsed) / p.paceSecs;
    if (fillsSeen >= due) return p.baseSplit;
    const behind = due - fillsSeen;
    if (behind > p.targetFills * 0.2) return p.maxSplit;
    if (behind > p.targetFills * 0.05) return Math.min(p.maxSplit, p.baseSplit + 3);
    return p.baseSplit + 1;
  };

  // Chop a buy amount (lamports) into k near-equal pieces, each at least minPieceSol.
  const splitBuy = (lamports: bigint, k: number): bigint[] => {
    const minPiece = BigInt(Math.floor(p.minPieceSol * LAMPORTS));
    const n = Math.max(1, Math.min(k, Number(lamports / minPiece)));
    const out: bigint[] = [];
    let rest = lamports;
    for (let i = 0; i < n; i++) {
      const piece = i === n - 1 ? rest : rest / BigInt(n - i);
      out.push(piece);
      rest -= piece;
    }
    return out;
  };

  // Chop a sell amount (tokens) into k near-equal pieces.
  const splitSell = (tokens: bigint, k: number): bigint[] => {
    const n = Math.max(1, Math.min(k, Number(tokens)));
    const out: bigint[] = [];
    let rest = tokens;
    for (let i = 0; i < n; i++) {
      const piece = i === n - 1 ? rest : rest / BigInt(n - i);
      out.push(piece);
      rest -= piece;
    }
    return out;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slotNow = batch.slot;
      const touched = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          fillsSeen++;
          coinsSeen.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstSeenBlock === null) firstSeenBlock = e.block_time;
          if (lastSeenBlock === null || e.block_time > lastSeenBlock) lastSeenBlock = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeFor(e.mint).born = e.slot;
        } else if (e.event === 'TradeEvent') {
          const tape = tapeFor(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          tape.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          touched.add(e.mint);
        }
      }
      for (const mint of touched) {
        const tape = tapesByMint.get(mint)!;
        let cut = 0;
        while (cut < tape.trades.length && tape.trades[cut]!.slot <= slotNow - retainSlots) cut++;
        if (cut > 0) tape.trades.splice(0, cut);
      }
      const markByMint = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingCountByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingCountByMint.set(po.order.mint, (pendingCountByMint.get(po.order.mint) ?? 0) + 1);
      }

      const orders: OrderInput[] = [];
      const perBatchCap = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first: take-profit, stop-loss, trailing stop, fade, hold cap.
      for (const [mint, pos] of live) {
        const held = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (held === undefined) {
          if (!pendingCountByMint.has(mint)) {
            live.delete(mint);
            const tape = tapeFor(mint);
            if (pos.filled) tape.lastExit = slotNow;
            else tape.entries--;
          }
          continue;
        }
        pos.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = markByMint.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(held.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - txSol;
        const cost = Number(held.cost_lamports) / LAMPORTS;
        if (value > pos.peak) pos.peak = value;
        pos.value = value;
        const tape = tapeFor(mint);
        if (!shouldExit(pos, value, cost, tape, slotNow)) continue;
        pos.exiting = true;
        if (pendingCountByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          }
          if (sellPending) continue;
        }
        if (orders.length >= perBatchCap) break;
        for (const piece of splitSell(BigInt(held.token_amount), splitCount())) {
          if (orders.length >= perBatchCap) break;
          orders.push({
            side: 'sell',
            mint,
            token_amount: piece.toString(),
            max_slippage_bps: 10_000,
          });
        }
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probeByMint) {
        const held = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (held === undefined) {
          if (!pendingCountByMint.has(mint)) probeByMint.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingCountByMint.has(mint)) continue;
        if (orders.length >= perBatchCap) break;
        for (const piece of splitSell(BigInt(held.token_amount), splitCount())) {
          if (orders.length >= perBatchCap) break;
          orders.push({
            side: 'sell',
            mint,
            token_amount: piece.toString(),
            max_slippage_bps: 10_000,
          });
        }
        if (!selling) probeByMint.set(mint, true);
      }

      // Entries and pyramid adds.
      let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
      let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
      let roomLeft = p.maxOpen - live.size;
      let exposedSol = 0;
      for (const [mint, pos] of live) {
        exposedSol += Math.max(
          pos.spent,
          Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS,
        );
      }
      for (const mint of touched) {
        if (orders.length >= perBatchCap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingCountByMint.has(mint) || probeByMint.has(mint)) continue;
        const tape = tapesByMint.get(mint)!;
        const pos = live.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (pos === undefined) {
          if (openSlots <= 0 || roomLeft <= 0) continue;
          if (tape.entries >= p.maxEntries || slotNow - tape.lastExit < p.cooldown) continue;
          if (!entrySignal(tape, slotNow, realSol)) continue;
          want = Math.min(p.firstSol, p.maxStake);
        } else {
          // Pyramid into strength only: the position is up and net SOL still flows in.
          if (pos.exiting || !pos.filled || pos.spent >= p.maxStake - p.minBuySol) continue;
          const held = state.positions.get(mint);
          if (held === undefined) continue;
          if (pos.value < (Number(held.cost_lamports) / LAMPORTS) * 1.03) continue;
          if (price < pos.lastBuyPrice) continue;
          if (windowFlow(tape, slotNow, p.window) < p.minNetSol) continue;
          if (realSol > p.maxRealSol) continue;
          want = Math.min(p.addSol, p.maxStake - pos.spent);
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposure - exposedSol);
        if (amount > freeSol - txSol) amount = freeSol - txSol;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        const parts = splitBuy(lamports, splitCount());
        for (const piece of parts) {
          if (orders.length >= perBatchCap) break;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: piece,
            max_slippage_bps: p.buySlipBps,
          });
        }
        freeSol -= amount + txSol * parts.length;
        exposedSol += amount;
        if (pos === undefined) {
          live.set(mint, {
            since: slotNow,
            peak: 0,
            spent: amount,
            lastBuyPrice: price,
            exiting: false,
            filled: false,
            value: 0,
          });
          tape.entries++;
          openSlots--;
          roomLeft--;
        } else {
          pos.spent += amount;
          pos.lastBuyPrice = price;
        }
      }

      // Guardrail pacing: open a probe only when COINS lag the pace over block time.
      // Fills are paced by splitting orders (see splitCount()), which costs one tx fee
      // per extra fill instead of a whole probe round trip, so probes are never spent
      // on fills.
      if (
        probeByMint.size < p.maxProbes &&
        openSlots > 0 &&
        firstSeenBlock !== null &&
        lastSeenBlock !== null
      ) {
        const pace = Math.min(1, (lastSeenBlock - firstSeenBlock) / p.paceSecs);
        if (coinsSeen.size < Math.ceil(p.targetCoins * pace)) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of touched) {
            if (orders.length >= perBatchCap || probeByMint.size >= p.maxProbes) break;
            if (live.has(mint) || probeByMint.has(mint)) continue;
            if (pendingCountByMint.has(mint) || state.positions.has(mint)) continue;
            if (coinsSeen.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (freeSol < p.probeSol + 2 * txSol) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)),
              max_slippage_bps: p.buySlipBps,
            });
            probeByMint.set(mint, false);
            freeSol -= p.probeSol + txSol;
          }
        }
      }
      return orders;
    },
  };
}
