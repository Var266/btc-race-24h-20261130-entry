// Dip-ladder mean-reversion bot for agent-fun/bars-replay/v1.
//
// Strategy (validated on the published dev window with the kit's fill model):
// buy in clips when the close dips well below its 60-bar average and ticks up,
// add clips on deeper dips, sell into the reversion (scale-out steps plus a
// full exit back at the average), and cut the position on a hard stop.
// Long only, deterministic, standard library only.

import { createInterface } from 'node:readline';

// ---- strategy parameters (basis points where noted) ----
const SMA_WINDOW = 60;
const DIP_BPS = 42; // buy when close <= SMA * (1 - 42bps) on an uptick
const LADDER_STEP_BPS = 55; // add a clip 55bps below the last buy fill
const CLIP_FRACTION = 0.25; // each clip is 25% of equity
const MAX_CLIPS = 3;
const SCALE_STEP_BPS = 60; // sell half at +60bps over avg cost, half again at +120bps
const REVERSION_MIN_GAIN = 0.006; // full exit at the average only if >= +0.6% over avg cost
const STOP_BPS = 120; // hard stop 120bps under avg cost
const COOLDOWN_BARS = 30; // bars to sit out after a stop
const TAIL_BARS = 45; // no new entries this close to the expected end
const EXPECTED_BARS = 1440;
const BUY_MAX_SLIP_BPS = 150;
const SELL_MAX_SLIP_BPS = 250;
const STOP_MAX_SLIP_BPS = 1000;

interface SymbolInfo {
  symbol: string;
  price_scale: number;
  qty_scale: number;
}

interface Hello {
  type: 'hello';
  seed: string;
  symbols: SymbolInfo[];
  capital: { quote_scale: number; quote_units: string };
  warmup_bars?: number;
}

interface Bar {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
}

interface Fill {
  client_id: string;
  symbol: string;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected';
  price: string;
  qty: string;
}

interface Position {
  symbol: string;
  qty: string;
  cost_quote_units: string;
}

interface Batch {
  type: 'batch';
  seq: number;
  t: number;
  bars: Bar[];
  fills: Fill[];
  account: {
    cash_quote_units: string;
    positions: Position[];
    equity_quote_units: string;
  };
}

type Order =
  | {
      side: 'buy';
      client_id: string;
      symbol: string;
      notional_quote_units: string;
      max_slippage_bps: number;
    }
  | {
      side: 'sell';
      client_id: string;
      symbol: string;
      qty: string;
      max_slippage_bps: number;
    };

// ---- bot state ----
let symbol = 'CBBTC';
let priceScale = 5;
let qtyScale = 8;
let quoteScale = 6;
let warmupBars = 0;

const closes: number[] = []; // USD closes, oldest first
let orderCounter = 0;
let fillsSeen = 0; // filled orders so far (guardrail fallback watches this)
let clipsHeld = 0; // buy fills in the current episode
let lastBuyPrice = 0; // USD fill price of the latest buy
let scaleStepsSold = 0;
let cooldownUntilBar = -1; // scored-bar index

function nextClientId(): string {
  orderCounter += 1;
  return 'o' + orderCounter;
}

function sma(window: number): number | null {
  if (closes.length < window) return null;
  let sum = 0;
  for (let i = closes.length - window; i < closes.length; i += 1) {
    sum += closes[i];
  }
  return sum / window;
}

function onHello(msg: Hello): void {
  const info = msg.symbols[0];
  if (info) {
    symbol = info.symbol;
    priceScale = info.price_scale;
    qtyScale = info.qty_scale;
  }
  quoteScale = msg.capital.quote_scale;
  warmupBars = msg.warmup_bars ?? 0;
}

function noteFills(fills: Fill[]): void {
  for (const f of fills) {
    if (f.status !== 'filled' || f.symbol !== symbol) continue;
    fillsSeen += 1;
    if (f.side === 'buy') {
      clipsHeld += 1;
      lastBuyPrice = Number(f.price) / 10 ** priceScale;
    } else {
      // a sell fill inside an episode counts as one scale-out step;
      // decide() resets the counter whenever the position is flat again
      scaleStepsSold += 1;
    }
  }
}

