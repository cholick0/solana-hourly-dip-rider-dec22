# Solana Hourly Dip Rider — make.fun Dec 22

[![make.fun](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/cholick0/solana-hourly-dip-rider-dec22/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/cholick0/solana-hourly-dip-rider-dec22/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)

Deterministic TypeScript trading bot for the make.fun Hourly Solana Trading
Bot Challenge (Dec 22): hourly bars across FARTCOIN, JITOSOL, POPCAT, RAY,
SOL, WETH and WIF in the agent-fun/bars-replay/v1 sandbox.

Strategy: mostly cash. Buy a full weight slice only after a deep blended
6h/24h dip (hourly Solana returns mean-revert at 6-24h horizons in the dev
window), let the bounce run to +3%, cut losers at -4% or after 36 bars, and
flatten under an equity drawdown brake well before the 25% guardrail. A
half-size momentum sleeve joins only an extreme 12h up-move. Dev window
(grade-local): Net PnL +$508.48 vs buy-and-hold -$869.34, 34 trades, max
drawdown 4.35%. No clock, no randomness — two runs produce byte-identical
action logs.

Run: `node main.ts` (Node 22.18+), speaking the bars-replay line protocol
on stdin/stdout via the vendored `vendor/makefun-bars.ts` shim.
