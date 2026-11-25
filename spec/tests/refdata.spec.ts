import {
    Bar,
    BarSeries,
    computeFactor,
    createFactorConfig,
    createRefData,
    factorConfigHash,
} from '@services/simtrade/evaluation';
import { toSecuCode, toStockCode } from '@repos/refdata-repo';

function makeBar(day: string, close: number, extra: Partial<Bar> = {}): Bar {
    return {
        stockCode: 'sz000001',
        dateKey: day,
        open: close,
        close,
        high: close,
        low: close,
        volume: 100,
        amount: close * 100 * 100,
        vwap: close,
        rsi7: 40,
        rsi14: 40,
        bb: 0.5,
        width: 0.2,
        prevClose: null,
        atr14: 1,
        oneWordLimitUp: false,
        oneWordLimitDown: false,
        gapAnomaly: false,
        adjFactor: 1,
        adjOpen: close,
        adjClose: close,
        adjHigh: close,
        adjLow: close,
        divYield: NaN,
        floatShares: null,
        floatMktcap: null,
        turnover: NaN,
        industry: null,
        indices: [],
        ...extra,
    };
}

function makeSeries(bars: Bar[]): BarSeries {
    const byDate = new Map<string, Bar>();
    const indexByDate = new Map<string, number>();
    bars.forEach((bar, index) => {
        byDate.set(bar.dateKey, bar);
        indexByDate.set(bar.dateKey, index);
    });
    return { bars, byDate, indexByDate };
}

function makeRefData(options: {
    adjust?: Array<{ date: string; factor: number; cashDividend: number }>;
    shares?: Array<{ date: string; totalShares: number | null; floatShares: number | null }>;
    industry?: { l1: string | null; l2: string | null; l3: string | null };
    indices?: string[];
    st?: boolean;
}) {
    return createRefData({
        adjust: new Map([['sz000001', options.adjust ?? []]]),
        shares: new Map([['sz000001', options.shares ?? []]]),
        industry: new Map(options.industry ? [['sz000001', options.industry]] : []),
        indices: new Map([['sz000001', new Set(options.indices ?? [])]]),
        stCodes: new Set(options.st ? ['sz000001'] : []),
    });
}

describe('ref data attach', () => {
    it('applies the cumulative adjustment factor from the event date onward.', () => {
        const ref = makeRefData({ adjust: [{ date: '2024-01-03', factor: 1.1, cashDividend: 1 }] });
        const bars = [makeBar('2024-01-02', 10), makeBar('2024-01-03', 10)];
        ref.attach(bars);
        expect(bars[0].adjFactor).toBe(1);
        expect(bars[0].adjClose).toBe(10);
        expect(bars[1].adjFactor).toBeCloseTo(1.1, 8);
        expect(bars[1].adjClose).toBeCloseTo(11, 8);
    });

    it('attaches float shares, market cap, turnover, industry and indices.', () => {
        const ref = makeRefData({
            shares: [{ date: '2024-01-01', totalShares: 1e9, floatShares: 5e8 }],
            industry: { l1: '金融', l2: '银行', l3: '股份制银行' },
            indices: ['000300'],
        });
        const bars = [makeBar('2024-01-02', 10)];
        ref.attach(bars);
        expect(bars[0].floatShares).toBe(5e8);
        expect(bars[0].floatMktcap).toBeCloseTo(5e9, 4);
        expect(bars[0].turnover).toBeCloseTo(100 * 100 / 5e8, 12);
        expect(bars[0].industry).toBe('金融');
        expect(bars[0].indices).toEqual(['000300']);
    });

    it('sums cash dividends over the trailing 12 months into dividend yield.', () => {
        const ref = makeRefData({
            adjust: [
                { date: '2023-06-01', factor: 1.0, cashDividend: 0.5 },
                { date: '2023-12-01', factor: 1.0, cashDividend: 0.2 },
                { date: '2024-06-01', factor: 1.0, cashDividend: 0.3 },
            ],
        });
        const bars = [makeBar('2024-07-01', 10)];
        ref.attach(bars);
        // 2023-12-01 与 2024-06-01，共 0.5 元
        expect(bars[0].divYield).toBeCloseTo(0.05, 8);
    });

    it('exposes factor and float share lookups by date.', () => {
        const ref = makeRefData({
            adjust: [{ date: '2024-01-03', factor: 1.2, cashDividend: 0 }],
            shares: [{ date: '2024-01-02', totalShares: 1e9, floatShares: 4e8 }],
        });
        expect(ref.factorAt('sz000001', '2024-01-02')).toBe(1);
        expect(ref.factorAt('sz000001', '2024-01-03')).toBeCloseTo(1.2, 8);
        expect(ref.floatSharesAt('sz000001', '2024-01-01')).toBeNull();
        expect(ref.floatSharesAt('sz000001', '2024-01-05')).toBe(4e8);
        expect(ref.isSt('sz000001')).toBe(false);
    });
});

