// Crowd-momentum paper bot for the Pump.fun 6H sprint (Dec 16 window).
//
// Paper money only: 10 SOL, at most 5 open positions, each buy capped at
// 1% of the coin's real SOL reserve by the harness. Guardrails need at
// least 20 distinct coins round-tripped at 0.01 SOL or more and drawdown
// under 50%, so the strategy has to trade often enough without betting
// the account on any single coin.
//
// Entry: I only buy coins where a real crowd has already shown up. The
// coin must be 200-6000 slots old, and in the last 900 slots it needs
// 24+ buys from 14+ distinct buyers with buy SOL at least 4.5x sell SOL
// and at least 1.5 SOL of buying. Distinct buyers are the anti-wash
// filter: one wallet trading with itself cannot fake fourteen buyers.
// Price must still be within 25% of its peak and up 15%+ versus 900
// slots ago, so I am joining momentum, not catching a corpse. If the
// creator has sold at any point the coin is dead to me: insiders
// leaving is the clearest death signal on a bonding curve.
//
// These thresholds came from sweeping 16 parameter sets on the dev
// window with grade-local: 12 buys/8 buyers/3x lost 0.31 SOL, the old
// 20/12/4 made +0.009, 24/14/4.5 made +0.157 over 30 coins with 1.5%
// max drawdown, 28/16/5 made +0.115 and 32/18/6 collapsed to -0.126.
// The chosen point has profitable neighbours on both sides instead of
// sitting on a cliff, which is the best protection available against
// the graded window being a different six hours.
//
// Size: 0.15 SOL target, clipped by the reserve cap, and skipped when
// the cap allows under 0.03 SOL because curve fees (~1.25%) plus the
// per-order tx fee would eat the edge. Five slots at 0.15 risks about
// 0.75 of the 10 SOL if everything goes to zero.
//
// Exits are impatient; curve momentum decays in minutes. Take profit
// at +32%, stop at -10%, trail out after being up 18% and giving back
// 12% from the peak ratio, bail when recent sell flow overwhelms buy
// flow while not in profit, and a hard 900-slot time exit. Sweeping
// faster (+20%/-8%, 600 slots) and slower (+50%/-15%, 1500 slots)
// exits both scored worse on dev.
//
// Guardrail sleeve: 20 distinct coins is a lot in six hours on
// textbook crowds alone. If distinct coins bought lag the clock
// (under 10 by slot 8000 elapsed, under 16 by slot 20000), a relaxed
// sleeve opens: age 50+, 4+ buys from 3+ buyers, buy flow ahead of
// sell flow, tiny 0.03 SOL stakes with quicker +10%/-7%/400-slot
// exits. It exists to clear the minimum bar cheaply, not to profit.
//
// One buy per coin ever: re-entry earns no distinct-coin credit.
// Everything is slot-based and deterministic: no clock, no randomness,
// so both grader executions agree byte for byte.

import { LAMPORTS_PER_SOL, runBot, type BuyInput, type SellInput } from './vendor/makefun-bot.ts';

// Flow is judged over the last 900 slots (~6 minutes): long enough for a
// crowd to be real, short enough that it has not already left.
const FLOW_WINDOW = 900;
const AGE_MIN = 200;
const AGE_MAX = 6000;
const NEED_BUYS = 24;
const NEED_BUYERS = 14;
const FLOW_RATIO = 4.5;
const MIN_BUY_SOL = 1.5;
const STAKE_LAMPORTS = (LAMPORTS_PER_SOL * 15n) / 100n;
const CAP_FLOOR = (LAMPORTS_PER_SOL * 3n) / 100n;
const SLEEVE_LAMPORTS = (LAMPORTS_PER_SOL * 3n) / 100n;
const SLEEVE_CAP_FLOOR = (LAMPORTS_PER_SOL * 12n) / 1000n;
const TAKE_RATIO = 1.32;
const STOP_RATIO = 0.9;
const TRAIL_ARM = 1.18;
const TRAIL_KEEP = 0.88;
const HOLD_LIMIT = 900;
const BUY_SLIPPAGE = 2500;
const SELL_SLIPPAGE = 4000;

type Trade = { slot: number; buy: boolean; sol: number; user: string };
type CoinState = {
  bornSlot: number;
  creator: string | null;
  creatorExited: boolean;
  peak: number;
  trades: Trade[];
  marks: { slot: number; price: number }[];
};
type PositionNote = { sinceSlot: number; bestRatio: number; sleeve: boolean };

const book = new Map<string, CoinState>();
const notes = new Map<string, PositionNote>();
const boughtOnce = new Set<string>();
let startSlot: number | null = null;

function spotPrice(quote: bigint, token: bigint): number {
  return token > 0n ? Number(quote) / Number(token) : 0;
}

function recentFlow(coin: CoinState, now: number) {
  let buys = 0;
  let buySol = 0;
  let sellSol = 0;
  const buyers = new Set<string>();
  for (const t of coin.trades) {
    if (now - t.slot > FLOW_WINDOW) continue;
    if (t.buy) {
      buys += 1;
      buySol += t.sol;
      buyers.add(t.user);
    } else {
      sellSol += t.sol;
    }
  }
  return { buys, buyerCount: buyers.size, buySol, sellSol };
}

function trim(list: unknown[]) {
  if (list.length > 400) list.splice(0, list.length - 400);
}

