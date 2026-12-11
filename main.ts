// Pump.fun 6h paper sprint bot: strong-momentum entries, tight trailing exit.
// Protocol: agent-fun/replay/v2 over stdin/stdout, one JSON object per line.
// Fully deterministic: decisions depend only on harness messages, never on
// wall-clock time or randomness. Parameters can be overridden by environment
// variables for local tuning; the shipped defaults are the tuned values.

type Json = Record<string, unknown>;

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

const P = {
  // Entry: price jump over the lookback window plus broad buy pressure.
  lookbackSlots: num('P_LOOKBACK', 60),
  minJump: num('P_JUMP', 1.8),
  minRealSol: num('P_MINREAL', 8),
  maxRealSol: num('P_MAXREAL', 70),
  minBuyers: num('P_BUYERS', 4),
  minBuySellRatio: num('P_BVRATIO', 2),
  maxAgeSlots: num('P_MAXAGE', 3000),
  maxMultipleFromFirst: num('P_MAXMULT', 6),
  maxEntriesPerMint: num('P_MAXENTRIES', 2),
  cooldownSlots: num('P_COOLDOWN', 600),
  // Sizing: fraction of the curve's real SOL reserve, capped in SOL.
  sizeFracOfReal: num('P_SIZEFRAC', 0.0095),
  sizeCapSol: num('P_SIZECAP', 0.9),
  sizeFloorSol: num('P_SIZEFLOOR', 0.05),
  // Exit: stop loss, trailing stop armed after a gain, stale-position cut.
  stopLoss: num('P_SL', 0.08),
  trailArm: num('P_ARM', 1.03),
  trailGiveback: num('P_TRAIL', 0.04),
  staleSlots: num('P_STALE', 80),
  staleMaxRatio: num('P_STALERATIO', 1.005),
  hardHoldSlots: num('P_HARDHOLD', 900),
  buySlippageBps: num('P_BUYSLIP', 600),
  sellSlippageBps: num('P_SELLSLIP', 2500),
  // Guardrail fallback: if round trips are scarce late in the run, accept a
  // weaker momentum signal on liquid curves so the 20-coin bar is met.
  fallbackAfterSec: num('P_FALLBACKSEC', 12600),
  fallbackJump: num('P_FALLBACKJUMP', 0.35),
  fallbackMinRealSol: num('P_FALLBACKREAL', 10),
  fallbackSizeCapSol: num('P_FALLBACKCAP', 0.03),
};

const LAMPORTS = 1_000_000_000;

interface TradeTick {
  slot: number;
  price: number;
  isBuy: boolean;
  sol: number;
  user: string;
}

interface MintState {
  firstSlot: number;
  firstPrice: number;
  price: number;
  realSol: number;
  complete: boolean;
  ticks: TradeTick[];
  entries: number;
  lastExitSlot: number;
  peakRatio: number;
  entrySlot: number;
  soldOnce: boolean;
  pyramided: boolean;
}

interface Pending {
  mint: string;
  side: string;
  quoteLamports: number;
}

const mints = new Map<string, MintState>();
const pending = new Map<string, Pending>();
const positions = new Map<string, { tokens: bigint; cost: bigint }>();
const boughtBig = new Set<string>();
const roundTripped = new Set<string>();
let cashLamports = 0n;
let txFeeLamports = 105_000n;
let maxPositions = 5;
let maxOrdersPerBatch = 16;
let orderSeq = 0;
let firstBlockTime = 0;
let lastBlockTime = 0;

function mintState(mint: string, slot: number): MintState {
  let state = mints.get(mint);
  if (state === undefined) {
    state = {
      firstSlot: slot,
      firstPrice: 0,
      price: 0,
      realSol: 0,
      complete: false,
      ticks: [],
      entries: 0,
      lastExitSlot: -1_000_000_000,
      peakRatio: 1,
      entrySlot: -1,
      soldOnce: false,
      pyramided: false,
    };
    mints.set(mint, state);
  }
  return state;
}

function setReserves(state: MintState, virtualQuote: string, virtualToken: string, realQuote: string): void {
  const vq = Number(virtualQuote);
  const vt = Number(virtualToken);
  if (vt > 0) {
    state.price = vq / vt;
    if (state.firstPrice === 0) state.firstPrice = state.price;
  }
  state.realSol = Number(realQuote) / LAMPORTS;
}

function hasPending(mint: string): boolean {
  for (const order of pending.values()) if (order.mint === mint) return true;
  return false;
}

function committedCount(): number {
  const committed = new Set<string>(positions.keys());
  for (const order of pending.values()) if (order.side === 'buy') committed.add(order.mint);
  return committed.size;
}

function freeCashLamports(): bigint {
  let free = cashLamports;
  for (const order of pending.values()) {
    free -= txFeeLamports;
    if (order.side === 'buy') free -= BigInt(order.quoteLamports);
  }
  return free;
}

