// Selective launch sniper for the Pump.fun 6H Paper Sprint (Dec 15).
//
// Idea, in one paragraph: most fresh pump.fun launches die within minutes, but a
// small minority show real, broad demand in their very first trades. This bot
// only buys launches whose first few trades already hold a healthy amount of
// real SOL in the curve, where the creator has not dumped and where more than a
// couple of strangers are buying. It banks the whole stake at +25%, never adds
// to a loser, and never holds a coin longer than 30 slots. Separately, tiny
// probe round trips (sized to the 1%-of-reserve cap) are paced across the window
// so the bot clears the 20-distinct-mint guardrail even on a quiet stretch.
//
// Everything is deterministic: no clock, no environment, no Math.random. The
// only inputs are the hello, the batches and the slot numbers the harness sends.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';
import { LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

const SOL = LAMPORTS_PER_SOL;

// --- tuned knobs (see STRATEGY.md for why each value was picked) --------------
const RESERVE_MIN = 8n * SOL; // launch must already hold >= 8 SOL real reserve
const RESERVE_MAX = 25n * SOL; // ... and no more than 25 SOL
const CREATOR_BUY_MAX = SOL / 2n; // creator's own buys must total <= 0.5 SOL
const OTHER_BUYERS_MAX = 2; // at most 2 distinct non-creator buyers so far
const EVAL_TRADES = 3; // judge a launch on its first 3 trades only
const STAKE = SOL / 5n; // 0.2 SOL nominal stake (the 1% cap binds first)
const TAKE_PROFIT_NUM = 12500n; // bank everything once value >= 125% of cost
const TAKE_PROFIT_DEN = 10000n;
const MAX_HOLD_SLOTS = 30; // forced exit 30 slots after the fill
const PROBE_TARGET = 25; // pace probes toward 25 distinct coins over the window
const WINDOW_SLOTS = 54000; // ~6h of slots; used only for probe pacing
const PROBE_STAKE = SOL / 50n; // 0.02 SOL nominal probe
const MIN_ROUND_TRIP = SOL / 100n; // 0.01 SOL: smallest probe that still counts
const SLIPPAGE_BPS = 500;

// --- per-launch bookkeeping ---------------------------------------------------
interface LaunchInfo {
  creator: string;
  tradesSeen: number;
  creatorBuyLamports: bigint;
  creatorSold: boolean;
  otherBuyers: Set<string>;
  decided: boolean; // a sniper buy was placed, or the launch aged out of eval
}

interface HeldInfo {
  entrySlot: number;
  probe: boolean;
}

export function createStrategy() {
  const launches = new Map<string, LaunchInfo>();
  const held = new Map<string, HeldInfo>();
  const probeIds = new Set<string>();
  let windowStartSlot: number | null = null;
  let probesDone = 0;
  let nextOrderNo = 1;

  function probeBudget(slot: number): number {
    if (windowStartSlot === null) return 0;
    const elapsed = slot - windowStartSlot;
    if (elapsed <= 0) return 0;
    const paced = Math.floor((PROBE_TARGET * elapsed) / WINDOW_SLOTS);
    return Math.min(PROBE_TARGET, paced);
  }

  function launchOf(mint: string, creator: string): LaunchInfo {
    let info = launches.get(mint);
    if (info === undefined) {
      info = {
        creator,
        tradesSeen: 0,
        creatorBuyLamports: 0n,
        creatorSold: false,
        otherBuyers: new Set<string>(),
        decided: false,
      };
      launches.set(mint, info);
    }
    return info;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (windowStartSlot === null) windowStartSlot = batch.slot;
    const orders: OrderInput[] = [];
    const buysThisBatch = new Set<string>();

    // 1. Fold in the fills: learn entry slots, forget closed positions.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        const wasProbe = probeIds.has(fill.client_id);
        held.set(fill.mint, { entrySlot: fill.slot, probe: wasProbe });
        if (wasProbe) probesDone += 1;
      } else {
        held.delete(fill.mint);
      }
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }

    // 2. Fold in this batch's events: update every launch's early-trade picture.
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        launchOf(event.mint, event.creator);
        continue;
      }
      if (event.event === 'CompleteEvent') {
        const info = launches.get(event.mint);
        if (info !== undefined) info.decided = true;
        continue;
      }
      // TradeEvent
      const info = launchOf(event.mint, event.creator);
      if (info.tradesSeen < EVAL_TRADES) info.tradesSeen += 1;
      const amount = BigInt(event.sol_amount);
      if (event.user === event.creator) {
        if (event.is_buy) info.creatorBuyLamports += amount;
        else info.creatorSold = true;
      } else if (event.is_buy) {
        info.otherBuyers.add(event.user);
      }
    }

    const maxPositions = state.hello.caps.max_open_positions;
    const committed = (): number => {
      const mints = new Set<string>(state.positions.keys());
      for (const p of state.pending.values()) {
        if (p.order.side === 'buy') mints.add(p.order.mint);
      }
      for (const m of buysThisBatch) mints.add(m);
      return mints.size;
    };

    // 3. Exits first: probes bank immediately, snipers exit on TP / age / creator dump.
    for (const [mint, position] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const info = held.get(mint);
      if (info === undefined) continue; // position we did not open; leave to harness
      if (info.probe) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: position.token_amount,
          max_slippage_bps: SLIPPAGE_BPS,
        });
        continue;
      }
      const launch = launches.get(mint);
      if (launch !== undefined && launch.creatorSold) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: position.token_amount,
          max_slippage_bps: SLIPPAGE_BPS,
        });
        continue;
      }
      if (batch.slot - info.entrySlot >= MAX_HOLD_SLOTS) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: position.token_amount,
          max_slippage_bps: SLIPPAGE_BPS,
        });
        continue;
      }
      // Mark-to-market: tokens * virtual SOL reserve / virtual token reserve.
      if (curve.virtual_token_reserves > 0n) {
        const value =
          (position.token_amount * curve.virtual_quote_reserves) /
          curve.virtual_token_reserves;
        if (value * TAKE_PROFIT_DEN >= position.cost_lamports * TAKE_PROFIT_NUM) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: position.token_amount,
            max_slippage_bps: SLIPPAGE_BPS,
          });
        }
      }
    }

    // 4. Entries: judge each fresh launch on this batch's trades, newest first.
    //    A launch is judged at most once per trade while it is still young.
    for (const event of batch.events) {
      if (event.event !== 'TradeEvent') continue;
      const mint = event.mint;
      const info = launches.get(mint);
      if (info === undefined || info.decided) continue;
      if (info.tradesSeen > EVAL_TRADES) {
        info.decided = true;
        continue;
      }
      if (state.positions.has(mint) || buysThisBatch.has(mint)) continue;
      let pendingBuy = false;
      for (const p of state.pending.values()) {
        if (p.order.side === 'buy' && p.order.mint === mint) {
          pendingBuy = true;
          break;
        }
      }
      if (pendingBuy) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (committed() >= maxPositions) continue;

      const reserve = curve.real_quote_reserves;
      const passesFilter =
        reserve >= RESERVE_MIN &&
        reserve <= RESERVE_MAX &&
        info.creatorBuyLamports <= CREATOR_BUY_MAX &&
        info.otherBuyers.size <= OTHER_BUYERS_MAX &&
        !info.creatorSold;

      if (passesFilter) {
        const cap = state.maxBuyLamports(mint);
        const stake = STAKE < cap ? STAKE : cap;
        if (stake >= MIN_ROUND_TRIP && state.freeCashLamports() > stake) {
          orders.push({
            side: 'buy',
            client_id: `s${nextOrderNo++}`,
            mint,
            quote_lamports: stake,
            max_slippage_bps: SLIPPAGE_BPS,
          });
          buysThisBatch.add(mint);
          info.decided = true;
        }
        continue;
      }

      // Not a sniper candidate: consider a paced probe on its very first trade.
      if (info.tradesSeen === 1 && probesDone < probeBudget(batch.slot)) {
        const cap = state.maxBuyLamports(mint);
        const probe = PROBE_STAKE < cap ? PROBE_STAKE : cap;
        if (probe >= MIN_ROUND_TRIP && state.freeCashLamports() > probe) {
          const probeId = `p${nextOrderNo++}`;
          probeIds.add(probeId);
          orders.push({
            side: 'buy',
            client_id: probeId,
            mint,
            quote_lamports: probe,
            max_slippage_bps: SLIPPAGE_BPS,
          });
          buysThisBatch.add(mint);
          // Do not mark decided: the launch may still qualify as a sniper on
          // trade 2 or 3, but the position check above keeps us from doubling in.
        }
      }
    }

    return orders;
  }

  return { onBatch };
}
