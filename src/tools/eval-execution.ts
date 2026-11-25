import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
import commandLineArgs from 'command-line-args';
import logger from 'jet-logger';
import prisma from '@repos/prisma';
import {
    analyzeExecution,
    CostStats,
    ExecutionReport,
    ExecutionWindow,
    GroupStats,
} from '@services/simtrade/evaluation/execution';

dotenv.config();

const optionDefinitions = [
    { name: 'start', type: String },
    { name: 'end', type: String },
    { name: 'windows', type: String },
    { name: 'min-price', type: Number },
    { name: 'output-dir', type: String },
    { name: 'help', type: Boolean, alias: 'h' },
];

interface Options {
    start?: string;
    end?: string;
    windows?: string;
    'min-price'?: number;
    'output-dir'?: string;
    help?: boolean;
}

const MODEL_SLIPPAGE_BPS = 10;

async function main(): Promise<void> {
    const options = commandLineArgs(optionDefinitions) as Options;
    if (options.help || !options.start || !options.end) {
        printUsage();
        return;
    }
    const windows = parseList(options.windows ?? 'morning,afternoon') as ExecutionWindow[];
    for (const window of windows) {
        if (window !== 'morning' && window !== 'afternoon') {
            throw new Error(`未知 window: ${window}`);
        }
    }
    const config = {
        startDay: options.start,
        endDay: options.end,
        windows,
        minPrice: options['min-price'] ?? 0,
    };
    logger.info(`执行层分析 ${config.startDay} ~ ${config.endDay}`);
    logger.info(`窗口 ${windows.join(',')}  最低价 ${config.minPrice || '不限'}`);

    const report = await analyzeExecution(config);
    printReport(report);
    const file = writeReport(report, options['output-dir']);
    logger.info(`JSON: ${file}`);
    for (const warning of report.meta.warnings) { logger.warn(`  - ${warning}`); }
}

function printReport(report: ExecutionReport): void {
    const meta = report.meta;
    logger.info('============================================================');
    logger.info(`快照 ${meta.days} 天 / ${meta.observations} 条观测`);
    logger.info('整体（相对中价买入成本，bp）:');
    logStats(report.overall);
    const measuredRoundTrip = report.overall.meanBuyBps * 2;
    const modelRoundTrip = MODEL_SLIPPAGE_BPS * 2;
    logger.info(`  实测往返滑点 ${measuredRoundTrip.toFixed(2)}bp vs 模型 ${modelRoundTrip.toFixed(2)}bp`
        + `（${measuredRoundTrip <= modelRoundTrip ? '模型偏保守' : '模型偏乐观'}，差 ${(modelRoundTrip - measuredRoundTrip).toFixed(2)}bp）`);

    logger.info('按年份:');
    for (const row of report.byYear) { logGroup(row); }
    logger.info('按窗口:');
    for (const row of report.byWindow) { logGroup(row); }
    logger.info('按价格档:');
    for (const row of report.byPrice) { logGroup(row); }
    logger.info('按当日振幅档:');
    for (const row of report.byVol) { logGroup(row); }

    const combos = report.byPriceVol.filter(row => row.n >= 300);
    if (combos.length > 0) {
        logger.info('价格 × 振幅（样本 >=300）:');
        for (const row of combos) { logGroup(row); }
    }

    const sealed = report.sealed;
    logger.info('可成交性:');
    logger.info(`  观测 ${sealed.observations}  无卖一 ${sealed.noAsk}（${(sealed.noAsk / Math.max(1, sealed.observations) * 100).toFixed(2)}%）`
        + `  无买一 ${sealed.noBid}  停牌/零量 ${sealed.suspended}（${sealed.suspendedRatePct.toFixed(2)}%）`);
    logger.info(`  涨停 ${sealed.limitUp}（${sealed.limitUpRatePct.toFixed(2)}%）  封死涨停（无卖一）${sealed.sealedLimitUp}（${sealed.sealedRatePct.toFixed(2)}%）`);

    logger.info('时点噪声（快照相对目标时点的偏移 + 窗口内漂移）:');
    for (const row of report.timing) {
        const drift = Number.isFinite(row.meanDriftBps)
            ? `${row.meanDriftBps.toFixed(1)}bp se=${row.seBps.toFixed(1)} t=${Number.isFinite(row.tStat) ? row.tStat.toFixed(1) : '-'}（可估 ${row.driftDays} 天）`
            : '样本内时间跨度不足 3 分钟，无法估计漂移';
        logger.info(`  ${row.year}  days=${row.days}  偏移 p50=${row.medianOffsetMin}min p90=${row.p90OffsetMin}min max=${row.maxOffsetMin}min  ${drift}`);
    }
}

function logStats(stats: CostStats): void {
    logger.info(`  n=${stats.n}  mean=${stats.meanBuyBps.toFixed(2)}bp  p50=${stats.p50BuyBps.toFixed(2)}  p75=${stats.p75BuyBps.toFixed(2)}  p90=${stats.p90BuyBps.toFixed(2)}`
        + `  价差=${stats.meanSpreadBps.toFixed(2)}bp  相对成交价=${stats.meanBuyVsLastBps.toFixed(2)}bp`);
}

function logGroup(row: GroupStats): void {
    logger.info(`  ${row.key.padEnd(18)} n=${String(row.n).padStart(7)}  mean=${row.meanBuyBps.toFixed(2)}bp  p50=${row.p50BuyBps.toFixed(2)}  p90=${row.p90BuyBps.toFixed(2)}  价差=${row.meanSpreadBps.toFixed(2)}bp`);
}

function writeReport(report: ExecutionReport, outputDir = 'data/eval'): string {
    const dir = path.resolve(process.cwd(), outputDir, 'execution');
    fs.mkdirSync(dir, { recursive: true });
    const name = `${report.meta.startDay}_${report.meta.endDay}_min${report.meta.minPrice}`;
    const file = path.join(dir, `${name}.json`);
    fs.writeFileSync(file, JSON.stringify(report, null, 2), 'utf-8');
    return file;
}

function parseList(value: string): string[] {
    return value.split(',').map(item => item.trim()).filter(Boolean);
}

function printUsage(): void {
    logger.info('用法: npm run eval:execution -- --start 2023-01-01 --end 2026-11-20 [options]');
    logger.info('  --windows morning,afternoon   默认两个窗口都算');
    logger.info('  --min-price 15                只看不低于该价格的股票（对齐 W 池），默认 0');
    logger.info('  --output-dir data/eval        输出目录');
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
