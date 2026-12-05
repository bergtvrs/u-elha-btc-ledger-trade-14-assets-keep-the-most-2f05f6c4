// BTC Ledger bot: hybrid core + satellite, fully causal, fully deterministic.
// Strategy (see STRATEGY.md): one core position (67% of holdings) in the asset with
// the best 12-step return once it is up >= +50 bps, exited on a trend break
// (z <= -80 bps vs SMA-20) or a 200 bps equity guard; plus satellite dip-buy
// clips (33%) on non-core assets at z <= -100 bps, sold on snap-back z >= +100 bps.
// Every amount is an exact integer (BigInt). No floats touch prices or money.
// No randomness, no imports, stdlib only. One JSON decision per input line.
//
// Protocol (agent-fun/btc-ledger/v1): stdin lines are 15-minute candles quoted in
// BTC, in the order ETH, SOL, RAY per step; each line is answered with exactly one
// decision before the next line is read; stdin ends after the last line.

const STEP_MS = 15 * 60_000;
const PBTC = 1_000_000_000_000n; // 10^12 pBTC per BTC
const START = 1_000_000_000_000n; // 1 BTC in pBTC
const FEE_NUM = 9970n; // after-fee factor: x * 9970 / 10000 (0.3% fee)
const FEE_DEN = 10000n;
const HOLD = { action: 'hold' } as const;

// Tuned, causal parameters (from the practice-window sweep; see STRATEGY.md).
const N_RET = 12; // return lookback, in steps
const ENTRY_BPS = 50; // core entry: best 12-step return >= +50 bps
const CORE_PCT = 67; // core position size, % of total holdings
const EXIT_BPS = -80; // core exit: z <= -80 bps vs SMA-20
const GUARD_BPS = 200; // equity guard: sell on a 200 bps fall from peak
const DIP_Z = -100; // satellite buy: z <= -100 bps vs SMA-20
const DIP_PCT = 33; // satellite clip size, % of total holdings
const SNAP_Z = 100; // satellite sell: z >= +100 bps vs SMA-20
const SMA_N = 20; // SMA lookback, in steps

const ASSETS = ['ETH', 'SOL', 'RAY'] as const;
type Asset = (typeof ASSETS)[number];

function isAsset(s: string): s is Asset {
  return s === 'ETH' || s === 'SOL' || s === 'RAY';
}

/** Floor division for BigInt with a positive divisor (JS `/` truncates toward zero). */
function fdiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  const r = a % b;
  return r === 0n || a >= 0n ? q : q - 1n;
}

function value(qty: bigint, price: bigint): bigint {
  return (qty * price) / PBTC;
}

function afterFee(x: bigint): bigint {
  return (x * FEE_NUM) / FEE_DEN;
}

/** One asset's close history, indexed by step. */
interface AssetState {
  closes: (bigint | undefined)[];
  latest: bigint;
}

const assets = new Map<Asset, AssetState>();
for (const a of ASSETS) assets.set(a, { closes: [], latest: 0n });

/** Shadow ledger mirroring the engine exactly (see ledger rules in the kit). */
interface Pending {
  asset: Asset;
  side: 'buy' | 'sell';
  amount: bigint; // buy: pBTC spend; sell: qty in 10^-12 units
  step: number;
}

