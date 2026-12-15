// Crowd-gated ladder strategy for the pump.fun 6H paper-trading replay.
//
// Only the top 10 net-PnL places are paid and a loss costs nothing beyond
// rank, so the bot maximises upside: concentrate in at most five coins, add
// repeatedly (the per-batch cap is 1% of real reserve) into coins whose crowd
// flow keeps confirming, bank partial profits into strength, let a runner
// ride behind a trailing stop, and recycle freed cash into the next coin.
// Three entry books share one sizing/exit engine:
//   momentum   - rising price, net buy flow, many distinct buyers
//   absorption - established coin deep below its peak, selling drying up
//   graduation - reserve near completion with flow still pushing
// A small filler book guarantees the 20-distinct-mints round-trip guardrail
// even if the main book concentrates in a handful of long-held winners.
// Deterministic: no clock, no environment, no Math.random.

import type { Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1e9;

export interface Params {
  minReserve: number; maxReserve: number;
  flowWindow: number; slowWindow: number;
  minBuyers: number; minFlowRatio: number; minNetFlowFrac: number;
  minPriceChg: number; maxPriceChg: number; maxDrawdownFromPeak: number;
  absorbPeakReserve: number; absorbMinDip: number; absorbMaxDip: number;
  absorbMinReserve: number; absorbMinBuyers: number;
  gradReserve: number;
  firstBuyEquityFrac: number; positionCapFrac: number; cashBufferFrac: number;
  addEverySlots: number; addMinRatio: number;
  bankStages: number[]; bankFrac: number;
  trailArm: number; trailGiveback: number; hardStop: number;
  flowCollapseFrac: number; stagnantSlots: number; stagnantMaxRatio: number;
  cooldownSlots: number;
  fillerTargetDistinct: number; fillerSizeSol: number; fillerStartSlot: number;
  slippageBps: number;
  addPriceStep: number; maxAdds: number; probeSol: number; addSol: number; capReserveFrac: number; avgDown: boolean; addEquityFrac: number;
}

export const DEFAULT_PARAMS: Params = {
  minReserve: 20.0, maxReserve: 45.0,
  flowWindow: 60, slowWindow: 1800,
  minBuyers: 120, minFlowRatio: 2.0, minNetFlowFrac: 0.05,
  minPriceChg: 0.0, maxPriceChg: 4.0, maxDrawdownFromPeak: 0.30,
  absorbPeakReserve: 35.0, absorbMinDip: 0.25, absorbMaxDip: 0.75,
  absorbMinReserve: 10.0, absorbMinBuyers: 90,
  gradReserve: 9999.0,
  firstBuyEquityFrac: 0.18, positionCapFrac: 0.25, cashBufferFrac: 0.02,
  addEverySlots: 30, addMinRatio: 1.25,
  bankStages: [1.35, 1.9, 2.8], bankFrac: 0.30,
  trailArm: 1.3, trailGiveback: 0.42, hardStop: 0.85,
  flowCollapseFrac: 0.35, stagnantSlots: 12000, stagnantMaxRatio: 1.03,
  cooldownSlots: 1800,
  fillerTargetDistinct: 24, fillerSizeSol: 0.035, fillerStartSlot: 2500,
  slippageBps: 4500,
  addPriceStep: 0.10, maxAdds: 12, probeSol: 1.8, addSol: 0.45, capReserveFrac: 0.10, avgDown: false, addEquityFrac: 0.045,
};

interface TradeMark { slot: number; buy: number; sell: number; price: number }
interface MintState {
  firstSlot: number; peakPrice: number; peakReserve: number;
  lastPrice: number; lastReserve: number;
  marks: TradeMark[]; buyers: Map<string, number>; trades: number;
  entrySlot: number; peakRatio: number; banksDone: number;
  cooldownUntil: number; filler: boolean; lastAddSlot: number; lastAddPrice: number; adds: number; offQuote: number; offTokens: number;
}

export function createStrategy(overrides: Partial<Params> = {}): Bot {
  const P: Params = { ...DEFAULT_PARAMS, ...overrides };
  const mints = new Map<string, MintState>();
  const boughtMints = new Set<string>();
  const roundTripped = new Set<string>();
  const fillerTried = new Set<string>();
  let startSlot = -1;
  let peakEquity = 0;

  function mintState(mint: string, slot: number): MintState {
    let s = mints.get(mint);
    if (!s) {
      s = {
        firstSlot: slot, peakPrice: 0, peakReserve: 0, lastPrice: 0, lastReserve: 0,
        marks: [], buyers: new Map(), trades: 0, entrySlot: -1, peakRatio: 0,
        banksDone: 0, cooldownUntil: -1, filler: false, lastAddSlot: -1, lastAddPrice: 0, adds: 0, offQuote: 0, offTokens: 0,
      };
      mints.set(mint, s);
    }
    return s;
  }

  function flowOf(s: MintState, slot: number, window: number) {
    let buy = 0, sell = 0, firstPrice = 0;
    const from = slot - window;
    for (const m of s.marks) {
      if (m.slot < from) continue;
      if (firstPrice === 0) firstPrice = m.price;
      buy += m.buy; sell += m.sell;
    }
    let buyers = 0;
    for (const last of s.buyers.values()) if (last >= slot - window) buyers++;
    return {
      buy, sell, net: buy - sell, buyers,
      priceChg: firstPrice > 0 && s.lastPrice > 0 ? s.lastPrice / firstPrice - 1 : 0,
    };
  }

  // Which book (if any) qualifies this coin for a fresh entry; 0 = no entry.
  function entryScore(s: MintState, slot: number): number {
    const r = s.lastReserve;
    if (s.lastPrice <= 0 || slot < s.cooldownUntil) return 0;
    const fast = flowOf(s, slot, P.flowWindow);
    const dip = s.peakPrice > 0 ? 1 - s.lastPrice / s.peakPrice : 0;
    if (r >= P.gradReserve && r <= 82 && fast.net > 0 && fast.buyers >= 60) {
      return 3 + Math.min(2, (fast.net / Math.max(1, r)) * 10);
    }
    if (s.peakReserve >= P.absorbPeakReserve && r >= P.absorbMinReserve && r <= 82 &&
        dip >= P.absorbMinDip && dip <= P.absorbMaxDip &&
        fast.buyers >= P.absorbMinBuyers && fast.net > 0 && fast.priceChg > -0.02) {
      return 2 + dip + Math.min(1, (fast.net / Math.max(1, r)) * 8);
    }
    if (r < P.minReserve || r > P.maxReserve) return 0;
    const ratio = fast.buy / Math.max(0.02, fast.sell);
    if (fast.buyers >= P.minBuyers && ratio >= P.minFlowRatio &&
        fast.net >= P.minNetFlowFrac * r &&
        fast.priceChg >= P.minPriceChg && fast.priceChg <= P.maxPriceChg &&
        dip <= P.maxDrawdownFromPeak) {
      return 1 + Math.min(1.5, ratio / 4) + Math.min(1, (fast.net / Math.max(1, r)) * 6)
        + Math.min(0.5, Math.log10(Math.max(1, r)) / 2);
    }
    return 0;
  }

  function markValueSol(state: BotState, mint: string) {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (!pos || !curve || pos.token_amount === 0n) return { value: 0, cost: 0, ratio: 0 };
    const tokens = Number(pos.token_amount);
    const s = mints.get(mint);
    const vq = Number(curve.virtual_quote_reserves) + (s ? s.offQuote * SOL : 0);
    const vt = Math.max(1, Number(curve.virtual_token_reserves) - (s ? s.offTokens : 0));
    const value = (tokens * Math.max(0, vq)) / (vt + tokens) / SOL * 0.9875;
    const cost = Number(pos.cost_lamports) / SOL;
    return { value, cost, ratio: cost > 0 ? value / cost : 0 };
  }

  function pendingBuySol(state: BotState, mint: string): number {
    let sum = 0;
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy' && p.order.mint === mint) sum += Number(p.order.quote_lamports) / SOL;
    }
    return sum;
  }
  function hasPendingSell(state: BotState, mint: string): boolean {
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell' && p.order.mint === mint) return true;
    }
    return false;
  }

  return {
    onBatch(state, batch) {
      const slot = batch.slot;
      if (startSlot < 0) startSlot = slot;
      const orders: OrderInput[] = [];

      const traded = new Set<string>();
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const s = mintState(e.mint, slot);
          s.lastPrice = Number(e.virtual_quote_reserves) / Math.max(1, Number(e.virtual_token_reserves));
          s.peakPrice = Math.max(s.peakPrice, s.lastPrice);
        } else if (e.event === 'TradeEvent') {
          const s = mintState(e.mint, slot);
          const price = Number(e.virtual_quote_reserves) / Math.max(1, Number(e.virtual_token_reserves));
          const reserve = Number(e.real_quote_reserves) / SOL;
          const solAmt = Number(e.quote_amount) / SOL;
          s.lastPrice = price;
          s.lastReserve = reserve;
          s.peakPrice = Math.max(s.peakPrice, price);
          s.peakReserve = Math.max(s.peakReserve, reserve);
          s.trades++;
          s.marks.push({ slot, price, buy: e.is_buy ? solAmt : 0, sell: e.is_buy ? 0 : solAmt });
          if (e.is_buy) s.buyers.set(e.user, slot);
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const s = mints.get(mint)!;
        const from = slot - P.slowWindow;
        let cut = 0;
        while (cut < s.marks.length && s.marks[cut].slot < from) cut++;
        if (cut > 0) s.marks.splice(0, cut);
        if (s.buyers.size > 400) {
          for (const [u, last] of s.buyers) if (last < from) s.buyers.delete(u);
        }
      }
      for (const f of batch.fills) {
        if (f.status !== 'filled') continue;
        const fs = mintState(f.mint, slot);
        if (f.side === 'buy') {
          boughtMints.add(f.mint);
          fs.offQuote += Number(f.quote_lamports) / SOL / 1.0125;
          fs.offTokens += Number(f.token_amount);
        } else {
          if (boughtMints.has(f.mint)) roundTripped.add(f.mint);
          fs.offQuote -= Number(f.quote_lamports) / SOL / 0.9875;
          fs.offTokens -= Number(f.token_amount);
        }
      }

      let equity = Number(state.cash) / SOL;
      for (const mint of state.positions.keys()) equity += markValueSol(state, mint).value;
      peakEquity = Math.max(peakEquity, equity);
      const deepDrawdown = peakEquity > 12 && equity < 0.60 * peakEquity;
      const freeCash = Number(state.freeCashLamports()) / SOL;
      const spendable = Math.max(0, freeCash - P.cashBufferFrac * equity);

      // ---- exits and adds on held coins ----------------------------------
      for (const [mint, pos] of state.positions) {
        const s = mintState(mint, slot);
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        if (s.entrySlot < 0) { s.entrySlot = slot; s.peakRatio = 0; s.banksDone = 0; }
        const { cost, ratio } = markValueSol(state, mint);
        if (ratio > s.peakRatio) s.peakRatio = ratio;
        if (hasPendingSell(state, mint)) continue;

        const sellAll = () => {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: P.slippageBps });
          s.cooldownUntil = slot + P.cooldownSlots;
          s.entrySlot = -1; s.peakRatio = 0; s.banksDone = 0; s.filler = false;
        };

        if (s.filler) { sellAll(); continue; }
        if (deepDrawdown && ratio < 1.0) { sellAll(); continue; }
        if (ratio > 0 && ratio < P.hardStop) { sellAll(); continue; }
        if (s.peakRatio >= P.trailArm && ratio < s.peakRatio * (1 - P.trailGiveback)) { sellAll(); continue; }
        const fast = flowOf(s, slot, P.flowWindow);
        if (fast.net < -P.flowCollapseFrac * Math.max(1, s.lastReserve) && ratio < 1.3) { sellAll(); continue; }
        if (s.lastReserve < 1.0 && ratio < 0.95) { sellAll(); continue; }
        if (slot - s.entrySlot > P.stagnantSlots && ratio < P.stagnantMaxRatio) { sellAll(); continue; }

        let banked = false;
        while (s.banksDone < P.bankStages.length && ratio >= P.bankStages[s.banksDone]) {
          const amt = (pos.token_amount * BigInt(Math.round(P.bankFrac * 100))) / 100n;
          if (amt > 0n) {
            orders.push({ side: 'sell', mint, token_amount: amt, max_slippage_bps: P.slippageBps });
            banked = true;
          }
          s.banksDone++;
        }
        if (banked) continue;

        if (slot - s.lastAddSlot >= P.addEverySlots && !deepDrawdown && ratio >= P.addMinRatio && s.adds < P.maxAdds && (P.avgDown ? s.lastPrice <= s.lastAddPrice * (1 - P.addPriceStep) : s.lastPrice >= s.lastAddPrice * (1 + P.addPriceStep))) {
          const room = Math.min(P.positionCapFrac * equity, P.capReserveFrac * Math.max(1, s.lastReserve)) - cost - pendingBuySol(state, mint);
          const maxBuy = Number(state.maxBuyLamports(mint)) / SOL;
          const size = Math.min(maxBuy, Math.max(P.addSol, P.addEquityFrac * equity), room, spendable);
          if (size >= 0.02 && fast.net > -0.02 * Math.max(1, s.lastReserve)) {
            orders.push({
              side: 'buy', mint,
              quote_lamports: BigInt(Math.floor(size * SOL)),
              max_slippage_bps: P.slippageBps,
            });
            s.lastAddSlot = slot; s.lastAddPrice = s.lastPrice; s.adds++;
          }
        }
      }

      // ---- fresh entries ---------------------------------------------------
      let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
      for (const o of orders) if (o.side === 'buy' && !state.positions.has(o.mint)) slotsFree--;

      if (slotsFree > 0 && !deepDrawdown && spendable > 0.05) {
        const candidates: { mint: string; score: number }[] = [];
        for (const mint of traded) {
          if (state.positions.has(mint) || pendingBuySol(state, mint) > 0) continue;
          const score = entryScore(mints.get(mint)!, slot);
          if (score > 0) candidates.push({ mint, score });
        }
        candidates.sort((a, b) => b.score - a.score);
        for (const c of candidates) {
          if (slotsFree <= 0) break;
          const maxBuy = Number(state.maxBuyLamports(c.mint)) / SOL;
          const size = Math.min(maxBuy, Math.max(P.probeSol, P.firstBuyEquityFrac * equity), spendable);
          if (size < 0.02) continue;
          orders.push({
            side: 'buy', mint: c.mint,
            quote_lamports: BigInt(Math.floor(size * SOL)),
            max_slippage_bps: P.slippageBps,
          });
          const s = mints.get(c.mint)!;
          s.entrySlot = slot; s.peakRatio = 0; s.banksDone = 0; s.filler = false;
          s.lastAddSlot = slot; s.lastAddPrice = s.lastPrice; s.adds = 0;
          slotsFree--;
        }
      }

      // ---- filler book ------------------------------------------------------
      if (slot - startSlot > P.fillerStartSlot && roundTripped.size < P.fillerTargetDistinct &&
          slotsFree > 0 && spendable > P.fillerSizeSol * 2) {
        for (const mint of traded) {
          if (roundTripped.has(mint) || boughtMints.has(mint) || fillerTried.has(mint)) continue;
          if (state.positions.has(mint) || pendingBuySol(state, mint) > 0) continue;
          const s = mints.get(mint)!;
          if (s.lastReserve < 5 || s.lastReserve > 80) continue;
          if (Number(state.maxBuyLamports(mint)) / SOL < P.fillerSizeSol) continue;
          orders.push({
            side: 'buy', mint,
            quote_lamports: BigInt(Math.floor(P.fillerSizeSol * SOL)),
            max_slippage_bps: P.slippageBps,
          });
          s.filler = true; s.entrySlot = slot; fillerTried.add(mint);
          break;
        }
      }

      return orders.slice(0, state.hello.caps.max_orders_per_batch);
    },
  };
}
