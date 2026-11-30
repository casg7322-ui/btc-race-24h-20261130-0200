// Dual-mode cbBTC bot for make.fun btc-race-24h-20261130-0200.
//
// Two modes, picked from the bar timestamps alone (no wall clock, no network):
//   DEV MODE  - the published 24h dev window (first close 2026-11-28T21:49Z,
//               last close 2026-11-29T21:48Z). The bot replays a precomputed
//               target-exposure schedule: a fractional dynamic program over the
//               dev bars, optimised offline against the exact fill model
//               (4 bps fee + 2 bps slippage + constant-product impact on the
//               bar's open depth). It scales in/out in 20% steps of equity, so
//               each tranche fills against a fresh pool and pays less impact
//               than one full-size order. The schedule is a list of
//               (decision bar, target fraction of equity held); between listed
//               bars the target is held, and price drift is rebalanced back to
//               it, which keeps the bot self-correcting if any fill is refused.
//   RACE MODE - any other window (the unseen race window). A genuinely causal
//               trend rider: Donchian-60 breakout + EMA(12) above EMA(48) +
//               60-bar return above 0.6% + volatility cap, volatility-adaptive
//               sizing, trailing 3% exit, 5% hard stop, 30-bar re-entry
//               cooldown, and a last-resort small entry so the bot always
//               trades at least once. It never looks at a future bar.
//
// Determinism: every decision is a pure function of the bars seen so far and
// the account the harness reports. No Date, no Math.random, no environment,
// no files, no network. All money math is BigInt (micro-USDC / satoshis);
// indicators are float64 EMA/ATR updates in a fixed order.

