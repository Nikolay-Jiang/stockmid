import { Prisma } from '@prisma/client';
import prisma from '@repos/prisma';
import logger from 'jet-logger';
import { NEWS_ARCHIVE_BASE } from '@services/simtrade/news/config';
import { NewsItem } from '@services/simtrade/news/parser';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36';
const MIN_INTERVAL_MS = 250;
let lastRequestAt = 0;

function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function httpText(url: string, retries = 4): Promise<string | null> {
    let lastError = '';
    for (let attempt = 0; attempt < retries; attempt++) {
        const wait = lastRequestAt + MIN_INTERVAL_MS - Date.now();
        if (wait > 0) { await sleep(wait); }
        lastRequestAt = Date.now();
        try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 25000);
            try {
                const response = await fetch(url, {
                    headers: { 'User-Agent': UA },
                    signal: controller.signal,
                });
                if (response.status === 404) { return null; }
                if (!response.ok) { throw new Error(`HTTP ${response.status}`); }
                return await response.text();
            } finally {
                clearTimeout(timer);
            }
        } catch (error) {
            lastError = error instanceof Error ? error.message : String(error);
            if (attempt < retries - 1) {
                await sleep(600 * (attempt + 1) + Math.floor(Math.random() * 300));
            }
        }
    }
    throw new Error(`请求失败 ${url}: ${lastError}`);
}

/** 读取某天的快照文件列表（HH-MM）。 */
export async function fetchArchiveSnapshots(date: string): Promise<string[]> {
    const html = await httpText(`${NEWS_ARCHIVE_BASE}/${date}/`);
    if (!html) { return []; }
    const times = new Set<string>();
    const pattern = /href="(\d{2}-\d{2})\.html"/g;
    let match = pattern.exec(html);
    while (match) {
        times.add(match[1]);
        match = pattern.exec(html);
    }
    return [...times].sort();
}

export async function fetchSnapshotHtml(date: string, time: string): Promise<string | null> {
    return httpText(`${NEWS_ARCHIVE_BASE}/${date}/${time}.html`);
}

function minutesOf(time: string): number {
    const [hour, minute] = time.split('-').map(Number);
    return hour * 60 + minute;
}

/** 取截止时间之前最近的一个快照；若都晚于截止时间，退回最早的一个。 */
export function pickSnapshot(times: string[], cutoffMinutes: number): string | null {
    if (times.length === 0) { return null; }
    let best: string | null = null;
    for (const time of times) {
        if (minutesOf(time) <= cutoffMinutes) {
            if (best == null || minutesOf(time) > minutesOf(best)) { best = time; }
        }
    }
    return best ?? times[0];
}

function chunks<T>(items: T[], size: number): T[][] {
    const result: T[][] = [];
    for (let index = 0; index < items.length; index += size) {
        result.push(items.slice(index, index + size));
    }
    return result;
}

/** 幂等写入某天某快照的条目与指标。 */
export async function saveNewsSnapshot(
    date: string,
    snapshot: string,
    items: NewsItem[],
    metrics: Array<{ metric: string; value: number }>,
): Promise<void> {
    await prisma.$transaction(async tx => {
        await tx.$executeRaw(Prisma.sql`
            DELETE FROM t_NewsItem WHERE TradeDate = ${date} AND Snapshot = ${snapshot}
        `);
        await tx.$executeRaw(Prisma.sql`
            DELETE FROM t_NewsDaily WHERE TradeDate = ${date} AND Snapshot = ${snapshot}
        `);
        for (const batch of chunks(items, 400)) {
            const values = batch.map(item => Prisma.sql`(
                ${date}, ${snapshot}, ${item.category}, ${item.platform}, ${item.titleHash},
                ${item.title}, ${item.url}, ${item.rankNo}, ${item.countNo},
                ${item.timeWindow}, ${item.isNew ? 1 : 0}
            )`);
            await tx.$executeRaw(Prisma.sql`
                INSERT INTO t_NewsItem
                    (TradeDate, Snapshot, Category, Platform, TitleHash, Title, Url,
                     RankNo, CountNo, TimeWindow, IsNew)
                VALUES ${Prisma.join(values)}
            `);
        }
        if (metrics.length > 0) {
            const values = metrics.map(row => Prisma.sql`(
                ${date}, ${snapshot}, ${row.metric}, ${row.value.toFixed(6)}
            )`);
            await tx.$executeRaw(Prisma.sql`
                INSERT INTO t_NewsDaily (TradeDate, Snapshot, Metric, Value)
                VALUES ${Prisma.join(values)}
            `);
        }
    }, { timeout: 120000, maxWait: 15000 });
}

