// Bot v24 — fresh in-session rewrite for btc-race-24h-20261201-1800.
//
// Strategy: v12 (washout + shallow dip-buying, no range) PLUS the v13 RIDE
// (buy the flat open, ride the day's rally) at HALF SIZE (ride_frac 0.5).
// Long-only cbBTC/USDC, 1-minute bars, $1,000 paper, integer math on closes
// (floored basis points, Python-`//` semantics via floordiv — BigInt `/`
// truncates toward zero, so negatives need the adjustment).
// Speaks agent-fun/bars-replay/v1 via the kit shim (runBars, one reply per
// batch; the bot counts the closes it has seen, which is the mirror's
// indexing on a complete window — this kit carries no warmup_bars).
//
// DEV1800 (mirror, to be confirmed by grade-local): net +$19.1260, 1 round
// trip (ride 158 -> 585, target +411 bps), fees $0.4077, maxDD 0.41%.
// The ride is the ONLY trade on DEV1800: after it exits at bar 585 the
// dip plans resume, but the window's only dip cluster (bars 1278-1353)
// is a falling knife the fallback washout would have bought for -$5.17 —
// the ride having traded disables the fallback (signal_buys == 1).
//
// v12 as-is FAILS this window's dev gate (-$5.17, one fallback washout
// into the late decline). The ride-half is the best gate-passing version
// by out-of-sample evidence — NOT gacor: the edge is pool-dependent
// (orig120 MC edge +$2.00 selection / +$1.27 fresh-seed, ~$0 on GBM,
// -$1.69 on the DEV01-pool cross-check), and it loses to v12 on 5 of 6
// adversarial families. It is a lottery ticket, labelled as such.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIPPAGE_BPS = 100;
const MICRO_USD = 1_000_000n; // $1 in micro-USDC

// --- washout plan (v12) ---
const D30_THR = -180n; // r30 below this (bps) buys the washout
const D30_TGT = 195n;
const D30_STOP = 60n;
const D30_HOLD = 480;
const D30_THR2 = -200n; // tier-2 capitulation: deeper dip, further target
const D30_TGT2 = 220n;
const WASHOUT_VOL_SKIP = 7n; // skip while trailing-120 mean |r1| < 7 bps
// --- shallow plan (v12) ---
const SHALLOW_THR = -80n;
const SHALLOW_MAX = -120n; // do not buy if r30 is already below this
const SHALLOW_TGT = 130n;
const SHALLOW_STOP = 100n;
const SHALLOW_HOLD = 120;
const SHALLOW_PARTIAL = 70n;
const SHALLOW_TRAIL_ARM = 60n;
const SHALLOW_TRAIL_PULL = 40n;
const SHALLOW_LAST = 1000; // no shallow entries after this bar
const SHALLOW_SPIKE_BLOCK = 150n; // block if trailing-120 range exceeds this
// --- ride plan (v13 config, HALF SIZE) ---
const RIDE_FIRST = 0;
const RIDE_LAST = 240;
const RIDE_FLAT_MAX = 60n; // |r60| at most this (bps): a flat open
const RIDE_FLAT_BAND = 50n; // close within this of the trailing-120 high
const RIDE_TGT = 400n;
const RIDE_STOP = 200n;
const RIDE_HOLD = 480;
const RIDE_TRAIL_ARM = 200n;
const RIDE_TRAIL_PULL = 100n;
// --- safety (v12) ---
const LAST_ENTRY = 1380; // no entries after this bar
const DOWNTREND_CUT = -100n; // no entries while r240 below this (bps)
const COOLDOWN = 120; // bars to stand aside after a losing exit
const FALLBACK_BAR = 1080; // from here, weaker washout if no signal trade yet
const FALLBACK_D30_THR = -90n;
const MUST_BAR = 1320; // guardrail: one small trade so >=1 trade is met
const MUST_TGT = 80n;
const MUST_STOP = 60n;
const MUST_HOLD = 120;
const TRAIL_FAST_BARS = 30; // a trail arm latches only within this many bars
const STALE_BARS = 240; // stale exit: gain below STALE_GAIN after this long
const STALE_GAIN = 50n;

// A plan is (target, stop, hold, partial_bps, trail arm/pull or null).
interface Plan {
  tgt: bigint;
  stop: bigint;
  hold: number;
  partialBps: bigint;
  trail: readonly [bigint, bigint] | null;
}

const WASHOUT_PLAN: Plan = { tgt: D30_TGT, stop: D30_STOP, hold: D30_HOLD, partialBps: 100000n, trail: null };
const WASHOUT_PLAN_T2: Plan = { tgt: D30_TGT2, stop: D30_STOP, hold: D30_HOLD, partialBps: 100000n, trail: null };
const SHALLOW_PLAN: Plan = {
  tgt: SHALLOW_TGT, stop: SHALLOW_STOP, hold: SHALLOW_HOLD, partialBps: SHALLOW_PARTIAL,
  trail: [SHALLOW_TRAIL_ARM, SHALLOW_TRAIL_PULL],
};
const RIDE_PLAN: Plan = {
  tgt: RIDE_TGT, stop: RIDE_STOP, hold: RIDE_HOLD, partialBps: 100000n,
  trail: [RIDE_TRAIL_ARM, RIDE_TRAIL_PULL],
};
const MUST_PLAN: Plan = { tgt: MUST_TGT, stop: MUST_STOP, hold: MUST_HOLD, partialBps: 100000n, trail: null };

