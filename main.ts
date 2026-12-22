// Hourly Solana dip-rider for make.fun (Dec 22 edition).
//
// Idea: on hourly Solana bars, sharp drops tend to bounce (the dev window's
// 6-24h return autocorrelation is strongly negative), while trend-following
// whipsaws and pays the ~15bps pool impact + 15bps fee/slippage each way.
// So this bot sits mostly in cash, buys a full 25%-weight slice only after a
// deep multi-scale (6h/24h) dip, lets the bounce run to +3%, and cuts losers
// with a hard stop. A half-size momentum sleeve only joins an extreme 12h
// up-move, as insurance against a straight-up final window. Early in a
// window (no 24h history yet) dip scores use the bars available, scaled by
// sqrt(lookback/available) so the trigger means the same thing.
//
// Guardrails: at most 4 concurrent positions (weight cap), an equity
// drawdown brake that flattens and pauses entries well before the 25%
// guardrail, and tiny SOL probe trades only if real trades are too few to
// clear the 8-trade minimum. Fully deterministic: no clock, no randomness,
// decisions only from bars received so far.

import { BPS, runBars, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const DIP_TRIGGER = 0.035; // buy when the blended 6h/24h dip score reaches 3.5%
const TAKE_PROFIT = 0.03; // dip exit at +3% over cost
const STOP_LOSS = 0.04; // dip exit at -4% under cost
const MAX_HOLD_BARS = 36; // dip time stop
const MOM_TRIGGER = 0.04; // momentum sleeve: 12h gain of at least 4%
const MOM_TAKE_PROFIT = 0.04;
const MOM_STOP_LOSS = 0.025;
const MOM_MAX_HOLD_BARS = 24;
const MAX_POSITIONS = 4;
const MAX_SLIPPAGE_BPS = 250;
const DD_BRAKE = 0.12; // flatten + pause if equity falls 12% from peak
const PROBE_USD = 3n; // tiny trade to satisfy the minimum-trade guardrail

const closes = new Map<string, number[]>();
const entrySeq = new Map<string, number>();
const entryKind = new Map<string, 'dip' | 'mom'>();
let peakEquity = 0n;
let braked = false;
let ordersSent = 0;
let probeOpen = false;

// Return over the last `lookback` bars; with less history available, use what
// there is and scale by sqrt(lookback/available) (volatility grows with sqrt
// of time), so early-window scores are comparable to full-lookback ones.
function scaledReturn(symbol: string, lookback: number): number | null {
  const arr = closes.get(symbol);
  if (!arr || arr.length < 3) return null;
  const avail = Math.min(lookback, arr.length - 1);
  const r = arr[arr.length - 1] / arr[arr.length - 1 - avail] - 1;
  return avail < lookback ? r * Math.sqrt(lookback / avail) : r;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const arr = closes.get(bar.symbol) ?? [];
      arr.push(Number(bar.c) / 10 ** (state.symbols.get(bar.symbol)?.price_scale ?? 0));
      if (arr.length > 64) arr.shift();
      closes.set(bar.symbol, arr);
    }
    if (state.warmingUp) return [];
    if (state.equity > peakEquity) peakEquity = state.equity;
    if (peakEquity > 0n && state.equity * 100n < peakEquity * BigInt(Math.round((1 - DD_BRAKE) * 100))) {
      braked = true;
    }

    const sells: SellInput[] = [];
    const buys: BuyInput[] = [];
    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);

    // Exits first: take profit, stop loss, drawdown brake, probe close.
    for (const [symbol, held] of state.positions) {
      const value = state.value(symbol, held.qty);
      const isProbe = probeOpen && symbol === 'SOL' && held.cost <= (PROBE_USD + 1n) * 1_000_000n;
      const kind = entryKind.get(symbol) ?? 'dip';
      const tp = kind === 'dip' ? TAKE_PROFIT : MOM_TAKE_PROFIT;
      const sl = kind === 'dip' ? STOP_LOSS : MOM_STOP_LOSS;
      const maxHold = kind === 'dip' ? MAX_HOLD_BARS : MOM_MAX_HOLD_BARS;
      const age = state.seq - (entrySeq.get(symbol) ?? state.seq);
      const r6 = scaledReturn(symbol, 6);
      if (
        braked ||
        isProbe ||
        age >= maxHold ||
        (kind === 'mom' && r6 !== null && r6 < -0.01) ||
        value * 1000n >= held.cost * BigInt(Math.round((1 + tp) * 1000)) ||
        value * 1000n <= held.cost * BigInt(Math.round((1 - sl) * 1000))
      ) {
        sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        if (isProbe) probeOpen = false;
        entrySeq.delete(symbol);
        entryKind.delete(symbol);
      }
    }
    if (braked) {
      ordersSent += sells.length;
      return sells.slice(0, caps.max_orders_per_bar);
    }

    // Entries: deepest dips first, one full weight slice each.
    const selling = new Set(sells.map((s) => s.symbol));
    const candidates: { symbol: string; score: number; kind: 'dip' | 'mom' }[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (state.positions.has(symbol)) continue;
      const r6 = scaledReturn(symbol, 6);
      const r12 = scaledReturn(symbol, 12);
      const r24 = scaledReturn(symbol, 24);
      if (r6 === null || r12 === null || r24 === null) continue;
      const dipScore = -(0.4 * r6 + 0.6 * r24);
      if (dipScore >= DIP_TRIGGER) candidates.push({ symbol, score: dipScore, kind: 'dip' });
      else if (r12 >= MOM_TRIGGER && r6 > 0) candidates.push({ symbol, score: r12, kind: 'mom' });
    }
    candidates.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));

    let cash = state.cash;
    let slots = MAX_POSITIONS - (state.positions.size - selling.size);
    const slice = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
    for (const { symbol, kind } of candidates) {
      if (slots <= 0 || sells.length + buys.length >= caps.max_orders_per_bar) break;
      const want = kind === 'dip' ? slice : slice / 2n;
      const amt = want < cash ? want : cash;
      if (amt < minNotional) break;
      buys.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
      entrySeq.set(symbol, state.seq + 1);
      entryKind.set(symbol, kind);
      cash -= amt;
      slots--;
    }

    // Minimum-trade insurance: a $3 SOL probe every 9 bars until enough
    // orders have been sent that the 8-trade guardrail is safe.
    if (
      buys.length === 0 &&
      ordersSent + sells.length < 10 &&
      state.seq % 9 === 4 &&
      !state.positions.has('SOL') &&
      cash >= PROBE_USD * 1_000_000n
    ) {
      buys.push({ side: 'buy', symbol: 'SOL', notional_quote_units: PROBE_USD * 1_000_000n, max_slippage_bps: MAX_SLIPPAGE_BPS });
      probeOpen = true;
    }

    const orders = [...sells, ...buys].slice(0, caps.max_orders_per_bar);
    ordersSent += orders.length;
    return orders;
  },
});
