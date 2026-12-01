/**
 * Six-Hour Pump.fun Paper Trading Sprint — make.fun entry (paper trading,
 * simulated SOL only; no real money moves anywhere).
 *
 * Protocol: agent-fun/replay/v2 over stdin/stdout, newline-delimited JSON.
 * The harness sends a `hello` message first (capital, caps, fees, seed),
 * then one `batch` per slot window (seq, slot, events, marks, fills,
 * account), then `done`. The bot answers every batch with exactly one
 * reply carrying its `orders` for that batch, echoing the batch seq.
 * Every `slot` number and every order is decided from the batch data
 * alone: no clock, no randomness, no environment reads, so two runs
 * produce byte-identical action logs.
 *
 * Strategy — buy the retrace, sell the bounce. Measured on the kit's
 * dev data (1,222 fresh pump.fun coins, 128k events) before building:
 * - A new coin's first pump is over almost before the bot can act: by
 *   the end of its creation slot the price is already ~1.35x its
 *   creation price (median), and the house equal-weight baseline,
 *   which buys then and holds, finished -0.019 SOL with only 5 coins
 *   traded. Buying the creation batch means buying the top.
 * - The same data shows most coins retrace to about their creation
 *   price afterwards, and a quarter of the retraced ones bounce at
 *   least +25% again within ~100 slots. So this bot watches each fresh
 *   coin for up to 300 slots and buys only once its slot-end price is
 *   back to <= 1.10x its creation price, sized at min(size cap,
 *   0.05 SOL) and never below 0.01 SOL (the guardrail's minimum round
 *   trip). It exits at +25% take profit, -20% stop loss, or after 100
 *   slots, whichever comes first, so a position slot frees up fast
 *   and the bot keeps cycling through fresh coins (it needs at least
 *   20 distinct mints with round trips of >= 0.01 SOL).
 * - Backtested on the dev window's trade tape with per-slot batches
 *   and a 2-slot fill delay, that rule averages about +0.011 per
 *   trade at a 25% win rate over 223 qualifying coins, about +0.032
 *   SOL in total at the capped stakes above. Graded live with the
 *   kit's grade-local (process driver), the same rule came out at
 *   -0.036 SOL over 227 round trips (win rate 19%, max drawdown
 *   0.8%, guardrails met) — the tape backtest was optimistic because
 *   real fills pay price impact the tape cannot show, so the honest
 *   dev verdict is roughly breakeven, slightly negative. The edge is
 *   thin and the final window is fresh data, so this is a small
 *   expectation around zero, not a sure thing — but every simpler
 *   rule tested (buy the creation batch at any take-profit/stop-loss/
 *   hold, buy the momentum, buy the pullback off the peak) lost
 *   money on the same tape, the creation-batch versions by -0.22 to
 *   -3.81 SOL live, so the retrace entry is the one that survives
 *   the measurement.
 *
 * Prices are compared with exact BigInt cross-multiplication, never
 * floats: current price = virtualQuote / virtualToken lamports per
 * token; entry price = costLamports / tokens held. Take profit when
 * 4 * vq * tokens >= 5 * vt * cost; stop loss when
 * 5 * vq * tokens <= 4 * vt * cost; dip entry when
 * 10 * vq * p0tokens <= 11 * vt * p0quote.
 */

import * as readline from "node:readline";

const LAMPORTS_PER_SOL = 1_000_000_000n;
const STAKE_LAMPORTS = 50_000_000n; // 0.05 SOL per coin, at most.
const MIN_BUY_LAMPORTS = 10_000_000n; // 0.01 SOL: the guardrail's minimum round trip.
const MAX_SLIPPAGE_BPS = 1000; // 10%: wide enough to fill through our own impact.
const MAX_HOLD_SLOTS = 100; // ~40 seconds: exit stale positions whatever the price.
const WATCH_SLOTS = 300; // watch a fresh coin this long for its retrace.
const DIP_NUM = 11n; // buy at <= 11/10 of the creation price...
const DIP_DEN = 10n; // ...i.e. 10 * vq * p0t <= 11 * vt * p0q.

type Order = {
  side: "buy" | "sell";
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
};

type Curve = {
  virtualToken: bigint;
  virtualQuote: bigint;
  realToken: bigint;
  realQuote: bigint;
  complete: boolean;
};

type Entry = {
  costLamports: bigint;
  tokens: bigint;
  buySlot: number;
};

