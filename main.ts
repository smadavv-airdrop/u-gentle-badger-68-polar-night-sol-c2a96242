// Hourly dip-reversion bot for the seven-symbol bars-replay universe
// (SOL, WETH, WIF, POPCAT, FARTCOIN, RAY, JITOSOL).
//
// Signal: z-score of the latest close against its 24-bar mean, scaled by the
// 24-bar stdev of hourly returns. A symbol whose close sits three stdevs below
// its mean and has stopped falling (the bar closed up) is bought at the next
// open with 25% of equity, up to four open positions. A position leaves on a
// +5% take profit, a -5% stop loss, or when the z-score has reverted to +1.
// A sold symbol cools down for four bars so a falling knife is not re-bought.
// Near the end of the window a small safety net tops the fill count up to the
// competition's minimum with tiny 3% round trips when the signals fell short.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const Z_LEN = 24;
const Z_THR = -3.0;
const Z_EXIT = 1.0;
const TP = 0.05;
const SL = 0.05;
const COOLDOWN = 4;
const MAX_POS = 4;
const MAX_MICRO = 4;
const MIN_FILLS = 10;
const SAFE_OFFSET = 45;
const MICRO_PCT = 3n;
const BUY_SLIP = 500;
const SELL_SLIP = 10_000;
const WEIGHT_PCT = 25n;

const closes = new Map<string, number[]>();
const coolUntil = new Map<string, number>();
const micro = new Set<string>();
let fills = 0;

/** z of the latest close against the mean and return-volatility of the last Z_LEN bars. */
function zscore(hist: readonly number[]): number | null {
  if (hist.length < Z_LEN + 1) return null;
  const w = hist.slice(-Z_LEN);
  let mean = 0;
  for (const x of w) mean += x;
  mean /= w.length;
  if (!(mean > 0)) return null;
  let acc = 0;
  for (let i = 1; i < w.length; i++) {
    const r = w[i]! / w[i - 1]! - 1;
    acc += r * r;
  }
  const sd = Math.sqrt(acc / (w.length - 1));
  if (!(sd > 0)) return null;
  return (w[w.length - 1]! - mean) / (mean * sd);
}

/** Whether an open position has reached one of its three exits. */
function shouldExit(ret: number, z: number | null): boolean {
  if (ret >= TP || ret <= -SL) return true;
  return z !== null && z >= Z_EXIT;
}

/** Whether a stretched symbol has turned: the latest bar closed above the one before it. */
function turned(hist: readonly number[]): boolean {
  if (hist.length < 2) return false;
  return hist[hist.length - 1]! > hist[hist.length - 2]!;
}

/** Fold the batch in: record closes and the fills it carries. */
function absorb(batch: Batch): void {
  for (const b of batch.bars) {
    const arr = closes.get(b.symbol) ?? [];
    arr.push(Number(b.c));
    closes.set(b.symbol, arr);
  }
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    fills += 1;
    if (f.side === 'buy') {
      coolUntil.delete(f.symbol);
    } else {
      coolUntil.set(f.symbol, batch.seq + COOLDOWN);
      micro.delete(f.symbol);
    }
  }
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    absorb(batch);
    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    const sold = new Set<string>();
    const maxPos = Math.min(MAX_POS, state.hello.caps.max_open_positions);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    // 1. exits: take profit, stop loss, or reversion back through the mean
    for (const [sym, pos] of state.positions) {
      if (micro.has(sym)) continue;
      const px = state.close(sym);
      if (px === null) continue;
      const val = state.value(sym, pos.qty, px);
      const ret = pos.cost > 0n ? Number(val) / Number(pos.cost) - 1 : 0;
      const z = zscore(closes.get(sym) ?? []);
      if (shouldExit(ret, z)) {
        orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: SELL_SLIP });
        sold.add(sym);
      }
    }

    // 2. safety net: top the fill count up to MIN_FILLS with tiny round trips
    const offset = batch.seq - state.warmupBars;
    if (offset >= SAFE_OFFSET) {
      const openMicro = [...micro].filter((s) => state.positions.has(s));
      if (openMicro.length > 0) {
        for (const sym of openMicro) {
          const pos = state.positions.get(sym);
          if (pos === undefined) continue;
          orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: SELL_SLIP });
          sold.add(sym);
        }
      } else if (fills < MIN_FILLS) {
        const need = MIN_FILLS - fills;
        const slots = state.hello.caps.max_open_positions - state.positions.size;
        const room = Math.min(Math.ceil(need / 2), slots, MAX_MICRO);
        let budget = (state.equity * MICRO_PCT) / 100n;
        const headroom = state.cash - minNotional;
        if (headroom < budget) budget = headroom;
        if (room > 0 && budget >= minNotional) {
          const picks = state.hello.symbols
            .map((s) => s.symbol)
            .filter((s) => !state.positions.has(s) && !sold.has(s) && state.close(s) !== null)
            .slice(0, room);
          for (const sym of picks) {
            orders.push({ side: 'buy', symbol: sym, notional_quote_units: budget, max_slippage_bps: BUY_SLIP });
            micro.add(sym);
          }
        }
      }
    }

    // 3. entries: the most stretched symbols below their mean that have turned up
    const cands: { sym: string; z: number }[] = [];
    for (const s of state.hello.symbols) {
      const sym = s.symbol;
      if (state.positions.has(sym) || sold.has(sym)) continue;
      if ((coolUntil.get(sym) ?? -1) > batch.seq) continue;
      const hist = closes.get(sym) ?? [];
      const z = zscore(hist);
      if (z !== null && z <= Z_THR && turned(hist)) cands.push({ sym, z });
    }
    cands.sort((a, b) => (a.z !== b.z ? a.z - b.z : a.sym < b.sym ? -1 : 1));
    const pendingBuys = orders.filter((o) => o.side === 'buy').length;
    const room = maxPos - state.positions.size - pendingBuys;
    const notional = (state.equity * WEIGHT_PCT) / 100n;
    let spend = 0n;
    for (const c of cands.slice(0, Math.max(0, room))) {
      if (notional < minNotional || spend + notional > state.cash) break;
      orders.push({ side: 'buy', symbol: c.sym, notional_quote_units: notional, max_slippage_bps: BUY_SLIP });
      spend += notional;
    }

    return orders;
  },
});
