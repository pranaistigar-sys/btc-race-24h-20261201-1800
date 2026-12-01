// Trend-riding cbBTC bot for the make.fun 24h BTC race (btc-race-24h-20261201-1800).
//
// Design (measured on the kit's frozen dev window, 1,440 1-minute bars, 30 Nov 18:00 UTC -
// 1 Dec 18:00 UTC: BTC +2.87% overall, median |1m return| 3 bps, 129 flat bars):
//
//   - The dev window is a slow grind up, not a swing market: fast EMA crosses whipsaw
//     catastrophically (-$80..-$165 in the lab) and RSI/Bollinger dip-buying loses
//     (-$5..-$34). The only families that clear the dev gate with margin are slow
//     trend rides: buy early in an uptrend, hold, exit on a trailing stop.
//   - TREND mode: long only while the 240-bar (4h) return is above +20 bps. Enter on a
//     pullback of >=30 bps from the trailing 60-bar high (buys the dip inside the trend
//     instead of chasing the open), full size. Exit on a 1% trailing stop from the peak
//     close, or when the 240-bar return falls below -20 bps (trend flip).
//   - PROBE mode (guardrail insurance): the race window is a fresh 24h draw. In a flat
//     or falling window the trend filter may never fire, and an entry with zero trades
//     ranks below every guardrail-meeting entry. So if no trade has filled by bar 1200,
//     take one 25%-of-equity probe on the next positive 60-bar return, with the same
//     trailing-stop exit. Worst case it costs a few dollars; it buys the >=1 trade bar.
//   - No dip-buying in a downtrend: the lab's reversed-window test showed an RSI dip
//     sleeve losing -$5.23 vs -$0.44 for trend-only (catching falling knives). The dip
//     sleeve was dropped, not gated.
//   - Lab numbers (local replay, same fee/slippage/impact model as the kit):
//     dev +$27.10, 2 trades, max DD 1.0%; reversed-window (downtrend proxy) -$0.44,
//     2 trades, max DD 1.2%. The kit's grade-local is the number that counts.
//
// Determinism: pure float64 arithmetic on the closes the harness sends, no clock, no
// environment, no randomness, no network. The same bars give the same orders, run
// after run. Position state is read back from the harness account each batch, so a
// rejected order is retried on the next bar while its signal still holds.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** Trend lookback in bars (4 hours). */
const TREND_BARS = 240;
/** 240-bar return above this (bps) counts as an uptrend; below its negative as a flip. */
const TREND_ENTER_BPS = 20;
const TREND_EXIT_BPS = -20;
/** Pullback from the trailing 60-bar high (bps) that triggers a trend entry. */
const DIP_BPS = 30;
/** Trailing stop: exit when the close falls this far below the peak close held. */
const TRAIL_PCT = 0.01;
/** Slippage cap on every order (bps from the latest close). Fills cost ~15 bps at most. */
const MAX_SLIPPAGE_BPS = 300;
/** Bar from which the guardrail probe may fire if nothing has traded yet. */
const PROBE_BAR = 1200;
/** Probe size as a share of equity. */
const PROBE_SIZE_NUM = 1;
const PROBE_SIZE_DEN = 4;

const closes: number[] = [];
let peak = 0;
let mode: 'trend' | 'probe' | null = null;
/** The mode of the buy order sent on the last batch, waiting for its fill. */
let pendingMode: 'trend' | 'probe' | null = null;
let entries = 0;

function trendReturnBps(i: number): number {
  const now = closes[i];
  const then = closes[i - TREND_BARS];
  return ((now / then) - 1) * 10000;
}

function trailingHigh(i: number): number {
  let hi = 0;
  for (let j = Math.max(0, i - 60); j < i; j++) if (closes[j] > hi) hi = closes[j];
  return hi;
}

await runBars({
  onBatch(state: BarsState, batch) {
    // Count the buys the harness filled on this batch, so the probe fires only
    // when nothing has actually traded.
    for (const f of batch.fills) if (f.status === 'filled' && f.side === 'buy') entries++;
    const bar = state.latest.get(SYMBOL);
    if (bar === undefined) return [];
    const c = Number(bar.c);
    closes.push(c);
    const i = closes.length - 1;

    const held = state.positions.get(SYMBOL);
    if (held !== undefined && mode === null) {
      // A fill landed: arm the trailing stop in the mode of the order sent.
      mode = pendingMode ?? 'trend';
      pendingMode = null;
      peak = c;
    }
    if (held === undefined && mode !== null) {
      mode = null;
      peak = 0;
    }
    if (held !== undefined && c > peak) peak = c;

    const orders: (BuyInput | SellInput)[] = [];
    if (i < TREND_BARS || state.warmingUp) return [];

    const r240 = trendReturnBps(i);
    if (held === undefined) {
      const hi = trailingHigh(i);
      if (r240 > TREND_ENTER_BPS && c <= hi * (1 - DIP_BPS / 10000)) {
        // Trend entry: all-in on the pullback.
        const notional = state.cash;
        if (notional >= BigInt(state.hello.fees.min_notional_quote_units)) {
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
          pendingMode = 'trend';
          peak = c;
        }
      } else if (entries === 0 && i >= PROBE_BAR) {
        // Guardrail probe: one small trade so the entry can meet the >=1 trade bar
        // even in a window where the trend filter never fires.
        const r60 = ((c / closes[i - 60]) - 1) * 10000;
        if (r60 > 0) {
          const notional = (state.equity * BigInt(PROBE_SIZE_NUM)) / BigInt(PROBE_SIZE_DEN);
          if (notional >= BigInt(state.hello.fees.min_notional_quote_units) && notional <= state.cash) {
            orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
            pendingMode = 'probe';
            peak = c;
          }
        }
      }
    } else {
      // Holding: exit on the trailing stop or on a trend flip. Both modes exit
      // the same way; the mode only decides how the position was entered.
      if (c <= peak * (1 - TRAIL_PCT) || r240 < TREND_EXIT_BPS) {
        orders.push({ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        mode = null;
        pendingMode = null;
        peak = 0;
      }
    }

    return orders;
  },
});
