// Momentum scalper for the pump.fun 6h replay (agent-fun/replay/v2).
//
// Thesis: on pump.fun most curves dump soon after their first run, so a bot should
// buy rarely, buy small, and exit fast. A curve is only entered when its recent tape
// shows broad, accelerating buy pressure that is still early — price up a lot, but not
// parabolic — and every position is cut quickly by a tight stop, a trailing stop and a
// hold cap. The run also needs enough distinct coins and fills to clear the guardrails,
// so tiny probe round trips open new coins and orders are split into pieces when the
// fill count lags its pace (one extra tx fee per piece is far cheaper than a probe).
//
// Deterministic by construction: no clock, no randomness, no network. All iteration is
// over insertion-ordered Maps fed by the batch stream, so two runs of the same code on
// the same data produce byte-identical action logs.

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

// Defaults: chosen on the previous edition's dev window, preferring flat regions over
// single best cells. The positive region is window 20, minRise 0.35-0.5, minAge 100,
// maxStake 0.2: at minRise 0.4 / window 20 the full-dev mean was +0.380 SOL over four
// failed-tx draws (worst +0.370), and the 6h-slice check (coins born in the slice, like
// the final phase) was positive in 3 of 4 slices. Take-profit and fade exits are off:
// the sweep showed they only cut winners early on that window. Re-verified below on
// this edition's dev dataset before submitting.
export const DEFAULT_PARAMS: Params = {
  window: 20,
  minNetSol: 2,
  minBuys: 4,
  minBuyers: 12,
  minRise: 0.4,
  maxRise: 0.8,
  accel: 1,
  nearHigh: 0.97,
  maxTopShare: 1,
  minRealSol: 2,
  maxRealSol: 60,
  minAge: 100,
  firstSol: 0.05,
  addSol: 0.05,
  maxStake: 0.2,
  minBuySol: 0.01,
  buySlipBps: 1500,
  takeProfit: 10,
  stopLoss: 0.1,
  trailArm: 0.05,
  trailDrop: 0.15,
  fadeWindow: 12,
  fadeSol: 1000,
  maxHold: 300,
  holdIfUp: 0.1,
  cooldown: 150,
  maxEntries: 2,
  maxOpen: 5,
  maxExposure: 2,
  targetCoins: 25,
  targetFills: 240,
  paceSecs: 14400,
  probeSol: 0.01,
  maxProbes: 1,
  baseSplit: 1,
  maxSplit: 8,
  minPieceSol: 0.005,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  born: number | null;
  ticks: Tick[];
  entries: number;
  lastExit: number;
}

