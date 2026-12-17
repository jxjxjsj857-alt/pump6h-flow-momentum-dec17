// Pump.fun 6H Paper Sprint (Dec 17) entry: flow-momentum scalper.
//
// Market facts that shape this bot (from competition.yaml in the kit):
//   capital 10 SOL, at most 5 open positions, one reply's buys on a mint capped at
//   100 bps (1%) of that mint's real SOL reserve, orders fill 2 slots after the
//   decision batch, curve fees about 95+30 bps each way plus ~0.000105 SOL tx fee
//   per order, and a paid place needs net PnL > 0 with a round trip of at least
//   0.01 SOL on at least 20 distinct coins and drawdown at most 50%.
//
// Consequences:
//   * The 1% cap means a 0.05 SOL buy needs >= 5 SOL of real reserve, so fresh
//     curves (real reserve 0) are untradeable until other buyers fund them.
//   * Round-trip curve fees alone are ~2.5%, so a trade must expect a move well
//     past that; tiny scalps for 1-2% are structurally negative.
//   * Five slots must recycle fast enough to reach 20 coins in 6 hours, so
//     positions get a hard time stop instead of being held to the flatten.
//
// Strategy: watch every mint's trade flow. A mint becomes a candidate when, over
// a recent slot window, buy volume dominates sell volume, several distinct
// buyers showed up, and the curve price (virtual quote / virtual token) is
// rising but not yet parabolic versus where we first saw it. Buy a modest fixed
// stake (capped by the 1% rule), then exit on take-profit, stop-loss, a trailing
// give-back from the peak, a flow flip (heavy recent selling), or the time stop,
// whichever comes first. One position per mint ever: re-entering a coin we
// already round-tripped does not help the 20-coin guardrail and usually means
// chasing a move that already happened.
//
// Guardrail insurance: if elapsed slots grow while distinct traded coins lag
// behind the pace needed for 20, entry thresholds relax in steps and the stake
// shrinks, so late filler trades risk little while still counting as round
// trips. Everything is a pure function of the batches seen (no clock, no
// randomness), so the two grading executions agree byte for byte.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ---- tunables -------------------------------------------------------------
const STAKE = LAMPORTS_PER_SOL * 15n / 100n; // ~0.071 SOL normal stake
const FILLER_STAKE = LAMPORTS_PER_SOL / 40n; // 0.025 SOL late filler stake
const MIN_BUY = LAMPORTS_PER_SOL / 50n; // 0.02 SOL: safely above the 0.01 round-trip floor
const FLOW_WINDOW_SLOTS = 90; // recent-flow window (~36 s at 0.4 s/slot)
const PRICE_WINDOW_SLOTS = 60; // momentum lookback
const TAKE_PROFIT = 1.40; // sell at +28% versus entry price
const STOP_LOSS = 0.90; // sell at -12%
const TRAIL_ARM = 1.18; // trailing exit arms once +14% was seen
const TRAIL_GIVEBACK = 0.92; // ...and fires on an 8% drop from the peak
const TIME_STOP_SLOTS = 600; // ~4.3 minutes max hold
const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 2500;

interface FlowTick {
  slot: number;
  buySol: number;
  sellSol: number;
  buyer: string | null;
}

interface MintWatch {
  firstPrice: number;
  firstSlot: number;
  priceHist: { slot: number; price: number }[];
  flow: FlowTick[];
  traded: boolean; // we have bought (or have a buy pending) this mint
  entryPrice: number | null;
  entrySlot: number;
  peakPrice: number;
  sellSent: boolean;
}

const watches = new Map<string, MintWatch>();
let firstBatchSlot: number | null = null;
let distinctTraded = 0;

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  // Scale by 1e9 before dividing so bigint precision survives the float cast.
  return Number((vq * 1_000_000_000n) / vt) / 1e9;
}

function watchFor(mint: string, slot: number, price: number): MintWatch {
  let w = watches.get(mint);
  if (!w) {
    w = {
      firstPrice: price,
      firstSlot: slot,
      priceHist: [],
      flow: [],
      traded: false,
      entryPrice: null,
      entrySlot: 0,
      peakPrice: 0,
      sellSent: false,
    };
    watches.set(mint, w);
  }
  return w;
}