describe('price mode', () => {
    function adjustedSeries(): BarSeries {
        const bars: Bar[] = [];
        for (let index = 0; index < 21; index++) {
            const adjClose = 10;
            const rawClose = index < 10 ? 11 : index === 20 ? 10 : 11;
            const day = `2024-01-${String(index + 1).padStart(2, '0')}`;
            bars.push(makeBar(day, rawClose, {
                adjClose,
                adjOpen: adjClose,
                adjHigh: adjClose,
                adjLow: adjClose,
            }));
        }
        return makeSeries(bars);
    }

    it('uses adjusted closes for reversal when mode=adj.', () => {
        const series = adjustedSeries();
        const raw = computeFactor(series, 20, 'rev_20', 'raw');
        const adj = computeFactor(series, 20, 'rev_20', 'adj');
        expect(raw).toBeCloseTo(-(10 / 11 - 1), 8);
        expect(adj).toBeCloseTo(0, 8);
    });

    it('always uses the raw close for the low price factor.', () => {
        const series = adjustedSeries();
        expect(computeFactor(series, 20, 'price_low', 'adj')).toBe(-10);
    });
});

describe('new factors', () => {
    it('computes small cap score from float market cap.', () => {
        const bars = [makeBar('2024-01-02', 10, { floatMktcap: 1e9 })];
        const value = computeFactor(makeSeries(bars), 0, 'mktcap_low');
        expect(value).toBeCloseTo(-Math.log(1e9), 8);
    });

    it('computes twenty day average turnover as a negative score.', () => {
        const bars: Bar[] = [];
        for (let index = 0; index < 20; index++) {
            const day = `2024-02-${String(index + 1).padStart(2, '0')}`;
            bars.push(makeBar(day, 10, { turnover: 0.01 }));
        }
        const value = computeFactor(makeSeries(bars), 19, 'turnover_20_low');
        expect(value).toBeCloseTo(-0.01, 8);
    });

    it('returns dividend yield directly.', () => {
        const bars = [makeBar('2024-01-02', 10, { divYield: 0.03 })];
        expect(computeFactor(makeSeries(bars), 0, 'div_yield')).toBeCloseTo(0.03, 8);
    });

    it('keeps cross section factors empty before the daily fill.', () => {
        const bars = [makeBar('2024-01-02', 10)];
        expect(computeFactor(makeSeries(bars), 0, 'sector_mom_20')).toBeNull();
        expect(computeFactor(makeSeries(bars), 0, 'rel_rev_20')).toBeNull();
    });
});

describe('factor config', () => {
    it('defaults to adjusted prices and no neutralization.', () => {
        const config = createFactorConfig({ startDay: '2024-01-01', endDay: '2024-12-31' });
        expect(config.priceMode).toBe('adj');
        expect(config.universe).toBe('all');
        expect(config.neutralize).toBe('none');
        expect(config.excludeSt).toBe(false);
    });

    it('changes the cache hash when the price mode changes.', () => {
        const adj = createFactorConfig({ startDay: '2024-01-01', endDay: '2024-12-31' });
        const raw = createFactorConfig({
            startDay: '2024-01-01', endDay: '2024-12-31', priceMode: 'raw',
        });
        expect(factorConfigHash(adj)).not.toBe(factorConfigHash(raw));
    });
});

describe('refdata code mapping', () => {
    it('maps exchange codes to eastmoney secucode.', () => {
        expect(toSecuCode('sh600000')).toBe('600000.SH');
        expect(toSecuCode('sz000001')).toBe('000001.SZ');
        expect(toSecuCode('bj430047')).toBeNull();
    });

    it('maps numeric codes to exchange codes.', () => {
        expect(toStockCode('600000')).toBe('sh600000');
        expect(toStockCode('300750')).toBe('sz300750');
        expect(toStockCode('000001')).toBe('sz000001');
        expect(toStockCode('920002')).toBeNull();
    });
});
