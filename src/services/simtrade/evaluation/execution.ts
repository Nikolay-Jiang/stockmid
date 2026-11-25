import prisma from '@repos/prisma';
import { isIndexCode } from '@shared/common-utils';
import { addDays, limitRate } from './data-loader';

/**
 * P1 执行层分析。
 *
 * 用 `t_StockDayLog` 在 10:28~10:42 / 13:58~14:02 的轮询快照（含买卖一价）测量：
 *  - 真实买卖价差 / 按卖一买入的实现成本（替代固定 0.1%/边假设）
 *  - 封板/停牌导致的不可成交率
 *  - "10:30 / 14:00" 标签的时点误差（每个股票在每个窗口只有 1 条快照）
 *
 * 注意：该表每个股票每个窗口只有 1 行，且采样秒数分散在整个窗口内，
 * 因此价格标签带有最多 ±7 分钟的时点噪声；本模块把这段噪声显式测出来。
 */

export type ExecutionWindow = 'morning' | 'afternoon';

export interface ExecutionConfig {
    startDay: string;
    endDay: string;
    windows: ExecutionWindow[];
    /** 只统计价格不低于该值的股票；0 表示全部 */
    minPrice: number;
}

export interface CostStats {
    n: number;
    /** 相对中价买入成本： (ask - mid) / mid，单位 bp。这是单边执行成本的核心口径。 */
    meanBuyBps: number;
    p50BuyBps: number;
    p75BuyBps: number;
    p90BuyBps: number;
    meanSpreadBps: number;
    meanEffHalfBps: number;
    /** 相对最新成交价买入： (ask - price) / price */
    meanBuyVsLastBps: number;
}

export interface GroupStats extends CostStats {
    key: string;
}

export interface SealedStats {
    observations: number;
    noAsk: number;
    noBid: number;
    suspended: number;
    limitUp: number;
    sealedLimitUp: number;
    sealedRatePct: number;
    limitUpRatePct: number;
    suspendedRatePct: number;
}

export interface TimingStats {
    /** `${year}|${window}` */
    year: string;
    days: number;
    /** 快照相对目标时点的分钟偏移：中位数 / p90 / 最大 */
    medianOffsetMin: number;
    p90OffsetMin: number;
    maxOffsetMin: number;
    /** 同一窗口内可估计漂移的交易日数（实际时间跨度 >=3 分钟） */
    driftDays: number;
    /** 窗口内市场均价漂移（OLS 斜率 × 实际跨度），bp */
    meanDriftBps: number;
    /** 跨日标准误 */
    seBps: number;
    tStat: number;
}

export interface ExecutionReport {
    meta: {
        generatedAt: string;
        startDay: string;
        endDay: string;
        windows: ExecutionWindow[];
        minPrice: number;
        days: number;
        observations: number;
        warnings: string[];
    };
    overall: CostStats;
    byWindow: GroupStats[];
    byYear: GroupStats[];
    byPrice: GroupStats[];
    byVol: GroupStats[];
    byPriceVol: GroupStats[];
    sealed: SealedStats;
    timing: TimingStats[];
}

const WINDOWS: Record<ExecutionWindow, { from: string; to: string; offsetMin: number; spanMin: number }> = {
    morning: { from: '10:28:00', to: '10:42:00', offsetMin: 10 * 60 + 28, spanMin: 14 },
    afternoon: { from: '13:58:00', to: '14:02:00', offsetMin: 13 * 60 + 58, spanMin: 4 },
};

const PRICE_EDGES = [5, 10, 20, 50];
const VOL_EDGES = [0.02, 0.04, 0.06, 0.09];

const priceFmt = (value: number): string => `${value}`;
const volFmt = (value: number): string => `${(value * 100).toFixed(0)}%`;

export function bucketOf(value: number, edges: number[], format: (value: number) => string): string {
    if (!Number.isFinite(value)) { return 'na'; }
    let lower = 0;
    for (const edge of edges) {
        if (value < edge) {
            return `${format(lower)}-${format(edge)}`;
        }
        lower = edge;
    }
    return `>=${format(lower)}`;
}

