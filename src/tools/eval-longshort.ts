import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
import commandLineArgs from 'command-line-args';
import logger from 'jet-logger';
import prisma from '@repos/prisma';
import {
    ALL_FACTORS,
    FactorName,
    createConfig,
    createLongShortConfig,
    simulateLongShort,
} from '@services/simtrade/evaluation';

dotenv.config();

const optionDefinitions = [
    { name: 'start', type: String },
    { name: 'end', type: String },
    { name: 'factor', type: String },
    { name: 'horizon', type: Number },
    { name: 'long', type: Number },
    { name: 'short', type: Number },
    { name: 'long-gross', type: Number },
    { name: 'short-gross', type: Number },
    { name: 'capital', type: Number },
    { name: 'short-quantile', type: Number },
    { name: 'borrow', type: Number },
    { name: 'min-price', type: Number },
    { name: 'short-liquidity', type: Number },
    { name: 'boards', type: String },
    { name: 'position', type: Number },
    { name: 'output-dir', type: String },
    { name: 'help', type: Boolean, alias: 'h' },
];

interface Options {
    start?: string;
    end?: string;
    factor?: string;
    horizon?: number;
    long?: number;
    short?: number;
    'long-gross'?: number;
    'short-gross'?: number;
    capital?: number;
    'short-quantile'?: number;
    borrow?: number;
    'min-price'?: number;
    'short-liquidity'?: number;
    boards?: string;
    position?: number;
    'output-dir'?: string;
    help?: boolean;
}

async function main(): Promise<void> {
    const options = commandLineArgs(optionDefinitions) as Options;
    if (options.help || !options.start || !options.end) {
        printUsage();
        return;
    }
    const factor = (options.factor ?? 'rev_20') as FactorName;
    if (!ALL_FACTORS.includes(factor)) { throw new Error(`未知 factor: ${factor}`); }
    const cost = createConfig({
        startDay: options.start,
        endDay: options.end,
        positionSize: options.position ?? 20000,
    });
    const config = createLongShortConfig({
        startDay: options.start,
        endDay: options.end,
        factor,
        horizon: options.horizon ?? 10,
        longCount: options.long ?? 25,
        shortCount: options.short ?? 25,
        longGross: options['long-gross'] ?? 500000,
        shortGross: options['short-gross'] ?? 500000,
        capital: options.capital,
        shortQuantile: options['short-quantile'] ?? 0.2,
        borrowRate: options.borrow ?? 0.08,
        minPrice: options['min-price'] ?? 15,
        shortLiquidityTop: options['short-liquidity'] ?? 0.5,
        filterBoards: parseList(options.boards ?? ''),
        cost,
    });

    logger.info(`B 多空 cohort ${config.startDay} ~ ${config.endDay}`);
    logger.info(`因子 ${config.factor}  H=${config.horizon}  多 ${config.longCount} / 空 ${config.shortCount}`);
    logger.info(`Gross: 多 ${config.longGross} / 空 ${config.shortGross}  本金 ${config.capital}  借券 ${(config.borrowRate * 100).toFixed(1)}%/年  空头池流动性前 ${(config.shortLiquidityTop * 100).toFixed(0)}%`);

    const report = await simulateLongShort(config, message => logger.info(message));
    printReport(report);
    const file = writeReport(report, options['output-dir']);
    logger.info(`JSON: ${file}`);
}

function printReport(report: Awaited<ReturnType<typeof simulateLongShort>>): void {
    const s = report.summary;
    logger.info('============================================================');
    logger.info(`B 多空 ${report.meta.startDay} ~ ${report.meta.endDay}  因子 ${report.meta.factor}  H${report.meta.horizon}`);
    logger.info(`Cohorts ${s.cohorts}  平均多头 ${s.avgLongCount} / 空头 ${s.avgShortCount}`);
    logger.info(`多头累计 ${pct(s.longTotalReturnPct)}%  空头累计 ${pct(s.shortTotalReturnPct)}%  价差均值 ${pct(s.spreadMeanPct)}%`);
    logger.info(`组合总收益 ${pct(s.totalReturnPct)}%  年化 ${pct(s.annualizedReturnPct)}%  最大回撤 ${pct(s.maxDrawdownPct)}%  Sharpe ${s.sharpe.toFixed(2)}`);
    logger.info(`价差胜率 ${s.spreadWinRatePct}%  借券成本约 ${s.borrowCostPct}%`);
    if (report.byYear.length > 0) {
        logger.info('分年:');
        for (const year of report.byYear) {
            logger.info(`  ${year.year}  return=${pct(year.returnPct)}%  maxDD=${pct(year.maxDrawdownPct)}%  cohorts=${year.cohorts}`);
        }
    }
    const first = report.cohorts[0];
    const last = report.cohorts[report.cohorts.length - 1];
    if (first && last) {
        logger.info(`首个 cohort ${first.rebalanceDate}: 多 ${pct(first.longReturnPct)}% 空 ${pct(first.shortReturnPct)}% 组合 ${pct(first.portfolioReturnPct)}%`);
        logger.info(`最后 cohort ${last.rebalanceDate}: 多 ${pct(last.longReturnPct)}% 空 ${pct(last.shortReturnPct)}% 组合 ${pct(last.portfolioReturnPct)}%`);
    }
}

function writeReport(report: Awaited<ReturnType<typeof simulateLongShort>>, outputDir = 'data/eval'): string {
    const dir = path.resolve(process.cwd(), outputDir, 'longshort');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(
        dir,
        `${report.meta.startDay}_${report.meta.endDay}_${report.meta.factor}`
        + `_H${report.meta.horizon}_L${report.meta.longCount}_S${report.meta.shortCount}`
        + `_B${(report.meta.borrowRate * 100).toFixed(0)}.json`,
    );
    fs.writeFileSync(file, JSON.stringify(report, null, 2), 'utf-8');
    return file;
}

function parseList(value: string): string[] {
    return value.split(',').map(item => item.trim()).filter(Boolean);
}

function pct(value: number | null): string {
    if (value == null || !Number.isFinite(value)) { return '-'; }
    return `${value >= 0 ? '+' : ''}${value.toFixed(2)}`;
}

function printUsage(): void {
    logger.info('用法: npm run eval:longshort -- --start 2022-06-01 --end 2026-11-20 [options]');
    logger.info('可选:');
    logger.info('  --factor rev_20       因子，默认 rev_20');
    logger.info('  --horizon 10          调仓/持有周期，默认 10');
    logger.info('  --long 25 --short 25  多空各多少只');
    logger.info('  --long-gross 500000 --short-gross 500000 --capital 1000000');
    logger.info('  --short-quantile 0.2   Q5 分位');
    logger.info('  --borrow 0.08         年化借券费率');
    logger.info('  --min-price 15        股票池最低价');
    logger.info('  --short-liquidity 0.5 空头池成交额前比例');
    logger.info('  --boards 主板,创业板');
    logger.info('  --position 20000      用于最低佣金计算');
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
