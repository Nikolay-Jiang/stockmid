import { Prisma } from '@prisma/client';
import prisma from '@repos/prisma';
import { isIndexCode } from '@shared/common-utils';
import { Bar, DaylogSnapshot, MarketState, PredictionSignal } from './types';
import { getRefData } from './ref-data';

export { isIndexCode };

export interface BarSeries {
    bars: Bar[];
    byDate: Map<string, Bar>;
    indexByDate: Map<string, number>;
}

export interface LoadedCalendar {
    calendar: string[];
    indexByDate: Map<string, number>;
}

export interface ChunkData {
    barsByStock: Map<string, BarSeries>;
    barsByDate: Map<string, Map<string, Bar>>;
    daylogByDate: Map<string, Map<string, DaylogSnapshot>>;
    marketByDate: Map<string, MarketState>;
}

interface DayReportRow {
    StockCode: string;
    ReportDay: Date;
    TodayOpenPrice: unknown;
    TodayClosePrice: unknown;
    TodayMaxPrice: unknown;
    TodayMinPrice: unknown;
    TradingVol: unknown;
    TradingPrice: unknown;
    TradingPriceAvg: unknown;
    RSI7: unknown;
    RSI14: unknown;
    BB: unknown;
    WIDTH: unknown;
}

interface DaylogRow {
    StockCode: string;
    SearchTime: Date;
    CurrentPrice: unknown;
    TodayOpeningPrice: unknown;
    YesterdayClosingPrice: unknown;
    TradingVolume: unknown;
}

export function dateKey(date: Date): string {
    return date.toISOString().slice(0, 10);
}

export function addDays(day: string, days: number): string {
    const date = new Date(`${day}T00:00:00.000Z`);
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
}

/** 日报/日线表使用“无时区的本地日期”，查询时用 UTC 零点匹配。 */
export function dbDate(day: string): Date {
    return new Date(`${day}T00:00:00.000Z`);
}

/** PredictTime 是真实 UTC 时间，需要按北京时间边界查询。 */
export function predictRange(startDay: string, endDay: string): { start: Date; end: Date } {
    return {
        start: new Date(`${startDay}T00:00:00.000+08:00`),
        end: new Date(`${endDay}T23:59:59.999+08:00`),
    };
}

export async function loadCalendar(startDay: string, endDay: string): Promise<LoadedCalendar> {
    const from = addDays(startDay, -45);
    const to = addDays(endDay, 45);
    let rows = await prisma.t_StockDayReport.findMany({
        where: {
            StockCode: 'sh000300',
            ReportDay: { gte: dbDate(from), lte: dbDate(to) },
        },
        select: { ReportDay: true },
        orderBy: { ReportDay: 'asc' },
    });
    // 沪深 300 日线从 2022-06-01 才开始；更早的区间不能用它当交易日历，
    // 否则 2021 会被静默截断。此时退回“全市场 DISTINCT ReportDay”。
    const firstIndexDay = rows.length > 0 ? dateKey(rows[0].ReportDay) : null;
    if (rows.length === 0 || (firstIndexDay != null && firstIndexDay > addDays(startDay, 7))) {
        const distinct = await prisma.$queryRaw<Array<{ ReportDay: Date }>>(Prisma.sql`
            SELECT DISTINCT ReportDay
            FROM t_StockDayReport
            WHERE ReportDay >= ${dbDate(from)} AND ReportDay <= ${dbDate(to)}
            ORDER BY ReportDay ASC
        `);
        rows = distinct;
    }
    const calendar = rows.map(row => dateKey(row.ReportDay));
    const indexByDate = new Map<string, number>();
    calendar.forEach((day, index) => indexByDate.set(day, index));
    return { calendar, indexByDate };
}

export async function loadPredictions(
    startDay: string,
    endDay: string,
    type: string,
): Promise<PredictionSignal[]> {
    const { start, end } = predictRange(startDay, endDay);
    const rows = await prisma.t_Predict.findMany({
        where: {
            Type: type,
            PredictTime: { gte: start, lte: end },
        },
        orderBy: { PredictTime: 'asc' },
    });
    return rows.map(row => ({
        predictKey: row.PredictKey,
        stockCode: row.StockCode ?? '',
        predictTime: row.PredictTime ?? new Date(0),
        dateKey: row.PredictTime ? dateKey(row.PredictTime) : '',
        price: Number(row.CurrentPrice ?? 0),
        rsi7: Number(row.RSI7 ?? 0),
        rsi14: Number(row.RSI14 ?? 0),
        type: row.Type ?? type,
        memo: row.Memo,
    }));
}

