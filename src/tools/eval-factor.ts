import dotenv from 'dotenv';
import commandLineArgs from 'command-line-args';
import logger from 'jet-logger';
import prisma from '@repos/prisma';
import {
    ALL_FACTORS,
    ALL_NEUTRALIZE,
    ALL_PRICE_MODES,
    ALL_UNIVERSES,
    FactorName,
    NeutralizeMode,
    PriceMode,
    UniverseMode,
    createFactorConfig,
    evaluateFactors,
    factorCachePath,
    printFactorReport,
    readFactorCache,
    writeFactorCache,
} from '@services/simtrade/evaluation';

dotenv.config();

const optionDefinitions = [
    { name: 'start', type: String },
    { name: 'end', type: String },
    { name: 'factors', type: String },
    { name: 'horizon', type: String },
    { name: 'min-price', type: Number },
    { name: 'quantiles', type: Number },
    { name: 'topk', type: String },
    { name: 'boards', type: String },
    { name: 'universe', type: String },
    { name: 'price', type: String },
    { name: 'neutralize', type: String },
    { name: 'exclude-st', type: Boolean },
    { name: 'min-names', type: Number },
    { name: 'bootstrap', type: Number },
    { name: 'position', type: Number },
    { name: 'commission', type: Number },
    { name: 'min-commission', type: Number },
    { name: 'transfer', type: Number },
    { name: 'slippage', type: Number },
    { name: 'stamp', type: Number },
    { name: 'stamp-before', type: Number },
    { name: 'stamp-change', type: String },
    { name: 'output-dir', type: String },
    { name: 'refresh', type: Boolean },
    { name: 'no-cache', type: Boolean },
    { name: 'help', type: Boolean, alias: 'h' },
];

interface Options {
    start?: string;
    end?: string;
    factors?: string;
    horizon?: string;
    'min-price'?: number;
    quantiles?: number;
    topk?: string;
    boards?: string;
    universe?: string;
    price?: string;
    neutralize?: string;
    'exclude-st'?: boolean;
    'min-names'?: number;
    bootstrap?: number;
    position?: number;
    commission?: number;
    'min-commission'?: number;
    transfer?: number;
    slippage?: number;
    stamp?: number;
    'stamp-before'?: number;
    'stamp-change'?: string;
    'output-dir'?: string;
    refresh?: boolean;
    'no-cache'?: boolean;
    help?: boolean;
}

async function main(): Promise<void> {
    const options = commandLineArgs(optionDefinitions) as Options;
    if (options.help || !options.start || !options.end) {
        printUsage();
        return;
    }

    const factors = parseList(options.factors).map(value => {
        if (!ALL_FACTORS.includes(value as FactorName)) {
            throw new Error(`未知因子: ${value}，可选: ${ALL_FACTORS.join(',')}`);
        }
        return value as FactorName;
    });
    const horizons = parseList(options.horizon).map(value => {
        const parsed = Number(value);
        if (!Number.isInteger(parsed)) { throw new Error(`持有期必须是整数: ${value}`); }
        return parsed;
    });
    const topKs = parseList(options.topk).map(value => {
        const parsed = Number(value);
        if (!Number.isInteger(parsed) || parsed < 1) { throw new Error(`topk 必须是正整数: ${value}`); }
        return parsed;
    });

    const config = createFactorConfig({
        startDay: options.start,
        endDay: options.end,
        factors: factors.length > 0 ? factors : undefined,
        horizons: horizons.length > 0 ? horizons : undefined,
        minPrice: options['min-price'],
        quantiles: options.quantiles,
        topKs: topKs.length > 0 ? topKs : undefined,
        filterBoards: parseList(options.boards),
        universe: parseUniverse(options.universe),
        priceMode: parsePriceMode(options.price),
        neutralize: parseNeutralize(options.neutralize),
        excludeSt: options['exclude-st'] ?? false,
        minNames: options['min-names'],
        bootstrapIterations: options.bootstrap,
        cache: !options['no-cache'],
        refresh: options.refresh ?? false,
        outputDir: options['output-dir'],
        cost: {
            positionSize: options.position,
            commissionRate: options.commission,
            minCommission: options['min-commission'],
            transferFeeRate: options.transfer,
            slippageRate: options.slippage,
            stampDutyRate: options.stamp,
            stampDutyRateBefore: options['stamp-before'],
            stampDutyChangeDay: options['stamp-change'],
        },
    });

    logger.info(`因子评估 ${config.startDay} ~ ${config.endDay}`);
    logger.info(`因子: ${config.factors.join(',')}`);
    logger.info(`价格口径: ${config.priceMode}  股票池: ${config.universe}  中性化: ${config.neutralize}`);
    logger.info(`持有期: ${config.horizons.join(',')}  分位: ${config.quantiles}`
        + `  TopK: ${config.topKs.join(',')}`);

    if (config.cache && !config.refresh) {
        const cached = readFactorCache(config);
        if (cached) {
            logger.info('命中缓存，直接输出（需要重算请加 --refresh）');
            printFactorReport(cached, factorCachePath(config));
            return;
        }
    }

    const report = await evaluateFactors(config, {
        onProgress: message => logger.info(message),
    });
    const file = config.cache ? writeFactorCache(config, report) : undefined;
    printFactorReport(report, file);
}

