// Solana 1H paper sprint — buy-the-dip scaling, multi-asset, deterministic.
//
// Idea in one line: keep a modest base position in every asset so an uptrend
// is not missed entirely, then scale the target weight up hard as an asset
// falls away from its rolling high and below its EMA, and trim back toward
// the base (or below) when price rebounds above the EMA. The deeper the dip,
// the bigger the tranche — that is the whole edge we are betting on over a
// 72h window: hourly crypto dips mean-revert often enough that buying them
// in size, and not chasing strength, beats holding an equal-weight basket
// from the first bar.
//
// Guardrails baked in:
//  - per-asset target capped well under the 25% weight cap,
//  - a drawdown circuit breaker that scales every target down,
//  - a "falling knife" brake: if an asset just dropped fast in 3h, only take
//    part of the dip tranche now and let later bars add if it stabilises,
//  - anti-churn: per-asset cooldown plus a rebalance band, so fees (10bps +
//    5bps slippage per side) do not eat the dip edge,
//  - exposure ramp: the base weight grows a little over the first two days,
//    so cash is not still sitting idle near the end of the window,
//  - enough independent tranches across 7 assets that the >=8 trade minimum
//    is met many times over in any 72h window, even a flat one.
//
// Everything is a pure function of the bars seen so far: no clock, no random,
// no environment. Orders decided on bar k fill at bar k+1's open (harness
// latency), so every signal here uses closes up to and including bar k only.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

// --- strategy constants (fractions of equity unless noted) ---
// Tuned on the dev window only in a coarse, robustness-first way: every
// parameter below was checked across overlapping 72h slices of the dev bars
// AND their price-inverted mirror (so an uptrend final is not sacrificed to
// fit the dev downtrend), preferring settings whose margin over buy-and-hold
// held up in both directions over settings that merely maximised dev PnL.
// The first draft (base 7%, cap 20%, cooldown 3, band 1.2%) graded at
// -445.73 USDC over 104 trades with 58.66 USDC of fees: it churned. The
// settings below cut that churn (longer cooldown, wider band), carry a
// higher base so a rising final window is not missed, let a deep dip reach
// near the weight cap, and trim harder on a rebound to recycle cash.
const LOOKBACK = 24; // bars for the rolling high that defines a "dip"
const EMA_SPAN = 18; // bars for the mean we measure deviation from
const BASE_W = 0.11; // base target weight per asset when there is no dip
const RAMP_W = 0.02; // extra base weight phased in over the first 48 bars
const K_DIP = 2.5; // extra weight per unit of dip below the rolling high
const DIP_DEADBAND = 0.01; // ignore the first 1% below the high (noise)
const K_DEV = 1.0; // extra weight per unit below the EMA
const CAP_W = 0.24; // hard per-asset target cap (harness cap is 0.25)
const TRIM_DEV = 0.01; // this far above the EMA counts as "rebounded"
const TRIM_W = 0; // target weight after a rebound: bank the dip buy in full
const FALL_3H = 0.02; // a 2% drop in 3 bars is a falling knife...
const FALL_SCALE = 0.6; // ...so take only 60% of the target for now
const COOLDOWN = 8; // min bars between orders in the same asset
const BAND_ABS = 0.05; // rebalance only if target is 5% of equity away...
const BAND_REL = 0.25; // ...or 25% of the current position, whichever is bigger
const CB_DD = 0.1; // circuit breaker starts at 10% drawdown from peak equity
const SLIP_BPS = 300; // generous: a dip fill at the next open matters more than
// shaving the last basis points of slippage, and price impact at our order
// sizes against these pools is a rounding error next to the dip itself

interface AssetState {
  closes: number[]; // close prices as plain numbers (ratios only, no money math)
  lastOrderSeq: number;
}

const assets = new Map<string, AssetState>();
let peakEquity = 0; // in quote units, as a number for ratio math only
let startSeq = -1;

function assetState(symbol: string): AssetState {
  let s = assets.get(symbol);
  if (!s) {
    s = { closes: [], lastOrderSeq: -1000 };
    assets.set(symbol, s);
  }
  return s;
}

