import logger from 'jet-logger';
import { FACTOR_LABELS, FactorReport, FactorSummary } from './factors';

export function printFactorReport(report: FactorReport, cacheFile?: string): void {
    logger.info('============================================================');
    logger.info(`因子评估 ${report.meta.startDay} ~ ${report.meta.endDay}`);
    logger.info(`版本: ${report.meta.version}  配置: ${report.meta.configHash}`);
    logger.info(`因子: ${report.meta.factorCount}  持有期: ${report.config.horizons.join(',')}  交易日: ${report.meta.tradingDayCount}`);
    logger.info(`股票池: 价格>=${report.config.minPrice}${report.config.filterBoards.length > 0 ? ` 板块=${report.config.filterBoards.join(',')}` : ''}  最少样本/日=${report.config.minNames}`);
    logger.info(`口径: 价格=${report.config.priceMode}  股票池=${report.config.universe}`
        + `  中性化=${report.config.neutralize}${report.config.excludeSt ? '  剔除ST' : ''}`);
    logger.info(`成本: 本金 ${report.config.cost.positionSize}，佣金 ${report.config.cost.commissionRate}（最低 ${report.config.cost.minCommission}），滑点 ${report.config.cost.slippageRate}`);
    for (const warning of report.meta.warnings) { logger.warn(`  - ${warning}`); }
    logger.info('');

    if (report.summary.length === 0) {
        logger.warn('没有可输出的因子结果');
        return;
    }

    const bestByFactor = new Map<string, FactorSummary>();
    for (const item of report.summary) {
        if (!bestByFactor.has(item.factor)) { bestByFactor.set(item.factor, item); }
    }
    const best = [...bestByFactor.values()]
        .sort((a, b) => b.spreadCiLow - a.spreadCiLow);

    logger.info('每个因子的最佳持有期（按 Q1-Q5 下界排序）:');
    logger.info('factor        H   days  names  IC      ICIR   t      IC>0   Q1%    Q5%    Q1-Q5   CI                top5%  ex5%');
    for (const item of best.slice(0, 16)) {
        logger.info(formatFactorRow(item));
    }

    const top = best.slice(0, 5);
    if (top.length > 0) {
        logger.info('');
        logger.info('Top 因子分年:');
        for (const item of top) {
            logger.info(`${item.factor} (${item.label}) H${item.horizon}:`);
            for (const year of Object.keys(item.byYear).sort()) {
                const row = item.byYear[year];
                logger.info([
                    `  ${year}`,
                    `days=${row.nDays}`,
                    `IC=${formatSigned(row.meanIc)}`,
                    `Q1=${formatPct(row.q1)}`,
                    `Q5=${formatPct(row.qLast)}`,
                    `Q1-Q5=${formatPct(row.spread)}`,
                    `top1=${formatPct(row.top1)}`,
                    `ex1=${formatPct(row.topExcess)}`,
                ].join('  '));
            }
        }
    }

    const horizonSummary = report.summary
        .filter(item => item.horizon === report.config.horizons[Math.floor(report.config.horizons.length / 2)])
        .sort((a, b) => b.spreadCiLow - a.spreadCiLow);
    if (horizonSummary.length > 0) {
        const horizon = report.config.horizons[Math.floor(report.config.horizons.length / 2)];
        logger.info('');
        logger.info(`中间持有期 H${horizon} 全部因子:`);
        logger.info('factor        H   days  names  IC      ICIR   t      IC>0   Q1%    Q5%    Q1-Q5   CI                top5%  ex5%');
        for (const item of horizonSummary) {
            logger.info(formatFactorRow(item));
        }
    }

    if (cacheFile) {
        logger.info('');
        logger.info(`JSON: ${cacheFile}`);
    }
}

function formatFactorRow(item: FactorSummary): string {
    return [
        item.factor.padEnd(13),
        String(item.horizon).padEnd(3),
        String(item.nDays).padEnd(5),
        item.avgNames.toFixed(0).padEnd(6),
        formatSigned(item.icMean).padEnd(7),
        item.icIr.toFixed(2).padEnd(6),
        item.icT.toFixed(2).padEnd(6),
        `${item.icPositiveRate.toFixed(1)}%`.padEnd(6),
        formatPct(item.q[0]).padEnd(6),
        formatPct(item.q[item.q.length - 1]).padEnd(6),
        formatPct(item.spread).padEnd(7),
        `[${formatPct(item.spreadCiLow)},${formatPct(item.spreadCiHigh)}]`.padEnd(17),
        formatPct(item.top[Math.min(1, item.top.length - 1)]).padEnd(6),
        formatPct(item.topExcess[Math.min(1, item.topExcess.length - 1)].mean).padEnd(5),
    ].join('  ');
}

function formatPct(value: number | null | undefined): string {
    if (value == null || !Number.isFinite(value)) { return '-'; }
    return `${value >= 0 ? '+' : ''}${value.toFixed(2)}`;
}

function formatSigned(value: number): string {
    if (!Number.isFinite(value)) { return '-'; }
    return `${value >= 0 ? '+' : ''}${value.toFixed(4)}`;
}

export { FACTOR_LABELS };
