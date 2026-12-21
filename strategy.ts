// Late-stage flow follower for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Why this shape: on a bonding curve most coins bleed after fees, and small early buys are
// capped at 1% of a tiny real reserve, so they mostly pay the ~1.25%-per-side curve fee plus
// the per-order tx fee. The coins that still have a chance are the ones that already pulled
// in a lot of real SOL with many distinct buyers still arriving: they are the ones that can
// reach completion, and their reserves are deep enough to take a meaningful position under
// the 1%-of-reserve order cap. So this bot waits for a curve to prove itself (real SOL past
// a high bar, broad buyer count, net inflow still positive), buys in tranches while the flow
// holds, and exits on a wide take-profit, a trailing stop once it is well up, a hard stop, a
// flow reversal, or a time limit. Everything is sized so a handful of losers cannot threaten
// the 50% drawdown guardrail: at most four main positions, a capped stake per coin, and a
// capped total exposure out of the 10 SOL paper capital.
//
// Guardrail: the run needs a >=0.01 SOL round trip on at least 20 coins. Main entries may not
// reach 20 in a quiet 6-hour window, so the bot also runs tiny probe round trips (buy a
// little of a deep, recently traded curve, sell it as soon as it lands) on a pace that
// finishes well inside the window, skipping probes it no longer needs once main entries and
// finished probes cover the bar with margin. Probe cost when the price is flat is just fees.
//
// Deterministic: no clock, no randomness, no I/O. Iteration is over insertion-ordered maps
// and the batch's own event order, so the two graded executions agree byte for byte.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Real SOL reserve a curve must reach before a main entry is considered. */
  minRealSol: number;
  /** Above this real SOL the curve is too close to completion to start a new position. */
  maxRealSol: number;
  /** Distinct buyers in the flow window required at the lower reserve bar. */
  minBuyers: number;
  /** Net SOL inflow over the flow window required at entry. */
  minFlowSol: number;
  /** Net SOL inflow over the short window required at entry (flow still arriving now). */
  minShortFlowSol: number;
  /** A curve past this higher reserve bar may enter on flow alone, without the buyer count. */
  strongRealSol: number;
  /** Flow window (slots) for buyers / net inflow; short window is flowWindow / 5. */
  flowWindow: number;
  /** Total SOL aimed at one main position, bought in tranches under the per-reply cap. */
  stakeSol: number;
  /** First tranche and each add-on tranche (SOL, still capped per reply by the harness). */
  firstSol: number;
  addSol: number;
  /** An add needs the position worth at least cost * (1 + addIfReturn) and flow still in. */
  addIfReturn: number;
  /** Most main positions open at once (one slot of the cap stays free for probes). */
  maxMain: number;
  /** Most SOL at cost across main positions at once. */
  maxExposureSol: number;
  /** Buy slippage tolerance (bps): refuse to chase a price that ran away in the latency. */
  buySlipBps: number;
  /** Exits, as return on cost (close value after fees over SOL sent in). */
  takeProfit: number;
  stopLoss: number;
  /** Trailing stop arms at this return, then exits on this fall from the peak close value. */
  trailArm: number;
  trail: number;
  /** Exit after this many slots held, whatever the return. */
  maxHoldSlots: number;
  /** Exit when short-window net flow falls below -fadeSol and the position is not well up. */
  fadeSol: number;
  /** Slots to ignore a coin after an exit before it may be entered again; entries per coin. */
  cooldownSlots: number;
  maxEntriesPerCoin: number;
  /** Guardrail probes: round trips to complete, probe size, and pacing in slots. */
  probeTarget: number;
  probeSol: number;
  probeEverySlots: number;
  /** A probe curve must hold at least this much real SOL and have traded this recently. */
  probeMinRealSol: number;
  probeFreshSlots: number;
}

