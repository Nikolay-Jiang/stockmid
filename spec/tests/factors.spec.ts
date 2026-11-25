import {
    ALL_FACTORS,
    Bar,
    BarSeries,
    computeFactor,
    createConfig,
    createFactorConfig,
    factorConfigHash,
} from '@services/simtrade/evaluation';

function makeBar(day: string, close: number, volume: number = 100, atr: number | null = 1): Bar {
    return {
        stockCode: 'sz000001',
        dateKey: day,
        open: close,
        close,
        high: close,
        low: close,
        volume,
        amount: close * volume * 100,
        vwap: close,
        rsi7: 40,
        rsi14: 40,
        bb: 0.5,
        width: 0.2,
        prevClose: null,
        atr14: atr,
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

describe('factor definitions', () => {
    it('computes reversal as the negative past return.', () => {
        const closes = [10, 10, 10, 10, 10, 12];
        const series = makeSeries(closes.map((close, index) => makeBar(`2024-01-0${index + 1}`, close)));
        const value = computeFactor(series, 5, 'rev_5');
        expect(value).toBeCloseTo(-0.2, 6);
    });

    it('computes the five-day volume ratio without using today volume in the average.', () => {
        const volumes = [100, 100, 100, 100, 100, 200];
        const series = makeSeries(volumes.map((volume, index) => makeBar(`2024-01-0${index + 1}`, 10, volume)));
        const value = computeFactor(series, 5, 'vol_ratio_5');
        expect(value).toBeCloseTo(2, 6);
    });

    it('computes MA20 distance as negative distance below the average.', () => {
        const closes = new Array(20).fill(10);
        const series = makeSeries(closes.map((close, index) => makeBar(`2024-02-${String(index + 1).padStart(2, '0')}`, close)));
        expect(computeFactor(series, 19, 'dist_ma20')).toBeCloseTo(0, 6);
    });

    it('computes low-volatility ATR as negative ATR percent.', () => {
        const bars = new Array(14).fill(null).map((_, index) => makeBar(`2024-03-${String(index + 1).padStart(2, '0')}`, 10, 100, 1));
        const series = makeSeries(bars);
        expect(computeFactor(series, 13, 'atr_pct_low')).toBeCloseTo(-0.1, 6);
    });

    it('returns null when history is insufficient.', () => {
        const series = makeSeries([makeBar('2024-01-02', 10), makeBar('2024-01-03', 10)]);
        expect(computeFactor(series, 1, 'mom_20')).toBeNull();
    });

    it('keeps all P0 factors registered.', () => {
        expect(ALL_FACTORS).toContain('rev_5');
        expect(ALL_FACTORS).toContain('vol_ratio_5');
        expect(ALL_FACTORS).toContain('amount_20');
        expect(ALL_FACTORS).toContain('dist_ma20');
        expect(ALL_FACTORS).toContain('atr_pct_low');
    });
});

describe('factor config', () => {
    it('builds a default P0 config and hashes factor selection.', () => {
        const base = createFactorConfig({ startDay: '2023-01-01', endDay: '2026-11-20' });
        expect(base.factors.length).toBeGreaterThanOrEqual(6);
        expect(base.quantiles).toBe(5);
        const changed = createFactorConfig({
            startDay: '2023-01-01',
            endDay: '2026-11-20',
            factors: ['rev_5'],
        });
        expect(factorConfigHash(base)).not.toBe(factorConfigHash(changed));
    });

    it('rejects invalid quantiles.', () => {
        expect(() => createFactorConfig({
            startDay: '2023-01-01',
            endDay: '2026-11-20',
            quantiles: 1,
        })).toThrow();
    });
});

describe('Q5 filter config', () => {
    it('is disabled by default.', () => {
        const config = createConfig({ startDay: '2023-01-01', endDay: '2026-11-20' });
        expect(config.q5Factors).toEqual([]);
        expect(config.q5Quantile).toBeCloseTo(0.2, 6);
        expect(config.q5Mode).toBe('any');
    });

    it('accepts a known factor and rejects an unknown one.', () => {
        const config = createConfig({
            startDay: '2023-01-01',
            endDay: '2026-11-20',
            q5Factors: ['rev_20', 'price_low'],
        });
        expect(config.q5Factors).toEqual(['rev_20', 'price_low']);
        expect(() => createConfig({
            startDay: '2023-01-01',
            endDay: '2026-11-20',
            q5Factors: ['unknown' as never],
        })).toThrow();
    });

    it('rejects an out-of-range quantile.', () => {
        expect(() => createConfig({
            startDay: '2023-01-01',
            endDay: '2026-11-20',
            q5Quantile: 0.6,
        })).toThrow();
    });
});