function parseUniverse(value: string | undefined): UniverseMode | undefined {
    if (!value) { return undefined; }
    if (!ALL_UNIVERSES.includes(value as UniverseMode)) {
        throw new Error(`未知股票池: ${value}，可选: ${ALL_UNIVERSES.join(',')}`);
    }
    return value as UniverseMode;
}

function parsePriceMode(value: string | undefined): PriceMode | undefined {
    if (!value) { return undefined; }
    if (!ALL_PRICE_MODES.includes(value as PriceMode)) {
        throw new Error(`未知价格口径: ${value}，可选: ${ALL_PRICE_MODES.join(',')}`);
    }
    return value as PriceMode;
}

function parseNeutralize(value: string | undefined): NeutralizeMode | undefined {
    if (!value) { return undefined; }
    if (!ALL_NEUTRALIZE.includes(value as NeutralizeMode)) {
        throw new Error(`未知中性化方式: ${value}，可选: ${ALL_NEUTRALIZE.join(',')}`);
    }
    return value as NeutralizeMode;
}

function parseList(value: string | undefined): string[] {
    if (!value) { return []; }
    return value.split(',').map(item => item.trim()).filter(item => item.length > 0);
}

function printUsage(): void {
    logger.info('用法: npm run eval:factor -- --start 2021-04-01 --end 2026-11-20 [options]');
    logger.info('');
    logger.info('必填: --start --end');
    logger.info('可选:');
    logger.info(`  --factors    逗号分隔，默认全部: ${ALL_FACTORS.join(',')}`);
    logger.info('  --horizon    逗号分隔，默认 1,3,5,7,10');
    logger.info('  --min-price  股票池最低价，默认 15');
    logger.info('  --quantiles  分位组数，默认 5');
    logger.info('  --topk       逗号分隔，默认 1,5,10,20');
    logger.info('  --boards     逗号分隔，例如 主板,创业板；空表示全部');
    logger.info('  --price      adj|raw，默认 adj（后复权）');
    logger.info('  --universe   all|hs300|csi500|csi1000|index|ex_index，默认 all');
    logger.info('  --neutralize none|industry，默认 none');
    logger.info('  --exclude-st 剔除当前名称含 ST 的股票');
    logger.info('  --min-names  每日最少横截面样本，默认 100');
    logger.info('  --bootstrap  bootstrap 次数，默认 2000');
    logger.info('  --position / --commission / --min-commission / --transfer / --slippage 成本参数');
    logger.info('  --stamp / --stamp-before / --stamp-change 印花税参数');
    logger.info('  --refresh    忽略缓存');
    logger.info('  --no-cache   不读写缓存');
    logger.info('  --output-dir 默认 data/eval');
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