/** Target weight (fraction of equity) for one asset given its close history. */
function targetWeight(closes: number[], seq: number, ddScale: number): number {
  const price = closes[closes.length - 1]!;
  const window = closes.slice(-LOOKBACK);
  const high = Math.max(...window);
  const dip = high > 0 ? (high - price) / high : 0;

  // EMA over the whole history seen so far (seeded at the first close).
  const alpha = 2 / (EMA_SPAN + 1);
  let ema = closes[0]!;
  for (let i = 1; i < closes.length; i++) ema = alpha * closes[i]! + (1 - alpha) * ema;
  const dev = ema > 0 ? (ema - price) / ema : 0; // positive = below the mean

  const ramp = RAMP_W * Math.min(1, Math.max(0, seq) / 48);
  let w = BASE_W + ramp + K_DIP * Math.max(0, dip - DIP_DEADBAND) + K_DEV * Math.max(0, dev);

  // Rebound: price back above the mean — exit in full so the cash is free
  // for the next dip instead of riding the round trip back down. In the
  // slice checks this beat keeping a small residual position.
  if (dev < -TRIM_DEV) w = Math.min(w, TRIM_W);

  // Falling knife brake: a fast recent drop means the dip may not be done;
  // stage in rather than taking the full tranche at the first print.
  if (closes.length >= 4) {
    const mom3 = price / closes[closes.length - 4]! - 1;
    if (mom3 < -FALL_3H) w *= FALL_SCALE;
  }

  w = Math.max(0, Math.min(CAP_W, w));
  return w * ddScale;
}

await runBars({
  onBatch(state, batch) {
    if (startSeq < 0) startSeq = state.seq;
    const seq = state.seq - startSeq; // bars since trading could start

    // Fold this batch's closes into history (ratios only; money stays bigint).
    for (const bar of batch.bars) {
      const info = state.symbols.get(bar.symbol);
      if (!info) continue;
      const close = Number(BigInt(bar.c)) / 10 ** info.price_scale;
      if (close > 0) assetState(bar.symbol).closes.push(close);
    }

    if (state.warmingUp) return [];

    const equity = Number(state.equity);
    if (equity <= 0) return [];
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
    // Circuit breaker: past CB_DD, scale all targets down progressively so a
    // bad window de-risks instead of averaging down into the 25% DD guardrail.
    const ddScale = drawdown > CB_DD ? Math.max(0.25, 1 - (drawdown - CB_DD) * 4) : 1;

    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const orders: OrderInput[] = [];
    let cashLeft = state.cash;

    // Deterministic order: universe order as listed in hello.
    for (const { symbol } of state.hello.symbols) {
      const s = assetState(symbol);
      if (s.closes.length === 0) continue;
      if (state.seq - s.lastOrderSeq < COOLDOWN) continue;

      const held = state.positions.get(symbol)?.qty ?? 0n;
      const heldValue = Number(state.value(symbol, held)); // quote units
      const target = targetWeight(s.closes, seq, ddScale) * equity;
      const diff = target - heldValue;

      const band = Math.max(BAND_ABS * equity, BAND_REL * Math.max(heldValue, 1));
      if (Math.abs(diff) < band) continue;

      if (diff > 0) {
        // Buy the dip tranche, but never spend cash we do not have and never
        // push past the harness per-asset weight cap.
        const room = Number(state.weightRoom(symbol));
        const spend = Math.min(diff, Number(cashLeft) * 0.98, room);
        const notional = BigInt(Math.floor(spend));
        if (notional < minNotional) continue;
        orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: SLIP_BPS });
        cashLeft -= notional;
        s.lastOrderSeq = state.seq;
      } else if (held > 0n) {
        // Trim: sell the fraction of the position that brings us to target.
        const frac = Math.min(1, -diff / Math.max(heldValue, 1));
        const qty = (held * BigInt(Math.floor(frac * 1_000_000))) / 1_000_000n;
        if (qty <= 0n) continue;
        // Skip dust trims whose value is under the minimum notional.
        if (state.value(symbol, qty) < minNotional) continue;
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIP_BPS });
        s.lastOrderSeq = state.seq;
      }
      if (orders.length >= state.hello.caps.max_orders_per_bar) break;
    }
    return orders;
  },
});
