import { BarSeries, ChunkData, LoadedCalendar, isIndexCode } from './data-loader';
import { Bar, PredictionSignal, WVersion } from './types';

/**
 * 版本化旧 W 扫描器（研究用）。
 *
 * V0: 2022-05-26 最初严格版
 *     yesRSI7<20、两个低点都<=20、第二低点按旧逻辑强制为昨天。
 * V1: 2022-06-06 宽松版 + 强制第二低点为昨天
 *     yesRSI7<30、last3avg>29、第二低点<=30。
 * V2: 2022-07-17 之后的当前逻辑
 *     yesRSI7<30、last3avg>29、最近7天内两个最低点，第二低点<=30。
 * V3: V2 + 第二低点必须在最近两个交易日内（恢复及时性）。
 */
export function detectLegacyWForDate(
    chunk: ChunkData,
    date: string,
    calendar: LoadedCalendar,
    version: WVersion,
): PredictionSignal[] {
    const dateIndex = calendar.indexByDate.get(date);
    if (dateIndex == null || dateIndex === 0) { return []; }
    const prevDate = calendar.calendar[dateIndex - 1];
    const todayBars = chunk.barsByDate.get(date);
    if (!todayBars) { return []; }
    const result: PredictionSignal[] = [];
    for (const [stockCode] of todayBars) {
        if (isIndexCode(stockCode)) { continue; }
        const series = chunk.barsByStock.get(stockCode);
        if (!series) { continue; }
        const index = series.indexByDate.get(date);
        const prev = series.byDate.get(prevDate);
        if (index == null || prev == null) { continue; }
        if (!(prev.rsi7 < 30 && prev.close >= 15 && prev.volume > 0)) { continue; }
        const signal = detectLegacyW(series, index, version);
        if (signal) { result.push(signal); }
    }
    return result;
}

export function detectLegacyW(series: BarSeries, index: number, version: WVersion): PredictionSignal | null {
    if (index < 2) { return null; }
    const bars = series.bars;
    const today = bars[index];
    const yesterday = bars[index - 1];
    const beforeYesterday = bars[index - 2];
    if (!(today.volume > 0) || !(today.close > 0)) { return null; }
    if (today.oneWordLimitUp || today.gapAnomaly) { return null; }
    if (Number.isFinite(today.width) && today.width > 0.22) { return null; }
    if (Number.isFinite(today.bb) && today.bb > 0.55) { return null; }

    let copy = bars.slice(0, index);
    if (copy.length < 5) { return null; }
    if (copy.length > 7) { copy = copy.slice(copy.length - 7); }

    // 当前生产扫描器在 2022-06-13 之后启用了 tremor 过滤，这里保持所有版本一致。
    if (validTremor(copy)) { return null; }

    const todayRSI7 = Number(today.rsi7);
    const yesRSI7 = Number(yesterday.rsi7);
    const beforeRSI7 = Number(beforeYesterday.rsi7);
    const last3avg = (todayRSI7 + yesRSI7 + beforeRSI7) / 3;

    if (!(todayRSI7 > yesRSI7)) { return null; }

    if (version === 'v0') {
        if (!(yesRSI7 < 20)) { return null; }
    } else {
        if (!(yesRSI7 < 30)) { return null; }
        if (!(last3avg > 29)) { return null; }
    }

    const sorted = [...copy].sort((a, b) => Number(a.rsi7) - Number(b.rsi7));
    const iMin = copy.findIndex(bar => Number(bar.rsi7) === Number(sorted[0].rsi7));
    let iMinsec = copy.findIndex(bar => Number(bar.rsi7) === Number(sorted[1].rsi7));
    const iCurr = copy.length - 1;

    if (version === 'v0' || version === 'v1') {
        if (iMin !== iCurr) { iMinsec = iCurr; }
    }
    if (iMin < 0 || iMinsec < 0 || iMin === iMinsec) { return null; }
    if (Math.abs(iMin - iMinsec) <= 1) { return null; }

    const decide = version === 'v0' ? 20 : 30;
    if (Number(copy[iMinsec].rsi7) > decide) { return null; }

    const iFirst = Math.min(iMin, iMinsec);
    const iSec = Math.max(iMin, iMinsec);
    if (iFirst === 0) { return null; }
    if (allUnderLow(iFirst, iSec, copy)) { return null; }

    if (version === 'v3' && iSec < copy.length - 2) { return null; }

    if (version !== 'v0') {
        let iMax = 0;
        const firstRsi = Number(copy[iFirst].rsi7);
        const secRsi = Number(copy[iSec].rsi7);
        for (let i = iFirst; i < iSec; i++) {
            iMax = Math.max(iMax, Number(copy[i].rsi7));
        }
        if (iMax < firstRsi || iMax < secRsi) { return null; }
    }

    const firstRsi = Number(copy[iFirst].rsi7);
    const secRsi = Number(copy[iSec].rsi7);
    const signalPrice = today.vwap > 0 ? today.vwap : today.close;
    return {
        predictKey: `w-${version}|${today.stockCode}|${today.dateKey}`,
        stockCode: today.stockCode,
        predictTime: new Date(`${today.dateKey}T15:00:00+08:00`),
        dateKey: today.dateKey,
        price: signalPrice,
        rsi7: today.rsi7,
        rsi14: today.rsi14,
        type: `W-${version}`,
        memo: `W-${version}|${firstRsi.toFixed()},${secRsi.toFixed()}`,
    };
}

function allUnderLow(first: number, second: number, bars: Bar[]): boolean {
    for (let index = first; index < second; index++) {
        if (Number(bars[index].rsi7) > 20) { return false; }
    }
    return true;
}

function validTremor(bars: Bar[]): boolean {
    if (bars.length === 0) { return false; }
    const stockCode = bars[0].stockCode;
    const limit = stockCode.startsWith('sh688') || stockCode.startsWith('sz300') ? 22 : 12;
    for (let index = 1; index < bars.length; index++) {
        const prevClose = Number(bars[index - 1].close);
        const close = Number(bars[index].close);
        if (!(prevClose > 0)) { continue; }
        if ((close - prevClose) / prevClose * 100 >= limit) { return true; }
    }
    return false;
}