export const DEFAULT_PARAMS: Params = {
  minRealSol: 48,
  maxRealSol: 80,
  minBuyers: 18,
  minFlowSol: 8,
  minShortFlowSol: 2.5,
  strongRealSol: 48,
  flowWindow: 300,
  stakeSol: 0.6,
  firstSol: 0.6,
  addSol: 0.15,
  addIfReturn: -0.03,
  maxMain: 4,
  maxExposureSol: 2.2,
  buySlipBps: 800,
  takeProfit: 0.55,
  stopLoss: 0.18,
  trailArm: 0.18,
  trail: 0.18,
  maxHoldSlots: 3000,
  fadeSol: 6,
  cooldownSlots: 600,
  maxEntriesPerCoin: 2,
  probeTarget: 24,
  probeSol: 0.011,
  probeEverySlots: 900,
  probeMinRealSol: 10,
  probeFreshSlots: 120,
};

const LAMPORTS = 1e9;
/** Curve fee per side (protocol + creator fallback); close values are quoted net of it. */
const CURVE_FEE = 0.0125;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Coin {
  createdSlot: number | null;
  tape: TapeTrade[];
  entries: number;
  lastExitSlot: number;
  /** A buy of at least the guardrail minimum filled, and later a sell filled. */
  boughtBig: boolean;
  roundTripped: boolean;
  /** Real SOL reserve at the last batch this coin traded in (for first-cross entries). */
  prevRealSol: number;
}

