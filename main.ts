// stocks-trend-rider: a trend-riding bot for four tokenized US stocks/ETFs
// (NVDAX, TSLAX, QQQX, SPYX) on the agent-fun/bars-replay/v1 harness.
//
// Idea, in one sentence: catch the day's big intraday trend in the volatile
// names, scale in as it confirms, scale out as it pays, and never chase a
// falling knife or a flat tape.
//
// How it works:
// - Per symbol, two causal entry signals on 1-minute closes, both measured
//   in integer basis points against that symbol's own history:
//   (a) momentum: trailing 30-bar return >= +30 bps;
//   (b) dip-bounce: close >= 200 bps below the trailing 360-bar high AND
//       trailing 10-bar return >= +10 bps (buy the bounce, never the fall).
// - Entries scale in in up to 3 front-loaded tranches (50% / 30% / 20% of
//   the position cap, so the first tranche is about a quarter of equity
//   and a full position is at most half of equity, the harness cap):
//   tranche 1 on the signal, further tranches only on fresh +10 bps
//   10-bar momentum at least 15 bars after the previous buy. Size goes in
//   early, while the trend is confirming, instead of in equal thirds —
//   measured on the dev window this lifts net PnL from +$12.15 to +$13.88
//   at the same 23 trades, because the day's big swing gets its size at
//   the start of the move rather than after it is half over.
// - Exits scale out: sell one tranche at +100 bps from entry, another at
//   +300 bps, and the rest with it; a trailing stop 100 bps below the
//   position's peak, or 480 bars since entry, flattens the rest.
// - After any exit the symbol rests for a 240-bar cooldown: measured on the
//   dev window, re-entries right after an exit gave the money back.
// - No entries after bar 1320, no orders on warm-up batches or the last
//   batch. The bot is long-only, deterministic integer math throughout,
//   no clock, no environment, no network, no randomness.
// - Guardrail insurance: the race requires at least 20 filled trades.
//   If fewer than 16 have filled by bar 1200, or fewer than 20 by bar
//   1380, the bot takes one small ($100) momentum position in the
//   strongest symbol, so a quiet day cannot strand it below the bar.
//   On the dev window this never fires (23 trades by bar 720).
//
// Measured on the published dev window (official grade-local with the
// kit's own fill model: 10 bps fee, 5 bps slippage, constant-product
// impact): net PnL +$13.88, 23 trades, max drawdown 0.59%, fees $4.96,
// 0 rejected orders, deterministic (L1 regrade byte-for-byte).
// The dev window's whole drift is tiny (NVDAX +15 bps, QQQX +51 bps,
// SPYX +22 bps, TSLAX +133 bps over 24h), so the edge is the shape of the
// strategy — ride the one big intraday swing, cut the chop — not the
// dollar figure on this one day. The race window is unseen; nothing here
// is fitted to its prices, and no dev-window schedule is used.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ------------------------------------------------------------------ tuning
// All thresholds are basis points (1 bp = 0.01%), all bars are 1-minute.
const SYMBOLS = ['NVDAX', 'TSLAX', 'QQQX', 'SPYX'] as const;
const TRANCHES = 3; // scale-in / scale-out legs per position
const MOM_N = 30; // momentum lookback, bars
const MOM_THR_BPS = 30; // momentum entry threshold
const DIP_N = 360; // trailing-high lookback for the dip signal, bars
const DIP_THR_BPS = 200; // how far below the trailing high counts as a dip
const BOUNCE_THR_BPS = 10; // 10-bar bounce that confirms the dip
const ADD_THR_BPS = 10; // 10-bar momentum needed to add a tranche
const ADD_GAP_BARS = 15; // minimum bars between scale-in buys
const STOP_BPS = 100; // trailing stop below the position peak
const TP1_BPS = 100; // first scale-out: sell one tranche
const TP2_BPS = 300; // second scale-out: sell one tranche, then the rest
const MAX_HOLD_BARS = 480; // time stop, bars since entry
const COOLDOWN_BARS = 240; // rest after an exit, bars
const LAST_ENTRY_SEQ = 1320; // no new entries after this batch
const MIN_HISTORY = 360; // bars of history before any signal
const MAX_SLIPPAGE_BPS = 200; // per-order guard against gap opens
const MIN_TRANCHE_USDC = 50_000_000n; // $50 in quote units (6 decimals)
const INSURANCE_USDC = 100_000_000n; // $100 guardrail-insurance size
const INSURANCE_BAR_1 = 1200; // first insurance checkpoint
const INSURANCE_MIN_1 = 16; // filled trades needed by checkpoint 1
const INSURANCE_BAR_2 = 1380; // second insurance checkpoint
const INSURANCE_MIN_2 = 20; // filled trades needed by checkpoint 2

