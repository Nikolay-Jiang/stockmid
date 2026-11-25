import { BarSeries, ChunkData, isIndexCode } from './data-loader';
import { Bar, PredictionSignal } from './types';

/**
 * W v2 原型：在历史日报上重新扫描，不依赖旧的 t_Predict。
 *
 * 结构条件：
 * - 最近 20 个交易日内的两个低点，间隔 3~12 天；
 * - 第二个低点不显著低于第一个（>=-3%），也不显著高于第一个（<=+5%）；
 * - 两个低点之间至少有 3% 的反弹；
 * - 当前收盘接近/突破中间高点（neckline 的 99%）。
 *
 * 量能 / 趋势：
 * - 当前成交量 >= 前 5 日均量的 1.1 倍；
 * - 收盘价不低于 MA20 的 98%，且 MA20 相比 5 天前不明显走低。
 *
 * 注意：这是研究原型，参数是启发式的，后续必须用 walk-forward 验证。
 */
export function detectWv2(series: BarSeries, date: string): PredictionSignal | null {
    const index = series.indexByDate.get(date);
    if (index == null || index < 30) { return null; }
    const bars = series.bars;
    const current = bars[index];
    const prev = bars[index - 1];
    if (!(current.close >= 15) || !(current.volume > 0)) { return null; }
    if (current.oneWordLimitUp || current.gapAnomaly) { return null; }

    const window = bars.slice(index - 20, index);
    if (window.length < 20) { return null; }

    const lows = window
        .map((bar, windowIndex) => ({ windowIndex, low: bar.low }))
        .sort((a, b) => a.low - b.low);

    let first: { windowIndex: number; low: number } | null = null;
    let second: { windowIndex: number; low: number } | null = null;
    for (let i = 0; i < lows.length && first == null; i++) {
        for (let j = i + 1; j < lows.length; j++) {
            const gap = Math.abs(lows[i].windowIndex - lows[j].windowIndex);
            if (gap >= 3 && gap <= 12) {
                first = lows[i].windowIndex < lows[j].windowIndex ? lows[i] : lows[j];
                second = lows[i].windowIndex < lows[j].windowIndex ? lows[j] : lows[i];
                break;
            }
        }
    }
    if (first == null || second == null) { return null; }

    const low1 = first.low;
    const low2 = second.low;
    if (low2 < low1 * 0.97) { return null; }
    if (low2 > low1 * 1.05) { return null; }

    const middle = window.slice(first.windowIndex, second.windowIndex + 1);
    const middleHigh = Math.max(...middle.map(bar => bar.high));
    const minLow = Math.min(low1, low2);
    const rebound = middleHigh / minLow - 1;
    if (rebound < 0.03 || rebound > 0.20) { return null; }

    // 当前必须确认反弹，接近 neckline，但不能明显追高
    if (!(current.close > prev.close)) { return null; }
    if (current.close < middleHigh * 0.99) { return null; }
    if (current.close > middleHigh * 1.06) { return null; }
    if (current.close / prev.close - 1 > 0.09) { return null; }

    if (!(current.rsi7 >= 20 && current.rsi7 <= 60 && current.rsi7 > prev.rsi7)) {
        return null;
    }

    const recent5 = bars.slice(index - 5, index);
    const avgVol5 = mean(recent5.map(bar => bar.volume));
    if (!(avgVol5 > 0)) { return null; }
    const volRatio = current.volume / avgVol5;
    if (volRatio < 1.1 || volRatio > 3.0) { return null; }

    const ma20 = mean(bars.slice(index - 19, index + 1).map(bar => bar.close));
    const ma20Prev5 = mean(bars.slice(index - 24, index - 4).map(bar => bar.close));
    if (!(current.close >= ma20 * 0.98)) { return null; }
    if (!(current.close <= ma20 * 1.12)) { return null; }
    if (!(ma20 >= ma20Prev5 * 0.97)) { return null; }

    const structureScore = clamp(1 - Math.abs(low2 / low1 - 1) / 0.03, 0, 1);
    const reboundScore = clamp((rebound - 0.03) / 0.05, 0, 1);
    const volumeScore = clamp((volRatio - 1.1) / 0.5, 0, 1);
    const rsiScore = clamp((60 - current.rsi7) / 40, 0, 1);
    const trendScore = clamp((current.close / ma20 - 0.98) / 0.05, 0, 1);
    const score = round4(
        structureScore * 0.3
        + reboundScore * 0.25
        + volumeScore * 0.2
        + rsiScore * 0.15
        + trendScore * 0.1,
    );

    return {
        predictKey: `wv2|${series.bars[index].stockCode}|${date}`,
        stockCode: current.stockCode,
        predictTime: new Date(`${date}T15:00:00+08:00`),
        dateKey: date,
        price: current.close,
        rsi7: current.rsi7,
        rsi14: current.rsi14,
        type: 'Wv2',
        memo: `Wv2|score=${score}|low=${low1.toFixed(2)},${low2.toFixed(2)}|rebound=${(rebound * 100).toFixed(1)}%|vol=${volRatio.toFixed(2)}`,
        v2Score: score,
    };
}