/** Price about PRICE_WINDOW_SLOTS ago, or the earliest sample we have. */
function priceAgo(w: MintWatch, slot: number): number | null {
  const target = slot - PRICE_WINDOW_SLOTS;
  let best: number | null = null;
  for (const p of w.priceHist) {
    if (p.slot <= target) best = p.price;
    else break;
  }
  if (best !== null) return best;
  return w.priceHist.length > 0 ? w.priceHist[0].price : null;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstBatchSlot === null) firstBatchSlot = slot;
    const elapsed = slot - firstBatchSlot;

    // Fold this batch's trades into per-mint flow/price watches. state.curves
    // already holds post-trade reserves; events give flow and counterparties.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (p > 0) watchFor(e.mint, slot, p);
      } else if (e.event === 'TradeEvent') {
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        const w = watchFor(e.mint, slot, p);
        const sol = Number(BigInt(e.quote_amount)) / 1e9;
        w.flow.push({
          slot,
          buySol: e.is_buy ? sol : 0,
          sellSol: e.is_buy ? 0 : sol,
          buyer: e.is_buy ? e.user : null,
        });
        if (p > 0) {
          if (w.firstPrice === 0) w.firstPrice = p;
          w.priceHist.push({ slot, price: p });
        }
      }
    }
    // Prune old samples so memory stays flat over a 6-hour replay. Held mints
    // keep their entry bookkeeping in the watch itself, not in the samples.
    for (const w of watches.values()) {
      while (w.flow.length > 0 && w.flow[0].slot < slot - FLOW_WINDOW_SLOTS) w.flow.shift();
      while (w.priceHist.length > 2 && w.priceHist[1].slot < slot - PRICE_WINDOW_SLOTS * 2) {
        w.priceHist.shift();
      }
    }

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // ---- exits first: freeing a slot matters more than opening a new one ----
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      const w = watches.get(mint);
      const curve = state.curves.get(mint);
      if (!w || !curve || curve.complete || w.sellSent) continue;
      // A sell already in flight shows in pending; do not double-sell.
      let pendingSell = false;
      for (const p of state.pending.values()) {
        if (p.order.side === 'sell' && p.order.mint === mint) pendingSell = true;
      }
      if (pendingSell) continue;

      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      if (w.entryPrice === null) {
        // First batch we actually hold it: anchor entry price/slot here. The
        // fill happened 2 slots after our decision, so this is close to cost.
        w.entryPrice = price;
        w.entrySlot = slot;
        w.peakPrice = price;
      }
      if (price > w.peakPrice) w.peakPrice = price;
      const ratio = price / w.entryPrice;
      const heldSlots = slot - w.entrySlot;

      let recentSell = 0;
      let recentBuy = 0;
      for (const t of w.flow) {
        recentSell += t.sellSol;
        recentBuy += t.buySol;
      }
      const flowFlip = recentSell > 0.6 && recentSell > recentBuy * 2.2;

      const exit =
        ratio >= TAKE_PROFIT ||
        ratio <= STOP_LOSS ||
        (w.peakPrice >= w.entryPrice * TRAIL_ARM && price <= w.peakPrice * TRAIL_GIVEBACK) ||
        flowFlip ||
        heldSlots >= TIME_STOP_SLOTS;
      if (exit) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        w.sellSent = true;
      }
    }

    // ---- entries ------------------------------------------------------------
    // Pace check for the 20-coin guardrail: 6 h is roughly 54k slots. If we
    // are behind the linear pace, relax thresholds (level 1/2) so slots keep
    // recycling into fresh coins instead of sitting idle.
    const paceNeeded = Math.min(20, Math.floor((elapsed / 54000) * 26));
    const behind = paceNeeded - distinctTraded;
    const relax = behind >= 6 ? 2 : behind >= 3 ? 1 : 0;

    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();

    if (slotsFree > 0 && orders.length < maxOrders) {
      interface Candidate {
        mint: string;
        score: number;
        amount: bigint;
      }
      const candidates: Candidate[] = [];

      for (const [mint, w] of watches) {
        if (w.traded || state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const cap = state.maxBuyLamports(mint);
        if (cap < MIN_BUY) continue; // real reserve too thin for a countable buy
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price <= 0 || w.firstPrice <= 0) continue;

        // Not already parabolic: entering after a 3x+ run pays the top.
        const sinceFirst = price / w.firstPrice;
        if (sinceFirst > (relax === 2 ? 4 : 2.0)) continue;
        // Very old, quiet curves rarely restart; skip stale watches unless desperate.
        if (relax < 2 && slot - w.firstSlot > 9000 && w.flow.length < 3) continue;

        let buySol = 0;
        let sellSol = 0;
        const buyers = new Set<string>();
        let buys = 0;
        for (const t of w.flow) {
          buySol += t.buySol;
          sellSol += t.sellSol;
          if (t.buyer) {
            buyers.add(t.buyer);
            buys++;
          }
        }
        const ago = priceAgo(w, slot);
        const momentum = ago && ago > 0 ? price / ago : 1;

        const minBuySol = relax === 2 ? 0.5 : relax === 1 ? 2.5 : 6.0;
        const minBuyers = relax === 2 ? 3 : relax === 1 ? 6 : 10;
        const minMomentum = relax === 2 ? 1.02 : relax === 1 ? 1.08 : 1.15;
        const maxSellRatio = relax === 2 ? 0.7 : relax === 1 ? 0.45 : 0.35;

        if (buySol < minBuySol) continue;
        if (buyers.size < minBuyers) continue;
        if (momentum < minMomentum || momentum > 1.45) continue;
        if (relax === 0 && cap < STAKE) continue;
        if (sellSol > buySol * maxSellRatio) continue;

        // Rank by flow strength tempered by how far price already ran.
        const score = (buySol / (1 + sellSol)) * Math.min(momentum, 1.6) * (1 + buyers.size / 12);
        const stake = relax === 2 ? FILLER_STAKE : STAKE;
        const amount = cap < stake ? cap : stake;
        if (amount < MIN_BUY) continue;
        candidates.push({ mint, score, amount });
      }

      candidates.sort((a, b) => b.score - a.score);
      for (const c of candidates) {
        if (orders.length >= maxOrders || slotsFree <= 0) break;
        if (free < c.amount + tx) continue;
        const w = watches.get(c.mint);
        if (!w || w.traded) continue;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: c.amount,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        w.traded = true;
        w.entryPrice = null; // anchored when the position first appears
        w.sellSent = false;
        distinctTraded++;
        free -= c.amount + tx;
        slotsFree--;
      }
    }

    return orders;
  },
});
