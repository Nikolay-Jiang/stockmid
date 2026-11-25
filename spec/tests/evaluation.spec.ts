import {
    Bar,
    BarSeries,
    EntryResult,
    MarketState,
    bootstrapMeanCI,
    calcReturn,
    createConfig,
    detectLegacyW,
    detectWv2,
    evaluateExit,
    matchesWv2Filter,
    resolveEntry,
    resolveMarketMode,
    stats,
} from '@services/simtrade/evaluation';

function makeBar(day: string, close: number, high: number, low: number, open: number = close, atr: number | null = 1): Bar {
    return {
        stockCode: 'sz000001',
        dateKey: day,
        open,
        close,
        high,
        low,
        volume: 1000,
        amount: close * 1000 * 100,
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
        adjOpen: open,
        adjClose: close,
        adjHigh: high,
        adjLow: low,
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

function makeEntry(entryIndex: number, entryDateKey: string, price: number): EntryResult {
    return {
        mode: 'close',
        entryDateKey,
        entryIndex,
        price,
        fallback: false,
        eligible: true,
    };
}

describe('evaluation cost', () => {
    it('deducts commission, stamp duty, transfer fee and slippage.', () => {
        const config = createConfig({ startDay: '2024-01-01', endDay: '2024-01-31' });
        const result = calcReturn(10, 11, '2024-01-02', '2024-01-09', config);
        expect(result.grossReturn).toBeCloseTo(10, 4);
        expect(result.netReturn).toBeLessThan(result.grossReturn);
        expect(result.netReturn).toBeGreaterThan(9);
    });

    it('uses the higher stamp duty before the 2023-08-28 change.', () => {
        const config = createConfig({ startDay: '2022-01-01', endDay: '2022-12-31' });
        const before = calcReturn(10, 11, '2022-06-01', '2022-06-08', config);
        const after = calcReturn(10, 11, '2024-06-01', '2024-06-08', config);
        expect(before.netReturn).toBeLessThan(after.netReturn);
    });
});

describe('evaluation exit rules', () => {
    const calendar = ['2024-01-02', '2024-01-03', '2024-01-04', '2024-01-05'];
    const series = makeSeries([
        makeBar(calendar[0], 10, 12, 8),
        makeBar(calendar[1], 10.5, 10.6, 10.2),
        makeBar(calendar[2], 11, 11.2, 10.4),
        makeBar(calendar[3], 11.5, 11.6, 11.1),
    ]);

    it('returns the fixed-horizon close and ignores entry-day extremes.', () => {
        const config = createConfig({ startDay: '2024-01-01', endDay: '2024-01-31' });
        const entry = makeEntry(0, calendar[0], 10);
        const result = evaluateExit({
            entry,
            series,
            calendar,
            horizon: 2,
            exitRule: { name: 'fixed' },
            config,
        });

        expect(result.exitDateKey).toBe(calendar[2]);
        expect(result.exitPrice).toBeCloseTo(11, 4);
        expect(result.grossReturn).toBeCloseTo(10, 4);
        expect(result.mfe).toBeCloseTo(12, 4);
        expect(result.mae).toBeCloseTo(2, 4);
    });

    it('takes profit when the target is touched.', () => {
        const config = createConfig({ startDay: '2024-01-01', endDay: '2024-01-31' });
        const entry = makeEntry(0, calendar[0], 10);
        const result = evaluateExit({
            entry,
            series,
            calendar,
            horizon: 3,
            exitRule: { name: 'tp3sl2', takeProfitPct: 3, stopLossPct: 2 },
            config,
        });

        expect(result.exitReason).toBe('tp');
        expect(result.exitPrice).toBeCloseTo(10.3, 4);
        expect(result.exitDateKey).toBe(calendar[1]);
    });

    it('assumes stop-loss first when TP and SL hit on the same day.', () => {
        const config = createConfig({ startDay: '2024-01-01', endDay: '2024-01-31' });
        const both = makeSeries([
            makeBar(calendar[0], 10, 12, 8),
            makeBar(calendar[1], 10.5, 10.6, 9.7),
            makeBar(calendar[2], 11, 11.2, 10.4),
        ]);
        const result = evaluateExit({
            entry: makeEntry(0, calendar[0], 10),
            series: both,
            calendar,
            horizon: 2,
            exitRule: { name: 'tp3sl2', takeProfitPct: 3, stopLossPct: 2 },
            config,
        });

        expect(result.exitReason).toBe('sl');
        expect(result.exitPrice).toBeCloseTo(9.8, 4);
    });

    it('uses previous-bar ATR for the ATR exit rule.', () => {
        const config = createConfig({ startDay: '2024-01-01', endDay: '2024-01-31' });
        const seriesWithAtr = makeSeries([
            makeBar(calendar[0], 10, 10.2, 9.8, 10, 1),
            makeBar(calendar[1], 10, 10.2, 9.8, 10, 1),
            makeBar(calendar[2], 11.6, 11.7, 11.4),
            makeBar(calendar[3], 11.8, 11.9, 11.7),
        ]);
        const result = evaluateExit({
            entry: makeEntry(1, calendar[1], 10),
            series: seriesWithAtr,
            calendar,
            horizon: 2,
            exitRule: { name: 'atr', atrTakeProfit: 1.5, atrStopLoss: 1 },
            config,
        });

        expect(result.exitReason).toBe('tp');
        expect(result.exitPrice).toBeCloseTo(11.5, 4);
    });

    it('marks missing forward data as incomplete.', () => {
        const config = createConfig({ startDay: '2024-01-01', endDay: '2024-01-31' });
        const result = evaluateExit({
            entry: makeEntry(3, calendar[3], 10),
            series,
            calendar,
            horizon: 5,
            exitRule: { name: 'fixed' },
            config,
        });

        expect(result.incomplete).toBeTrue();
    });
});

describe('evaluation entry and market rule', () => {
    const calendar = ['2024-01-02', '2024-01-03'];
    const series = makeSeries([
        makeBar(calendar[0], 10, 10.2, 9.8),
        makeBar(calendar[1], 10.5, 10.6, 10.2, 10.4),
    ]);

    it('uses the 10:30 daylog price for morning entry.', () => {
        const config = createConfig({ startDay: '2024-01-01', endDay: '2024-01-31' });
        const daylog = new Map([['sz000001', {
            stockCode: 'sz000001',
            dateKey: calendar[0],
            price1030: 10.1,
            price1400: 10.0,
            open: 10,
            prevClose: 9.9,
            volume: 1000,
        }]]);
        const entry = resolveEntry({
            stockCode: 'sz000001',
            signalDate: calendar[0],
            mode: 'morning_1030',
            series,
            calendar,
            calendarIndex: new Map(calendar.map((day, index) => [day, index])),
            daylog,
            market: undefined,
            config,
        });

        expect(entry.eligible).toBeTrue();
        expect(entry.price).toBeCloseTo(10.1, 4);
    });

    it('uses next-day open for next_open.', () => {
        const config = createConfig({ startDay: '2024-01-01', endDay: '2024-01-31' });
        const entry = resolveEntry({
            stockCode: 'sz000001',
            signalDate: calendar[0],
            mode: 'next_open',
            series,
            calendar,
            calendarIndex: new Map(calendar.map((day, index) => [day, index])),
            daylog: undefined,
            market: undefined,
            config,
        });

        expect(entry.entryDateKey).toBe(calendar[1]);
        expect(entry.price).toBeCloseTo(10.4, 4);
    });

    it('uses the same-day open for pre-open signals.', () => {
        const config = createConfig({ startDay: '2024-01-01', endDay: '2024-01-31' });
        const entry = resolveEntry({
            stockCode: 'sz000001',
            signalDate: calendar[0],
            mode: 'same_open',
            series,
            calendar,
            calendarIndex: new Map(calendar.map((day, index) => [day, index])),
            daylog: undefined,
            market: undefined,
            config,
        });

        expect(entry.entryDateKey).toBe(calendar[0]);
        expect(entry.price).toBeCloseTo(10, 4);
    });

    it('falls back to the day close when the signal price is obviously wrong.', () => {
        const config = createConfig({ startDay: '2024-01-01', endDay: '2024-01-31' });
        const entry = resolveEntry({
            stockCode: 'sz000001',
            signalDate: calendar[0],
            mode: 'signal',
            signalPrice: 2.2,
            series,
            calendar,
            calendarIndex: new Map(calendar.map((day, index) => [day, index])),
            daylog: undefined,
            market: undefined,
            config,
        });

        expect(entry.eligible).toBeTrue();
        expect(entry.fallback).toBeTrue();
        expect(entry.price).toBeCloseTo(10, 4);
    });

    it('rejects one-word limit-up entries.', () => {
        const config = createConfig({ startDay: '2024-01-01', endDay: '2024-01-31' });
        const limitUp = makeSeries([makeBar(calendar[0], 11, 11, 11, 11)]);
        limitUp.bars[0].oneWordLimitUp = true;
        const entry = resolveEntry({
            stockCode: 'sz000001',
            signalDate: calendar[0],
            mode: 'close',
            series: limitUp,
            calendar,
            calendarIndex: new Map(calendar.map((day, index) => [day, index])),
            daylog: undefined,
            market: undefined,
            config,
        });

        expect(entry.eligible).toBeFalse();
        expect(entry.excludeReason).toBe('limit_up_entry');
    });

    it('resolves strong mornings, weak afternoons and missing data.', () => {
        const config = createConfig({ startDay: '2024-01-01', endDay: '2024-01-31' });
        const strong: MarketState = {
            dateKey: calendar[0],
            breadth1030: 0.6,
            breadth1400: 0.6,
            indexRet1030: 0.01,
            indexRet1400: 0.01,
            regime: 'bull',
        };
        const weak: MarketState = {
            dateKey: calendar[0],
            breadth1030: 0.4,
            breadth1400: 0.3,
            indexRet1030: -0.01,
            indexRet1400: -0.01,
            regime: 'bear',
        };

        expect(resolveMarketMode(strong, config).mode).toBe('morning_1030');
        expect(resolveMarketMode(weak, config).mode).toBe('next_open');
        expect(resolveMarketMode(undefined, config)).toEqual({ mode: 'afternoon_close', fallback: true });
    });
});

describe('W v2 detector', () => {
    function wv2Series(): BarSeries {
        const bars: Bar[] = [];
        for (let index = 0; index < 31; index++) {
            const day = `2024-01-${String(index + 1).padStart(2, '0')}`;
            const close = 22;
            const bar = makeBar(day, close, close + 0.2, close - 0.2, close);
            bar.rsi7 = 50;
            bar.rsi14 = 50;
            bar.volume = 1000;
            bars.push(bar);
        }
        const set = (index: number, close: number, high: number, low: number, rsi7: number, volume: number) => {
            bars[index].close = close;
            bars[index].high = high;
            bars[index].low = low;
            bars[index].rsi7 = rsi7;
            bars[index].volume = volume;
        };
        set(10, 19.8, 20, 19.5, 25, 1000);
        set(11, 20.5, 20.8, 19.8, 35, 1000);
        set(12, 21, 21.2, 20.5, 40, 1000);
        set(13, 21.1, 21.2, 20.6, 40, 1000);
        set(14, 20.8, 21, 20.4, 38, 1000);
        set(15, 19.9, 20.1, 19.6, 28, 1000);
        for (let index = 16; index <= 30; index++) {
            set(index, 20.2 + (index - 16) * 0.08, 20.4 + (index - 16) * 0.08, 20 + (index - 16) * 0.08, 45, 1000);
        }
        set(30, 21.5, 21.6, 21.3, 50, 2000);
        return makeSeries(bars);
    }

    it('detects a structured double-bottom with volume and trend confirmation.', () => {
        const series = wv2Series();
        const signal = detectWv2(series, '2024-01-31');
        expect(signal).not.toBeNull();
        expect(signal?.stockCode).toBe('sz000001');
        expect(signal?.v2Score).toBeGreaterThan(0);
    });

    it('passes an old-W signal through the v2 filter when structure and trend are valid.', () => {
        const series = wv2Series();
        const signal = {
            predictKey: 'test',
            stockCode: 'sz000001',
            predictTime: new Date('2024-01-31T09:40:00+08:00'),
            dateKey: '2024-01-31',
            price: 21.5,
            rsi7: 50,
            rsi14: 50,
            type: 'W',
            memo: '',
        };
        expect(matchesWv2Filter(signal, series)).toBeTrue();
    });

    it('rejects a flat series without a double bottom.', () => {
        const bars = Array.from({ length: 31 }, (_, index) => {
            const day = `2024-02-${String(index + 1).padStart(2, '0')}`;
            return makeBar(day, 10, 10.1, 9.9, 10);
        });
        const series = makeSeries(bars);
        expect(detectWv2(series, '2024-02-31')).toBeNull();
    });
});

describe('versioned legacy W detector', () => {
    function legacySeries(rsiValues: number[]): BarSeries {
        const bars = rsiValues.map((rsi7, index) => {
            const day = `2024-03-${String(index + 1).padStart(2, '0')}`;
            const bar = makeBar(day, 20, 20.2, 19.8, 20);
            bar.rsi7 = rsi7;
            bar.rsi14 = rsi7;
            bar.volume = 1000;
            bar.width = 0.2;
            bar.bb = 0.5;
            return bar;
        });
        return makeSeries(bars);
    }

    it('detects V0 and V3 when the second low is recent.', () => {
        const series = legacySeries([30, 30, 30, 30, 10, 25, 15, 50]);
        expect(detectLegacyW(series, 7, 'v0')).not.toBeNull();
        expect(detectLegacyW(series, 7, 'v3')).not.toBeNull();
    });

    it('rejects V3 when the second low is too early, while V0 still accepts.', () => {
        const series = legacySeries([30, 8, 30, 30, 10, 25, 15, 50]);
        expect(detectLegacyW(series, 7, 'v3')).toBeNull();
        expect(detectLegacyW(series, 7, 'v0')).not.toBeNull();
    });
});

describe('evaluation metrics', () => {
    it('reports median, win rate and percentile bounds.', () => {
        const result = stats([-2, -1, 0, 1, 2]);
        expect(result.n).toBe(5);
        expect(result.median).toBe(0);
        expect(result.winRate).toBe(40);
        expect(result.p05).toBeLessThan(result.p95);
    });

    it('bootstrap CI is deterministic and brackets the mean.', () => {
        const values = [1, 2, 3, 4, 5];
        const [low, high] = bootstrapMeanCI(values, 1000);
        const [low2, high2] = bootstrapMeanCI(values, 1000);
        expect(low).toBe(low2);
        expect(high).toBe(high2);
        expect(low).toBeLessThanOrEqual(3);
        expect(high).toBeGreaterThanOrEqual(3);
    });
});
