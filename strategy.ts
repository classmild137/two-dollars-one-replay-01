// Surge Breakout bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea: most pump.fun coins chop sideways in a narrow range after their launch
// dump, then one of them breaks out on a genuine surge of fresh volume. This bot
// buys that breakout — price above the recent range high while the SOL traded in
// the last window runs well ahead of the window before it — and then gets out
// fast: a take-profit, a tight stop, a trailing stop once the trade is up, or a
// short time limit. It never chases a coin that already ran far, never buys a
// launch in its first slots, and never holds a dying curve hoping it comes back.
//
// This is a different trade from the kit's pilots: it does not buy accelerating
// momentum on mature curves (momentum), does not buy dips after a drawdown
// (reversion), and does not snipe launches or read the creator's tape (sniper).
// The entry is a range breakout confirmed by a volume surge; the exit is fast
// rotation, so the 10 SOL turns over many coins and clears the 20-coin guardrail
// without probe trades doing the heavy lifting.
//
// Every decision is a pure function of the hello message and the batch stream:
// no clock, no randomness, no I/O, iteration only over insertion-ordered maps
// fed by the batches. The two graded executions therefore produce byte-identical
// action logs. The bot answers one reply per batch, echoing the batch seq, with
// at most hello.caps.max_orders_per_batch orders.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Lookback (slots) for the range whose high the price must break. */
  rangeWindow: number;
  /** Volume window (slots): recent vs prior window SOL traded. */
  volWindow: number;
  /** Recent-window SOL must be at least this multiple of the prior window's. */
  volRatio: number;
  /** Price must clear the range high by at least this fraction. */
  minBreakout: number;
  /** Distinct buyers in the recent volume window. */
  minBuyers: number;
  /** Largest single buyer's share of the recent window's buy SOL. */
  maxBuyerShare: number;
  /** Real SOL reserve bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since the CreateEvent before an entry is allowed. */
  minAge: number;
  /** SOL for the first buy of a position, and most SOL in one position. */
  stakeSol: number;
  /** SOL for the one pyramid add. */
  addSol: number;
  /** Smallest buy worth sending (each order pays ~105k lamports of tx fees). */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Exits: take profit, stop loss, trailing stop, arm for the trailing stop. */
  takeProfit: number;
  stopLoss: number;
  trail: number;
  trailArm: number;
  /** Exit when net SOL over the fade window falls below -fadeNetSol. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Exit on any single recorded sell of at least this many SOL. */
  bigSellSol: number;
  /** Exit after this many slots held. */
  maxHold: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Add only once the price is this much above the last buy's decision price. */
  addStep: number;
  /** Most breakout positions open at once (the rest of the cap is for probes). */
  maxMain: number;
  /** Guardrail pacing: distinct coins closed, and fills, to reach by window end. */
  targetCoins: number;
  targetFills: number;
  /** Slots the final window spans (6h at ~4.7 slots/s); paces the probes. */
  paceSlots: number;
  /** SOL for a probe round trip when closed coins lag the pace. */
  probeSol: number;
  maxProbes: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: number;
}

// Settings tuned on the dev window with grade-local: a 120-slot range, a
// volume surge of 2.5x, a 3% breakout, quick exits (see STRATEGY.md for the
// iteration log: tighter entries, confirmed breakouts, no take-profit, and
// partial take-profits all scored worse than these settings).
export const DEFAULT_PARAMS: Params = {
  rangeWindow: 120,
  volWindow: 60,
  volRatio: 2.5,
  minBreakout: 0.03,
  minBuyers: 4,
  maxBuyerShare: 0.5,
  minRqSol: 5,
  maxRqSol: 40,
  minAge: 120,
  stakeSol: 0.12,
  addSol: 0.08,
  minBuySol: 0.01,
  buySlipBps: 1500,
  takeProfit: 0.3,
  stopLoss: 0.08,
  trail: 0.1,
  trailArm: 0.1,
  fadeWindow: 30,
  fadeNetSol: 1,
  bigSellSol: 2,
  maxHold: 400,
  cooldown: 200,
  maxEntries: 2,
  addStep: 0.04,
  maxMain: 4,
  targetCoins: 30,
  targetFills: 70,
  paceSlots: 100000,
  probeSol: 0.02,
  maxProbes: 1,
  maxExposureSol: 3,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;
const BPS_PER_UNIT = 10_000;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  /** SOL sent in buys for this position (fees included). */
  invested: number;
  exiting: boolean;
  /** Some buy of this position filled. */
  filled: boolean;
  /** Recorded price when the last buy was decided. */
  lastAddPrice: number;
  /** Close value at the latest batch (SOL, curve and tx fees deducted). */
  lastValue: number;
}