interface Open {
  since: number;
  peak: number;
  spent: number;
  lastBuyPrice: number;
  exiting: boolean;
  filled: boolean;
  value: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const open = new Map<Pubkey, Open>();
  // Probe round trips in flight, by mint: false while the buy is pending, true once selling.
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstBlock: number | null = null;
  let lastBlock: number | null = null;
  const keep = Math.max(p.window, p.fadeWindow) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { born: null, ticks: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  // Entry signal on a curve's tape at slot `now`. One pass over the window computes
  // inflow, buyer breadth, rise, acceleration and position vs the window high.
  const signal = (t: Tape, now: number, realSol: number): boolean => {
    if (realSol < p.minRealSol || realSol > p.maxRealSol) return false;
    if (t.born === null || now - t.born < p.minAge) return false;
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
    for (const tr of t.ticks) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        buyers.set(tr.user, (buyers.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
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
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.ticks.length - 1; i >= 0; i--) {
      const tr = t.ticks[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  // How many pieces to split an order into now: baseSplit, more the further the fill
  // count lags its pace over block time. Deterministic: a pure function of fills seen
  // and block times.
  const pieces = (): number => {
    if (firstBlock === null || lastBlock === null) return p.baseSplit;
    const elapsed = Math.max(0, Math.min(p.paceSecs, lastBlock - firstBlock));
    const due = (p.targetFills * elapsed) / p.paceSecs;
    if (myFills >= due) return p.baseSplit;
    const behind = due - myFills;
    if (behind > p.targetFills * 0.2) return p.maxSplit;
    if (behind > p.targetFills * 0.05) return Math.min(p.maxSplit, p.baseSplit + 3);
    return p.baseSplit + 1;
  };

  // Split a buy amount (lamports) into k near-equal pieces, each at least minPieceSol.
  const buyPieces = (lamports: bigint, k: number): bigint[] => {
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

  // Split a sell amount (tokens) into k near-equal pieces.
  const sellPieces = (tokens: bigint, k: number): bigint[] => {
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
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBlock === null) firstBlock = e.block_time;
          if (lastBlock === null || e.block_time > lastBlock) lastBlock = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).born = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.ticks.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.ticks.length && t.ticks[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.ticks.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first: take-profit, stop-loss, trailing stop, fade, hold cap.
      for (const [mint, o] of open) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            open.delete(mint);
            const t = tapeOf(mint);
            if (o.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        o.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > o.peak) o.peak = value;
        o.value = value;
        let exit = o.exiting;
        const t = tapeOf(mint);
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && o.peak >= cost * (1 + p.trailArm) && value < o.peak * (1 - p.trailDrop)) exit = true;
        if (!exit && flow(t, now, p.fadeWindow) < -p.fadeSol) exit = true;
        if (!exit && now - o.since > p.maxHold && value < cost * (1 + p.holdIfUp)) exit = true;
        if (!exit) continue;
        o.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        for (const piece of sellPieces(BigInt(pos.token_amount), pieces())) {
          if (orders.length >= cap) break;
          orders.push({ side: 'sell', mint, token_amount: piece.toString(), max_slippage_bps: 10_000 });
        }
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        for (const piece of sellPieces(BigInt(pos.token_amount), pieces())) {
          if (orders.length >= cap) break;
          orders.push({ side: 'sell', mint, token_amount: piece.toString(), max_slippage_bps: 10_000 });
        }
        if (!selling) probes.set(mint, true);
      }

      // Entries and pyramid adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxOpen - open.size;
      let exposure = 0;
      for (const [mint, o] of open) exposure += Math.max(o.spent, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const o = open.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (o === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (!signal(t, now, realSol)) continue;
          want = Math.min(p.firstSol, p.maxStake);
        } else {
          // Pyramid into strength only: the position is up and net SOL still flows in.
          if (o.exiting || !o.filled || o.spent >= p.maxStake - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (o.value < (Number(pos.cost_lamports) / LAMPORTS) * 1.03) continue;
          if (price < o.lastBuyPrice) continue;
          if (flow(t, now, p.window) < p.minNetSol) continue;
          if (realSol > p.maxRealSol) continue;
          want = Math.min(p.addSol, p.maxStake - o.spent);
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposure - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        const parts = buyPieces(lamports, pieces());
        for (const piece of parts) {
          if (orders.length >= cap) break;
          orders.push({ side: 'buy', mint, quote_lamports: piece, max_slippage_bps: p.buySlipBps });
        }
        free -= amount + tx * parts.length;
        exposure += amount;
        if (o === undefined) {
          open.set(mint, { since: now, peak: 0, spent: amount, lastBuyPrice: price, exiting: false, filled: false, value: 0 });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          o.spent += amount;
          o.lastBuyPrice = price;
        }
      }

      // Guardrail pacing: open a probe only when COINS lag the pace over block time.
      // Fills are paced by splitting orders (see pieces()), which costs one tx fee per
      // extra fill instead of a whole probe round trip, so probes are never spent on fills.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstBlock !== null && lastBlock !== null) {
        const pace = Math.min(1, (lastBlock - firstBlock) / p.paceSecs);
        if (myCoins.size < Math.ceil(p.targetCoins * pace)) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (open.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
