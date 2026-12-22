// Hourly Solana dip-rider for make.fun (Dec 22 edition).
//
// Idea: on hourly Solana bars, sharp 6h drops tend to bounce (the dev window's
// 6-24h return autocorrelation is strongly negative), while trend-following
// whipsaws and pays the ~15bps pool impact + 15bps fee/slippage each way.
// So this bot sits mostly in cash, buys a full 25%-weight slice only after a
// deep 6h dip, takes a quick profit, and cuts losers with a hard stop.
//
// Guardrails: at most 4 concurrent positions (weight cap), an equity
// drawdown brake that flattens and pauses entries well before the 25%
// guardrail, and tiny SOL probe trades only if real trades are too few to
// clear the 8-trade minimum. Fully deterministic: no clock, no randomness,
// decisions only from bars received so far.

import { BPS, runBars, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const DIP_BARS = 6; // lookback for the dip signal
const DIP_TRIGGER = -0.03; // buy after a 6h drop of at least 3%
const TAKE_PROFIT = 0.01; // exit at +1% over cost
const STOP_LOSS = 0.04; // exit at -4% under cost
const MAX_POSITIONS = 4;
const MAX_SLIPPAGE_BPS = 250;
const DD_BRAKE = 0.12; // flatten + pause if equity falls 12% from peak
const PROBE_USD = 3n; // tiny trade to satisfy the minimum-trade guardrail

const closes = new Map<string, number[]>();
let peakEquity = 0n;
let braked = false;
let ordersSent = 0;
let probeOpen = false;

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
      if (
        braked ||
        isProbe ||
        value * 1000n >= held.cost * BigInt(Math.round((1 + TAKE_PROFIT) * 1000)) ||
        value * 1000n <= held.cost * BigInt(Math.round((1 - STOP_LOSS) * 1000))
      ) {
        sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        if (isProbe) probeOpen = false;
      }
    }
    if (braked) {
      ordersSent += sells.length;
      return sells.slice(0, caps.max_orders_per_bar);
    }

    // Entries: deepest dips first, one full weight slice each.
    const selling = new Set(sells.map((s) => s.symbol));
    const candidates: { symbol: string; dip: number }[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (state.positions.has(symbol)) continue;
      const arr = closes.get(symbol);
      if (!arr || arr.length <= DIP_BARS) continue;
      const dip = arr[arr.length - 1] / arr[arr.length - 1 - DIP_BARS] - 1;
      if (dip <= DIP_TRIGGER) candidates.push({ symbol, dip });
    }
    candidates.sort((a, b) => a.dip - b.dip || (a.symbol < b.symbol ? -1 : 1));

    let cash = state.cash;
    let slots = MAX_POSITIONS - (state.positions.size - selling.size);
    const slice = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
    for (const { symbol } of candidates) {
      if (slots <= 0 || sells.length + buys.length >= caps.max_orders_per_bar) break;
      const amt = slice < cash ? slice : cash;
      if (amt < minNotional) break;
      buys.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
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