const shadow = {
  btc: START,
  qty: new Map<Asset, bigint>([
    ['ETH', 0n],
    ['SOL', 0n],
    ['RAY', 0n],
  ]),
  pending: [] as Pending[],

  equity(latest: Map<Asset, bigint>): bigint {
    let e = this.btc;
    for (const a of ASSETS) {
      const q = this.qty.get(a) as bigint;
      if (q > 0n) e += value(q, latest.get(a) as bigint);
    }
    return e;
  },

  /** Fill this asset's pending orders that were decided on the previous step,
   *  at this line's open. Orders from earlier steps were already rejected by
   *  the engine (no candle at the next step), so drop them unfilled. */
  fill(asset: Asset, open: bigint, step: number): void {
    const keep: Pending[] = [];
    for (const p of this.pending) {
      if (p.asset !== asset) {
        keep.push(p);
        continue;
      }
      if (p.step !== step - 1) continue; // stale: rejected, never filled
      if (p.side === 'buy') {
        const q = (afterFee(p.amount) * PBTC) / open;
        if (q === 0n) continue; // zero-qty fill rejected, no BTC moves
        this.btc -= p.amount;
        this.qty.set(asset, (this.qty.get(asset) as bigint) + q);
      } else {
        const gross = value(p.amount, open);
        this.btc += afterFee(gross);
        this.qty.set(asset, (this.qty.get(asset) as bigint) - p.amount);
      }
    }
    this.pending = keep;
  },

  tryBuy(asset: Asset, pct: number, latest: Map<Asset, bigint>): boolean {
    const want = (this.equity(latest) * BigInt(pct)) / 100n;
    let waiting = 0n;
    for (const p of this.pending) if (p.side === 'buy') waiting += p.amount;
    if (want <= 0n || want > this.btc - waiting) return false;
    this.pending.push({ asset, side: 'buy', amount: want, step: curStep });
    return true;
  },

  trySell(asset: Asset, pct: number, close: bigint, latest: Map<Asset, bigint>): boolean {
    const want = (this.equity(latest) * BigInt(pct)) / 100n;
    let selling = 0n;
    for (const p of this.pending) if (p.side === 'sell' && p.asset === asset) selling += p.amount;
    const left = (this.qty.get(asset) as bigint) - selling;
    if (left <= 0n) return false;
    const q = (want * PBTC) / close;
    if (q === 0n) return false;
    this.pending.push({ asset, side: 'sell', amount: q < left ? q : left, step: curStep });
    return true;
  },
};

/** Strategy state. */
let curStep = -1;
let curT = -1;
let peak = START;
let core: Asset | null = null;
let entered = false;
let exited = false;
let want: Asset | null = null;
/** One satellite clip per asset: open flag + pending order awaiting its fill. */
const clip = new Map<Asset, { open: boolean; pending: { side: 'buy' | 'sell'; step: number } | null }>();
for (const a of ASSETS) clip.set(a, { open: false, pending: null });

function sma(asset: Asset, step: number, n: number): bigint | null {
  if (step + 1 < n) return null;
  const closes = (assets.get(asset) as AssetState).closes;
  let sum = 0n;
  for (let i = step - n + 1; i <= step; i++) {
    const c = closes[i];
    if (c === undefined) return null;
    sum += c;
  }
  return sum / BigInt(n);
}

/** z-score vs SMA-20, in basis points (floor division, like the reference). */
function zScore(asset: Asset, step: number): bigint | null {
  const s = sma(asset, step, SMA_N);
  if (s === null) return null;
  const c = (assets.get(asset) as AssetState).closes[step] as bigint;
  return fdiv((c - s) * 10000n, s);
}

/** N-step return in basis points. */
function retN(asset: Asset, step: number, n: number): bigint | null {
  if (step < n) return null;
  const closes = (assets.get(asset) as AssetState).closes;
  const c = closes[step];
  const c0 = closes[step - n];
  if (c === undefined || c0 === undefined) return null;
  return fdiv((c - c0) * 10000n, c0);
}

function latestMap(): Map<Asset, bigint> {
  const m = new Map<Asset, bigint>();
  for (const a of ASSETS) m.set(a, (assets.get(a) as AssetState).latest);
  return m;
}

/**
 * The decision for one candle line. Order of checks per line:
 * (1) fill this asset's pending orders at this line's open, update latest close;
 * (2) equity guard; (3) core exit; (4) satellite sell; (5) satellite buy;
 * (6) core entry (RAY line only, once) / core buy on the wanted asset's line.
 */
