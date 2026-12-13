// Ensemble paper trader for the pump.fun 6h replay.
//
// Prior versions of this idea taught two lessons that shape everything
// below. First, waiting for full confirmation puts the take-profit above
// the peak: by the time a crowd is obvious, the curve is often done.
// Second, one big sleeve is fragile — rebuilt copies of a dev window
// routinely lose money even when the window itself scores well, so risk
// has to be spread, ticket sizes kept honest, and exits mechanical.
//
// So three sleeves share one set of rug filters:
//   climb    — real reserve already 30-80 SOL, the main ticket;
//   momentum — a proven crowd with fresh flow, a small ticket;
//   sweep    — young, liquid, buy-heavy coins, a minimum ticket whose
//              real job is breadth for the 20-coin guardrail.
// A probe backstop covers the guardrail if the sleeves run dry, global
// caps bound open positions and total exposure, and an equity floor
// shrinks then stops new risk if the paper bankroll slips.
//
// Pure function of the hello/batch/fills stream: no clock, no random,
// no network, no environment. Same replay in, same orders out.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
const MIN_TICKET = 11_000_000n; // just over the 0.01 SOL round-trip bar
const BUY_SLIP_BPS = 1_500;
const SELL_SLIP_BPS = 10_000; // an exit that does not fill is not an exit

// Shared rug filters.
const MAX_DEV_BUY = 25n * SOL / 10n; // creator loaded >2.5 SOL: dump risk
const MAX_SELL_TO_BUY = 0.5; // lifetime sell SOL vs buy SOL at entry

// Climb sleeve.
const CLIMB_MIN_RQ = 40n * SOL;
const CLIMB_MAX_RQ = 85n * SOL;
const CLIMB_MIN_BUYERS = 5;
const CLIMB_MAX_AGE = 100_000; // reserve band is the gate, not age
const CLIMB_TICKET = 500_000_000n; // 0.5 SOL, capped by the harness limit
const CLIMB_TP = 1.15;
const CLIMB_SL = 0.8;
const CLIMB_HOLD = 600;
const CLIMB_HOLD_IF_UP = 1.25;

// Momentum sleeve.
const MOM_MIN_AGE = 40;
const MOM_MAX_AGE = 1_200;
const MOM_MIN_BUYERS = 45;
const MOM_MIN_TRADES = 70;
const MOM_MAX_SELL_SHARE = 0.25; // sells as a share of buys, by count
const MOM_MIN_RQ = 8n * SOL;
const MOM_MIN_RATIO = 1.15; // price vs creation: demand proven
const MOM_MAX_RATIO = 2.2; // but not already vertical
const FLOW_WINDOW = 120;
const MOM_MIN_FLOW = 15n * SOL / 10n; // 1.5 SOL fresh buys in the window
const MOM_MIN_FLOW_BUYERS = 12;
const MOM_TICKET = 50_000_000n;
const MOM_TICKET_STRONG = 80_000_000n;
const MOM_TP = 1.35;
const MOM_SL = 0.82;
const MOM_TRAIL_ARM = 1.5;
const MOM_TRAIL_KEEP = 0.7;
const MOM_STALE = 450;
const MOM_HOLD = 1_500;

// Sweep sleeve.
const SWEEP_MAX_AGE = 40;
const SWEEP_MIN_RQ = 3n * SOL;
const SWEEP_MIN_BUYERS = 5;
const SWEEP_FLOW_RATIO = 1.5; // buy SOL at least this multiple of sell SOL
const SWEEP_TICKET = 20_000_000n;
const SWEEP_TP = 1.12;
const SWEEP_SL = 0.82;
const SWEEP_HOLD = 15;
const SWEEP_MAX_TRIPS = 25;
const SWEEP_MAX_OPEN = 3;