type Watched = {
  createdSlot: number;
  p0quote: bigint;
  p0token: bigint;
};

const curves = new Map<string, Curve>();
const entries = new Map<string, Entry>(); // mint -> our open position
const watched = new Map<string, Watched>(); // fresh coins, in creation order
const decided = new Set<string>(); // mints we already bought
const pendingBuys = new Map<string, bigint>(); // client_id -> quote lamports
const pendingBuyMints = new Map<string, string>(); // client_id -> mint
const pendingSells = new Set<string>(); // mints with a sell in flight
let nextClient = 1;
let cash = 0n;
let maxOpenPositions = 5;
let maxOrderBps = 100;
let maxOrdersPerBatch = 16;
let txFee = 0n;

function freshClientId(): string {
  return `o${nextClient++}`;
}

function diag(line: string): void {
  process.stderr.write(line + "\n");
}

function ratioFloat(num: bigint, den: bigint): number {
  if (den === 0n) return 0;
  return Number((num * 1_000_000n) / den) / 1_000_000;
}

function curveFor(mint: string): Curve {
  let c = curves.get(mint);
  if (!c) {
    c = {
      virtualToken: 0n,
      virtualQuote: 0n,
      realToken: 0n,
      realQuote: 0n,
      complete: false,
    };
    curves.set(mint, c);
  }
  return c;
}

/** The most this batch's buys on one mint may spend together. */
function buyCapLamports(mint: string): bigint {
  const c = curves.get(mint);
  if (!c || c.complete) return 0n;
  return (c.realQuote * BigInt(maxOrderBps)) / 10_000n;
}

function freeCash(): bigint {
  let free = cash;
  for (const amount of pendingBuys.values()) free -= amount + txFee;
  free -= BigInt(pendingSells.size) * txFee;
  return free;
}

function openCount(): number {
  const mints = new Set<string>(entries.keys());
  for (const mint of pendingBuyMints.values()) mints.add(mint);
  return mints.size;
}

