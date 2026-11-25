import { ExcessStats, Stats } from './types';

export function round(value: number, digits = 4): number {
    if (!Number.isFinite(value)) { return value; }
    const factor = Math.pow(10, digits);
    return Math.round(value * factor) / factor;
}

export function mean(values: number[]): number {
    if (values.length === 0) { return 0; }
    let sum = 0;
    for (const value of values) { sum += value; }
    return sum / values.length;
}

export function median(values: number[]): number {
    if (values.length === 0) { return 0; }
    const sorted = [...values].sort((a, b) => a - b);
    return quantile(sorted, 0.5);
}

export function quantile(sortedValues: number[], q: number): number {
    if (sortedValues.length === 0) { return 0; }
    const index = (sortedValues.length - 1) * q;
    const lower = Math.floor(index);
    const upper = Math.ceil(index);
    if (lower === upper) { return sortedValues[lower]; }
    const weight = index - lower;
    return sortedValues[lower] * (1 - weight) + sortedValues[upper] * weight;
}

export function std(values: number[]): number {
    if (values.length < 2) { return 0; }
    const avg = mean(values);
    let sum = 0;
    for (const value of values) { sum += (value - avg) * (value - avg); }
    return Math.sqrt(sum / (values.length - 1));
}

export function stats(values: number[]): Stats {
    if (values.length === 0) {
        return { n: 0, mean: 0, median: 0, winRate: 0, p05: 0, p95: 0 };
    }
    const sorted = [...values].sort((a, b) => a - b);
    return {
        n: values.length,
        mean: round(mean(values)),
        median: round(median(values)),
        winRate: round(values.filter(v => v > 0).length / values.length * 100, 2),
        p05: round(quantile(sorted, 0.05)),
        p95: round(quantile(sorted, 0.95)),
    };
}

export function profitFactor(values: number[]): number {
    let wins = 0;
    let losses = 0;
    for (const value of values) {
        if (value > 0) { wins += value; }
        if (value < 0) { losses += Math.abs(value); }
    }
    if (losses === 0) { return wins > 0 ? 999 : 0; }
    return round(wins / losses, 4);
}

export function avgWin(values: number[]): number {
    const wins = values.filter(v => v > 0);
    return wins.length === 0 ? 0 : round(mean(wins));
}

export function avgLoss(values: number[]): number {
    const losses = values.filter(v => v < 0);
    return losses.length === 0 ? 0 : round(mean(losses));
}

/**
 * 对“每日一个均值”的序列做 bootstrap，给均值的 95% 置信区间。
 * 使用固定种子的伪随机数，保证同一输入结果可复现。
 */
export function bootstrapMeanCI(values: number[], iterations: number, seed = 20260101): [number, number] {
    if (values.length === 0) { return [0, 0]; }
    if (values.length === 1) { return [values[0], values[0]]; }
    const random = mulberry32(seed);
    const means: number[] = [];
    const n = values.length;
    for (let i = 0; i < iterations; i++) {
        let sum = 0;
        for (let j = 0; j < n; j++) {
            sum += values[Math.floor(random() * n)];
        }
        means.push(sum / n);
    }
    means.sort((a, b) => a - b);
    return [round(quantile(means, 0.025)), round(quantile(means, 0.975))];
}

export function excessStats(dailyExcess: number[], iterations: number): ExcessStats {
    if (dailyExcess.length === 0) {
        return { nDates: 0, mean: 0, median: 0, ciLow: 0, ciHigh: 0, winDateRate: 0 };
    }
    const [ciLow, ciHigh] = bootstrapMeanCI(dailyExcess, iterations);
    return {
        nDates: dailyExcess.length,
        mean: round(mean(dailyExcess)),
        median: round(median(dailyExcess)),
        ciLow,
        ciHigh,
        winDateRate: round(dailyExcess.filter(v => v > 0).length / dailyExcess.length * 100, 2),
    };
}

export function boardOf(stockCode: string): string {
    if (stockCode.startsWith('sh688')) { return '科创板'; }
    if (stockCode.startsWith('sz300')) { return '创业板'; }
    return '主板';
}

export function priceBucket(price: number): string {
    if (price < 20) { return '<20'; }
    if (price < 40) { return '20-40'; }
    if (price < 80) { return '40-80'; }
    return '>=80';
}

export function yearOf(dateKey: string): string {
    return dateKey.slice(0, 4);
}

export function groupValues<T>(items: T[], keyOf: (item: T) => string, valueOf: (item: T) => number): Record<string, number[]> {
    const result: Record<string, number[]> = {};
    for (const item of items) {
        const key = keyOf(item);
        if (!result[key]) { result[key] = []; }
        result[key].push(valueOf(item));
    }
    return result;
}

function mulberry32(seed: number): () => number {
    let state = seed >>> 0;
    return function random(): number {
        state += 0x6D2B79F5;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
