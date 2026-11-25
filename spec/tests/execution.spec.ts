import {
    bucketOf,
    Histogram,
    monthRanges,
} from '@services/simtrade/evaluation';

describe('execution: Histogram', () => {
    it('returns NaN quantiles when empty', () => {
        const hist = new Histogram(1, 100);
        expect(hist.size).toBe(0);
        expect(Number.isNaN(hist.quantile(0.5))).toBeTrue();
    });

    it('computes quantiles from fixed-width buckets', () => {
        const hist = new Histogram(1, 100);
        for (let value = 1; value <= 100; value += 1) { hist.add(value); }
        expect(hist.size).toBe(100);
        expect(hist.quantile(0.5)).toBe(50);
        expect(hist.quantile(0.9)).toBe(90);
    });

    it('clamps negative and overflow values into range', () => {
        const hist = new Histogram(1, 10);
        hist.add(-5);
        hist.add(1e9);
        expect(hist.size).toBe(2);
        expect(hist.quantile(0)).toBe(0);
        expect(hist.quantile(0.99)).toBe(10);
    });

    it('ignores non-finite values', () => {
        const hist = new Histogram(1, 10);
        hist.add(NaN);
        hist.add(Infinity);
        expect(hist.size).toBe(0);
    });
});

describe('execution: bucketOf', () => {
    const fmt = (value: number): string => `${value}`;

    it('labels the first and last buckets', () => {
        expect(bucketOf(2, [5, 10], fmt)).toBe('0-5');
        expect(bucketOf(50, [5, 10], fmt)).toBe('>=10');
    });

    it('uses half-open intervals', () => {
        expect(bucketOf(5, [5, 10], fmt)).toBe('5-10');
        expect(bucketOf(9.99, [5, 10], fmt)).toBe('5-10');
    });

    it('returns na for non-finite input', () => {
        expect(bucketOf(NaN, [5, 10], fmt)).toBe('na');
    });
});

describe('execution: monthRanges', () => {
    it('splits a range into months and covers the whole span', () => {
        const ranges = monthRanges('2023-01-15', '2023-03-10');
        expect(ranges.length).toBe(3);
        expect(ranges[0][0]).toBe('2023-01-15');
        expect(ranges[0][1]).toBe('2023-02-01');
        expect(ranges[1][0]).toBe('2023-02-01');
        expect(ranges[1][1]).toBe('2023-03-01');
        expect(ranges[2][0]).toBe('2023-03-01');
        expect(ranges[2][1]).toBe('2023-03-11');
    });

    it('handles a single month and year boundary', () => {
        expect(monthRanges('2024-11-05', '2024-11-20')).toEqual([['2024-11-05', '2024-11-21']]);
        const cross = monthRanges('2024-12-20', '2025-01-05');
        expect(cross.length).toBe(2);
        expect(cross[1][0]).toBe('2025-01-01');
        expect(cross[1][1]).toBe('2025-01-06');
    });

    it('does not produce ranges past the end day', () => {
        const ranges = monthRanges('2024-01-01', '2024-01-31');
        expect(ranges.length).toBe(1);
        expect(ranges[0][1]).toBe('2024-02-01');
    });
});