// Probe backstop + global guards.
const PROBE_TICKET = 11_000_000n;
const PROBE_MIN_RQ = 2n * SOL;
const PROBE_MAX = 12;
const MAX_OPEN = 8;
const MAX_EXPOSURE = 6n * SOL; // total cost across open positions
const SOFT_FLOOR = 97n * SOL / 10n; // equity < 9.7: halve real tickets
const HARD_FLOOR = 94n * SOL / 10n; // equity < 9.4: breadth only
const WHALE_SELL_SHARE = 0.3; // one sell >= 30% of reserve: leave now

type Sleeve = 'climb' | 'momentum' | 'sweep' | 'probe';

interface Coin {
  mint: string;
  createdSlot: number;
  creator: string;
  startPrice: number;
  lastPrice: number;
  buyers: Set<string>;
  buyCount: number;
  sellCount: number;
  buySol: bigint;
  sellSol: bigint;
  devBuy: bigint;
  devSold: boolean;
  trades: number;
  recent: { slot: number; user: string; lamports: bigint }[];
}

interface Held {
  sleeve: Sleeve;
  entrySlot: number;
  peakRatio: number;
  exitSent: boolean;
}

export class EnsembleBot {
  private coins = new Map<string, Coin>();
  private held = new Map<string, Held>();
  private entered = new Set<string>(); // no re-entry: fees punish churn
  private roundTripped = new Set<string>();
  private sweepTrips = 0;
  private probes = 0;
  private probeMint: string | null = null;
  private firstSlot = -1;

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (this.firstSlot < 0) this.firstSlot = batch.slot;
    this.learn(state, batch);
    const orders: OrderInput[] = [];
    this.planExits(state, batch, orders);
    this.planEntries(state, batch, orders);
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  }

  private learn(state: BotState, batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.side === 'buy' && fill.status === 'filled' && !this.held.has(fill.mint)) {
        // Sleeve was recorded when the order was placed; a fill for a
        // mint we somehow forgot still gets tracked as momentum.
        this.held.set(fill.mint, {
          sleeve: 'momentum',
          entrySlot: batch.slot,
          peakRatio: 1,
          exitSent: false,
        });
      }
      if (fill.side === 'buy' && fill.status !== 'filled') {
        // Rejected/failed buy: forget the phantom holding so sleeve
        // open-counts stay honest. The mint stays in `entered`.
        if (!state.positions.has(fill.mint)) this.held.delete(fill.mint);
        if (this.probeMint === fill.mint) this.probeMint = null;
      }
      if (fill.side === 'sell') {
        const h = this.held.get(fill.mint);
        if (h) h.exitSent = false;
        if (fill.status === 'filled') {
          this.roundTripped.add(fill.mint);
          if (!state.positions.has(fill.mint)) this.held.delete(fill.mint);
          if (this.probeMint === fill.mint) this.probeMint = null;
        }
      }
    }
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!this.coins.has(e.mint)) {
          const price = ratio(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          this.coins.set(e.mint, {
            mint: e.mint,
            createdSlot: e.slot,
            creator: e.creator,
            startPrice: price,
            lastPrice: price,
            buyers: new Set(),
            buyCount: 0,
            sellCount: 0,
            buySol: 0n,
            sellSol: 0n,
            devBuy: 0n,
            devSold: false,
            trades: 0,
            recent: [],
          });
        }
      } else if (e.event === 'TradeEvent') {
        let coin = this.coins.get(e.mint);
        if (!coin) {
          // First seen mid-life: no creation price, so momentum can
          // never judge it, but climb/sweep and exits still can.
          coin = {
            mint: e.mint,
            createdSlot: e.slot,
            creator: e.creator,
            startPrice: 0,
            lastPrice: 0,
            buyers: new Set(),
            buyCount: 0,
            sellCount: 0,
            buySol: 0n,
            sellSol: 0n,
            devBuy: 0n,
            devSold: false,
            trades: 0,
            recent: [],
          };
          this.coins.set(e.mint, coin);
        }
        const amount = BigInt(e.quote_amount);
        coin.trades += 1;
        coin.lastPrice = ratio(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (e.is_buy) {
          coin.buyCount += 1;
          coin.buySol += amount;
          if (e.user === coin.creator) {
            if (e.slot <= coin.createdSlot + 1) coin.devBuy += amount;
          } else {
            coin.buyers.add(e.user);
            coin.recent.push({ slot: e.slot, user: e.user, lamports: amount });
          }
        } else {
          coin.sellCount += 1;
          coin.sellSol += amount;
          if (e.user === coin.creator) coin.devSold = true;
        }
        const cutoff = e.slot - FLOW_WINDOW;
        while (coin.recent.length > 0 && coin.recent[0].slot < cutoff) coin.recent.shift();
      }
    }
    if (batch.slot % 500 === 0) {
      for (const [mint, coin] of this.coins) {
        const dead = batch.slot - coin.createdSlot > 4_000;
        if (dead && !state.positions.has(mint) && !this.held.has(mint)) this.coins.delete(mint);
      }
    }
  }

  // What the position would fetch selling into the current curve, after
  // roughly 1.25% of curve fees, divided by its cost. Ratios only.
  private valueRatio(state: BotState, mint: string): number {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (!pos || !curve || pos.cost_lamports === 0n) return 1;
    const tokens = Number(pos.token_amount);
    const vq = Number(curve.virtual_quote_reserves);
    const vt = Number(curve.virtual_token_reserves);
    if (tokens <= 0 || vq <= 0 || vt <= 0) return 1;
    const proceeds = (tokens * vq) / (vt + tokens);
    return (proceeds * 0.9875) / Number(pos.cost_lamports);
  }

  private equity(state: BotState): bigint {
    let total = state.cash;
    for (const [mint, pos] of state.positions) {
      const r = this.valueRatio(state, mint);
      total += BigInt(Math.floor(Number(pos.cost_lamports) * r));
    }
    return total;
  }

  private exposure(state: BotState): bigint {
    let total = 0n;
    for (const pos of state.positions.values()) total += pos.cost_lamports;
    return total;
  }

  private planExits(state: BotState, batch: Batch, orders: OrderInput[]): void {
    for (const [mint, pos] of state.positions) {
      const held = this.held.get(mint) ?? {
        sleeve: 'momentum' as Sleeve,
        entrySlot: batch.slot,
        peakRatio: 1,
        exitSent: false,
      };
      this.held.set(mint, held);
      if (held.exitSent) continue;
      const curve = state.curves.get(mint);
      if (curve?.complete) continue; // harness closes a completed curve
      const coin = this.coins.get(mint);
      const now = this.valueRatio(state, mint);
      if (now > held.peakRatio) held.peakRatio = now;
      const age = batch.slot - held.entrySlot;

      const devDumped = coin?.devSold === true;
      const whaleHit = this.whaleSold(state, batch, mint);
      let leave = devDumped || whaleHit;
      if (held.sleeve === 'probe') {
        leave = true; // probes sell as soon as the buy has landed
      } else if (held.sleeve === 'climb') {
        leave =
          leave ||
          now >= CLIMB_TP ||
          now <= CLIMB_SL ||
          (age >= CLIMB_HOLD && now < CLIMB_HOLD_IF_UP);
      } else if (held.sleeve === 'sweep') {
        leave = leave || now >= SWEEP_TP || now <= SWEEP_SL || age >= SWEEP_HOLD;
      } else {
        const trailed = held.peakRatio >= MOM_TRAIL_ARM && now <= held.peakRatio * MOM_TRAIL_KEEP;
        const stale = age >= MOM_STALE && now < 1.05;
        leave =
          leave || now >= MOM_TP || now <= MOM_SL || trailed || stale || age >= MOM_HOLD;
      }
      if (leave) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIP_BPS,
        });
        held.exitSent = true;
      }
    }
  }

  private whaleSold(state: BotState, batch: Batch, mint: string): boolean {
    const curve = state.curves.get(mint);
    if (!curve || curve.real_quote_reserves === 0n) return false;
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent' || e.mint !== mint || e.is_buy) continue;
      if (Number(BigInt(e.quote_amount)) >= Number(curve.real_quote_reserves) * WHALE_SELL_SHARE) {
        return true;
      }
    }
    return false;
  }

  private rugFree(coin: Coin): boolean {
    if (coin.devSold || coin.devBuy > MAX_DEV_BUY) return false;
    if (coin.buySol > 0n && Number(coin.sellSol) > Number(coin.buySol) * MAX_SELL_TO_BUY) {
      return false;
    }
    return true;
  }

  private planEntries(state: BotState, batch: Batch, orders: OrderInput[]): void {
    const equity = this.equity(state);
    const cap = Math.min(MAX_OPEN, state.hello.caps.max_open_positions);
    let open = state.committedPositionCount();
    if (open >= cap) return;
    if (this.exposure(state) >= MAX_EXPOSURE) return;

    const tryBuy = (mint: string, sleeve: Sleeve, ticketIn: bigint): boolean => {
      if (open >= cap || orders.length >= state.hello.caps.max_orders_per_batch) return false;
      if (this.entered.has(mint) || state.positions.has(mint)) return false;
      for (const p of state.pending.values()) if (p.order.mint === mint) return false;
      let ticket = ticketIn;
      const maxBuy = state.maxBuyLamports(mint);
      if (ticket > maxBuy) ticket = maxBuy;
      if (ticket < MIN_TICKET) return false;
      if (state.freeCashLamports() < ticket + state.txFeeLamports() * 4n) return false;
      orders.push({ side: 'buy', mint, quote_lamports: ticket, max_slippage_bps: BUY_SLIP_BPS });
      this.entered.add(mint);
      this.held.set(mint, { sleeve, entrySlot: batch.slot, peakRatio: 1, exitSent: false });
      open += 1;
      return true;
    };

    const shrink = equity < SOFT_FLOOR ? 2n : 1n;
    const realRisk = equity >= HARD_FLOOR;

    if (realRisk) {
      // Climb first: it is the sleeve with actual upside.
      const climbs: { coin: Coin; rq: bigint }[] = [];
      const moms: { coin: Coin; score: number; strong: boolean }[] = [];
      for (const coin of this.coins.values()) {
        if (this.entered.has(coin.mint) || !this.rugFree(coin)) continue;
        const curve = state.curves.get(coin.mint);
        if (!curve || curve.complete) continue;
        const age = batch.slot - coin.createdSlot;
        const rq = curve.real_quote_reserves;
        if (
          rq >= CLIMB_MIN_RQ &&
          rq <= CLIMB_MAX_RQ &&
          coin.buyers.size >= CLIMB_MIN_BUYERS &&
          age <= CLIMB_MAX_AGE
        ) {
          climbs.push({ coin, rq });
          continue;
        }
        const verdict = this.judgeMomentum(state, batch, coin, age, rq);
        if (verdict) moms.push({ coin, score: verdict.score, strong: verdict.strong });
      }
      climbs.sort((a, b) => (a.rq > b.rq ? -1 : a.rq < b.rq ? 1 : a.coin.mint < b.coin.mint ? -1 : 1));
      for (const { coin } of climbs) tryBuy(coin.mint, 'climb', CLIMB_TICKET / shrink);
      moms.sort((a, b) => b.score - a.score || (a.coin.mint < b.coin.mint ? -1 : 1));
      for (const { coin, strong } of moms) {
        tryBuy(coin.mint, 'momentum', (strong ? MOM_TICKET_STRONG : MOM_TICKET) / shrink);
      }
    }

    // Sweep: breadth, cheap, strictly capped so it cannot crowd out risk.
    if (this.sweepTrips < SWEEP_MAX_TRIPS) {
      let sweepOpen = 0;
      for (const h of this.held.values()) if (h.sleeve === 'sweep') sweepOpen += 1;
      if (sweepOpen < SWEEP_MAX_OPEN) {
        const sweeps: Coin[] = [];
        for (const coin of this.coins.values()) {
          if (this.entered.has(coin.mint) || !this.rugFree(coin)) continue;
          const curve = state.curves.get(coin.mint);
          if (!curve || curve.complete) continue;
          const age = batch.slot - coin.createdSlot;
          if (age > SWEEP_MAX_AGE || curve.real_quote_reserves < SWEEP_MIN_RQ) continue;
          if (coin.buyers.size < SWEEP_MIN_BUYERS) continue;
          if (Number(coin.buySol) < Number(coin.sellSol) * SWEEP_FLOW_RATIO) continue;
          sweeps.push(coin);
        }
        sweeps.sort((a, b) => b.trades - a.trades || (a.mint < b.mint ? -1 : 1));
        for (const coin of sweeps) {
          if (sweepOpen >= SWEEP_MAX_OPEN || this.sweepTrips >= SWEEP_MAX_TRIPS) break;
          if (tryBuy(coin.mint, 'sweep', SWEEP_TICKET)) {
            this.sweepTrips += 1;
            sweepOpen += 1;
          }
        }
      }
    }

    // Probe: only when the 20-coin pace is genuinely behind the clock.
    const elapsed = Math.max(0, batch.slot - this.firstSlot);
    const paceTarget = Math.ceil(20 * Math.min(1, elapsed / 36_000));
    if (
      elapsed > 9_000 &&
      this.roundTripped.size < paceTarget &&
      this.probes < PROBE_MAX &&
      this.probeMint === null
    ) {
      let best: Coin | null = null;
      for (const coin of this.coins.values()) {
        if (this.entered.has(coin.mint)) continue;
        const curve = state.curves.get(coin.mint);
        if (!curve || curve.complete || curve.real_quote_reserves < PROBE_MIN_RQ) continue;
        if (!best || coin.trades > best.trades) best = coin;
      }
      if (best && tryBuy(best.mint, 'probe', PROBE_TICKET)) {
        this.probes += 1;
        this.probeMint = best.mint;
      }
    }
  }

  private judgeMomentum(
    state: BotState,
    batch: Batch,
    coin: Coin,
    age: number,
    rq: bigint,
  ): { score: number; strong: boolean } | null {
    if (coin.startPrice <= 0 || age < MOM_MIN_AGE || age > MOM_MAX_AGE) return null;
    if (coin.buyers.size < MOM_MIN_BUYERS || coin.trades < MOM_MIN_TRADES) return null;
    if (coin.buyCount === 0 || coin.sellCount / coin.buyCount > MOM_MAX_SELL_SHARE) return null;
    if (rq < MOM_MIN_RQ) return null;
    const priceRatio = coin.lastPrice / coin.startPrice;
    if (priceRatio < MOM_MIN_RATIO || priceRatio > MOM_MAX_RATIO) return null;
    let flow = 0n;
    const flowBuyers = new Set<string>();
    for (const r of coin.recent) {
      flow += r.lamports;
      flowBuyers.add(r.user);
    }
    if (flow < MOM_MIN_FLOW || flowBuyers.size < MOM_MIN_FLOW_BUYERS) return null;
    const strong =
      coin.buyers.size >= 90 && rq >= 18n * SOL && flow >= 4n * SOL &&
      coin.sellCount / coin.buyCount <= 0.15;
    const score =
      coin.buyers.size + Number(rq / SOL) * 2 + Number(flow / SOL) * 10 + flowBuyers.size;
    void state;
    void batch;
    return { score, strong };
  }
}

function ratio(numerator: bigint, denominator: bigint): number {
  if (denominator === 0n) return 0;
  return Number(numerator) / Number(denominator);
}