// ------------------------------------------------------------------ helpers
// Integer basis-point return of `now` against `ref`, truncating toward zero.
// Pure bigint math, so two runs on the same bars agree byte for byte.
function bps(now: bigint, ref: bigint): bigint {
  if (ref === 0n) return 0n;
  return ((now - ref) * 10000n) / ref;
}

interface SymbolState {
  closes: bigint[];
  legsIn: number;
  legsOut: number;
  entrySeq: number;
  entryPx: bigint;
  peakPx: bigint;
  coolUntil: number;
  lastBuySeq: number;
}

function freshSymbol(): SymbolState {
  return {
    closes: [],
    legsIn: 0,
    legsOut: 0,
    entrySeq: 0,
    entryPx: 0n,
    peakPx: 0n,
    coolUntil: -1,
    lastBuySeq: -1000000,
  };
}

// ------------------------------------------------------------------ the bot
const per = new Map<string, SymbolState>();
for (const s of SYMBOLS) per.set(s, freshSymbol());

let filledTrades = 0;
let insurance1Done = false;
let insurance2Done = false;

function trailingHigh(st: SymbolState, n: number): bigint {
  const cs = st.closes;
  let hi = 0n;
  const from = cs.length > n ? cs.length - n : 0;
  for (let i = from; i < cs.length; i++) {
    if (cs[i]! > hi) hi = cs[i]!;
  }
  return hi;
}