await runBot({
  onBatch(state, batch) {
    const now = batch.slot;
    if (startSlot === null) startSlot = now;

    for (const ev of batch.events) {
      if (ev.event === 'CreateEvent') {
        book.set(ev.mint, {
          bornSlot: ev.slot,
          creator: ev.creator,
          creatorExited: false,
          peak: spotPrice(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves)),
          trades: [],
          marks: [],
        });
      } else if (ev.event === 'TradeEvent') {
        let coin = book.get(ev.mint);
        if (!coin) {
          coin = { bornSlot: ev.slot, creator: null, creatorExited: false, peak: 0, trades: [], marks: [] };
          book.set(ev.mint, coin);
        }
        const price = spotPrice(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves));
        if (price > coin.peak) coin.peak = price;
        coin.trades.push({ slot: ev.slot, buy: ev.is_buy, sol: Number(BigInt(ev.quote_amount)) / 1e9, user: ev.user });
        coin.marks.push({ slot: ev.slot, price });
        trim(coin.trades);
        trim(coin.marks);
        if (!ev.is_buy && coin.creator !== null && ev.user === coin.creator) coin.creatorExited = true;
      }
    }

    if (book.size > 6000) {
      for (const [mint, coin] of book) {
        if (book.size <= 5000) break;
        const stale = now - coin.bornSlot > AGE_MAX;
        if (stale && !state.positions.has(mint) && !boughtOnce.has(mint)) book.delete(mint);
      }
    }

    const pending = new Set<string>();
    for (const p of state.pending.values()) pending.add(p.order.mint);

    const sells: SellInput[] = [];
    for (const [mint, pos] of state.positions) {
      if (pending.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      let note = notes.get(mint);
      if (!note) {
        note = { sinceSlot: now, bestRatio: 1, sleeve: false };
        notes.set(mint, note);
      }
      const value = spotPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves) * Number(pos.token_amount);
      const ratio = pos.cost_lamports > 0n ? value / Number(pos.cost_lamports) : 1;
      if (ratio > note.bestRatio) note.bestRatio = ratio;
      const coin = book.get(mint);
      const flow = coin ? recentFlow(coin, now) : { buys: 0, buyerCount: 0, buySol: 0, sellSol: 0 };
      const takeAt = note.sleeve ? 1.1 : TAKE_RATIO;
      const stopAt = note.sleeve ? 0.93 : STOP_RATIO;
      const holdLimit = note.sleeve ? 400 : HOLD_LIMIT;
      const flowFlipped = ratio < 1.05 && flow.sellSol > flow.buySol * 1.5 && flow.sellSol > 0.3;
      const trailing = note.bestRatio >= TRAIL_ARM && ratio <= note.bestRatio * TRAIL_KEEP;
      if (ratio >= takeAt || ratio <= stopAt || trailing || flowFlipped || now - note.sinceSlot >= holdLimit) {
        sells.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE });
        notes.delete(mint);
      }
    }

    const maxOrders = state.hello.caps.max_orders_per_batch;
    const orders: (SellInput | BuyInput)[] = sells.slice(0, maxOrders);
    let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount() + sells.length;
    let cash = state.freeCashLamports();
    const fee = state.txFeeLamports();
    const elapsed = now - (startSlot ?? now);
    const sleeveOpen = (elapsed > 8000 && boughtOnce.size < 10) || (elapsed > 20000 && boughtOnce.size < 16);

    const touched = new Set<string>();
    for (const ev of batch.events) if (ev.event === 'TradeEvent') touched.add(ev.mint);

    type Candidate = { mint: string; strength: number; sleeve: boolean };
    const candidates: Candidate[] = [];
    for (const mint of touched) {
      if (openSlots <= 0) break;
      if (boughtOnce.has(mint) || state.positions.has(mint) || pending.has(mint)) continue;
      const coin = book.get(mint);
      const curve = state.curves.get(mint);
      if (!coin || !curve || curve.complete || coin.creatorExited) continue;
      const age = now - coin.bornSlot;
      const cap = state.maxBuyLamports(mint);
      const flow = recentFlow(coin, now);
      const price = spotPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const anchor = coin.marks.find((m) => now - m.slot <= FLOW_WINDOW);
      const momentum = anchor && anchor.price > 0 ? price / anchor.price : 1;

      const textbook =
        age >= AGE_MIN && age <= AGE_MAX && cap >= CAP_FLOOR &&
        flow.buys >= NEED_BUYS && flow.buyerCount >= NEED_BUYERS &&
        flow.buySol >= FLOW_RATIO * flow.sellSol && flow.buySol >= MIN_BUY_SOL &&
        coin.peak > 0 && price >= 0.75 * coin.peak && momentum >= 1.15;
      if (textbook) {
        candidates.push({ mint, strength: flow.buyerCount * 10 + flow.buySol, sleeve: false });
        continue;
      }
      const sleeveFit =
        sleeveOpen && age >= 50 && age <= AGE_MAX && cap >= SLEEVE_CAP_FLOOR &&
        flow.buys >= 4 && flow.buyerCount >= 3 && flow.buySol > flow.sellSol;
      if (sleeveFit) candidates.push({ mint, strength: flow.buyerCount, sleeve: true });
    }
    candidates.sort((a, b) => {
      if (a.sleeve !== b.sleeve) return a.sleeve ? 1 : -1;
      if (b.strength !== a.strength) return b.strength - a.strength;
      return a.mint < b.mint ? -1 : 1;
    });

    for (const cand of candidates) {
      if (openSlots <= 0 || orders.length >= maxOrders) break;
      const cap = state.maxBuyLamports(cand.mint);
      const wanted = cand.sleeve ? SLEEVE_LAMPORTS : STAKE_LAMPORTS;
      const amount = cap < wanted ? cap : wanted;
      if (amount < SLEEVE_CAP_FLOOR || cash < amount + fee) continue;
      orders.push({ side: 'buy', mint: cand.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE });
      boughtOnce.add(cand.mint);
      notes.set(cand.mint, { sinceSlot: now, bestRatio: 1, sleeve: cand.sleeve });
      cash -= amount + fee;
      openSlots -= 1;
    }
    return orders;
  },
});