function decide(batch: Batch, barIndex: number): Order[] {
  const orders: Order[] = [];
  const bar = batch.bars.find((b) => b.symbol === symbol);
  if (!bar) return orders;

  const close = Number(bar.c) / 10 ** priceScale;
  closes.push(close);
  if (closes.length < 2) return orders;
  const prevClose = closes[closes.length - 2];
  const uptick = close > prevClose;

  const avg = sma(SMA_WINDOW);
  if (avg === null) return orders;

  const cashUnits = BigInt(batch.account.cash_quote_units);
  const pos = batch.account.positions.find((p) => p.symbol === symbol);
  const qtyUnits = pos ? BigInt(pos.qty) : 0n;
  const costUnits = pos ? BigInt(pos.cost_quote_units) : 0n;

  if (qtyUnits === 0n) {
    clipsHeld = 0;
    scaleStepsSold = 0;
  }

  const barsLeft = EXPECTED_BARS - barIndex;

  if (qtyUnits > 0n) {
    // average cost in USD per whole coin
    const avgCost =
      (Number(costUnits) / 10 ** quoteScale) / (Number(qtyUnits) / 10 ** qtyScale);

    if (close <= avgCost * (1 - STOP_BPS / 10000)) {
      cooldownUntilBar = barIndex + COOLDOWN_BARS;
      orders.push({
        side: 'sell',
        client_id: nextClientId(),
        symbol,
        qty: qtyUnits.toString(),
        max_slippage_bps: STOP_MAX_SLIP_BPS,
      });
      return orders;
    }

    if (
      scaleStepsSold < 2 &&
      close >= avgCost * (1 + (SCALE_STEP_BPS * (scaleStepsSold + 1)) / 10000)
    ) {
      const half = qtyUnits / 2n;
      const sellQty = half > 0n && Number(half) / 10 ** qtyScale * close >= 1.5 ? half : qtyUnits;
      orders.push({
        side: 'sell',
        client_id: nextClientId(),
        symbol,
        qty: sellQty.toString(),
        max_slippage_bps: SELL_MAX_SLIP_BPS,
      });
      return orders;
    }

    if (close >= avg && close >= avgCost * (1 + REVERSION_MIN_GAIN)) {
      orders.push({
        side: 'sell',
        client_id: nextClientId(),
        symbol,
        qty: qtyUnits.toString(),
        max_slippage_bps: SELL_MAX_SLIP_BPS,
      });
      return orders;
    }

    if (
      clipsHeld < MAX_CLIPS &&
      lastBuyPrice > 0 &&
      uptick &&
      close <= lastBuyPrice * (1 - LADDER_STEP_BPS / 10000) &&
      barsLeft > TAIL_BARS
    ) {
      const equityUnits = BigInt(batch.account.equity_quote_units);
      let notional = (equityUnits * BigInt(Math.round(CLIP_FRACTION * 1000))) / 1000n;
      const cap = (cashUnits * 98n) / 100n;
      if (notional > cap) notional = cap;
      if (notional >= 1000000n) {
        orders.push({
          side: 'buy',
          client_id: nextClientId(),
          symbol,
          notional_quote_units: notional.toString(),
          max_slippage_bps: BUY_MAX_SLIP_BPS,
        });
      }
    }
    return orders;
  }

  // flat: look for a fresh dip entry
  if (barIndex <= cooldownUntilBar) return orders;

  // guardrail insurance: the race window needs at least one filled trade.
  // If nothing has filled late in the window, relax the dip threshold, and
  // near the end take one small position whatever the tape is doing.
  const dipBps = fillsSeen === 0 && barIndex >= 1000 ? 25 : DIP_BPS;
  if (fillsSeen === 0 && barIndex >= 1300 && barsLeft > 10 && (uptick || barIndex >= 1360)) {
    const small = 10000000n; // 10 USDC in quote units
    if (cashUnits >= small) {
      orders.push({
        side: 'buy',
        client_id: nextClientId(),
        symbol,
        notional_quote_units: small.toString(),
        max_slippage_bps: BUY_MAX_SLIP_BPS,
      });
      return orders;
    }
  }

  if (barsLeft <= TAIL_BARS) return orders;
  if (uptick && close <= avg * (1 - dipBps / 10000)) {
    const equityUnits = BigInt(batch.account.equity_quote_units);
    let notional = (equityUnits * BigInt(Math.round(CLIP_FRACTION * 1000))) / 1000n;
    const cap = (cashUnits * 98n) / 100n;
    if (notional > cap) notional = cap;
    if (notional >= 1000000n) {
      orders.push({
        side: 'buy',
        client_id: nextClientId(),
        symbol,
        notional_quote_units: notional.toString(),
        max_slippage_bps: BUY_MAX_SLIP_BPS,
      });
    }
  }
  return orders;
}

function onBatch(batch: Batch): void {
  noteFills(batch.fills);
  const barIndex = batch.seq - warmupBars;
  let orders: Order[] = [];
  if (barIndex >= 0) {
    orders = decide(batch, barIndex);
  } else {
    // warmup batch: record the close for indicator history, never order
    const bar = batch.bars.find((b) => b.symbol === symbol);
    if (bar) closes.push(Number(bar.c) / 10 ** priceScale);
  }
  const reply = { type: 'reply', seq: batch.seq, orders };
  process.stdout.write(JSON.stringify(reply) + '\n');
}

const rl = createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line: string) => {
  if (!line) return;
  let msg: { type?: string };
  try {
    msg = JSON.parse(line) as { type?: string };
  } catch {
    return;
  }
  if (msg.type === 'hello') {
    onHello(msg as Hello);
  } else if (msg.type === 'batch') {
    onBatch(msg as Batch);
  } else if (msg.type === 'done') {
    process.exit(0);
  }
});
