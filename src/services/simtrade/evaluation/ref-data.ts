import logger from 'jet-logger';
import { LoadedRefDataRaw, loadRefDataRaw } from '@repos/refdata-repo';
import { Bar } from './types';

/**
 * 参考数据的运行时视图：复权因子、股本、行业、指数成分、ST。
 *
 * 数据由 `npm run sync:refdata` 写入 MySQL；这里只在进程内加载一次，
 * 并把结果直接挂到 Bar 上，避免因子计算时反复查表。
 */

export interface RefData {
    /** 是否有任何参考数据（用于告警） */
    hasAdjust: boolean;
    hasShares: boolean;
    hasSectors: boolean;
    /** 给一只股票的日线序列补齐复权/股本/行业字段 */
    attach: (bars: Bar[]) => void;
    industryOf: (stockCode: string) => string | null;
    indicesOf: (stockCode: string) => string[];
    isSt: (stockCode: string) => boolean;
    factorAt: (stockCode: string, dateKey: string) => number;
    floatSharesAt: (stockCode: string, dateKey: string) => number | null;
}

interface AdjustSeries {
    dates: string[];
    factors: number[];
    cash: number[];
}

interface ShareSeries {
    dates: string[];
    total: Array<number | null>;
    float: Array<number | null>;
}

function minusOneYear(day: string): string {
    const date = new Date(`${day}T00:00:00.000Z`);
    date.setUTCFullYear(date.getUTCFullYear() - 1);
    return date.toISOString().slice(0, 10);
}

function upperBound(dates: string[], day: string): number {
    let low = 0;
    let high = dates.length;
    while (low < high) {
        const mid = (low + high) >> 1;
        if (dates[mid] <= day) { low = mid + 1; } else { high = mid; }
    }
    return low;
}

export function createRefData(raw: LoadedRefDataRaw): RefData {
    const adjust = new Map<string, AdjustSeries>();
    for (const [code, rows] of raw.adjust) {
        adjust.set(code, {
            dates: rows.map(row => row.date),
            factors: rows.map(row => row.factor),
            cash: rows.map(row => row.cashDividend),
        });
    }
    const shares = new Map<string, ShareSeries>();
    for (const [code, rows] of raw.shares) {
        shares.set(code, {
            dates: rows.map(row => row.date),
            total: rows.map(row => row.totalShares),
            float: rows.map(row => row.floatShares),
        });
    }

    const industryOf = (stockCode: string): string | null => {
        const entry = raw.industry.get(stockCode);
        if (!entry) { return null; }
        return entry.l1 ?? entry.l2 ?? entry.l3 ?? null;
    };

    const indicesOf = (stockCode: string): string[] => {
        const set = raw.indices.get(stockCode);
        return set ? [...set] : [];
    };

    const isSt = (stockCode: string): boolean => raw.stCodes.has(stockCode);

    const factorAt = (stockCode: string, dateKey: string): number => {
        const series = adjust.get(stockCode);
        if (!series) { return 1; }
        const index = upperBound(series.dates, dateKey);
        return index > 0 ? series.factors[index - 1] : 1;
    };

    const floatSharesAt = (stockCode: string, dateKey: string): number | null => {
        const series = shares.get(stockCode);
        if (!series) { return null; }
        const index = upperBound(series.dates, dateKey);
        return index > 0 ? series.float[index - 1] ?? null : null;
    };

    const attach = (bars: Bar[]): void => {
        if (bars.length === 0) { return; }
        const code = bars[0].stockCode;
        const adjustSeries = adjust.get(code);
        const shareSeries = shares.get(code);
        const industry = industryOf(code);
        const indices = indicesOf(code);

        let factorIndex = 0;
        let factor = 1;
        let shareIndex = 0;
        let floatShares: number | null = null;
        let cashStart = 0;
        let cashEnd = 0;
        let cashSum = 0;

        for (const bar of bars) {
            if (adjustSeries) {
                while (factorIndex < adjustSeries.dates.length
                    && adjustSeries.dates[factorIndex] <= bar.dateKey) {
                    factor = adjustSeries.factors[factorIndex];
                    factorIndex++;
                }
            }
            bar.adjFactor = factor;
            bar.adjOpen = bar.open * factor;
            bar.adjHigh = bar.high * factor;
            bar.adjLow = bar.low * factor;
            bar.adjClose = bar.close * factor;

            bar.divYield = NaN;
            if (adjustSeries) {
                while (cashEnd < adjustSeries.dates.length
                    && adjustSeries.dates[cashEnd] <= bar.dateKey) {
                    cashSum += adjustSeries.cash[cashEnd];
                    cashEnd++;
                }
                const from = minusOneYear(bar.dateKey);
                while (cashStart < cashEnd && adjustSeries.dates[cashStart] <= from) {
                    cashSum -= adjustSeries.cash[cashStart];
                    cashStart++;
                }
                if (bar.close > 0) { bar.divYield = cashSum / bar.close; }
            }

            if (shareSeries) {
                while (shareIndex < shareSeries.dates.length
                    && shareSeries.dates[shareIndex] <= bar.dateKey) {
                    floatShares = shareSeries.float[shareIndex];
                    shareIndex++;
                }
            }
            bar.floatShares = floatShares;
            bar.floatMktcap = floatShares != null && floatShares > 0
                ? floatShares * bar.close : null;
            bar.turnover = floatShares != null && floatShares > 0
                ? (bar.volume * 100) / floatShares : NaN;
            bar.industry = industry;
            bar.indices = indices;
        }
    };

    return {
        hasAdjust: adjust.size > 0,
        hasShares: shares.size > 0,
        hasSectors: raw.industry.size > 0 || raw.indices.size > 0,
        attach,
        industryOf,
        indicesOf,
        isSt,
        factorAt,
        floatSharesAt,
    };
}

export function emptyRefData(): RefData {
    return createRefData({
        adjust: new Map(),
        shares: new Map(),
        industry: new Map(),
        indices: new Map(),
        stCodes: new Set(),
    });
}

let cache: RefData | null = null;
let pending: Promise<RefData> | null = null;

/** 进程内只加载一次参考数据；表不存在或未同步时退化为空数据。 */
export async function getRefData(): Promise<RefData> {
    if (cache) { return cache; }
    if (!pending) {
        pending = loadRefDataRaw()
            .then(raw => createRefData(raw))
            .catch(error => {
                logger.warn(`参考数据加载失败，复权/股本/行业按缺省处理: ${
                    error instanceof Error ? error.message : String(error)}`);
                return emptyRefData();
            })
            .then(result => {
                cache = result;
                return result;
            });
    }
    return pending;
}

export function resetRefData(): void {
    cache = null;
    pending = null;
}

export function setRefDataForTest(data: RefData | null): void {
    cache = data;
    pending = null;
}