/** 定宽直方图，用来在流式处理里算分位数而不保留全部样本。 */
export class Histogram {
    private readonly counts: number[];
    private total = 0;
    private readonly width: number;
    private readonly max: number;

    constructor(width: number, max: number) {
        this.width = width;
        this.max = max;
        this.counts = new Array<number>(Math.ceil(max / width) + 1).fill(0);
    }

    add(value: number): void {
        if (!Number.isFinite(value)) { return; }
        const clamped = Math.max(0, Math.min(value, this.max));
        const index = Math.min(this.counts.length - 1, Math.floor(clamped / this.width));
        this.counts[index] += 1;
        this.total += 1;
    }

    get size(): number { return this.total; }

    quantile(p: number): number {
        if (this.total === 0) { return NaN; }
        const target = p * this.total;
        let seen = 0;
        for (let index = 0; index < this.counts.length; index += 1) {
            seen += this.counts[index];
            if (seen >= target) { return index * this.width; }
        }
        return this.max;
    }
}

class Accumulator {
    n = 0;
    sumBuy = 0;
    sumSpread = 0;
    sumEff = 0;
    sumVsLast = 0;
    readonly hist = new Histogram(0.5, 300);

    add(obs: Observation): void {
        this.n += 1;
        this.sumBuy += obs.buyBps;
        this.sumSpread += obs.spreadBps;
        this.sumEff += obs.effHalfBps;
        this.sumVsLast += obs.buyVsLastBps;
        this.hist.add(obs.buyBps);
    }

    stats(): CostStats {
        const denom = this.n || 1;
        return {
            n: this.n,
            meanBuyBps: this.sumBuy / denom,
            p50BuyBps: this.hist.quantile(0.5),
            p75BuyBps: this.hist.quantile(0.75),
            p90BuyBps: this.hist.quantile(0.9),
            meanSpreadBps: this.sumSpread / denom,
            meanEffHalfBps: this.sumEff / denom,
            meanBuyVsLastBps: this.sumVsLast / denom,
        };
    }
}

interface Observation {
    day: string;
    code: string;
    window: ExecutionWindow;
    minuteOffset: number;
    price: number;
    prevClose: number;
    amount: number;
    volProxy: number;
    buyBps: number;
    spreadBps: number;
    effHalfBps: number;
    buyVsLastBps: number;
    isLimitUp: boolean;
    noAsk: boolean;
    noBid: boolean;
    suspended: boolean;
}

interface LogRow {
    d: string;
    code: string;
    sec: unknown;
    price: unknown;
    prevClose: unknown;
    bid: unknown;
    ask: unknown;
    volume: unknown;
    open: unknown;
}

interface ReportRow {
    d: string;
    code: string;
    high: unknown;
    low: unknown;
    close: unknown;
    amount: unknown;
}