export async function loadChunk(
    startDay: string,
    endDay: string,
    signalDates: string[],
    calendar: LoadedCalendar,
    historyDays: number = 30,
    forwardDays: number = 18,
): Promise<ChunkData> {
    // 30 个自然日通常覆盖 ATR14 所需的约 20 个交易日；
    // W v2 需要 20 日结构 + MA20，调用方会传 45。
    // 因子评估需要 60 日历史 + 远期收益窗口，调用方会传更大的值。
    const loadStart = addDays(startDay, -historyDays);
    const loadEnd = addDays(endDay, forwardDays);
    const [reportRows, daylogByDate] = await Promise.all([
        prisma.$queryRaw<DayReportRow[]>(Prisma.sql`
            SELECT StockCode, ReportDay, TodayOpenPrice, TodayClosePrice,
                   TodayMaxPrice, TodayMinPrice, TradingVol, TradingPrice, TradingPriceAvg, RSI7, RSI14, BB, WIDTH
            FROM t_StockDayReport
            WHERE ReportDay >= ${dbDate(loadStart)} AND ReportDay <= ${dbDate(loadEnd)}
            ORDER BY StockCode ASC, ReportDay ASC
        `),
        loadDaylogs(signalDates),
    ]);

    const barsByStock = new Map<string, BarSeries>();
    const barsByDate = new Map<string, Map<string, Bar>>();
    for (const row of reportRows) {
        const bar = toBar(row);
        if (!bar) { continue; }
        let series = barsByStock.get(bar.stockCode);
        if (!series) {
            series = { bars: [], byDate: new Map<string, Bar>(), indexByDate: new Map<string, number>() };
            barsByStock.set(bar.stockCode, series);
        }
        const prev = series.bars.length > 0 ? series.bars[series.bars.length - 1] : null;
        finalizeBar(bar, prev);
        series.indexByDate.set(bar.dateKey, series.bars.length);
        series.bars.push(bar);
        series.byDate.set(bar.dateKey, bar);

        let dayMap = barsByDate.get(bar.dateKey);
        if (!dayMap) {
            dayMap = new Map<string, Bar>();
            barsByDate.set(bar.dateKey, dayMap);
        }
        dayMap.set(bar.stockCode, bar);
    }

    for (const series of barsByStock.values()) {
        computeAtr(series);
    }

    const refData = await getRefData();
    for (const series of barsByStock.values()) {
        refData.attach(series.bars);
    }

    const marketByDate = buildMarketStates(startDay, endDay, calendar, barsByStock, daylogByDate);
    return { barsByStock, barsByDate, daylogByDate, marketByDate };
}

