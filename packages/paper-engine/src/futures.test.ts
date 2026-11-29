import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { dec, liquidationPrice } from '@cip/domain';
import { fillDigestLine } from './digest.js';
import { PaperEngine } from './engine.js';
import type {
  Book,
  EnginePosition,
  InstrumentRules,
  LedgerEntry,
  NewOrder,
  Outputs,
  Trade,
} from './types.js';

const BTC: InstrumentRules = {
  instrumentId: 'btc',
  venue: 'binance',
  base: 'BTC',
  quote: 'USDT',
  priceTick: '0.01',
  qtyStep: '0.001',
  minNotional: '5',
};
const CB: InstrumentRules = { ...BTC, instrumentId: 'cb', venue: 'coinbase', quote: 'USD' };
const RULES: Record<string, InstrumentRules> = { btc: BTC, cb: CB };
const CONFIG = { fees: { maker: '0.0002', taker: '0.0005' }, maintenanceMarginRate: '0.005' };

function engine(): PaperEngine {
  const e = new PaperEngine({
    rules: (id) => RULES[id],
    fees: () => ({ maker: '0.001', taker: '0.001' }),
    fillId: (orderId, n) => `${orderId}#${n}`,
    futures: () => CONFIG,
    nameId: (name) => name,
  });
  e.load([
    {
      id: 'fut',
      kind: 'futures',
      venue: 'binance',
      epoch: 0,
      available: { USDT: '10000' },
      starting: { USDT: '10000' },
    },
    { id: 'spot', venue: 'binance', epoch: 0, available: { USDT: '10000' } },
  ]);
  return e;
}

const book = (bids: [string, string][], asks: [string, string][]): Book => ({
  instrumentId: 'btc',
  ts: 1,
  bids,
  asks,
});
const BOOK = book(
  [
    ['99.90', '100'],
    ['95.00', '100'],
  ],
  [
    ['100.00', '100'],
    ['101.00', '100'],
  ],
);
const ctx = (b: Book | null = BOOK) => ({ now: 1000, health: 'ok' as const, book: b, lastTrade: '0-0' });

function order(over: Partial<NewOrder> = {}): NewOrder {
  return {
    id: 'o1',
    accountId: 'fut',
    instrumentId: 'btc',
    side: 'buy',
    type: 'market',
    quantity: '1',
    limitPrice: null,
    underlyingClosed: false,
    stop: null,
    target: null,
    ocoGroup: null,
    leverage: 2,
    ...over,
  };
}

let n = 0;
const trade = (price: string, quantity = '10'): Trade => {
  n += 1;
  return { instrumentId: 'btc', id: `t${n}`, streamId: `${n}-0`, ts: 2000 + n, price, quantity };
};

const usdt = (e: PaperEngine, id = 'fut') => e.account(id).available['USDT'];
const num = (s: string) => dec(s).toString();
const reasons = (o: Outputs) => o.ledger.map((l) => `${l.reason}:${l.amount}`);

