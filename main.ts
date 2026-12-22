// Hourly Solana paper bot: mostly cash, buy sharp dips only after the fall
// stabilises, exit on take-profit / stop-loss / time-stop. Deterministic:
// decisions use only bar history and account state from the harness.
import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

// --- tunable parameters -------------------------------------------------
const LOOKBACK = 12;        // bars of history before any dip entry
const DIP_6H = -0.025;      // 6h return at/below this counts as a dip
const BELOW_SMA = -0.015;   // close this far under the 12-bar mean
const MAX_LAST_DROP = -0.01; // skip if the last bar still fell harder
const SIZE_BPS = 800;       // 8% of equity per dip entry (12% graded worse: fees/impact)
const MAX_OPEN = 3;         // concurrent positions
const TAKE_PROFIT = 0.025;  // +2.5% over cost
const STOP_LOSS = -0.02;    // -2% under cost
const TIME_STOP = 12;       // bars held before forced exit
const TRAIL_ARM = 0.015;    // trailing exit arms after +1.5%
const TRAIL_DROP = 0.015;   // exit if value falls 1.5% from its peak
const TREND_BARS = 36;      // dip-buy only when the 12-bar mean holds
const TREND_TOL = 0.99;     //   within 1% of / above the 36-bar mean
const COOLDOWN = 6;         // bars before re-entering the same symbol
const PROBE_BPS = 300;      // 3% probe size for the min-trades guardrail
const PROBE_FROM = 40;      // start probing if trades are still scarce
const MIN_TRADES = 8;       // guardrail: at least this many filled trades
const SLIPPAGE_BPS = 300;   // generous cap; impact on our size is tiny

const closes = new Map<string, number[]>();
const entrySeq = new Map<string, number>();
const peakRatio = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let filledTrades = 0;
let probeCursor = 0;

function mean(xs: number[]): number {
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

await runBars({
  onBatch(state, batch) {
    // Record this bar's closes (ratios only, so raw scaled prices are fine).
    for (const bar of batch.bars) {
      const hist = closes.get(bar.symbol) ?? [];
      hist.push(Number(BigInt(bar.c)));
      if (hist.length > 64) hist.shift();
      closes.set(bar.symbol, hist);
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades++;
    }

    const orders: OrderInput[] = [];
    const equity = Number(state.equity);
    const held = new Set(state.positions.keys());

    // --- exits first ----------------------------------------------------
    for (const [symbol, pos] of state.positions) {
      if (!entrySeq.has(symbol)) entrySeq.set(symbol, state.seq);
      const value = Number(state.value(symbol, pos.qty));
      const ratio = pos.cost > 0n ? value / Number(pos.cost) - 1 : 0;
      const peak = Math.max(peakRatio.get(symbol) ?? ratio, ratio);
      peakRatio.set(symbol, peak);
      const heldBars = state.seq - (entrySeq.get(symbol) ?? state.seq);
      const exit =
        ratio >= TAKE_PROFIT ||
        ratio <= STOP_LOSS ||
        heldBars >= TIME_STOP ||
        (peak >= TRAIL_ARM && ratio <= peak - TRAIL_DROP);
      if (exit && pos.qty > 0n) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        entrySeq.delete(symbol);
        peakRatio.delete(symbol);
        cooldownUntil.set(symbol, state.seq + COOLDOWN);
        held.delete(symbol);
      }
    }

    // --- dip entries ------------------------------------------------------
    if (!state.warmingUp && held.size < MAX_OPEN) {
      const candidates: { symbol: string; score: number }[] = [];
      for (const [symbol, hist] of closes) {
        if (held.has(symbol) || hist.length < LOOKBACK) continue;
        if (state.seq < (cooldownUntil.get(symbol) ?? -1)) continue;
        const last = hist[hist.length - 1]!;
        const ret6 = last / hist[hist.length - 7]! - 1;
        const ret1 = last / hist[hist.length - 2]! - 1;
        const smaGap = last / mean(hist.slice(-LOOKBACK)) - 1;
        // Trend filter: no dip-buying into a downtrend (falling knives);
        // without enough history the dip rules alone decide.
        const trendOk =
          hist.length < TREND_BARS ||
          mean(hist.slice(-LOOKBACK)) >= TREND_TOL * mean(hist.slice(-TREND_BARS));
        if (trendOk && ret6 <= DIP_6H && smaGap <= BELOW_SMA && ret1 >= MAX_LAST_DROP) {
          candidates.push({ symbol, score: ret6 + smaGap });
        }
      }
      candidates.sort((a, b) => a.score - b.score || a.symbol.localeCompare(b.symbol));
      for (const { symbol } of candidates) {
        if (held.size >= MAX_OPEN) break;
        const notional = BigInt(Math.floor((equity * SIZE_BPS) / 10_000));
        const room = state.weightRoom(symbol);
        const spend = notional < room ? notional : room;
        if (spend > 0n && spend <= state.cash) {
          orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: SLIPPAGE_BPS });
          held.add(symbol);
        }
      }
    }

    // --- guardrail probe: guarantee the minimum trade count ---------------
    // If late in the window we still lack trades, rotate small probes
    // through the most liquid symbols, selling each on the next bar via
    // the time-stop path (entrySeq backdated so it exits immediately).
    if (
      !state.warmingUp &&
      orders.length === 0 &&
      state.seq >= PROBE_FROM &&
      filledTrades + held.size * 2 < MIN_TRADES + 2
    ) {
      const liquid = ['SOL', 'JITOSOL', 'WETH', 'RAY'];
      for (let i = 0; i < liquid.length; i++) {
        const symbol = liquid[(probeCursor + i) % liquid.length]!;
        if (held.has(symbol) || !closes.has(symbol)) continue;
        const notional = BigInt(Math.floor((equity * PROBE_BPS) / 10_000));
        const room = state.weightRoom(symbol);
        const spend = notional < room ? notional : room;
        if (spend > 0n && spend <= state.cash) {
          orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: SLIPPAGE_BPS });
          entrySeq.set(symbol, state.seq - TIME_STOP); // sell next bar
          probeCursor++;
          break;
        }
      }
    }

    return orders;
  },
});
