import {
    PortfolioTrade,
    SignalEval,
    simulateLongPortfolio,
    tradesFromSignals,
} from '@services/simtrade/evaluation';

const calendar = ['2024-01-02', '2024-01-03', '2024-01-04', '2024-01-05'];

function closesFor(code: string, values: number[]): Map<string, Map<string, number>> {
    const map = new Map<string, Map<string, number>>();
    const series = new Map<string, number>();
    calendar.forEach((day, index) => series.set(day, values[index]));
    map.set(code, series);
    return map;
}

function trade(overrides: Partial<PortfolioTrade> = {}): PortfolioTrade {
    return {
        stockCode: 'sz000001',
        signalDate: '2024-01-02',
        entryDate: '2024-01-02',
        exitDate: '2024-01-04',
        entryPrice: 10,
        exitPrice: 12,
        netReturn: 17.9,
        rsi7: 20,
        ...overrides,
    };
}

function simulate(trades: PortfolioTrade[], overrides: Partial<Parameters<typeof simulateLongPortfolio>[0]['config']> = {}) {
    return simulateLongPortfolio({
        trades,
        calendar,
        closes: closesFor('sz000001', [10, 11, 12, 12]),
        indexCloses: new Map(calendar.map((day, index) => [day, 100 + index])),
        config: {
            startDay: '2024-01-02',
            endDay: '2024-01-05',
            initialCapital: 100000,
            positionSize: 20000,
            maxPositions: 5,
            cashBufferRate: 0.2,
            dedupeDays: 0,
            ...overrides,
        },
    });
}

describe('portfolio ledger', () => {
    it('marks positions to market and settles the trade at exit.', () => {
        const report = simulate([trade()]);
        expect(report.daily.length).toBe(4);
        expect(report.daily[0].nav).toBeCloseTo(100000, 2);
        expect(report.daily[1].nav).toBeCloseTo(102000, 2);
        expect(report.daily[2].nav).toBeCloseTo(103580, 2);
        expect(report.daily[3].nav).toBeCloseTo(103580, 2);
        expect(report.summary.tradeCount).toBe(1);
        expect(report.summary.totalReturnPct).toBeCloseTo(3.58, 2);
        expect(report.summary.maxDrawdownPct).toBeCloseTo(0, 4);
    });

    it('respects the max position limit.', () => {
        const trades = new Array(10).fill(null).map((_, index) => trade({
            stockCode: `sz00000${index}`,
            rsi7: index,
        }));
        const report = simulate(trades, { initialCapital: 1000000, positionSize: 20000, maxPositions: 5 });
        expect(report.meta.acceptedCount).toBe(5);
        expect(report.meta.skippedMaxPositions).toBe(5);
    });

    it('respects the cash buffer.', () => {
        const trades = new Array(3).fill(null).map((_, index) => trade({
            stockCode: `sz00000${index}`,
            rsi7: index,
        }));
        const report = simulate(trades, { initialCapital: 100000, positionSize: 20000, cashBufferRate: 0.5, maxPositions: 10 });
        expect(report.meta.acceptedCount).toBe(2);
        expect(report.meta.skippedCash).toBe(1);
    });

    it('deduplicates the same stock within the configured window.', () => {
        const trades = [
            trade({ stockCode: 'sz000001', entryDate: '2024-01-02', exitDate: '2024-01-04' }),
            trade({ stockCode: 'sz000001', entryDate: '2024-01-04', exitDate: '2024-01-05' }),
        ];
        const report = simulate(trades, { dedupeDays: 5 });
        expect(report.meta.acceptedCount).toBe(1);
        expect(report.meta.skippedDuplicate).toBe(1);
    });

    it('stops new entries after the drawdown threshold is hit.', () => {
        const trades = [
            trade({ entryDate: '2024-01-02', exitDate: '2024-01-03', netReturn: -20 }),
            trade({ entryDate: '2024-01-04', exitDate: '2024-01-05', netReturn: 10 }),
        ];
        const report = simulate(trades, {
            initialCapital: 100000,
            positionSize: 20000,
            cashBufferRate: 0.2,
            dedupeDays: 0,
            maxDrawdownStopRate: 0.03,
        });
        expect(report.meta.haltedDate).toBe('2024-01-03');
        expect(report.meta.acceptedCount).toBe(1);
        expect(report.meta.skippedDrawdown).toBe(1);
    });

    it('only keeps eligible signals when converting details.', () => {
        const base = {
            predictKey: 'k',
            stockCode: 'sz000001',
            signalDate: '2024-01-02',
            signalPrice: 10,
            entryMode: 'afternoon_close',
            horizon: 7,
            exitRule: 'fixed',
            entryDate: '2024-01-02',
            entryPrice: 10,
            entryFallback: false,
            exitDate: '2024-01-04',
            exitPrice: 12,
            exitReason: 'fixed',
            grossReturn: 20,
            netReturn: 17.9,
            mfe: 20,
            mae: -2,
            barsHeld: 2,
            eligible: true,
            limitDownExit: false,
            staleExitDays: 0,
            rsi7: 20,
            board: '主板',
            priceBucket: '<20',
            regime: 'bull',
            memo: null,
        } as SignalEval;
        const trades = tradesFromSignals([base, { ...base, eligible: false }]);
        expect(trades.length).toBe(1);
        expect(trades[0].netReturn).toBeCloseTo(17.9, 4);
    });
});
