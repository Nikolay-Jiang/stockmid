import dotenv from 'dotenv';
import commandLineArgs from 'command-line-args';
import logger from 'jet-logger';
import prisma from '@repos/prisma';
import {
    fetchArchiveSnapshots,
    fetchSnapshotHtml,
    listNewsDates,
    logNewsSyncSummary,
    pickSnapshot,
    saveNewsSnapshot,
} from '@repos/news-repo';
import type { NewsSnapshotType } from '@services/simtrade/news';
import {
    NEWS_SNAPSHOTS,
    SNAPSHOT_CUTOFF_MINUTES,
    computeNewsMetrics,
    metricsToRows,
    parseNewsSnapshot,
} from '@services/simtrade/news';

dotenv.config();

const optionDefinitions = [
    { name: 'from', type: String },
    { name: 'to', type: String },
    { name: 'today', type: Boolean },
    { name: 'missing', type: Boolean },
    { name: 'snapshot', type: String },
    { name: 'limit', type: Number },
    { name: 'help', type: Boolean, alias: 'h' },
];

interface Options {
    from?: string;
    to?: string;
    today?: boolean;
    missing?: boolean;
    snapshot?: string;
    limit?: number;
    help?: boolean;
}

const DEFAULT_START = '2026-03-03';
const MIN_SNAPSHOT_MINUTES: Record<NewsSnapshotType, number> = {
    am: 9 * 60 + 30,
    pm: 14 * 60 + 30,
};

async function main(): Promise<void> {
    const options = commandLineArgs(optionDefinitions) as Options;
    if (options.help) { printUsage(); return; }

    const today = beijingToday();
    const from = options.from ?? DEFAULT_START;
    const to = options.to ?? today;
    const snapshotTypes = parseSnapshots(options.snapshot);

    let dates: string[];
    if (options.today) {
        dates = [today];
    } else {
        dates = dateRange(from, to);
    }
    if (options.missing) {
        const have = await listNewsDates(from, to, 'pm');
        dates = dates.filter(day => (have.get(day) ?? 0) < MIN_SNAPSHOT_MINUTES.pm);
    }
    if (options.limit != null && options.limit > 0) { dates = dates.slice(0, options.limit); }

    logger.info(`新闻同步 ${dates.length} 天（${dates[0] ?? '-'} ~ ${dates[dates.length - 1] ?? '-'}），`
        + `快照 ${snapshotTypes.join(',')}`);
    let done = 0;
    let failed = 0;
    let savedItems = 0;
    for (const date of dates) {
        try {
            const times = await fetchArchiveSnapshots(date);
            if (times.length === 0) {
                failed++;
                logger.warn(`${date} 没有归档快照，跳过`);
                continue;
            }
            const parts: string[] = [];
            for (const type of snapshotTypes) {
                const time = pickSnapshot(times, SNAPSHOT_CUTOFF_MINUTES[type]);
                if (!time) { continue; }
                if (minutesOfTime(time) < MIN_SNAPSHOT_MINUTES[type]) {
                    logger.warn(`${date} ${type} 快照 ${time} 过早，跳过（等待完整快照）`);
                    continue;
                }
                const html = await fetchSnapshotHtml(date, time);
                if (!html) {
                    logger.warn(`${date} ${type} 快照 ${time} 不存在`);
                    continue;
                }
                const parsed = parseNewsSnapshot(html);
                if (parsed.items.length === 0) {
                    logger.warn(`${date} ${type} 快照 ${time} 解析为空`);
                    continue;
                }
                const metrics = computeNewsMetrics(parsed.items);
                const rows = metricsToRows(metrics);
                rows.push({ metric: 'snapshot_minute', value: minutesOfTime(time) });
                await saveNewsSnapshot(date, type, parsed.items, rows);
                savedItems += parsed.items.length;
                parts.push(`${type}=${time}(${parsed.items.length}条,risk=${metrics.riskHeat})`);
            }
            done++;
            if (done % 10 === 0 || done === dates.length) {
                logger.info(`进度 ${done}/${dates.length}：${date} ${parts.join(' ')}`);
            }
        } catch (error) {
            failed++;
            logger.warn(`${date} 同步失败：${error instanceof Error ? error.message : String(error)}`);
        }
    }
    logger.info(`新闻同步完成：成功 ${done} 天，失败 ${failed} 天，写入条目 ${savedItems} 条`);
    await logNewsSyncSummary();
}

function parseSnapshots(value: string | undefined): NewsSnapshotType[] {
    if (!value) { return NEWS_SNAPSHOTS.slice(); }
    const result: NewsSnapshotType[] = [];
    for (const item of value.split(',').map(part => part.trim()).filter(Boolean)) {
        if (item !== 'am' && item !== 'pm') { throw new Error(`未知快照类型: ${item}`); }
        result.push(item);
    }
    return result.length > 0 ? result : NEWS_SNAPSHOTS.slice();
}

function minutesOfTime(time: string): number {
    const [hour, minute] = time.split('-').map(Number);
    return hour * 60 + minute;
}

function beijingToday(): string {
    return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function dateRange(from: string, to: string): string[] {
    const result: string[] = [];
    const start = Date.parse(`${from}T00:00:00Z`);
    const end = Date.parse(`${to}T00:00:00Z`);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) {
        throw new Error(`日期区间不合法: ${from} ~ ${to}`);
    }
    for (let time = start; time <= end; time += 86400000) {
        result.push(new Date(time).toISOString().slice(0, 10));
    }
    return result;
}

function printUsage(): void {
    logger.info('用法: npm run sync:news -- --from 2026-03-03 [options]');
    logger.info('  --from     起始日期，默认 2026-03-03');
    logger.info('  --to       结束日期，默认今天');
    logger.info('  --today    只同步今天');
    logger.info('  --missing  只补库里缺失的日期');
    logger.info('  --snapshot am,pm（默认两个都抓）');
    logger.info('  --limit    只处理前 N 天（调试）');
}

async function run(): Promise<void> {
    try {
        await main();
    } catch (error) {
        logger.err(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
    } finally {
        await prisma.$disconnect();
    }
}

void run();