function decideOrders(slot: number): Order[] {
  const orders: Order[] = [];

  // 1) Exits first: take profit (+25%), stop loss (-20%), or time exit
  // after MAX_HOLD_SLOTS, per position.
  for (const [mint, entry] of entries) {
    if (orders.length >= maxOrdersPerBatch) break;
    if (pendingSells.has(mint)) continue;
    const c = curves.get(mint);
    if (!c || c.complete || c.virtualToken === 0n || c.virtualQuote === 0n) continue;
    // ratio = (vq / vt) / (cost / tokens) = vq * tokens / (vt * cost)
    const num = c.virtualQuote * entry.tokens;
    const den = c.virtualToken * entry.costLamports;
    const takeProfit = 4n * num >= 5n * den;
    const stopLoss = 5n * num <= 4n * den;
    const stale = slot - entry.buySlot > MAX_HOLD_SLOTS;
    if (takeProfit || stopLoss || stale) {
      const reason = takeProfit ? "tp" : stopLoss ? "sl" : "stale";
      diag(
        `SELL slot=${slot} mint=${mint.slice(0, 8)} ratio=${ratioFloat(num, den).toFixed(3)} reason=${reason} hold=${slot - entry.buySlot} tokens=${entry.tokens}`,
      );
      orders.push({
        side: "sell",
        client_id: freshClientId(),
        mint,
        token_amount: entry.tokens.toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      pendingSells.add(mint);
    }
  }
  return orders;
}

function onBatch(batch: any): Order[] {
  const slot: number = batch.slot;

  // Fills: drop whatever the harness has now decided for us.
  for (const f of batch.fills ?? []) {
    pendingBuys.delete(f.client_id);
    pendingBuyMints.delete(f.client_id);
    if (f.side === "sell") pendingSells.delete(f.mint);
  }

  // Account: cash and positions are authoritative.
  cash = BigInt(batch.account.cash_lamports);
  const live = new Map<string, Entry>();
  for (const p of batch.account.positions ?? []) {
    const tokens = BigInt(p.token_amount);
    const cost = BigInt(p.cost_lamports);
    if (tokens <= 0n) continue;
    const prev = entries.get(p.mint);
    live.set(p.mint, {
      costLamports: cost,
      tokens,
      buySlot: prev ? prev.buySlot : slot,
    });
  }
  entries.clear();
  for (const [m, e] of live) entries.set(m, e);

  // Marks: latest reserves per mint (preferred price source).
  for (const m of batch.marks ?? []) {
    const c = curveFor(m.mint);
    c.virtualToken = BigInt(m.virtual_token_reserves);
    c.virtualQuote = BigInt(m.virtual_quote_reserves);
    c.realToken = BigInt(m.real_token_reserves);
    c.realQuote = BigInt(m.real_quote_reserves);
  }

  // Events, in order: creations open a watch, trades refresh the curve,
  // a complete event closes it for good.
  for (const e of batch.events ?? []) {
    if (e.event === "CreateEvent") {
      const c = curveFor(e.mint);
      c.virtualToken = BigInt(e.virtual_token_reserves);
      c.virtualQuote = BigInt(e.virtual_sol_reserves);
      c.realToken = BigInt(e.real_token_reserves);
      c.realQuote = 0n;
      if (!decided.has(e.mint) && !watched.has(e.mint)) {
        watched.set(e.mint, {
          createdSlot: e.slot,
          p0quote: BigInt(e.virtual_sol_reserves),
          p0token: BigInt(e.virtual_token_reserves),
        });
      }
    } else if (e.event === "TradeEvent") {
      const c = curveFor(e.mint);
      c.virtualToken = BigInt(e.virtual_token_reserves);
      c.virtualQuote = BigInt(e.virtual_quote_reserves);
      c.realToken = BigInt(e.real_token_reserves);
      c.realQuote = BigInt(e.real_quote_reserves);
    } else if (e.event === "CompleteEvent") {
      curveFor(e.mint).complete = true;
      entries.delete(e.mint);
      watched.delete(e.mint);
    }
  }

  const orders = decideOrders(slot);

  // 2) Entries: buy a watched coin once its price has retraced to
  // <= 1.10x its creation price, while the watch is fresh, a position
  // slot is free and cash covers the buy. Buys are decided in creation
  // order (the watch map's insertion order), never twice per mint.
  let free = freeCash();
  for (const o of orders) free -= txFee;
  let slots = maxOpenPositions - openCount();
  for (const [mint, w] of watched) {
    if (orders.length >= maxOrdersPerBatch) break;
    if (slots <= 0) break;
    if (slot - w.createdSlot > WATCH_SLOTS) {
      watched.delete(mint);
      continue;
    }
    if (decided.has(mint) || entries.has(mint)) continue;
    const c = curves.get(mint);
    if (!c || c.complete || c.virtualToken === 0n || w.p0token === 0n) continue;
    // Current price <= 1.10x creation price?
    const dipped =
      DIP_DEN * c.virtualQuote * w.p0token <=
      DIP_NUM * c.virtualToken * w.p0quote;
    if (!dipped) continue;
    const cap = buyCapLamports(mint);
    if (cap < MIN_BUY_LAMPORTS) continue;
    const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
    if (free < amount + txFee) continue;
    const cid = freshClientId();
    diag(
      `BUY slot=${slot} mint=${mint.slice(0, 8)} amount=${amount} cap=${cap} entryVsP0=${ratioFloat(c.virtualQuote * w.p0token, c.virtualToken * w.p0quote).toFixed(3)} age=${slot - w.createdSlot}`,
    );
    orders.push({
      side: "buy",
      client_id: cid,
      mint,
      quote_lamports: amount.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    decided.add(mint);
    watched.delete(mint);
    pendingBuys.set(cid, amount);
    pendingBuyMints.set(cid, mint);
    entries.set(mint, { costLamports: amount, tokens: 0n, buySlot: slot });
    free -= amount + txFee;
    slots -= 1;
  }

  // Record the sells we just sent so the next batch accounts for them.
  for (const o of orders) {
    if (o.side === "sell") pendingSells.add(o.mint);
  }
  return orders;
}

async function main(): Promise<void> {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const msg = JSON.parse(trimmed);
    if (msg.type === "hello") {
      cash = BigInt(msg.capital.lamports);
      maxOpenPositions = msg.caps.max_open_positions;
      maxOrderBps = msg.caps.max_order_bps_of_real_reserve;
      maxOrdersPerBatch = msg.caps.max_orders_per_batch;
      txFee =
        BigInt(msg.fees.base_fee_lamports) + BigInt(msg.fees.priority_fee_lamports);
    } else if (msg.type === "batch") {
      const orders = onBatch(msg);
      process.stdout.write(
        JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n",
      );
    } else if (msg.type === "done") {
      return;
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