export async function analyzeExecution(config: ExecutionConfig): Promise<ExecutionReport> {
    // <editor-fold desc="初始化累加器">
    const groups = new Map<string, Accumulator>();
    const acc = (key: string): Accumulator => {
        let current = groups.get(key);
        if (!current) {
            current = new Accumulator();
            groups.set(key, current);
        }
        return current;
    };
    const sealed: SealedStats = {
        observations: 0, noAsk: 0, noBid: 0, suspended: 0,
        limitUp: 0, sealedLimitUp: 0,
        sealedRatePct: 0, limitUpRatePct: 0, suspendedRatePct: 0,
    };
    /** day|window -> 单日 OLS 的充分统计量 */
    const timing = new Map<string, RegSum>();
    const offsetHist = new Map<string, number>();
    const days = new Set<string>();
    const warnings: string[] = [];
    let observations = 0;
    // </editor-fold>

    for (const [from, to] of monthRanges(config.startDay, config.endDay)) {
        for (const window of config.windows) {
            const spec = WINDOWS[window];
            const logs = await loadLogs(from, to, spec.from, spec.to);
            const reports = await loadDaily(from, to);
            for (const row of logs) {
                const obs = buildObservation(row, reports, window, spec.offsetMin, config.minPrice);
                if (!obs) { continue; }
                observations += 1;
                days.add(obs.day);

                if (Number.isFinite(obs.buyBps)) {
                    const priceBucket = bucketOf(obs.price, PRICE_EDGES, priceFmt);
                    const volBucket = bucketOf(obs.volProxy, VOL_EDGES, volFmt);
                    acc('all').add(obs);
                    acc(`window:${obs.window}`).add(obs);
                    acc(`year:${obs.day.slice(0, 4)}`).add(obs);
                    acc(`price:${priceBucket}`).add(obs);
                    acc(`vol:${volBucket}`).add(obs);
                    acc(`priceVol:${priceBucket} | ${volBucket}`).add(obs);
                }

                sealed.observations += 1;
                if (obs.noAsk) { sealed.noAsk += 1; }
                if (obs.noBid) { sealed.noBid += 1; }
                if (obs.suspended) { sealed.suspended += 1; }
                if (obs.isLimitUp) { sealed.limitUp += 1; }
                if (obs.isLimitUp && obs.noAsk) { sealed.sealedLimitUp += 1; }

                const key = `${obs.day}|${obs.window}`;
                const reg = timing.get(key)
                    ?? { n: 0, sx: 0, sy: 0, sxx: 0, sxy: 0, syy: 0, minX: obs.minuteOffset, maxX: obs.minuteOffset };
                const x = obs.minuteOffset;
                const y = obs.price / obs.prevClose - 1;
                reg.n += 1;
                reg.sx += x;
                reg.sy += y;
                reg.sxx += x * x;
                reg.sxy += x * y;
                reg.syy += y * y;
                reg.minX = Math.min(reg.minX, x);
                reg.maxX = Math.max(reg.maxX, x);
                timing.set(key, reg);

                const offsetKey = `${obs.day.slice(0, 4)}|${obs.window}|${x}`;
                offsetHist.set(offsetKey, (offsetHist.get(offsetKey) ?? 0) + 1);
            }
        }
    }

    const pctOf = (value: number, total: number): number => total > 0 ? value / total * 100 : 0;
    sealed.sealedRatePct = pctOf(sealed.sealedLimitUp, sealed.observations);
    sealed.limitUpRatePct = pctOf(sealed.limitUp, sealed.observations);
    sealed.suspendedRatePct = pctOf(sealed.suspended, sealed.observations);

    if (observations === 0) {
        warnings.push('没有可用的快照数据，检查日期范围或 t_StockDayLog 覆盖');
    }
    const firstDay = [...days].sort()[0];
    if (firstDay && firstDay > config.startDay) {
        warnings.push(`快照数据从 ${firstDay} 才开始，早于该日期的区间没有覆盖`);
    }
    warnings.push('快照每股票每窗口仅 1 条，价格标签含最多 ±7 分钟时点噪声，见 timing');
    warnings.push('ST 股 5% 涨跌幅无法从现有数据识别，封板率可能低估');

    return {
        meta: {
            generatedAt: new Date().toISOString(),
            startDay: config.startDay,
            endDay: config.endDay,
            windows: config.windows,
            minPrice: config.minPrice,
            days: days.size,
            observations,
            warnings,
        },
        overall: acc('all').stats(),
        byWindow: collect(groups, 'window:'),
        byYear: collect(groups, 'year:'),
        byPrice: collect(groups, 'price:'),
        byVol: collect(groups, 'vol:'),
        byPriceVol: collect(groups, 'priceVol:'),
        sealed,
        timing: summarizeTiming(timing, offsetHist),
    };
}

function collect(groups: Map<string, Accumulator>, prefix: string): GroupStats[] {
    const result: GroupStats[] = [];
    for (const [key, value] of groups) {
        if (!key.startsWith(prefix) || key === prefix) { continue; }
        result.push({ key: key.slice(prefix.length), ...value.stats() });
    }
    result.sort((a, b) => a.key.localeCompare(b.key));
    return result;
}