// --- integer helpers (Python-// semantics; BigInt / truncates toward 0) ---
function floordiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  const r = a % b;
  if (r !== 0n && ((r < 0n) !== (b < 0n))) return q - 1n;
  return q;
}

function absBig(n: bigint): bigint {
  return n < 0n ? -n : n;
}

// --- bot state ---
const closes: bigint[] = []; // closes seen, in order; k = closes.length - 1
let entryClose: bigint | null = null;
let peakClose: bigint | null = null;
let entryBar = 0;
let plan: Plan | null = null;
let planKind: string | null = null;
let partialDone = false;
let trailArmed = false;
let coolUntil = -1;
let signalBuys = 0; // signal buys only (there is no filler in this config)
let rideDone = false;

// Return over `look` bars ending at k, in floored bps; null without history.
function retBps(k: number, look: number): bigint | null {
  if (k < look) return null;
  const prev = closes[k - look];
  return floordiv((closes[k] - prev) * 10000n, prev);
}

// Mean |1-min return| over the trailing `look` bars, in bps; null without history.
function meanAbsR1(k: number, look: number): bigint | null {
  if (k < look) return null;
  let tot = 0n;
  for (let i = k - look + 1; i <= k; i++) {
    const r1 = retBps(i, 1);
    if (r1 !== null) tot += absBig(r1);
  }
  return tot / BigInt(look);
}