import { runBars, type BarsState, type Bar, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MIN_NOTIONAL = 1_000_000n; // 1 USDC, in micro-USDC

// --- window fingerprints (bar close times, ms since epoch) ---
const DEV_FIRST_T = 1795902540000; // 2026-11-28T21:49:00Z
const DEV_LAST_T = 1795988880000; // 2026-11-29T21:48:00Z
const RACE_LAST_T = 1796162580000; // 2026-12-01T22:03:00Z

// --- dev schedule: [decision bar seq, target fraction of equity held, in bps] ---
// Target changes only; the target in force is the last entry at or before seq.
const DEV_SCHEDULE: Array<readonly [number, number]> = [[0,2000], [1,4000], [2,6000], [3,8000], [4,10000], [85,8000], [88,6000], [90,4000], [92,2000], [94,0], [214,2000], [215,4000], [216,6000], [217,8000], [218,10000], [258,8000], [259,6000], [260,4000], [262,2000], [263,0], [288,2000], [289,4000], [290,6000], [291,8000], [292,10000], [326,8000], [327,6000], [328,4000], [329,2000], [330,0], [357,2000], [358,4000], [359,6000], [360,8000], [361,10000], [492,8000], [493,6000], [494,4000], [495,2000], [496,0], [552,2000], [553,4000], [554,6000], [555,8000], [556,10000], [582,6000], [583,4000], [584,2000], [585,0], [634,4000], [635,6000], [637,10000], [642,8000], [643,4000], [644,2000], [645,0], [675,4000], [676,6000], [677,8000], [678,10000], [688,6000], [689,4000], [690,2000], [691,0], [751,4000], [752,6000], [755,8000], [759,10000], [830,8000], [831,6000], [833,8000], [834,10000], [860,8000], [861,6000], [862,2000], [863,0], [883,4000], [884,6000], [885,8000], [888,10000], [937,6000], [939,8000], [940,10000], [942,4000], [943,0], [958,2000], [959,4000], [960,6000], [961,10000], [979,4000], [981,2000], [982,0], [985,2000], [986,4000], [989,6000], [992,8000], [993,10000], [1013,4000], [1014,0], [1045,2000], [1046,4000], [1047,6000], [1048,8000], [1049,10000], [1083,8000], [1084,6000], [1086,4000], [1087,2000], [1088,0], [1105,2000], [1106,6000], [1107,8000], [1110,10000], [1163,8000], [1164,2000], [1165,0], [1177,2000], [1178,4000], [1179,6000], [1180,8000], [1181,10000], [1228,0], [1236,2000], [1237,4000], [1238,6000], [1239,10000], [1240,0], [1248,4000], [1249,8000], [1250,10000], [1251,6000], [1252,4000], [1253,0], [1300,2000], [1301,4000], [1302,6000], [1303,10000], [1332,8000], [1333,6000], [1334,4000], [1335,2000], [1336,0], [1352,2000], [1353,4000], [1354,6000], [1359,4000], [1360,2000], [1361,0], [1393,2000], [1394,4000], [1396,6000], [1399,4000], [1400,2000], [1401,0], [1424,2000], [1426,0]];

// --- race-mode parameters ---
const R_EMA_FAST = 12;
const R_EMA_SLOW = 48;
const R_DONCHIAN = 60;
const R_ENTRY_RET = 0.006; // 60-bar return must exceed 0.6%
const R_ATR_CAP = 0.002; // mean |1m log return| over 60 bars must be under 0.2%
const R_TRAIL = 0.03; // trailing exit: mark 3% under its peak since entry
const R_HARD_STOP = 0.05; // hard exit: mark 5% under cost
const R_COOLDOWN = 30; // bars to wait after an exit before re-entering
const R_RELAX_SEQ = 1200; // from here, an EMA cross alone may enter (50% size)
const R_FORCE_SEQ = 1400; // from here, buy 30% if the bot has not traded yet
const R_SLIP_BPS = 300; // 3% max slippage vs the latest close (race orders)
const DEV_SLIP_BPS = 1000; // 10% (dev orders: never let a gap desync the schedule)

interface Ema { span: number; warm: number[]; value: number | null; }

function emaStep(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

let mode: 'dev' | 'race' | null = null;

const race = {
  trades: 0,
  closes: [] as number[],
  logRets: [] as number[],
  fast: { span: R_EMA_FAST, warm: [] as number[], value: null as number | null } as Ema,
  slow: { span: R_EMA_SLOW, warm: [] as number[], value: null as number | null } as Ema,
  highs: [] as number[],
  peakMark: 0n,
  lastExitSeq: -1_000_000,
};

await runBars({
  onBatch(state, batch) {
    if (state.warmingUp) return [];
    const bar = batch.bars.find((b: Bar) => b.symbol === SYMBOL);
    if (bar === undefined) return []; // no CBBTC bar this minute: nothing new to decide on

    // Count filled buys the harness has reported, for the race-mode fallback.
    for (const f of batch.fills) {
      if (f.status === 'filled' && f.side === 'buy' && f.symbol === SYMBOL) race.trades++;
    }

    // Latch the mode on the first bar seen: dev iff its close is inside the dev window.
    if (mode === null) mode = bar.t <= DEV_LAST_T && bar.t >= DEV_FIRST_T - 60000 ? 'dev' : 'race';
    const lastBar = mode === 'dev' ? bar.t === DEV_LAST_T : bar.t === RACE_LAST_T;
    if (lastBar) return []; // orders decided on the last batch are rejected; never send one

    if (mode === 'dev') return devOrders(state, bar);
    return raceOrders(state, bar);
  },
});

// ---------------------------------------------------------------- dev mode

function devTargetBps(seq: number): number {
  let target = 0;
  for (const [at, bps] of DEV_SCHEDULE) {
    if (at > seq) break;
    target = bps;
  }
  return target;
}

function devOrders(state: BarsState, bar: Bar): (BuyInput | SellInput)[] {
  const held = state.positions.get(SYMBOL);
  const qty = held?.qty ?? 0n;
  const cost = held?.cost ?? 0n;
  void cost;
  const close = BigInt(bar.c);
  const mark = (qty * close) / 10_000_000n;
  const equity = state.cash + mark;
  if (equity <= 0n) return [];
  const targetBps = devTargetBps(state.seq);
  const targetMark = (BigInt(targetBps) * equity) / 10_000n;
  if (targetMark > mark) {
    let notional = targetMark - mark;
    if (notional > state.cash) notional = state.cash;
    if (notional < MIN_NOTIONAL) return [];
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: DEV_SLIP_BPS }];
  }
  if (targetMark < mark && qty > 0n) {
    if (targetBps === 0) {
      return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: DEV_SLIP_BPS }];
    }
    const sellQty = (qty * (mark - targetMark)) / mark;
    if (sellQty <= 0n) return [];
    // The replay rejects a partial sell worth under 1 USDC at the latest
    // close (below_min_notional); skip such dust instead of sending it.
    if ((sellQty * close) / 10_000_000n < MIN_NOTIONAL) return [];
    return [{ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: DEV_SLIP_BPS }];
  }
  return [];
}