describe('futures accounts (ADR 029)', () => {
  it('opens a long at market: the margin and the taker fee leave the balance', () => {
    const e = engine();
    const out = e.place(order(), ctx());
    expect(out.fills).toHaveLength(1);
    expect(out.fills[0]).toMatchObject({
      side: 'buy',
      price: '100',
      quantity: '1',
      fee: '0.05',
      liquidity: 'taker',
    });
    expect(reasons(out)).toEqual(['margin:-50', 'fee:-0.05']);
    expect(usdt(e)).toBe(num('9949.95'));
    const p = e.position('fut', 'btc')!;
    expect(p).toMatchObject({
      side: 'long',
      quantity: '1',
      entryPrice: '100',
      leverage: 2,
      margin: '50',
      status: 'open',
    });
    expect(p.liquidationPrice).toBe(liquidationPrice('long', '100', 2, '0.005'));
    expect(p.liquidationPrice).toBe('50.251256281407');
    expect(out.positions?.map((x) => x.id)).toEqual([p.id]);
  });

  it('closes a long with a reduce-only order: the margin comes back with the result, less the fee', () => {
    const e = engine();
    e.place(order(), ctx());
    const out = e.place(
      order({ id: 'c1', side: 'sell', reduceOnly: true, leverage: null, quantity: '5' }),
      ctx(),
    );
    // It asked for 5 but the position held 1: it closes 1, and the rest is cancelled.
    expect(out.fills.map((f) => [f.price, f.quantity])).toEqual([['99.9', '1']]);
    expect(reasons(out)).toEqual(['margin:50', 'realised:-0.1', 'fee:-0.04995']);
    expect(usdt(e)).toBe(num('9999.80005'));
    expect(e.position('fut', 'btc')).toBeUndefined();
    const closed = out.positions!.at(-1)!;
    expect(closed).toMatchObject({ status: 'closed', quantity: '0', margin: '0', realised: '-0.1' });
    expect(out.orders.find((o) => o.id === 'c1')?.status).toBe('cancelled');
  });

  it('a short limit holds its margin and fee at the limit, and fills on a trade above it', () => {
    const e = engine();
    const placed = e.place(
      order({ side: 'sell', type: 'limit', limitPrice: '102.00', quantity: '2', leverage: 5 }),
      ctx(),
    );
    expect(placed.fills).toHaveLength(0);
    // 2 × 102 × (1/5 + 0.0005)
    expect(reasons(placed)).toEqual(['reserve:-40.902']);
    expect(e.needsBook('btc')).toBe(false);
    const filled = e.trade(trade('102.50', '5'), { health: 'ok', book: BOOK });
    expect(filled.fills.map((f) => [f.side, f.price, f.quantity, f.liquidity, f.fee])).toEqual([
      ['sell', '102', '2', 'maker', '0.0408'],
    ]);
    expect(reasons(filled)).toEqual(['release:40.902', 'margin:-40.8', 'fee:-0.0408']);
    expect(usdt(e)).toBe(num('9959.1592'));
    const p = e.position('fut', 'btc')!;
    expect(p).toMatchObject({ side: 'short', quantity: '2', entryPrice: '102', leverage: 5, margin: '40.8' });
    expect(p.liquidationPrice).toBe(liquidationPrice('short', '102', 5, '0.005'));
    expect(e.needsBook('btc')).toBe(true);
  });

  it("a short's target is a buy limit below the entry and its stop a buy above; one cancels the other", () => {
    const e = engine();
    const out = e.place(
      order({
        side: 'sell',
        leverage: 1,
        stop: { id: 's1', price: '105.00' },
        target: { id: 'g1', price: '90.00' },
        ocoGroup: 'grp',
      }),
      ctx(),
    );
    const legs = out.orders.filter((o) => o.parentId === 'o1');
    expect(legs.map((l) => [l.type, l.side, l.status, l.quantity, l.reduceOnly])).toEqual([
      ['stop', 'buy', 'open', '1', true],
      ['target', 'buy', 'open', '1', true],
    ]);
    // A trade above the target does nothing; one below it fills the target and closes the position.
    expect(e.trade(trade('95.00'), { health: 'ok', book: BOOK }).fills).toHaveLength(0);
    const hit = e.trade(trade('89.00'), { health: 'ok', book: BOOK });
    expect(hit.fills.map((f) => [f.orderId, f.side, f.price])).toEqual([['g1', 'buy', '90']]);
    expect(hit.orders.find((o) => o.id === 's1')?.status).toBe('cancelled');
    expect(hit.positions!.at(-1)).toMatchObject({ status: 'closed', realised: '9.9' });
    expect(e.liveOrders()).toHaveLength(0);
  });

  it("a long's stop sells at or below its price, against the bids", () => {
    const e = engine();
    e.place(
      order({
        leverage: 1,
        stop: { id: 's1', price: '95.00' },
        target: { id: 'g1', price: '110.00' },
        ocoGroup: 'grp',
      }),
      ctx(),
    );
    expect(e.needsBook('btc')).toBe(true);
    const out = e.trade(trade('95.00'), { health: 'ok', book: book([['94.00', '10']], [['96.00', '10']]) });
    expect(out.fills.map((f) => [f.orderId, f.side, f.price, f.liquidity])).toEqual([
      ['s1', 'sell', '94', 'taker'],
    ]);
    expect(out.orders.find((o) => o.id === 'g1')?.status).toBe('cancelled');
    expect(out.positions!.at(-1)).toMatchObject({ status: 'closed', realised: '-6' });
  });

  it('liquidates a 5× long when a trade reaches its liquidation price; the loss is its margin and no more', () => {
    const e = engine();
    e.place(
      order({
        leverage: 5,
        stop: { id: 's1', price: '70.00' },
        target: { id: 'g1', price: '150.00' },
        ocoGroup: 'grp',
      }),
      ctx(),
    );
    const p = e.position('fut', 'btc')!;
    expect(p.liquidationPrice).toBe('80.402010050251');
    expect(e.trade(trade('80.50'), { health: 'ok', book: BOOK }).fills).toHaveLength(0);
    // A gap to 70: the close fills at 70, and the loss beyond the margin is credited back.
    const out = e.trade(trade('70.00'), { health: 'ok', book: book([['70.00', '10']], [['71.00', '10']]) });
    const liq = out.orders.find((o) => o.liquidation)!;
    expect(liq).toMatchObject({
      id: `futures-liquidation:${p.id}`,
      type: 'market',
      side: 'sell',
      status: 'filled',
    });
    expect(out.orders.find((o) => o.id === 's1')?.status).toBe('cancelled');
    expect(out.orders.find((o) => o.id === 'g1')?.status).toBe('cancelled');
    expect(out.fills.map((f) => [f.price, f.quantity, f.flags])).toEqual([['70', '1', ['liquidation']]]);
    expect(reasons(out)).toEqual(['margin:20', 'realised:-30', 'fee:-0.035', 'liquidation:10.035']);
    // Its result counts the credit: −30 + 10.035 before fees, so after its fees (0.05 + 0.035) it shows
    // the 20.05 the account lost.
    expect(out.positions!.at(-1)).toMatchObject({
      status: 'liquidated',
      quantity: '0',
      realised: '-19.965',
      fees: '0.085',
    });
    // 10000 − 20 margin − 0.05 opening fee: the margin is all it lost.
    expect(usdt(e)).toBe(num('9979.95'));
    expect(e.needsBook('btc')).toBe(false);
  });

  it('liquidates at the trade price when no book is at hand, and a 1× long never', () => {
    const e = engine();
    e.place(order({ side: 'sell', leverage: 2 }), ctx());
    const p = e.position('fut', 'btc')!;
    const out = e.trade(trade(dec(p.liquidationPrice).plus(1).toString()), { health: 'ok', book: null });
    expect(out.positions!.at(-1)?.status).toBe('liquidated');
    expect(out.fills[0]?.flags).toEqual(['thin_book', 'liquidation']);
    const one = engine();
    one.place(order({ leverage: 1 }), ctx());
    expect(one.position('fut', 'btc')!.liquidationPrice).toBe('0');
    expect(one.trade(trade('0.01'), { health: 'ok', book: BOOK }).positions).toBeUndefined();
  });

  it('refuses a bad leverage, the other side, a different leverage, a close with no position, and too little balance', () => {
    const e = engine();
    const reason = (o: Outputs) => o.orders.find((x) => x.parentId === null)?.refusalReason;
    expect(reason(e.place(order({ leverage: 0 }), ctx()))).toBe('leverage');
    expect(reason(e.place(order({ leverage: 6 }), ctx()))).toBe('leverage');
    expect(reason(e.place(order({ reduceOnly: true, side: 'sell', leverage: null }), ctx()))).toBe(
      'no_position',
    );
    expect(reason(e.place(order({ instrumentId: 'cb', accountId: 'fut' }), ctx()))).toBe('not_practice_pair');
    expect(reason(e.place(order({ quantity: '1000' }), ctx()))).toBe('insufficient_balance');
    e.place(order(), ctx());
    expect(reason(e.place(order({ id: 'o2', side: 'sell' }), ctx()))).toBe('side');
    expect(reason(e.place(order({ id: 'o3', leverage: 3 }), ctx()))).toBe('leverage');
    expect(reason(e.place(order({ id: 'o4', side: 'buy', reduceOnly: true, leverage: null }), ctx()))).toBe(
      'side',
    );
    // Adding on the same side at the same leverage is fine: a limit at 101 takes the ask at 100 at
    // once, and a fill at another price moves the entry to the average.
    e.place(order({ id: 'o5', type: 'limit', limitPrice: '101.00', quantity: '1' }), ctx());
    expect(e.position('fut', 'btc')).toMatchObject({ quantity: '2', entryPrice: '100', margin: '100' });
    e.place(
      order({ id: 'o6', type: 'market', quantity: '2' }),
      ctx(book([['99.90', '10']], [['103.00', '10']])),
    );
    expect(e.position('fut', 'btc')).toMatchObject({ quantity: '4', entryPrice: '101.5', margin: '203' });
  });

  it('a reset ends open positions at no result and starts a new period', () => {
    const e = engine();
    e.place(order(), ctx());
    e.place(order({ id: 'o2', type: 'limit', limitPrice: '90.00' }), ctx());
    const out = e.reset('fut', { USDT: '10000' }, 5000);
    expect(out.orders.find((o) => o.id === 'o2')?.status).toBe('cancelled');
    expect(out.positions).toEqual([
      expect.objectContaining({ status: 'closed', quantity: '0', margin: '0', closedAt: 5000 }),
    ]);
    expect(out.ledger.filter((l) => l.reason === 'start').map((l) => [l.epoch, l.amount])).toEqual([
      [1, '10000'],
    ]);
    expect(e.account('fut')).toMatchObject({ kind: 'futures', epoch: 1, available: { USDT: '10000' } });
    expect(e.position('fut', 'btc')).toBeUndefined();
  });

  it('leaves spot accounts alone on the same pair', () => {
    const e = engine();
    e.place(
      order({ id: 'spot1', accountId: 'spot', type: 'limit', limitPrice: '99.00', leverage: null }),
      ctx(),
    );
    e.place(order({ id: 'fut1', type: 'limit', limitPrice: '99.00' }), ctx());
    const out = e.trade(trade('98.00'), { health: 'ok', book: BOOK });
    expect(out.fills.map((f) => [f.orderId, f.accountId])).toEqual([
      ['spot1', 'spot'],
      ['fut1', 'fut'],
    ]);
    expect(e.account('spot').available).toMatchObject({ BTC: '1' });
    expect(e.account('fut').available['BTC']).toBeUndefined();
    expect(e.position('fut', 'btc')?.side).toBe('long');
  });

  it('reloads positions and live orders, and goes on as before', () => {
    const a = engine();
    a.place(order({ leverage: 3, stop: { id: 's1', price: '90.00' }, target: null, ocoGroup: 'grp' }), ctx());
    const b = new PaperEngine({
      rules: (id) => RULES[id],
      fees: () => ({ maker: '0.001', taker: '0.001' }),
      fillId: (orderId, k) => `${orderId}#${k}`,
      futures: () => CONFIG,
      nameId: (name) => name,
    });
    b.load([a.account('fut')], a.liveOrders(), a.openPositions());
    const t = trade('89.00');
    const fresh = book([['89.00', '10']], [['90.00', '10']]);
    expect(b.trade(t, { health: 'ok', book: fresh }).fills.map(fillDigestLine)).toEqual(
      a.trade(t, { health: 'ok', book: fresh }).fills.map(fillDigestLine),
    );
    expect(b.account('fut')).toEqual(a.account('fut'));
  });

  it('property: the ledger is the balance, the balance never goes negative, and replays agree', () => {
    const op = fc.oneof(
      fc.record({
        k: fc.constant('open' as const),
        side: fc.constantFrom('buy' as const, 'sell' as const),
        limit: fc.option(fc.integer({ min: 90, max: 110 }), { nil: null }),
        qty: fc.integer({ min: 1, max: 40 }),
        leverage: fc.integer({ min: 1, max: 5 }),
        stop: fc.boolean(),
      }),
      fc.record({ k: fc.constant('close' as const), qty: fc.integer({ min: 1, max: 40 }) }),
      fc.record({ k: fc.constant('trade' as const), price: fc.integer({ min: 40, max: 160 }) }),
      fc.record({ k: fc.constant('cancel' as const) }),
    );
    fc.assert(
      fc.property(fc.array(op, { minLength: 1, maxLength: 40 }), (ops) => {
        const run = () => {
          const e = engine();
          const ledger: LedgerEntry[] = [];
          const lines: string[] = [];
          let positions: EnginePosition[] = [];
          let k = 0;
          for (const o of ops) {
            k += 1;
            const id = `x${k}`;
            let out: Outputs;
            const p = e.position('fut', 'btc');
            if (o.k === 'open') {
              const side = p ? (p.side === 'long' ? 'buy' : 'sell') : o.side;
              const leverage = p ? p.leverage : o.leverage;
              const price = o.limit ?? 100;
              const stopPrice = side === 'buy' ? price - 15 : price + 15;
              out = e.place(
                order({
                  id,
                  side,
                  leverage,
                  type: o.limit === null ? 'market' : 'limit',
                  limitPrice: o.limit === null ? null : `${o.limit}.00`,
                  quantity: (o.qty / 10).toString(),
                  stop: o.stop ? { id: `${id}s`, price: `${stopPrice}.00` } : null,
                  ocoGroup: o.stop ? `${id}g` : null,
                }),
                ctx(),
              );
            } else if (o.k === 'close') {
              if (!p) continue;
              out = e.place(
                order({
                  id,
                  side: p.side === 'long' ? 'sell' : 'buy',
                  reduceOnly: true,
                  leverage: null,
                  quantity: (o.qty / 10).toString(),
                }),
                ctx(),
              );
            } else if (o.k === 'trade') {
              const t: Trade = {
                instrumentId: 'btc',
                id: id,
                streamId: `${k}-0`,
                ts: k,
                price: `${o.price}.00`,
                quantity: '3',
              };
              const level = `${o.price}.00`;
              out = e.trade(t, { health: 'ok', book: book([[level, '100']], [[level, '100']]) });
            } else {
              const live = e.liveOrders()[0];
              if (!live) continue;
              out = e.cancel(live.id);
            }
            ledger.push(...out.ledger);
            lines.push(...out.fills.map(fillDigestLine));
            if (out.positions) positions = out.positions;
            const available = dec(usdt(e) ?? '0');
            const summed = ledger
              .filter((l) => l.epoch === 0)
              .reduce((s, l) => s.plus(l.amount), dec('10000'));
            if (!available.eq(summed))
              throw new Error(`ledger ${summed.toString()} ≠ balance ${available.toString()}`);
            if (available.lt(0)) throw new Error(`negative balance ${available.toString()}`);
          }
          // What the account holds adds up: free + held by orders + margin = start − fees + results + credits.
          const held = e.liveOrders().reduce((s, o) => s.plus(o.reserved), dec(0));
          const margin = e.openPositions().reduce((s, p) => s.plus(p.margin), dec(0));
          const total = (r: string) =>
            ledger.filter((l) => l.reason === r).reduce((s, l) => s.plus(l.amount), dec(0));
          const expected = dec('10000').plus(total('fee')).plus(total('realised')).plus(total('liquidation'));
          const actual = dec(usdt(e) ?? '0')
            .plus(held)
            .plus(margin);
          if (!actual.eq(expected)) throw new Error(`holdings ${actual.toString()} ≠ ${expected.toString()}`);
          return { lines, positions, account: e.account('fut') };
        };
        expect(run()).toEqual(run());
      }),
      { numRuns: 200 },
    );
  });
});