interface RegSum {
    n: number;
    sx: number;
    sy: number;
    sxx: number;
    sxy: number;
    syy: number;
    minX: number;
    maxX: number;
}

function summarizeTiming(
    timing: Map<string, RegSum>,
    offsetHist: Map<string, number>,
): TimingStats[] {
    const driftByGroup = new Map<string, number[]>();
    const dayCount = new Map<string, number>();
    for (const [key, reg] of timing) {
        const [day, window] = key.split('|');
        const groupKey = `${day.slice(0, 4)}|${window}`;
        dayCount.set(groupKey, (dayCount.get(groupKey) ?? 0) + 1);
        if (reg.n < 100) { continue; }
        const range = reg.maxX - reg.minX;
        if (range < 3) { continue; }
        const vxx = reg.sxx - reg.sx * reg.sx / reg.n;
        if (!(vxx > 0)) { continue; }
        const vxy = reg.sxy - reg.sx * reg.sy / reg.n;
        const driftBps = vxy / vxx * range * 1e4;
        const list = driftByGroup.get(groupKey) ?? [];
        list.push(driftBps);
        driftByGroup.set(groupKey, list);
    }

    const offsetsByGroup = new Map<string, number[]>();
    for (const [key, count] of offsetHist) {
        const [year, window, offset] = key.split('|');
        const list = offsetsByGroup.get(`${year}|${window}`) ?? [];
        for (let index = 0; index < count; index += 1) { list.push(Number(offset)); }
        offsetsByGroup.set(`${year}|${window}`, list);
    }

    const result: TimingStats[] = [];
    const groupKeys = new Set([...dayCount.keys(), ...offsetsByGroup.keys()]);
    for (const key of groupKeys) {
        const values = driftByGroup.get(key) ?? [];
        const mean = values.length > 0 ? values.reduce((sum, value) => sum + value, 0) / values.length : NaN;
        const variance = values.length > 1
            ? values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (values.length - 1)
            : 0;
        const se = values.length > 0 ? Math.sqrt(variance / values.length) : NaN;
        const offsets = (offsetsByGroup.get(key) ?? []).sort((a, b) => a - b);
        const pick = (p: number): number => offsets.length === 0
            ? NaN
            : offsets[Math.min(offsets.length - 1, Math.floor(offsets.length * p))];
        result.push({
            year: key,
            days: dayCount.get(key) ?? 0,
            medianOffsetMin: pick(0.5),
            p90OffsetMin: pick(0.9),
            maxOffsetMin: offsets.length > 0 ? offsets[offsets.length - 1] : NaN,
            driftDays: values.length,
            meanDriftBps: mean,
            seBps: se,
            tStat: se > 0 ? mean / se : NaN,
        });
    }
    result.sort((a, b) => a.year.localeCompare(b.year));
    return result;
}