/**
 * 对旧 W shipped 信号做 v2 过滤。
 * 只使用信号时已知的信息：信号价/RSI + 信号日前已完成的 K 线。
 */
export function matchesWv2Filter(signal: PredictionSignal, series: BarSeries): boolean {
    if (!(signal.price >= 15)) { return false; }
    if (!(signal.rsi7 >= 20 && signal.rsi7 <= 65)) { return false; }
    const index = series.indexByDate.get(signal.dateKey);
    if (index == null || index < 25) { return false; }
    const bars = series.bars;
    const prev = bars[index - 1];
    if (!(prev.close > 0)) { return false; }
    if (signal.price < prev.close * 0.8 || signal.price > prev.close * 1.2) { return false; }
    if (!(signal.price > prev.close)) { return false; }
    if (!(signal.rsi7 > prev.rsi7)) { return false; }

    const window = bars.slice(index - 20, index);
    const structure = findDoubleBottom(window);
    if (structure == null) { return false; }
    if (structure.low2 < structure.low1 * 0.95) { return false; }
    if (structure.low2 > structure.low1 * 1.08) { return false; }
    if (structure.rebound < 0.02 || structure.rebound > 0.25) { return false; }
    // 旧 W 是底部反弹信号，不强制要求突破 neckline；只要求不追高。
    if (signal.price < structure.low2) { return false; }
    if (signal.price > structure.middleHigh * 1.10) { return false; }

    const avgVol5 = mean(bars.slice(index - 5, index).map(bar => bar.volume));
    if (!(avgVol5 > 0)) { return false; }
    const volRatio = prev.volume / avgVol5;
    if (volRatio < 0.9 || volRatio > 3.5) { return false; }

    const ma20 = mean(bars.slice(index - 20, index).map(bar => bar.close));
    const ma20Prev5 = mean(bars.slice(index - 25, index - 5).map(bar => bar.close));
    if (!(signal.price >= ma20 * 0.95)) { return false; }
    if (!(signal.price <= ma20 * 1.15)) { return false; }
    if (!(ma20 >= ma20Prev5 * 0.95)) { return false; }

    return true;
}

interface DoubleBottom {
    low1: number;
    low2: number;
    middleHigh: number;
    rebound: number;
}

function findDoubleBottom(window: Bar[]): DoubleBottom | null {
    const lows = window
        .map((bar, windowIndex) => ({ windowIndex, low: bar.low }))
        .sort((a, b) => a.low - b.low);
    let first: { windowIndex: number; low: number } | null = null;
    let second: { windowIndex: number; low: number } | null = null;
    for (let i = 0; i < lows.length && first == null; i++) {
        for (let j = i + 1; j < lows.length; j++) {
            const gap = Math.abs(lows[i].windowIndex - lows[j].windowIndex);
            if (gap >= 3 && gap <= 12) {
                first = lows[i].windowIndex < lows[j].windowIndex ? lows[i] : lows[j];
                second = lows[i].windowIndex < lows[j].windowIndex ? lows[j] : lows[i];
                break;
            }
        }
    }
    if (first == null || second == null) { return null; }
    const middle = window.slice(first.windowIndex, second.windowIndex + 1);
    const middleHigh = Math.max(...middle.map(bar => bar.high));
    const minLow = Math.min(first.low, second.low);
    return {
        low1: first.low,
        low2: second.low,
        middleHigh,
        rebound: middleHigh / minLow - 1,
    };
}

export function detectWv2ForDate(chunk: ChunkData, date: string): PredictionSignal[] {
    const bars = chunk.barsByDate.get(date);
    if (!bars) { return []; }
    const result: PredictionSignal[] = [];
    for (const [stockCode] of bars) {
        if (isIndexCode(stockCode)) { continue; }
        const series = chunk.barsByStock.get(stockCode);
        if (!series) { continue; }
        const signal = detectWv2(series, date);
        if (signal) { result.push(signal); }
    }
    return result;
}

function mean(values: number[]): number {
    if (values.length === 0) { return 0; }
    return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function clamp(value: number, min: number, max: number): number {
    return Math.max(min, Math.min(max, value));
}

function round4(value: number): number {
    return Math.round(value * 10000) / 10000;
}