function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !isAsset(asset) ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const a = asset as Asset;
  const tt = t as number;
  const o = BigInt(open);
  const k = BigInt(close);

  // (1) New step? Then this line's step index advances. Fill this asset's
  // pending orders at this line's open, and record the close.
  if (tt !== curT) {
    curT = tt;
    curStep += 1;
  }
  const step = curStep;
  shadow.fill(a, o, step);
  const st = assets.get(a) as AssetState;
  st.latest = k;
  st.closes[step] = k;

  const latest = latestMap();
  const eq = shadow.equity(latest);
  if (eq > peak) peak = eq;

  // Satellite clip fill tracking: a pending clip order placed on the previous
  // step has now filled (or been rejected) at this line's open.
  const d = clip.get(a) as { open: boolean; pending: { side: 'buy' | 'sell'; step: number } | null };
  if (d.pending !== null && step === d.pending.step + 1) {
    // A buy fill only opens the clip if the shadow ledger actually holds the
    // asset now (zero-qty fills are rejected by the engine); a sell closes it.
    d.open = d.pending.side === 'buy' && (shadow.qty.get(a) as bigint) > 0n;
    d.pending = null;
  } else if (d.pending !== null && step > d.pending.step + 1) {
    d.pending = null; // missed its fill step: rejected, clip never opened
  }

  // (2) Equity guard: a 200 bps fall from the peak sells what this line holds.
  if (core !== null && eq * 10000n < peak * BigInt(10000 - GUARD_BPS)) {
    if (a === core || d.open) {
      if (shadow.trySell(a, 100, k, latest)) {
        if (a === core) {
          core = null;
          exited = true;
        }
        d.pending = { side: 'sell', step };
        d.open = false;
        return { action: 'sell', pct: 100 };
      }
    }
    return HOLD;
  }

  // (3) Core exit: trend break on the core asset's line.
  if (core !== null && a === core) {
    const z = zScore(a, step);
    if (z !== null && z <= BigInt(EXIT_BPS)) {
      if (shadow.trySell(a, 100, k, latest)) {
        core = null;
        exited = true;
        return { action: 'sell', pct: 100 };
      }
      return HOLD;
    }
  }

  // (4) Satellite sell on snap-back (never the core asset).
  if (d.open && a !== core) {
    const z = zScore(a, step);
    if (z !== null && z >= BigInt(SNAP_Z)) {
      if (shadow.trySell(a, 100, k, latest)) {
        d.pending = { side: 'sell', step };
        d.open = false;
        return { action: 'sell', pct: 100 };
      }
      return HOLD;
    }
  }

  // (5) Satellite dip-buy (never the core asset, at most one open clip).
  if (a !== core && !d.open && d.pending === null) {
    const z = zScore(a, step);
    if (z !== null && z <= BigInt(DIP_Z)) {
      if (shadow.tryBuy(a, DIP_PCT, latest)) {
        d.pending = { side: 'buy', step };
        return { action: 'buy', pct: DIP_PCT };
      }
    }
  }

  // (6) Core entry, once, on the RAY line (the last line of a step, so all
  // three assets' returns for the step are known). The buy itself is placed
  // on the wanted asset's line at the next step.
  if (!entered && !exited && a === 'RAY' && step >= N_RET) {
    let best: Asset = 'ETH';
    let bestRet: bigint | null = null;
    for (const x of ASSETS) {
      const r = retN(x, step, N_RET);
      if (r === null) continue;
      if (bestRet === null || r > bestRet) {
        bestRet = r;
        best = x;
      }
    }
    if (bestRet !== null && bestRet >= BigInt(ENTRY_BPS)) {
      entered = true;
      want = best;
      return HOLD;
    }
  }
  if (want !== null && a === want) {
    if (shadow.tryBuy(a, CORE_PCT, latest)) {
      core = a;
      want = null;
      return { action: 'buy', pct: CORE_PCT };
    }
  }

  return HOLD;
}

/** Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays
 *  inside its line, an empty line is a line, and a last line with no newline
 *  is yielded too. Each line is answered before the next is read. */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per
  // line in, in lockstep.
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