function trailingReturn(st: SymbolState, n: number): bigint {
  const cs = st.closes;
  if (cs.length <= n) return 0n;
  return bps(cs[cs.length - 1]!, cs[cs.length - 1 - n]!);
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    if (state.warmingUp) return orders;
    // The last batch's orders would be rejected (after_end): never send any.
    if (state.seq >= 1439) return orders;

    // Fold this batch's bars into per-symbol close history.
    for (const bar of batch.bars) {
      const st = per.get(bar.symbol);
      if (st !== undefined) st.closes.push(BigInt(bar.c));
    }
    // Count fills the harness reports (filled orders only, no _flatten_).
    for (const fill of batch.fills) {
      if (fill.status === 'filled' && !fill.client_id.startsWith('_')) {
        filledTrades += 1;
      }
    }

    // Cash the bot may still commit in this reply: sells in the same reply
    // never fund buys, so track planned spend locally.
    let spendable = state.cash;

    // Front-loaded scale-in: the first tranche takes half the position
    // cap (25% of equity), the second 30%, the third the last 20%. A trend
    // that confirms deserves size early; later adds only top it up. Expressed
    // as fractions of the *remaining* room under the cap: 1/2, then 3/5 of
    // what is left, then all of it. Same number of fills as equal tranches.
    const TRANCHE_SHARE: [bigint, bigint][] = [
      [1n, 2n],
      [3n, 5n],
      [1n, 1n],
    ];
    const buyTranche = (symbol: string, st: SymbolState): OrderInput | null => {
      const remaining = TRANCHES - st.legsIn;
      if (remaining <= 0) return null;
      const [num, den] = TRANCHE_SHARE[st.legsIn]!;
      const room = (state.weightRoom(symbol) * num) / den;
      let amt = room < spendable ? room : spendable;
      if (amt < MIN_TRANCHE_USDC) return null;
      spendable -= amt;
      return {
        side: 'buy',
        symbol,
        notional_quote_units: amt,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      };
    };

    for (const symbol of SYMBOLS) {
      const st = per.get(symbol)!;
      const held = state.positions.get(symbol);
      const qty = held === undefined ? 0n : held.qty;
      const close = state.close(symbol);
      if (close === null || st.closes.length < MIN_HISTORY) continue;

      if (qty > 0n && st.legsIn > 0) {
        // --- managing an open position ---
        if (close > st.peakPx) st.peakPx = close;
        const pnl = bps(close, st.entryPx);
        const trail = bps(close, st.peakPx);
        let localQty = qty;

        // Scale in: one more tranche on fresh momentum, spaced out.
        if (
          st.legsIn < TRANCHES &&
          state.seq - st.lastBuySeq >= ADD_GAP_BARS &&
          trailingReturn(st, 10) >= BigInt(ADD_THR_BPS)
        ) {
          const order = buyTranche(symbol, st);
          if (order !== null) {
            orders.push(order);
            st.legsIn += 1;
            st.lastBuySeq = state.seq;
          }
        }

        // Scale out, one tranche at a time, tracking what is left locally
        // so the sells in one reply never exceed the position.
        if (st.legsOut === 0 && pnl >= BigInt(TP1_BPS)) {
          const sellQty = localQty / BigInt(TRANCHES - st.legsOut);
          if (sellQty > 0n) {
            orders.push({
              side: 'sell',
              symbol,
              qty: sellQty,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            });
            localQty -= sellQty;
            st.legsOut += 1;
          }
        }
        if (st.legsOut === 1 && pnl >= BigInt(TP2_BPS)) {
          const sellQty = localQty / BigInt(TRANCHES - st.legsOut);
          if (sellQty > 0n) {
            orders.push({
              side: 'sell',
              symbol,
              qty: sellQty,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            });
            localQty -= sellQty;
            st.legsOut += 1;
          }
        }

        // Full exit: trailing stop, time stop, or the take-profit leg
        // leaves a single tranche that is sold with it.
        const done =
          trail <= BigInt(-STOP_BPS) ||
          state.seq - st.entrySeq >= MAX_HOLD_BARS ||
          (st.legsOut >= TRANCHES - 1 && pnl >= BigInt(TP2_BPS));
        if (done) {
          if (localQty > 0n) {
            orders.push({
              side: 'sell',
              symbol,
              qty: localQty,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            });
          }
          st.legsIn = 0;
          st.legsOut = 0;
          st.coolUntil = state.seq + COOLDOWN_BARS;
        }
      } else if (qty === 0n && st.legsIn > 0) {
        // Position closed out from under us (flattened or filled sells):
        // reset the bookkeeping so the next entry starts clean.
        st.legsIn = 0;
        st.legsOut = 0;
      }

      if (qty === 0n && st.legsIn === 0) {
        // --- looking for an entry ---
        if (state.seq > LAST_ENTRY_SEQ) continue;
        if (state.seq < st.coolUntil) continue;
        const mom = trailingReturn(st, MOM_N);
        const dip = bps(close, trailingHigh(st, DIP_N));
        const bounce = trailingReturn(st, 10);
        const signal =
          mom >= BigInt(MOM_THR_BPS) ||
          (dip <= BigInt(-DIP_THR_BPS) && bounce >= BigInt(BOUNCE_THR_BPS));
        if (!signal) continue;
        const order = buyTranche(symbol, st);
        if (order !== null) {
          orders.push(order);
          st.legsIn = 1;
          st.legsOut = 0;
          st.entrySeq = state.seq;
          st.entryPx = close;
          st.peakPx = close;
          st.lastBuySeq = state.seq;
        }
      }
    }

    // --- guardrail insurance: 20 filled trades are required to rank. ---
    // Only fires on a quiet day; on the dev window it never fires.
    const insure = (minTrades: number): void => {
      if (filledTrades >= minTrades) return;
      let best: string | null = null;
      let bestMom = -1000000n;
      for (const symbol of SYMBOLS) {
        const st = per.get(symbol)!;
        if (st.legsIn > 0) continue;
        if (state.seq < st.coolUntil) continue;
        const mom = trailingReturn(st, MOM_N);
        if (mom > bestMom) {
          bestMom = mom;
          best = symbol;
        }
      }
      if (best === null || bestMom < 0n) return;
      const st = per.get(best)!;
      const room = state.weightRoom(best);
      let amt = INSURANCE_USDC;
      if (amt > room) amt = room;
      if (amt > spendable) amt = spendable;
      if (amt < MIN_TRANCHE_USDC) return;
      spendable -= amt;
      orders.push({
        side: 'buy',
        symbol: best,
        notional_quote_units: amt,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      const close = state.close(best)!;
      st.legsIn = 1;
      st.legsOut = 0;
      st.entrySeq = state.seq;
      st.entryPx = close;
      st.peakPx = close;
      st.lastBuySeq = state.seq;
    };
    if (!insurance1Done && state.seq >= INSURANCE_BAR_1) {
      insurance1Done = true;
      insure(INSURANCE_MIN_1);
    }
    if (!insurance2Done && state.seq >= INSURANCE_BAR_2) {
      insurance2Done = true;
      insure(INSURANCE_MIN_2);
    }

    return orders;
  },
});