function dayString(value: Date | null | undefined): string | null {
    if (!value) { return null; }
    return value.toISOString().slice(0, 10);
}

/** 已入库的日期 -> 该快照的实际分钟数（用于判断是否为完整快照）。 */
export async function listNewsDates(
    startDay: string,
    endDay: string,
    snapshot: string,
): Promise<Map<string, number>> {
    const rows = await prisma.$queryRaw<Array<{
        TradeDate: Date; minute: unknown;
    }>>(Prisma.sql`
        SELECT TradeDate, MAX(CASE WHEN Metric = 'snapshot_minute' THEN Value END) AS minute
        FROM t_NewsDaily
        WHERE Snapshot = ${snapshot} AND TradeDate BETWEEN ${startDay} AND ${endDay}
        GROUP BY TradeDate
    `);
    const result = new Map<string, number>();
    for (const row of rows) {
        const day = dayString(row.TradeDate);
        if (!day) { continue; }
        result.set(day, Number(row.minute) || 0);
    }
    return result;
}

/** 读取每日指标，返回 date -> metric -> value。 */
export async function loadNewsDaily(
    startDay: string,
    endDay: string,
    snapshot: string,
): Promise<Map<string, Record<string, number>>> {
    const rows = await prisma.$queryRaw<Array<{
        TradeDate: Date; Metric: string; Value: unknown;
    }>>(Prisma.sql`
        SELECT TradeDate, Metric, Value FROM t_NewsDaily
        WHERE Snapshot = ${snapshot} AND TradeDate BETWEEN ${startDay} AND ${endDay}
        ORDER BY TradeDate ASC
    `);
    const result = new Map<string, Record<string, number>>();
    for (const row of rows) {
        const day = dayString(row.TradeDate);
        if (!day) { continue; }
        let entry = result.get(day);
        if (!entry) { entry = {}; result.set(day, entry); }
        const value = Number(row.Value);
        if (Number.isFinite(value)) { entry[row.Metric] = value; }
    }
    return result;
}

export type NewsSnapshotRef = {
    date: string;
    snapshot: string;
    minute: number;
};

/** 读取某区间的交易日（以沪深300日报为基准）。 */
export async function loadTradingDays(
    startDay: string,
    endDay: string,
): Promise<Set<string>> {
    const rows = await prisma.$queryRaw<Array<{ ReportDay: Date }>>(Prisma.sql`
        SELECT DISTINCT ReportDay FROM t_StockDayReport
        WHERE StockCode = 'sh000300' AND ReportDay BETWEEN ${startDay} AND ${endDay}
        ORDER BY ReportDay ASC
    `);
    const result = new Set<string>();
    for (const row of rows) {
        const day = dayString(row.ReportDay);
        if (day) { result.add(day); }
    }
    return result;
}

/** 读取 maxDay 之前最近的一条快照；pm 优先于 am。 */
export async function findLatestNewsSnapshot(
    maxDay: string,
    snapshot?: string,
): Promise<NewsSnapshotRef | null> {
    const snapshotFilter = snapshot
        ? Prisma.sql`AND Snapshot = ${snapshot}`
        : Prisma.empty;
    const rows = await prisma.$queryRaw<Array<{
        TradeDate: Date; Snapshot: string; minute: unknown;
    }>>(Prisma.sql`
        SELECT TradeDate, Snapshot,
               MAX(CASE WHEN Metric = 'snapshot_minute' THEN Value END) AS minute
        FROM t_NewsDaily
        WHERE TradeDate <= ${maxDay} ${snapshotFilter}
        GROUP BY TradeDate, Snapshot
        ORDER BY TradeDate DESC, CASE WHEN Snapshot = 'pm' THEN 0 ELSE 1 END
        LIMIT 1
    `);
    const row = rows[0];
    if (!row) { return null; }
    const date = dayString(row.TradeDate);
    if (!date) { return null; }
    return {
        date,
        snapshot: row.Snapshot,
        minute: Number(row.minute) || 0,
    };
}

export async function logNewsSyncSummary(): Promise<void> {
    const rows = await prisma.$queryRaw<Array<{
        cnt: bigint | number; days: bigint | number; minDay: Date | null; maxDay: Date | null;
    }>>(Prisma.sql`
        SELECT COUNT(*) AS cnt, COUNT(DISTINCT TradeDate) AS days,
               MIN(TradeDate) AS minDay, MAX(TradeDate) AS maxDay
        FROM t_NewsItem
    `);
    const row = rows[0];
    logger.info(`新闻条目：${Number(row?.cnt ?? 0)} 条 / ${Number(row?.days ?? 0)} 天，`
        + `${dayString(row?.minDay) ?? '无'} ~ ${dayString(row?.maxDay) ?? '无'}`);
}