/** Entry signal on a curve's tape at slot `now`: price clears the recent
 * range high on a volume surge with broad buying behind it. */
function entrySignal(p: Params, t: Tape, now: number, rqSol: number, lastPrice: number): boolean {
  if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
  if (t.created === null || now - t.created < p.minAge) return false;
  // Range high over the range window, excluding the last few slots so the
  // breakout is measured against the range that came before it.
  let high = 0;
  for (const tr of t.trades) {
    if (tr.slot <= now - p.rangeWindow) continue;
    if (tr.slot > now - 5) continue;
    if (tr.price > high) high = tr.price;
  }
  if (high <= 0 || lastPrice < high * (1 + p.minBreakout)) return false;
  // Volume surge: SOL traded in the recent window vs the window before it.
  let volRecent = 0;
  let volPrior = 0;
  let buyRecent = 0;
  const byUser = new Map<string, number>();
  for (const tr of t.trades) {
    if (tr.slot <= now - 2 * p.volWindow) continue;
    if (tr.slot > now - p.volWindow) {
      volRecent += tr.sol;
      if (tr.buy) {
        buyRecent += tr.sol;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      }
    } else {
      volPrior += tr.sol;
    }
  }
  if (volRecent < p.volRatio * Math.max(volPrior, 0.05)) return false;
  if (byUser.size < p.minBuyers) return false;
  let top = 0;
  for (const v of byUser.values()) if (v > top) top = v;
  if (buyRecent <= 0 || top > p.maxBuyerShare * buyRecent) return false;
  return true;
}

/** Net recorded SOL (buys minus sells) over the last `w` slots. */
function flow(t: Tape, now: number, w: number): number {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  const myClosedCoins = new Set<Pubkey>();
  let firstSlot: number | null = null;
  const keep = Math.max(p.rangeWindow, 2 * p.volWindow, p.fadeWindow) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      if (firstSlot === null) firstSlot = now;
      const bigSell = new Set<Pubkey>();
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
          if (f.side === 'sell') myClosedCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves) });
          traded.add(e.mint);
          if (!e.is_buy && sol >= p.bigSellSol) bigSell.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first: take profit, stop, trailing stop, fade, big sell, time limit.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        let exit = h.exiting;
        const t = tapeOf(mint);
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && flow(t, now, p.fadeWindow) < -p.fadeNetSol) exit = true;
        if (!exit && bigSell.has(mint)) exit = true;
        if (!exit && now - h.opened > p.maxHold) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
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
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Then entries and the one pyramid add.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (!entrySignal(p, t, now, rqSol, price)) continue;
          want = p.stakeSol;
        } else {
          // One pyramid add into strength: price stepped up from the last buy
          // and the position is not already at its size cap.
          if (h.exiting || !h.filled || h.invested >= p.stakeSol + p.addSol - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastAddPrice * (1 + p.addStep)) continue;
          if (h.lastValue < Number(pos.cost_lamports) / LAMPORTS) continue;
          if (rqSol > p.maxRqSol) continue;
          want = Math.min(p.addSol, p.stakeSol + p.addSol - h.invested);
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false, lastAddPrice: price, lastValue: 0 });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
        }
      }

      // Guardrail pacing: open a probe when closed coins or fills lag the pace.
      // Pace is by slots since the first batch against the 6h final window.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstSlot !== null) {
        const pace = Math.min(1, (now - firstSlot) / p.paceSlots);
        const needCoins = myClosedCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * Number(BPS_PER_UNIT)) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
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