function toBar(row: DayReportRow): Bar | null {
    const open = Number(row.TodayOpenPrice);
    const close = Number(row.TodayClosePrice);
    const high = Number(row.TodayMaxPrice);
    const low = Number(row.TodayMinPrice);
    const volume = Number(row.TradingVol);
    const amountRaw = Number(row.TradingPrice);
    const vwapRaw = Number(row.TradingPriceAvg);
    if (!Number.isFinite(close) || close <= 0) { return null; }
    if (!Number.isFinite(high) || !Number.isFinite(low) || high < low) { return null; }
    if (!Number.isFinite(open) || open <= 0) { return null; }
    return {
        stockCode: row.StockCode,
        dateKey: dateKey(row.ReportDay),
        open,
        close,
        high,
        low,
        volume: Number.isFinite(volume) ? volume : 0,
        amount: Number.isFinite(amountRaw) && amountRaw > 0 ? amountRaw : 0,
        vwap: Number.isFinite(vwapRaw) && vwapRaw > 0 ? vwapRaw : close,
        rsi7: Number(row.RSI7),
        rsi14: Number(row.RSI14),
        bb: row.BB == null ? NaN : Number(row.BB),
        width: row.WIDTH == null ? NaN : Number(row.WIDTH),
        prevClose: null,
        atr14: null,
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

function finalizeBar(bar: Bar, prev: Bar | null): void {
    const limit = limitRate(bar.stockCode);
    const gapLimit = gapLimitRate(bar.stockCode);
    if (prev) {
        bar.prevClose = prev.close;
        const change = bar.close / prev.close - 1;
        bar.oneWordLimitUp = isOneWord(bar) && change >= limit - 0.005;
        bar.oneWordLimitDown = isOneWord(bar) && change <= -limit + 0.005;
        bar.gapAnomaly = Math.abs(bar.open / prev.close - 1) > gapLimit;
    }
}

function isOneWord(bar: Bar): boolean {
    return Math.abs(bar.high - bar.low) < 1e-6;
}

function computeAtr(series: BarSeries): void {
    let atr: number | null = null;
    const trueRanges: number[] = [];
    for (let index = 0; index < series.bars.length; index++) {
        const bar = series.bars[index];
        const prev = index > 0 ? series.bars[index - 1] : null;
        const trueRange = prev
            ? Math.max(bar.high - bar.low, Math.abs(bar.high - prev.close), Math.abs(bar.low - prev.close))
            : bar.high - bar.low;
        if (index < 14) {
            trueRanges.push(trueRange);
            if (index === 13) {
                atr = trueRanges.reduce((sum, value) => sum + value, 0) / 14;
            }
        } else if (atr != null) {
            atr = (atr * 13 + trueRange) / 14;
        }
        bar.atr14 = atr;
    }
}

export function limitRate(stockCode: string): number {
    return stockCode.startsWith('sh688') || stockCode.startsWith('sz300') ? 0.2 : 0.1;
}

export function gapLimitRate(stockCode: string): number {
    return stockCode.startsWith('sh688') || stockCode.startsWith('sz300') ? 0.35 : 0.25;
}

async function loadDaylogs(dates: string[]): Promise<Map<string, Map<string, DaylogSnapshot>>> {
    const result = new Map<string, Map<string, DaylogSnapshot>>();
    const uniqueDates = [...new Set(dates)].sort();
    // 只加载有信号的日期，避免整月扫描；每批 6 天并发。
    for (let index = 0; index < uniqueDates.length; index += 6) {
        const batch = uniqueDates.slice(index, index + 6);
        const batches = await Promise.all(batch.map(day => queryDaylog(day)));
        for (const rows of batches) {
            for (const row of rows) {
                const day = dateKey(row.SearchTime);
                // 日线日志表存的是“本地时间字符串”，Prisma 会按 UTC 读出来，所以用 UTC getter 取时分。
                const minutes = row.SearchTime.getUTCHours() * 60 + row.SearchTime.getUTCMinutes();
                // 快照时间会随年份漂移（10:30/10:35/10:36、14:00/14:01/14:02），
                // 因此放宽窗口并选择最接近 10:30 / 14:00 的一条。
                const isMorning = minutes >= 628 && minutes <= 642;
                const isAfternoon = minutes >= 838 && minutes <= 852;
                if (!isMorning && !isAfternoon) { continue; }

                let dayMap = result.get(day);
                if (!dayMap) {
                    dayMap = new Map<string, DaylogSnapshot>();
                    result.set(day, dayMap);
                }
                let snapshot = dayMap.get(row.StockCode);
                if (!snapshot) {
                    snapshot = {
                        stockCode: row.StockCode,
                        dateKey: day,
                        price1030: null,
                        price1400: null,
                        open: Number(row.TodayOpeningPrice),
                        prevClose: Number(row.YesterdayClosingPrice),
                        volume: Number(row.TradingVolume),
                    };
                    dayMap.set(row.StockCode, snapshot);
                }
                const price = Number(row.CurrentPrice);
                if (!Number.isFinite(price) || price <= 0) { continue; }
                if (isMorning && preferMorning(minutes, snapshot.morningMinute)) {
                    snapshot.price1030 = price;
                    snapshot.morningMinute = minutes;
                }
                if (isAfternoon && preferAfternoon(minutes, snapshot.afternoonMinute)) {
                    snapshot.price1400 = price;
                    snapshot.afternoonMinute = minutes;
                }
            }
        }
    }
    return result;
}

async function queryDaylog(day: string): Promise<DaylogRow[]> {
    const from = dbDate(day);
    const to = dbDate(addDays(day, 1));
    return prisma.$queryRaw<DaylogRow[]>(Prisma.sql`
        SELECT StockCode, SearchTime, CurrentPrice, TodayOpeningPrice, YesterdayClosingPrice, TradingVolume
        FROM t_StockDayLog
        WHERE SearchTime >= ${from} AND SearchTime < ${to}
          AND (TIME(SearchTime) BETWEEN '10:28:00' AND '10:42:00'
            OR TIME(SearchTime) BETWEEN '13:58:00' AND '14:12:00')
    `);
}

/**
 * 上午优先取 10:30 之后最早的一条；若只有 10:30 之前的，取最接近 10:30 的。
 */
function preferMorning(minutes: number, current: number | undefined): boolean {
    if (current == null) { return true; }
    const candidateAfter = minutes >= 630;
    const currentAfter = current >= 630;
    if (candidateAfter !== currentAfter) { return candidateAfter; }
    if (candidateAfter) { return minutes < current; }
    return minutes > current;
}

function preferAfternoon(minutes: number, current: number | undefined): boolean {
    if (current == null) { return true; }
    return Math.abs(minutes - 840) < Math.abs(current - 840);
}

function buildMarketStates(
    startDay: string,
    endDay: string,
    calendar: LoadedCalendar,
    barsByStock: Map<string, BarSeries>,
    daylogByDate: Map<string, Map<string, DaylogSnapshot>>,
): Map<string, MarketState> {
    const result = new Map<string, MarketState>();
    const hs300 = barsByStock.get('sh000300');
    const startIndex = calendar.indexByDate.get(startDay) ?? 0;
    const endIndex = calendar.indexByDate.get(endDay) ?? calendar.calendar.length - 1;
    for (let index = startIndex; index <= endIndex; index++) {
        const day = calendar.calendar[index];
        if (!day) { continue; }
        const snapshots = daylogByDate.get(day);
        const breadth1030 = breadthOf(snapshots, 'price1030');
        const breadth1400 = breadthOf(snapshots, 'price1400');
        const hsSnapshot = snapshots?.get('sh000300');
        const indexRet1030 = returnOf(hsSnapshot?.price1030, hsSnapshot?.prevClose);
        const indexRet1400 = returnOf(hsSnapshot?.price1400, hsSnapshot?.prevClose);
        result.set(day, {
            dateKey: day,
            breadth1030,
            breadth1400,
            indexRet1030,
            indexRet1400,
            regime: regimeOf(hs300, day),
        });
    }
    return result;
}

function breadthOf(
    snapshots: Map<string, DaylogSnapshot> | undefined,
    field: 'price1030' | 'price1400',
): number | null {
    if (!snapshots) { return null; }
    let total = 0;
    let up = 0;
    for (const snapshot of snapshots.values()) {
        if (isIndexCode(snapshot.stockCode)) { continue; }
        if (snapshot.volume <= 0 || snapshot.prevClose <= 0) { continue; }
        const price = snapshot[field];
        if (price == null || price <= 0) { continue; }
        total++;
        if (price > snapshot.prevClose) { up++; }
    }
    return total > 0 ? up / total : null;
}

function returnOf(price: number | null | undefined, prevClose: number | null | undefined): number | null {
    if (price == null || prevClose == null || price <= 0 || prevClose <= 0) { return null; }
    return price / prevClose - 1;
}

function regimeOf(series: BarSeries | undefined, day: string): 'bull' | 'bear' | 'unknown' {
    if (!series) { return 'unknown'; }
    const index = series.indexByDate.get(day);
    if (index == null || index < 20) { return 'unknown'; }
    const closes: number[] = [];
    for (let i = index - 20; i < index; i++) {
        closes.push(series.bars[i].close);
    }
    const ma20 = closes.reduce((sum, value) => sum + value, 0) / closes.length;
    const prevClose = series.bars[index - 1].close;
    return prevClose > ma20 ? 'bull' : 'bear';
}
