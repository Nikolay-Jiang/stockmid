import dotenv from 'dotenv';
import commandLineArgs from 'command-line-args';
import logger from 'jet-logger';
import prisma from '@repos/prisma';
import {
    AdjustRow,
    INDEX_TYPES,
    SectorRow,
    ShareRow,
    configureRefDataFetch,
    fetchDividendEvents,
    fetchIndexMembers,
    fetchIndustry,
    fetchShareCapital,
    listStockCodes,
    listSyncedShareCodes,
    loadAdjustPrevCloses,
    loadRefStatus,
    replaceAdjustRows,
    replaceSectorRows,
    replaceShareRows,
} from '@repos/refdata-repo';

dotenv.config();

const optionDefinitions = [
    { name: 'what', type: String, defaultOption: true },
    { name: 'start', type: String },
    { name: 'limit', type: Number },
    { name: 'codes', type: String },
    { name: 'concurrency', type: Number },
    { name: 'interval', type: Number },
    { name: 'refresh', type: Boolean },
    { name: 'index-only', type: Boolean },
    { name: 'help', type: Boolean, alias: 'h' },
];

interface Options {
    what?: string;
    start?: string;
    limit?: number;
    codes?: string;
    concurrency?: number;
    interval?: number;
    refresh?: boolean;
    'index-only'?: boolean;
    help?: boolean;
}

async function main(): Promise<void> {
    const options = commandLineArgs(optionDefinitions) as Options;
    if (options.help || !options.what) { printUsage(); return; }
    configureRefDataFetch({ concurrency: options.concurrency, minIntervalMs: options.interval });

    const startDay = options.start ?? '2021-01-01';
    const limit = options.limit != null && options.limit > 0 ? options.limit : undefined;
    const codeFilter = options.codes
        ? new Set(options.codes.split(',').map(item => item.trim()).filter(Boolean))
        : null;

    let codes: string[] | null = null;
    const getCodes = async (): Promise<string[]> => {
        if (!codes) {
            codes = await listStockCodes();
            if (codeFilter) { codes = codes.filter(code => codeFilter.has(code)); }
            if (limit) { codes = codes.slice(0, limit); }
        }
        return codes;
    };

    switch (options.what) {
        case 'adjust':
            await syncAdjust(startDay);
            break;
        case 'shares':
            await syncShares(await getCodes(), options.refresh ?? false);
            break;
        case 'sector':
            await syncSector(await getCodes(), options['index-only'] ?? false);
            break;
        case 'status': {
            const healthy = await printStatus();
            if (!healthy) { process.exitCode = 1; }
            break;
        }
        case 'all':
            await syncAdjust(startDay);
            await syncShares(await getCodes(), options.refresh ?? false);
            await syncSector(await getCodes(), options['index-only'] ?? false);
            break;
        default:
            throw new Error(`未知任务: ${options.what}`);
    }
}

/**
 * 复权事件：拉取分红送配 -> 建表 -> 用未复权收盘价计算乘法累计因子。
 *
 * 后复权因子：f_t = f_{t-1} * (1 + 送转比例) * P_{t-1} / (P_{t-1} - 每股派息)
 * 其中 P_{t-1} 为除权日前最后一个交易日的未复权收盘价。
 */
async function syncAdjust(startDay: string): Promise<void> {
    logger.info(`同步复权事件，起始日 ${startDay}`);
    const today = beijingToday();
    const known = new Set(await listStockCodes());
    // 只写入已经发生的除权事件：未来除权日的前收盘价还不存在，提前计算会失真
    const events = (await fetchDividendEvents(startDay))
        .filter(event => known.has(event.code) && event.exDate <= today);
    logger.info(`分红送配事件 ${events.length} 条（已剔除库外股票与未来除权日）`);

    // 同一股票同一日期可能有多条（多次分红），合并成一条事件
    const merged = new Map<string, AdjustRow>();
    for (const event of events) {
        const key = `${event.code}|${event.exDate}`;
        const existing = merged.get(key);
        if (!existing) {
            merged.set(key, {
                stockCode: event.code,
                exDate: event.exDate,
                cashDividend: event.cashDividend,
                shareRatio: event.shareRatio,
                factor: 1,
            });
        } else {
            existing.cashDividend += event.cashDividend;
            existing.shareRatio = (1 + existing.shareRatio) * (1 + event.shareRatio) - 1;
        }
    }
    const rows = [...merged.values()];
    logger.info(`合并后事件 ${rows.length} 条，写入 t_StockAdjust`);

    let missing = 0;
    let total = 0;
    let stocks = 0;
    let written = 0;
    // 整个重建放在一个事务里：评估进程不会读到 Factor 还没回填的中间状态
    await prisma.$transaction(async tx => {
        await replaceAdjustRows(rows, tx);
        const withPrev = await loadAdjustPrevCloses(tx);
        total = withPrev.length;
        const updates: AdjustRow[] = [];
        let currentCode = '';
        let factor = 1;
        for (const row of withPrev) {
            if (row.stockCode !== currentCode) { currentCode = row.stockCode; factor = 1; }
            const price = row.prevClose;
            if (price == null || !(price > 0)) { missing++; continue; }
            if (row.cashDividend > 0 && price > row.cashDividend) {
                factor = factor * (1 + row.shareRatio) * price / (price - row.cashDividend);
            } else if (row.shareRatio > 0) {
                factor = factor * (1 + row.shareRatio);
            }
            updates.push({
                stockCode: row.stockCode,
                exDate: row.exDate,
                cashDividend: row.cashDividend,
                shareRatio: row.shareRatio,
                factor,
            });
        }
        // 只保留能算出因子的有效事件，避免留下无法复权的脏数据
        await replaceAdjustRows(updates, tx);
        stocks = new Set(updates.map(row => row.stockCode)).size;
        written = updates.length;
    }, { timeout: 180000, maxWait: 30000 });

    logger.info(`复权因子完成：${written} 条 / ${stocks} 只，缺前收盘 ${missing} 条`);
    logger.info(warnMissing(missing, total));
}