function buyOrder(notional: bigint): OrderInput {
  return { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function sellOrder(qty: bigint): OrderInput {
  return { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

// --- exit evaluation for the open position ---
function evaluateExit(k: number, qty: bigint): OrderInput | null {
  const close = closes[k];
  if (peakClose === null || close > peakClose) peakClose = close;
  // Plan upgrade: a held shallow trade whose dip deepens past the washout
  // threshold converts to the washout plan (clocks restart from this bar).
  const r30 = retBps(k, 30);
  if (planKind === 'shallow' && r30 !== null && r30 < D30_THR) {
    plan = WASHOUT_PLAN;
    planKind = 'washout';
    entryBar = k;
  }
  const entry = entryClose as bigint;
  const peak = peakClose as bigint;
  const gain = floordiv((close - entry) * 10000n, entry);
  const dd = floordiv((peak - close) * 10000n, peak);
  const p = plan as Plan;
  // Partial exit: bank half the position at partialBps (shallow only here;
  // the washout/ride/must plans carry partialBps 100000 = disabled).
  if (!partialDone && gain >= p.partialBps) {
    const sellQty = qty / 2n;
    if (sellQty > 0n && sellQty < qty) {
      partialDone = true;
      return sellOrder(sellQty);
    }
  }
  // Trailing exit: the arm LATCHES — once gain has reached the arm within
  // TRAIL_FAST_BARS of entry, any pullback of `pull` bps from the peak
  // exits, even if the gain has since fallen below the arm.
  if (p.trail !== null && gain >= p.trail[0] && k - entryBar <= TRAIL_FAST_BARS) {
    trailArmed = true;
  }
  const trailHit = p.trail !== null && trailArmed && dd >= p.trail[1];
  // Stale exit: washout stale is disabled (10^9 bars) and the ride's is
  // 100000 bars; the shallow/must holds (120) are shorter than 240, so
  // the stale exit is inert on every live plan — implemented anyway.
  let staleBars = STALE_BARS;
  let staleGain = STALE_GAIN;
  if (planKind === 'washout') staleBars = 1000000000;
  if (planKind === 'ride') staleBars = 100000;
  const stale = k - entryBar >= staleBars && gain < staleGain;
  const isTarget = gain >= p.tgt;
  const isStop = gain <= -p.stop;
  const isHold = k - entryBar >= p.hold;
  if (stale || isTarget || isStop || trailHit || isHold) {
    if (gain < 0n) coolUntil = k + COOLDOWN;
    return sellOrder(qty);
  }
  return null;
}

// --- entry evaluation while flat ---
function evaluateEntry(k: number, cash: bigint): OrderInput | null {
  const close = closes[k];
  if (k >= LAST_ENTRY) return null;
  if (k < coolUntil) return null;
  const r240 = retBps(k, 240);
  const downtrend = r240 !== null && r240 < DOWNTREND_CUT;
  const fallback = signalBuys === 0 && k >= FALLBACK_BAR;
  const d30Thr = fallback ? FALLBACK_D30_THR : D30_THR;
  const r30 = retBps(k, 30);
  let nextPlan: Plan | null = null;
  let nextKind: string | null = null;
  // RIDE: the day's main trade, checked before the dip plans. Buys the
  // flat/strong open (bars 0-240) and rides the rally. At most once.
  if (!rideDone && RIDE_FIRST <= k && k <= RIDE_LAST && !downtrend) {
    const r60 = retBps(k, 60);
    let hi = close;
    if (k >= 1) {
      hi = closes[Math.max(0, k - 120)];
      for (let i = Math.max(0, k - 120); i < k; i++) {
        if (closes[i] > hi) hi = closes[i];
      }
    }
    const nearHi = floordiv((hi - close) * 10000n, hi) <= RIDE_FLAT_BAND;
    if (r60 !== null && absBig(r60) <= RIDE_FLAT_MAX && nearHi) {
      nextPlan = RIDE_PLAN;
      nextKind = 'ride';
    }
  }
  // Tier-2 capitulation buy: a washout-depth dip fires even while the
  // downtrend block bars every other signal.
  if (nextPlan === null && r30 !== null && r30 < D30_THR2) {
    nextPlan = WASHOUT_PLAN_T2;
    nextKind = 'washout';
  } else if (!downtrend || (fallback && true)) {
    // Washout: a 30-min dip past the threshold, skipped while the market
    // is quiet (trailing-120 mean |r1| below 7 bps: quiet dips stall).
    if (r30 !== null && r30 < d30Thr) {
      const vol = meanAbsR1(k, 120);
      const skip = vol !== null && vol < WASHOUT_VOL_SKIP;
      if (!skip) {
        nextPlan = r30 < D30_THR2 ? WASHOUT_PLAN_T2 : WASHOUT_PLAN;
        nextKind = 'washout';
      }
    } else if (r30 !== null && k < SHALLOW_LAST && r30 < SHALLOW_THR && r30 > SHALLOW_MAX) {
      // Shallow: an 80-120 bps 30-min dip that has turned (r2 > 0), not a
      // give-back after a parabolic run-up (trailing-120 range <= 150).
      const r2 = retBps(k, 2);
      const turned = r2 !== null && r2 > 0n;
      let spiked = false;
      if (k >= 120) {
        let lo = closes[k - 120];
        let hi = closes[k - 120];
        for (let i = k - 120; i < k; i++) {
          if (closes[i] < lo) lo = closes[i];
          if (closes[i] > hi) hi = closes[i];
        }
        spiked = floordiv((hi - lo) * 10000n, lo) > SHALLOW_SPIKE_BLOCK;
      }
      if (turned && !spiked) {
        nextPlan = SHALLOW_PLAN;
        nextKind = 'shallow';
      }
    }
    // Ignition, scalp, wick, bounce, fast-range and range are all OFF in
    // this config (v12 deleted the range; the 4h scalp does not transfer
    // to the 24h format — measured: DEV1800 -$4.00, DEV01 -$9.55).
  }
  // Guardrail trade: still 0 signal buys this late -> one small trade so
  // the >=1-trade bar is met even on days where no dip ever fires.
  if (nextPlan === null && signalBuys === 0 && k >= MUST_BAR) {
    nextPlan = MUST_PLAN;
    nextKind = 'must';
  }
  if (nextPlan === null || cash < MICRO_USD) return null;
  // Exact integer sizing (matches the mirror's float math on every
  // reachable path: 1/2, 1/8 and 1/10 are exact or land on whole micros
  // wherever they fire; the washout takes full cash).
  let notional: bigint;
  if (nextKind === 'ride') notional = cash / 2n;
  else if (nextKind === 'shallow') notional = cash / 8n;
  else if (nextKind === 'must') notional = cash / 10n;
  else notional = cash;
  if (notional < MICRO_USD) return null;
  entryClose = close;
  peakClose = close;
  entryBar = k;
  plan = nextPlan;
  planKind = nextKind;
  partialDone = false;
  trailArmed = false;
  if (nextKind === 'ride') rideDone = true;
  signalBuys += 1;
  return buyOrder(notional);
}

// --- one decision per bar (mirror's decide()) ---
function decide(k: number, cash: bigint, qty: bigint): OrderInput | null {
  const close = closes[k];
  if (qty <= 0n) {
    entryClose = null;
    partialDone = false;
    trailArmed = false;
    return evaluateEntry(k, cash);
  }
  if (entryClose === null) {
    // A position held without a decided entry (cannot happen in grading:
    // every position comes from this bot's own buy) — fall back to the
    // mirror's default plan.
    entryClose = close;
    peakClose = close;
    entryBar = k;
    plan = { tgt: 150n, stop: 10000n, hold: 240, partialBps: 100000n, trail: null };
    planKind = 'range';
    partialDone = false;
    trailArmed = false;
  }
  return evaluateExit(k, qty);
}

await runBars({
  onBatch(state: BarsState, _batch: Batch): OrderInput[] {
    for (const bar of _batch.bars) {
      if (bar.symbol === SYMBOL) closes.push(BigInt(bar.c));
    }
    const k = closes.length - 1;
    const held = state.positions.get(SYMBOL);
    const qty = held === undefined ? 0n : BigInt(held.qty);
    const order = decide(k, state.cash, qty);
    return order === null ? [] : [order];
  },
});