describe('futures accounts: the less common paths (ADR 029)', () => {
  const reason = (o: Outputs) => o.orders.find((x) => x.parentId === null)?.refusalReason;

  it('loads what is live only, and an account without starting balances', () => {
    const e = new PaperEngine({
      rules: (id) => RULES[id],
      fees: () => CONFIG.fees,
      fillId: (o, k) => `${o}#${k}`,
    });
    e.load(
      [{ id: 'f', kind: 'futures', venue: 'binance', epoch: 2, available: { USDT: '5' } }],
      [
        {
          ...e.liveOrders()[0]!,
          id: 'gone',
          accountId: 'f',
          instrumentId: 'btc',
          side: 'buy',
          type: 'limit',
          quantity: '1',
          limitPrice: '1',
          stopPrice: null,
          status: 'filled',
          filled: '1',
          filledValue: '1',
          reserved: '0',
          parentId: null,
          ocoGroup: null,
          acceptedAfterTrade: '0-0',
          seq: 7,
          refusalReason: null,
          underlyingClosed: false,
          fillCount: 1,
        },
      ],
      [
        {
          id: 'old',
          accountId: 'f',
          instrumentId: 'btc',
          epoch: 1,
          side: 'long',
          quantity: '0',
          entryPrice: '1',
          leverage: 1,
          margin: '0',
          liquidationPrice: '0',
          status: 'closed',
          realised: '0',
          fees: '0',
          openedAt: 1,
          closedAt: 2,
        },
      ],
    );
    expect(e.account('f')).toEqual({
      id: 'f',
      kind: 'futures',
      venue: 'binance',
      epoch: 2,
      available: { USDT: '5' },
    });
    expect(e.liveOrders()).toEqual([]);
    expect(e.openPositions()).toEqual([]);
    expect(e.futuresConfig()).toEqual({
      fees: { maker: '0.0002', taker: '0.0005' },
      maintenanceMarginRate: '0.005',
    });
  });

  it('refuses on unsound data, an empty book, too many orders, and a live opening order on the other side', () => {
    const e = engine();
    expect(reason(e.place(order(), { ...ctx(), health: 'data_gap' }))).toBe('data_gap');
    expect(reason(e.place(order(), ctx(book([], []))))).toBe('no_market');
    expect(reason(e.place(order({ type: 'limit', limitPrice: '100.001' }), ctx()))).toBe('price_step');
    const tight = new PaperEngine({
      rules: (id) => RULES[id],
      fees: () => CONFIG.fees,
      fillId: (o, k) => `${o}#${k}`,
      maxOpenOrders: 2,
    });
    tight.load([{ id: 'fut', kind: 'futures', venue: 'binance', epoch: 0, available: { USDT: '10000' } }]);
    expect(
      reason(
        tight.place(
          order({
            type: 'limit',
            limitPrice: '90.00',
            stop: { id: 's', price: '80.00' },
            target: { id: 't', price: '120.00' },
            ocoGroup: 'g',
          }),
          ctx(),
        ),
      ),
    ).toBe('too_many_open_orders');
    e.place(order({ id: 'rest', type: 'limit', limitPrice: '90.00' }), ctx());
    expect(
      reason(e.place(order({ id: 'x1', side: 'sell', type: 'limit', limitPrice: '110.00' }), ctx())),
    ).toBe('side');
    expect(reason(e.place(order({ id: 'x2', type: 'limit', limitPrice: '91.00', leverage: 3 }), ctx()))).toBe(
      'leverage',
    );
    expect(reason(e.place(order({ id: 'x3', leverage: 2.5 }), ctx()))).toBe('leverage');
  });

  it('a limit with no book rests whole; a partly filled entry keeps its stop and target when cancelled', () => {
    const e = engine();
    const resting = e.place(order({ type: 'limit', limitPrice: '101.00', quantity: '2' }), ctx(null));
    expect(resting.fills).toEqual([]);
    // 2 × 101 × (1/2 + 0.0005)
    expect(e.liveOrders().map((o) => o.reserved)).toEqual(['101.101']);
    expect(e.cancel('o1').ledger.map((l) => l.reason)).toEqual(['release']);
    expect(e.cancel('nothing')).toEqual({ orders: [], fills: [], ledger: [] });
    // 1 of 3 trades at once against the 1 at 100.00; the rest waits, and its legs follow what filled.
    const thin = book([['99.90', '10']], [['100.00', '1']]);
    e.place(
      order({
        id: 'p',
        type: 'limit',
        limitPrice: '100.00',
        quantity: '3',
        stop: { id: 's', price: '90.00' },
        target: { id: 't', price: '120.00' },
        ocoGroup: 'g',
      }),
      ctx(thin),
    );
    expect(
      e
        .liveOrders()
        .filter((o) => o.parentId === 'p')
        .map((o) => [o.type, o.quantity, o.status]),
    ).toEqual([
      ['stop', '1', 'open'],
      ['target', '1', 'open'],
    ]);
    const cancelled = e.cancel('p');
    expect(cancelled.orders.map((o) => [o.id, o.status])).toEqual([['p', 'cancelled']]);
    // Cancelling one leg cancels its pair.
    expect(
      e
        .cancel('s')
        .orders.map((o) => [o.id, o.status])
        .sort(),
    ).toEqual([
      ['s', 'cancelled'],
      ['t', 'cancelled'],
    ]);
    expect(e.position('fut', 'btc')).toMatchObject({ quantity: '1' });
  });

  it('a short’s stop buys at or above its price, against the asks', () => {
    const e = engine();
    e.place(
      order({ side: 'sell', leverage: 1, stop: { id: 's1', price: '105.00' }, target: null, ocoGroup: 'g' }),
      ctx(),
    );
    expect(e.trade(trade('104.00'), { health: 'ok', book: BOOK }).fills).toEqual([]);
    // No book at hand: nothing to fill against, it waits.
    expect(e.trade(trade('105.00'), { health: 'ok', book: null }).fills).toEqual([]);
    const out = e.trade(trade('105.00'), {
      health: 'ok',
      book: book([['104.00', '10']], [['105.50', '10']]),
    });
    expect(out.fills.map((f) => [f.orderId, f.side, f.price])).toEqual([['s1', 'buy', '105.5']]);
    expect(out.positions!.at(-1)).toMatchObject({ status: 'closed', realised: '-5.6' });
  });

  it('shares a trade between resting orders, best price first, and ignores trades on unsound data', () => {
    const e = engine();
    e.place(order({ id: 'a', type: 'limit', limitPrice: '99.00', quantity: '1' }), ctx());
    e.place(order({ id: 'b', type: 'limit', limitPrice: '99.50', quantity: '1' }), ctx());
    e.place(order({ id: 'c', type: 'limit', limitPrice: '99.50', quantity: '1' }), ctx());
    expect(e.trade(trade('98.00', '5'), { health: 'data_delayed', book: BOOK })).toEqual({
      orders: [],
      fills: [],
      ledger: [],
    });
    const out = e.trade(trade('98.00', '1.5'), { health: 'ok', book: BOOK });
    expect(out.fills.map((f) => [f.orderId, f.quantity])).toEqual([
      ['b', '1'],
      ['c', '0.5'],
    ]);
    // A reduce-only limit fills at most what the position holds; the rest is cancelled when it closes.
    e.place(
      order({
        id: 'r',
        side: 'sell',
        type: 'limit',
        limitPrice: '101.00',
        quantity: '9',
        reduceOnly: true,
        leverage: null,
      }),
      ctx(),
    );
    const closing = e.trade(trade('102.00', '20'), { health: 'ok', book: BOOK });
    expect(closing.fills.map((f) => [f.orderId, f.quantity])).toEqual([['r', '1.5']]);
    expect(closing.orders.find((o) => o.id === 'r')?.status).toBe('cancelled');
    expect(e.position('fut', 'btc')).toBeUndefined();
    // Order 'a' still rests and opens a new position later.
    expect(e.trade(trade('98.50', '1'), { health: 'ok', book: BOOK }).positions?.[0]).toMatchObject({
      status: 'open',
      quantity: '1',
    });
  });
});