function beijingToday(): string {
    return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function warnMissing(missing: number, total: number): string {
    if (missing === 0 || total === 0) { return '无缺失'; }
    return `警告：${missing} 条事件缺少前收盘价（${(missing / total * 100).toFixed(2)}%），对应股票该次除权未计入`;
}

async function syncShares(codes: string[], refresh: boolean): Promise<void> {
    const synced = refresh ? new Set<string>() : await listSyncedShareCodes();
    const todo = codes.filter(code => !synced.has(code));
    logger.info(`同步股本：待处理 ${todo.length} / ${codes.length}（已存在 ${codes.length - todo.length}）`);
    const batchSize = 40;
    let done = 0;
    let failed = 0;
    let rows = 0;
    for (let index = 0; index < todo.length; index += batchSize) {
        const batch = todo.slice(index, index + batchSize);
        const results = await Promise.all(batch.map(async code => {
            try {
                return await fetchShareCapital(code);
            } catch (error) {
                failed++;
                const message = error instanceof Error ? error.message : String(error);
                logger.warn(`股本失败 ${code}: ${message}`);
                return [] as ShareRow[];
            }
        }));
        const buffer: ShareRow[] = [];
        for (const item of results) { buffer.push(...item); }
        if (buffer.length > 0) { await replaceShareRows(buffer); }
        rows += buffer.length;
        done += batch.length;
        if (done % 400 === 0 || done >= todo.length) {
            logger.info(`股本进度 ${done}/${todo.length}，写入 ${rows} 条，失败 ${failed}`);
        }
    }
    logger.info(`股本同步完成：${done} 只，${rows} 条，失败 ${failed}`);
}

async function syncSector(codes: string[], indexOnly = false): Promise<void> {
    const asOf = beijingToday();
    const rows: SectorRow[] = [];
    const seen = new Set<string>();
    const pushRow = (row: SectorRow): void => {
        const key = `${row.stockCode}|${row.sectorType}|${row.sectorCode}|${row.inDate}`;
        if (seen.has(key)) { return; }
        seen.add(key);
        rows.push(row);
    };

    for (const typeId of Object.keys(INDEX_TYPES)) {
        const meta = INDEX_TYPES[typeId];
        const members = await fetchIndexMembers(typeId);
        logger.info(`指数 ${meta.name}(${meta.code}) 成分 ${members.length} 只`);
        for (const stockCode of members) {
            pushRow({
                stockCode,
                sectorType: 'index',
                sectorCode: meta.code,
                sectorName: meta.name,
                sectorLevel: null,
                inDate: '2000-01-01',
                outDate: null,
                asOf,
            });
        }
    }

    let failed = 0;
    if (!indexOnly) {
        failed = await syncIndustry(codes, asOf, pushRow);
    }

    await replaceSectorRows(rows, indexOnly ? ['index'] : ['industry', 'index']);
    logger.info(`板块同步完成：${rows.length} 条（${indexOnly ? '仅指数' : '行业+指数'}），失败 ${failed}`);
}

async function syncIndustry(
    codes: string[],
    asOf: string,
    pushRow: (row: SectorRow) => void,
): Promise<number> {
    const batchSize = 40;
    let done = 0;
    let failed = 0;
    const rows: SectorRow[] = [];
    for (let index = 0; index < codes.length; index += batchSize) {
        const batch = codes.slice(index, index + batchSize);
        const results = await Promise.all(batch.map(async code => {
            try {
                return { code, industry: await fetchIndustry(code) };
            } catch (error) {
                failed++;
                const message = error instanceof Error ? error.message : String(error);
                logger.warn(`行业失败 ${code}: ${message}`);
                return { code, industry: null };
            }
        }));
        for (const item of results) {
            if (!item.industry) { continue; }
            const levels: Array<[number, string]> = [
                [1, item.industry.l1],
                [2, item.industry.l2],
                [3, item.industry.l3],
            ];
            for (const [level, name] of levels) {
                const row: SectorRow = {
                    stockCode: item.code,
                    sectorType: 'industry',
                    sectorCode: name,
                    sectorName: name,
                    sectorLevel: level,
                    inDate: '2000-01-01',
                    outDate: null,
                    asOf,
                };
                rows.push(row);
                pushRow(row);
            }
        }
        done += batch.length;
        if (done % 400 === 0 || done >= codes.length) {
            logger.info(`行业进度 ${done}/${codes.length}，累计 ${rows.length} 条，失败 ${failed}`);
        }
    }
    return failed;
}

async function printStatus(): Promise<boolean> {
    const status = await loadRefStatus();
    const today = beijingToday();
    logger.info('参考数据状态:');
    logger.info(`  股票池     ${status.universeStocks} 只`);
    logger.info(`  复权事件   ${status.adjustRows} 条 / ${status.adjustStocks} 只，`
        + `最后更新 ${status.adjustLastSync ?? '无'}，最新除权日 ${status.adjustMaxExDate ?? '无'}`);
    logger.info(`  股本       ${status.shareRows} 条 / ${status.shareStocks} 只，`
        + `最后更新 ${status.shareLastSync ?? '无'}，最新生效日 ${status.shareMaxEffective ?? '无'}`);
    logger.info(`  行业/指数  ${status.sectorRows} 条 / ${status.sectorStocks} 只，`
        + `快照日 ${status.sectorAsOf ?? '无'}`);

    const problems: string[] = [];
    const stale = (value: string | null, maxAgeDays: number): boolean => {
        if (!value) { return true; }
        const from = Date.parse(`${value.slice(0, 10)}T00:00:00Z`);
        return (Date.parse(`${today}T00:00:00Z`) - from) / 86400000 > maxAgeDays;
    };

    if (status.adjustRows === 0) {
        problems.push('t_StockAdjust 为空，请执行 sync:refdata -- adjust');
    } else {
        if (stale(status.adjustLastSync, 4)) {
            problems.push(`复权数据超过 4 天未更新（${status.adjustLastSync ?? '无'}）`);
        }
        if (status.adjustStocks < status.universeStocks * 0.7) {
            problems.push(`复权覆盖不足：${status.adjustStocks}/${status.universeStocks}`);
        }
    }
    if (status.shareRows === 0) {
        problems.push('t_StockShareCapital 为空，请执行 sync:refdata -- shares');
    } else if (stale(status.shareLastSync, 10)) {
        problems.push(`股本超过 10 天未更新（${status.shareLastSync ?? '无'}）`);
    }
    if (status.sectorRows === 0) {
        problems.push('t_StockSector 为空，请执行 sync:refdata -- sector');
    } else if (stale(status.sectorAsOf, 40)) {
        problems.push(`行业/指数快照超过 40 天未更新（${status.sectorAsOf ?? '无'}）`);
    }

    if (problems.length === 0) {
        logger.info('状态正常');
        return true;
    }
    for (const problem of problems) { logger.warn(`  - ${problem}`); }
    return false;
}

function printUsage(): void {
    logger.info('用法: npm run sync:refdata -- adjust|shares|sector|status|all [options]');
    logger.info('');
    logger.info('  adjust   分红送配 -> 复权事件（默认 2021-01-01 起，全量重建）');
    logger.info('  shares   股本变动（按股票断点续跑）');
    logger.info('  sector   行业分类 + 指数成分（当前快照）');
    logger.info('  status   打印三张表的新鲜度与覆盖率，异常时返回非 0');
    logger.info('  all      依次执行 adjust / shares / sector');
    logger.info('');
    logger.info('可选:');
    logger.info('  --start       复权事件起始日，默认 2021-01-01');
    logger.info('  --limit       只处理前 N 只股票（调试）');
    logger.info('  --codes       逗号分隔的股票代码（调试）');
    logger.info('  --concurrency 并发数，默认 3');
    logger.info('  --interval    请求最小间隔毫秒，默认 120');
    logger.info('  --refresh     股本忽略已存在数据，全量重刷');
    logger.info('  --index-only  sector 只刷新指数成分，不动行业');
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