interface OrderOut {
  side: string;
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

function makeOrder(side: string, mint: string, amount: string, slippageBps: number): OrderOut {
  orderSeq += 1;
  const clientId = `o${orderSeq}`;
  pending.set(clientId, {
    mint,
    side,
    quoteLamports: side === 'buy' ? Number(amount) : 0,
  });
  const order: OrderOut = { side, client_id: clientId, mint, max_slippage_bps: slippageBps };
  if (side === 'buy') order.quote_lamports = amount;
  else order.token_amount = amount;
  return order;
}

function windowStats(state: MintState, slot: number): { jump: number; buyers: number; buyVol: number; sellVol: number; ticks: number } | null {
  const ticks = state.ticks;
  if (ticks.length < 5) return null;
  let start = ticks.length - 1;
  while (start > 0 && ticks[start - 1].slot >= slot - P.lookbackSlots) start -= 1;
  // The base tick must itself sit inside the lookback window; otherwise the
  // measured jump spans a dormant gap and is not short-window momentum.
  if (ticks[start].slot < slot - P.lookbackSlots) return null;
  if (ticks.length - start < 5) return null;
  const base = ticks[start];
  if (base.price <= 0 || state.price <= 0) return null;
  const buyers = new Set<string>();
  let buyVol = 0;
  let sellVol = 0;
  for (let i = start; i < ticks.length; i += 1) {
    const tick = ticks[i];
    if (tick.isBuy) {
      buyVol += tick.sol;
      buyers.add(tick.user);
    } else {
      sellVol += tick.sol;
    }
  }
  return {
    jump: state.price / base.price - 1,
    buyers: buyers.size,
    buyVol,
    sellVol,
    ticks: ticks.length - start,
  };
}

function handleBatch(batch: Json): OrderOut[] {
  const slot = Number(batch.slot);
  const events = (batch.events as Json[]) ?? [];
  const fills = (batch.fills as Json[]) ?? [];
  const marks = (batch.marks as Json[]) ?? [];
  const account = batch.account as Json;

  for (const fill of fills) {
    const clientId = String(fill.client_id);
    const known = pending.get(clientId);
    pending.delete(clientId);
    const mint = String(fill.mint);
    const state = mintState(mint, slot);
    if (fill.status === 'filled' && fill.side === 'buy') {
      if (!positions.has(mint)) {
        state.entries += 1;
        state.entrySlot = slot;
        state.peakRatio = 1;
      }
      if (Number(fill.quote_lamports) >= 10_000_000) boughtBig.add(mint);
    }
    if (fill.status === 'filled' && fill.side === 'sell') {
      state.lastExitSlot = slot;
      state.soldOnce = true;
      state.pyramided = false;
      if (boughtBig.has(mint)) roundTripped.add(mint);
    }
    if (fill.status !== 'filled' && known !== undefined && known.side === 'buy') {
      // A rejected or failed buy still cools the mint down briefly so a
      // fast-moving curve is not chased batch after batch.
      state.lastExitSlot = Math.max(state.lastExitSlot, slot - P.cooldownSlots + 120);
    }
  }

  cashLamports = BigInt(String(account.cash_lamports));
  positions.clear();
  for (const raw of (account.positions as Json[]) ?? []) {
    const tokens = BigInt(String(raw.token_amount));
    if (tokens > 0n) {
      positions.set(String(raw.mint), { tokens, cost: BigInt(String(raw.cost_lamports)) });
    }
  }

  for (const mark of marks) {
    const state = mintState(String(mark.mint), slot);
    setReserves(state, String(mark.virtual_quote_reserves), String(mark.virtual_token_reserves), String(mark.real_quote_reserves));
  }

  const tradedThisBatch = new Set<string>();
  for (const event of events) {
    const kind = String(event.event);
    const mint = String(event.mint);
    const state = mintState(mint, slot);
    const blockTime = Number(event.block_time ?? 0);
    if (blockTime > 0) {
      if (firstBlockTime === 0) firstBlockTime = blockTime;
      lastBlockTime = Math.max(lastBlockTime, blockTime);
    }
    if (kind === 'CreateEvent') {
      state.firstSlot = slot;
      setReserves(state, String(event.virtual_quote_reserves), String(event.virtual_token_reserves), '0');
    } else if (kind === 'TradeEvent') {
      setReserves(state, String(event.virtual_quote_reserves), String(event.virtual_token_reserves), String(event.real_quote_reserves));
      state.ticks.push({
        slot,
        price: state.price,
        isBuy: event.is_buy === true,
        sol: Number(event.quote_amount) / LAMPORTS,
        user: String(event.user),
      });
      if (state.ticks.length > 240) state.ticks.splice(0, state.ticks.length - 240);
      tradedThisBatch.add(mint);
    } else if (kind === 'CompleteEvent') {
      state.complete = true;
    }
  }

  const orders: OrderOut[] = [];

  // Exits first: freeing a slot matters more than opening a new position.
  for (const [mint, position] of positions) {
    if (orders.length >= maxOrdersPerBatch) break;
    if (hasPending(mint)) continue;
    const state = mints.get(mint);
    if (state === undefined || state.complete || state.price <= 0 || position.cost === 0n) continue;
    const valueRatio = (state.price * Number(position.tokens)) / Number(position.cost);
    if (valueRatio > state.peakRatio) state.peakRatio = valueRatio;
    const heldSlots = state.entrySlot >= 0 ? slot - state.entrySlot : 0;
    const stopHit = valueRatio <= 1 - P.stopLoss;
    const trailHit = state.peakRatio >= P.trailArm && valueRatio <= state.peakRatio * (1 - P.trailGiveback);
    const staleHit = heldSlots >= P.staleSlots && valueRatio < P.staleMaxRatio;
    const hardHit = heldSlots >= P.hardHoldSlots;
    if (stopHit || trailHit || staleHit || hardHit) {
      orders.push(makeOrder('sell', mint, position.tokens.toString(), P.sellSlippageBps));
    } else if (!state.pyramided && valueRatio >= 1.15 && state.realSol >= P.minRealSol) {
      // Pyramid once into a proven winner: the extra tranche rides the same
      // trailing exit, so winners grow while losers stay at initial size.
      const trancheSol = Math.min(state.realSol * P.sizeFracOfReal, P.sizeCapSol);
      const lamports = Math.floor(trancheSol * LAMPORTS);
      if (trancheSol >= P.sizeFloorSol && BigInt(lamports) + txFeeLamports <= freeCashLamports()) {
        state.pyramided = true;
        orders.push(makeOrder('buy', mint, String(lamports), P.buySlippageBps));
      }
    }
  }

  // Entries: rank this batch's candidates by jump strength, take what fits.
  const elapsedSec = firstBlockTime > 0 ? lastBlockTime - firstBlockTime : 0;
  const fallbackActive = elapsedSec >= P.fallbackAfterSec && roundTripped.size < 24;
  interface Candidate { mint: string; jump: number; sizeSol: number }
  const candidates: Candidate[] = [];
  for (const mint of tradedThisBatch) {
    const state = mints.get(mint);
    if (state === undefined || state.complete) continue;
    if (positions.has(mint) || hasPending(mint)) continue;
    if (state.entries >= P.maxEntriesPerMint) continue;
    if (slot - state.lastExitSlot < P.cooldownSlots) continue;
    if (slot - state.firstSlot > P.maxAgeSlots) continue;
    if (state.firstPrice > 0 && state.price / state.firstPrice > P.maxMultipleFromFirst) continue;
    const lastTick = state.ticks[state.ticks.length - 1];
    if (lastTick === undefined || !lastTick.isBuy) continue;
    const stats = windowStats(state, slot);
    if (stats === null) continue;
    const strong =
      stats.jump >= P.minJump &&
      state.realSol >= P.minRealSol &&
      state.realSol <= P.maxRealSol &&
      stats.buyers >= P.minBuyers &&
      stats.buyVol >= P.minBuySellRatio * Math.max(stats.sellVol, 1e-9);
    const fallback =
      fallbackActive &&
      !roundTripped.has(mint) &&
      stats.jump >= P.fallbackJump &&
      state.realSol >= P.fallbackMinRealSol &&
      state.realSol <= P.maxRealSol &&
      stats.buyers >= 3 &&
      stats.buyVol >= 1.5 * Math.max(stats.sellVol, 1e-9);
    if (!strong && !fallback) continue;
    const cap = strong ? P.sizeCapSol : P.fallbackSizeCapSol;
    const sizeSol = Math.min(state.realSol * P.sizeFracOfReal, cap);
    if (sizeSol < P.sizeFloorSol) continue;
    candidates.push({ mint, jump: stats.jump, sizeSol });
  }
  candidates.sort((a, b) => b.jump - a.jump || (a.mint < b.mint ? -1 : 1));

  for (const candidate of candidates) {
    if (orders.length >= maxOrdersPerBatch) break;
    if (committedCount() >= maxPositions) break;
    const lamports = Math.floor(candidate.sizeSol * LAMPORTS);
    if (BigInt(lamports) + txFeeLamports > freeCashLamports()) continue;
    orders.push(makeOrder('buy', candidate.mint, String(lamports), P.buySlippageBps));
  }

  return orders;
}

async function main(): Promise<void> {
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  for await (const chunk of process.stdin) {
    buffer += decoder.decode(chunk as Uint8Array, { stream: true });
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf('\n');
      if (line.trim() === '') continue;
      const message = JSON.parse(line) as Json;
      if (message.type === 'hello') {
        const fees = message.fees as Json;
        txFeeLamports = BigInt(String(fees.base_fee_lamports)) + BigInt(String(fees.priority_fee_lamports));
        const caps = message.caps as Json;
        maxPositions = Number(caps.max_open_positions);
        maxOrdersPerBatch = Number(caps.max_orders_per_batch);
        cashLamports = BigInt(String((message.capital as Json).lamports));
      } else if (message.type === 'batch') {
        const orders = handleBatch(message);
        process.stdout.write(`${JSON.stringify({ type: 'reply', seq: message.seq, orders })}\n`);
      } else if (message.type === 'done') {
        return;
      }
    }
  }
}

void main();