interface Held {
  kind: 'main' | 'probe';
  openedSlot: number;
  /** SOL sent in buy orders for this position (fees included, filled or not). */
  invested: number;
  buyOrders: number;
  peakValue: number;
  exiting: boolean;
  lastAddSlot: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  let firstSlot = -1;
  let lastProbeSlot = -1;

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = { createdSlot: null, tape: [], entries: 0, lastExitSlot: -1, boughtBig: false, roundTripped: false, prevRealSol: 0 };
      coins.set(mint, c);
    }
    return c;
  };

  /** Net inflow and distinct buyers over the last `window` slots of a coin's tape. */
  const flow = (c: Coin, slot: number, window: number) => {
    let net = 0;
    const buyers = new Set<string>();
    for (let i = c.tape.length - 1; i >= 0; i--) {
      const t = c.tape[i]!;
      if (t.slot <= slot - window) break;
      if (t.buy) {
        net += t.sol;
        buyers.add(t.user);
      } else {
        net -= t.sol;
      }
    }
    return { net, buyers: buyers.size };
  };

  /** What selling the whole position now would return, in SOL, fees deducted. */
  const closeValueSol = (state: BotState, mint: Pubkey): number => {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined || curve === undefined) return 0;
    const tokens = Number(pos.token_amount);
    const vq = Number(curve.virtual_quote_reserves) / LAMPORTS;
    const vt = Number(curve.virtual_token_reserves);
    if (tokens <= 0 || vt <= 0) return 0;
    const gross = (tokens * vq) / (vt + tokens);
    const capped = Math.min(gross, Number(curve.real_quote_reserves) / LAMPORTS);
    return capped * (1 - CURVE_FEE) - Number(state.txFeeLamports()) / LAMPORTS;
  };

  const roundTripsDone = (): number => {
    let n = 0;
    for (const c of coins.values()) if (c.roundTripped) n++;
    return n;
  };

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const caps = state.hello.caps;
    const txSol = Number(state.txFeeLamports()) / LAMPORTS;
    const orders: OrderInput[] = [];
    let freeSol = Number(state.freeCashLamports()) / LAMPORTS;

    // Fold this batch's events into the tapes; remember which coins traded.
    const traded: Pubkey[] = [];
    for (const e of batch.events) {
      const c = coinOf(e.mint);
      if (e.event === 'CreateEvent') {
        c.createdSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        c.tape.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(e.quote_amount) / LAMPORTS,
          user: e.user,
        });
        // Keep a little more than the flow window; exits only need the short window.
        while (c.tape.length > 0 && c.tape[0]!.slot <= slot - p.flowWindow - 60) c.tape.shift();
        if (!traded.includes(e.mint)) traded.push(e.mint);
      }
    }

    // Fills: track guardrail round trips and drop finished positions from our book.
    for (const f of batch.fills) {
      if (f.status !== 'filled') {
        // A refused/failed buy never opened a position: give the coin its entry back so a
        // fresh push through the bar can still be taken.
        const h = held.get(f.mint);
        if (f.side === 'buy' && h !== undefined && h.kind === 'main' && h.buyOrders <= 1) {
          const pos = state.positions.get(f.mint);
          if (pos === undefined || pos.token_amount === 0n) {
            held.delete(f.mint);
            const c = coinOf(f.mint);
            if (c.entries > 0) c.entries--;
            c.lastExitSlot = -1;
          }
        }
        continue;
      }
      const c = coinOf(f.mint);
      if (f.side === 'buy' && Number(f.quote_lamports) >= 0.01 * LAMPORTS) c.boughtBig = true;
      if (f.side === 'sell' && c.boughtBig) c.roundTripped = true;
    }
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const pendingBuy = [...state.pending.values()].some(
        (o) => o.order.side === 'buy' && o.order.mint === mint,
      );
      if ((pos === undefined || pos.token_amount === 0n) && !pendingBuy) {
        held.delete(mint);
        coinOf(mint).lastExitSlot = slot;
      } else if (h.exiting && pos !== undefined && pos.token_amount > 0n) {
        // A sell that failed or was refused leaves the position; try again below.
        const pendingSell = [...state.pending.values()].some(
          (o) => o.order.side === 'sell' && o.order.mint === mint,
        );
        if (!pendingSell) h.exiting = false;
      }
    }

    const mainOpen = () => [...held.values()].filter((h) => h.kind === 'main').length;
    const exposure = () =>
      [...held.values()].filter((h) => h.kind === 'main').reduce((s, h) => s + h.invested, 0);
    const roomForNew = () =>
      state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length <
      caps.max_open_positions;

    const sendBuy = (mint: Pubkey, sol: number): number => {
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      const amount = Math.min(sol, capSol);
      if (amount < 0.01 || orders.length >= caps.max_orders_per_batch) return 0;
      if (freeSol < amount + txSol) return 0;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
        max_slippage_bps: p.buySlipBps,
      });
      freeSol -= amount + txSol;
      return amount;
    };

    const sendSellAll = (mint: Pubkey): boolean => {
      const pos = state.positions.get(mint);
      if (pos === undefined || pos.token_amount <= 0n) return false;
      if (orders.length >= caps.max_orders_per_batch) return false;
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: 10_000,
      });
      return true;
    };

    // 1) Exits and probe closes first: they free position slots.
    for (const [mint, h] of held) {
      if (h.exiting) continue;
      const pos = state.positions.get(mint);
      if (pos === undefined || pos.token_amount <= 0n) continue;
      if (h.kind === 'probe') {
        if (sendSellAll(mint)) h.exiting = true;
        continue;
      }
      const value = closeValueSol(state, mint);
      if (value > h.peakValue) h.peakValue = value;
      const cost = h.invested + txSol * h.buyOrders;
      const ret = cost > 0 ? value / cost - 1 : 0;
      const short = flow(coinOf(mint), slot, Math.floor(p.flowWindow / 5));
      const curve = state.curves.get(mint);
      const done =
        ret >= p.takeProfit ||
        ret <= -p.stopLoss ||
        (h.peakValue >= cost * (1 + p.trailArm) && value <= h.peakValue * (1 - p.trail)) ||
        slot - h.openedSlot >= p.maxHoldSlots ||
        (short.net <= -p.fadeSol && ret < 0.1) ||
        (curve !== undefined && curve.complete);
      if (done && sendSellAll(mint)) h.exiting = true;
    }

    // 2) Add tranches to main positions while flow holds and the position is not underwater.
    for (const [mint, h] of held) {
      if (h.kind !== 'main' || h.exiting) continue;
      if (h.invested >= p.stakeSol || slot - h.lastAddSlot < 3) continue;
      if (exposure() >= p.maxExposureSol) break;
      const pos = state.positions.get(mint);
      if (pos === undefined || pos.token_amount <= 0n) continue;
      const cost = h.invested + txSol * h.buyOrders;
      const ret = cost > 0 ? closeValueSol(state, mint) / cost - 1 : 0;
      const short = flow(coinOf(mint), slot, Math.floor(p.flowWindow / 5));
      if (ret < p.addIfReturn || short.net <= 0) continue;
      const want = Math.min(p.addSol, p.stakeSol - h.invested);
      const sent = sendBuy(mint, want);
      if (sent > 0) {
        h.invested += sent;
        h.buyOrders++;
        h.lastAddSlot = slot;
      }
    }

    // 3) New main entries on coins that traded in this batch and pass the flow bar.
    for (const mint of traded) {
      if (mainOpen() >= p.maxMain || !roomForNew()) break;
      if (exposure() >= p.maxExposureSol) break;
      if (held.has(mint)) continue;
      const c = coinOf(mint);
      if (c.entries >= p.maxEntriesPerCoin) continue;
      if (c.lastExitSlot >= 0 && slot - c.lastExitSlot < p.cooldownSlots) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const rq = Number(curve.real_quote_reserves) / LAMPORTS;
      if (rq < p.minRealSol || rq > p.maxRealSol) continue;
      // Only the first push through the bar (or a fresh push after falling well below it):
      // a curve that has been sitting above the bar is usually being distributed into.
      if (c.prevRealSol >= p.minRealSol - 8 && c.entries > 0) continue;
      if (c.prevRealSol >= p.minRealSol && c.entries === 0 && slot - (c.createdSlot ?? slot) > 0 && c.prevRealSol > 0) {
        // Crossed in an earlier batch while we had no slot/filter pass: allow a short grace
        // only via the flow check below when the push is still fresh in the tape.
        const fresh = flow(c, slot, 30);
        if (fresh.net < 2) continue;
      }
      const wide = flow(c, slot, p.flowWindow);
      const short = flow(c, slot, Math.floor(p.flowWindow / 5));
      const broadEnough = wide.buyers >= p.minBuyers || rq >= p.strongRealSol;
      if (!broadEnough || wide.net < p.minFlowSol || short.net < p.minShortFlowSol) continue;
      const sentMain = sendBuy(mint, p.firstSol);
      if (sentMain > 0) {
        held.set(mint, {
          kind: 'main',
          openedSlot: slot,
          invested: sentMain,
          buyOrders: 1,
          peakValue: 0,
          exiting: false,
          lastAddSlot: slot,
        });
        c.entries++;
      }
    }

    // 4) Guardrail probes on pace, one at a time, only while they are still needed.
    const probesOpen = [...held.values()].filter((h) => h.kind === 'probe').length;
    const mainCoins = new Set([...held.entries()].filter(([, h]) => h.kind === 'main').map(([m]) => m));
    const covered = roundTripsDone() + probesOpen + mainCoins.size;
    const due = Math.min(
      p.probeTarget,
      2 + Math.floor((slot - firstSlot) / Math.max(1, p.probeEverySlots)),
    );
    if (
      covered < p.probeTarget &&
      roundTripsDone() + probesOpen < due &&
      probesOpen === 0 &&
      roomForNew() &&
      (lastProbeSlot < 0 || slot - lastProbeSlot >= 25)
    ) {
      // Deepest recently-traded curve we have not round-tripped or held yet.
      let best: Pubkey | null = null;
      let bestRq = 0;
      for (const [mint, curve] of state.curves) {
        if (curve.complete || held.has(mint)) continue;
        const c = coinOf(mint);
        if (c.roundTripped || c.entries > 0) continue;
        if (slot - curve.reserves_slot > p.probeFreshSlots) continue;
        const rq = Number(curve.real_quote_reserves) / LAMPORTS;
        if (rq >= p.probeMinRealSol && rq > bestRq) {
          best = mint;
          bestRq = rq;
        }
      }
      const sentProbe = best !== null ? sendBuy(best, p.probeSol) : 0;
      if (best !== null && sentProbe > 0) {
        held.set(best, {
          kind: 'probe',
          openedSlot: slot,
          invested: sentProbe,
          buyOrders: 1,
          peakValue: 0,
          exiting: false,
          lastAddSlot: slot,
        });
        lastProbeSlot = slot;
      }
    }

    for (const mint of traded) {
      const curve = state.curves.get(mint);
      if (curve !== undefined) coinOf(mint).prevRealSol = Number(curve.real_quote_reserves) / LAMPORTS;
    }
    return orders;
  }

  return { onBatch };
}