function buildObservation(
    row: LogRow,
    reports: Map<string, ReportRow>,
    window: ExecutionWindow,
    offsetMin: number,
    minPrice: number,
): Observation | null {
    const price = Number(row.price);
    const prevClose = Number(row.prevClose);
    const bid = Number(row.bid);
    const ask = Number(row.ask);
    const volume = Number(row.volume);
    if (!(prevClose > 0) || !(price > 0)) { return null; }
    if (minPrice > 0 && price < minPrice) { return null; }
    const day = row.d;
    const daily = reports.get(`${day}|${row.code}`);
    const high = daily ? Number(daily.high) : NaN;
    const low = daily ? Number(daily.low) : NaN;
    const amount = daily ? Number(daily.amount) : NaN;
    const volProxy = Number.isFinite(high) && Number.isFinite(low) && high >= low
        ? (high - low) / prevClose
        : NaN;

    const noAsk = !(ask > 0);
    const noBid = !(bid > 0);
    const limit = limitRate(row.code);
    const isLimitUp = price >= prevClose * (1 + limit) - 0.005;
    const suspended = !(volume > 0) || Number(row.open) <= 0;

    // 价差只在双边都有有效报价时定义；单边缺失时用 0 计入 n=0 的成本均值。
    let buyBps = NaN;
    let spreadBps = NaN;
    let effHalfBps = NaN;
    let buyVsLastBps = NaN;
    if (!noAsk && !noBid && ask >= bid) {
        const mid = (bid + ask) / 2;
        if (mid > 0) {
            buyBps = (ask - mid) / mid * 1e4;
            spreadBps = (ask - bid) / mid * 1e4;
            effHalfBps = Math.abs(price - mid) / mid * 1e4;
            buyVsLastBps = (ask - price) / price * 1e4;
        }
    }
    if (!Number.isFinite(buyBps)) {
        buyBps = NaN;
        spreadBps = NaN;
        effHalfBps = NaN;
        buyVsLastBps = NaN;
    }

    const sec = Number(row.sec);
    const minuteOffset = Math.floor((sec - offsetMin * 60) / 60);

    return {
        day, code: row.code, window, minuteOffset,
        price, prevClose, amount, volProxy,
        buyBps, spreadBps, effHalfBps, buyVsLastBps,
        isLimitUp, noAsk, noBid, suspended,
    };
}

async function loadLogs(from: string, to: string, timeFrom: string, timeTo: string): Promise<LogRow[]> {
    const rows = await prisma.$queryRaw<LogRow[]>`
        SELECT DATE_FORMAT(SearchTime, '%Y-%m-%d') AS d,
               StockCode AS code,
               TIME_TO_SEC(TIME(SearchTime)) AS sec,
               CurrentPrice AS price,
               YesterdayClosingPrice AS prevClose,
               BidBuyPrice AS bid,
               BidSellPrice AS ask,
               TradingVolume AS volume,
               TodayOpeningPrice AS open
        FROM t_StockDayLog
        WHERE SearchTime >= ${new Date(`${from}T00:00:00.000Z`)}
          AND SearchTime < ${new Date(`${to}T00:00:00.000Z`)}
          AND TIME(SearchTime) BETWEEN ${timeFrom} AND ${timeTo}
    `;
    return rows.filter(row => !isIndexCode(row.code));
}

async function loadDaily(from: string, to: string): Promise<Map<string, ReportRow>> {
    const rows = await prisma.$queryRaw<ReportRow[]>`
        SELECT DATE_FORMAT(ReportDay, '%Y-%m-%d') AS d,
               StockCode AS code,
               TodayMaxPrice AS high,
               TodayMinPrice AS low,
               TodayClosePrice AS close,
               TradingPrice AS amount
        FROM t_StockDayReport
        WHERE ReportDay >= ${new Date(`${from}T00:00:00.000Z`)}
          AND ReportDay < ${new Date(`${to}T00:00:00.000Z`)}
    `;
    const map = new Map<string, ReportRow>();
    for (const row of rows) {
        map.set(`${row.d}|${row.code}`, row);
    }
    return map;
}

/** 按月切分，控制单次查询的内存占用。 */
export function monthRanges(startDay: string, endDay: string): Array<[string, string]> {
    const ranges: Array<[string, string]> = [];
    let year = Number(startDay.slice(0, 4));
    let month = Number(startDay.slice(5, 7));
    const hardEnd = addDays(endDay, 1);
    for (let guard = 0; guard < 600; guard += 1) {
        const prefix = `${year}-${String(month).padStart(2, '0')}`;
        const monthStart = `${prefix}-01`;
        if (monthStart > endDay) { break; }
        const nextYear = month === 12 ? year + 1 : year;
        const nextMonth = month === 12 ? 1 : month + 1;
        const nextStart = `${nextYear}-${String(nextMonth).padStart(2, '0')}-01`;
        ranges.push([
            monthStart < startDay ? startDay : monthStart,
            nextStart > hardEnd ? hardEnd : nextStart,
        ]);
        if (nextStart > endDay) { break; }
        year = nextYear;
        month = nextMonth;
    }
    return ranges;
}