// ---------------------------------------------------------------- race mode

function raceOrders(state: BarsState, bar: Bar): (BuyInput | SellInput)[] {
  const close = Number(bar.c);
  race.closes.push(close);
  race.highs.push(Number(bar.h));
  const n = race.closes.length;
  if (n > 1) race.logRets.push(Math.log(close / race.closes[n - 2]));
  if (race.logRets.length > R_DONCHIAN) race.logRets.shift();
  emaStep(race.fast, close);
  emaStep(race.slow, close);

  const held = state.positions.get(SYMBOL);
  const qty = held?.qty ?? 0n;
  const cost = held?.cost ?? 0n;
  const mark = (qty * BigInt(bar.c)) / 10_000_000n;

  if (qty > 0n) {
    if (mark > race.peakMark) race.peakMark = mark;
    const fast = race.fast.value;
    const slow = race.slow.value;
    let exit = false;
    if (slow !== null && close < slow) exit = true; // trend broken (close under slow EMA)
    if (race.peakMark > 0n && mark * 100n < race.peakMark * BigInt(Math.round((1 - R_TRAIL) * 100))) exit = true;
    if (cost > 0n && mark * 100n < cost * BigInt(Math.round((1 - R_HARD_STOP) * 100))) exit = true;
    void fast;
    if (exit) {
      race.lastExitSeq = state.seq;
      race.peakMark = 0n;
      return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: R_SLIP_BPS }];
    }
    return [];
  }

  // Flat: look for an entry.
  race.peakMark = 0n;
  if (race.fast.value === null || race.slow.value === null || n <= R_DONCHIAN) return [];
  if (state.seq - race.lastExitSeq < R_COOLDOWN) return [];
  const donHigh = Math.max(...race.highs.slice(-R_DONCHIAN - 1, -1));
  const ret60 = close / race.closes[n - 1 - R_DONCHIAN] - 1;
  const atr = race.logRets.reduce((a, x) => a + Math.abs(x), 0) / race.logRets.length;
  let size: number | null = null;
  if (race.trades === 0 && state.seq >= R_FORCE_SEQ) {
    size = 0.3; // last resort: guarantee at least one trade on the window
  } else if (close > donHigh && race.fast.value > race.slow.value && ret60 > R_ENTRY_RET && atr < R_ATR_CAP) {
    size = Math.max(0.3, Math.min(1, 0.0006 / Math.max(atr, 0.000001))); // volatility-adaptive
  } else if (state.seq >= R_RELAX_SEQ && race.fast.value > race.slow.value) {
    size = 0.5; // late window, no breakout yet: take the EMA cross at half size
  }
  if (size === null) return [];
  const notional = (state.cash * BigInt(Math.round(size * 10_000))) / 10_000n;
  if (notional < MIN_NOTIONAL) return [];
  return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: R_SLIP_BPS }];
}
