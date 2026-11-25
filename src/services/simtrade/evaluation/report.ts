import logger from 'jet-logger';
import { ConfigSummary, EvalReport } from './types';

export function printReport(report: EvalReport, cacheFile?: string): void {
    logger.info('============================================================');
    logger.info(`W 评估 ${report.meta.startDay} ~ ${report.meta.endDay}`);
    logger.info(`评估版本: ${report.meta.evalVersion}  配置: ${report.meta.configHash}`);
    logger.info(`信号: ${report.meta.signalCount} 条（原始 ${report.meta.rawSignalCount}）/ ${report.meta.dateCount} 个交易日  数据最新: ${report.meta.dataMaxDay ?? '-'}`);
    if (report.meta.warnings.length > 0) {
        logger.warn('提示:');
        for (const warning of report.meta.warnings) { logger.warn(`  - ${warning}`); }
    }

    if (report.legacy.evaluatedCount > 0) {
        logger.info(`旧口径对照: ${report.legacy.goodRate}% (${report.legacy.goodCount}/${report.legacy.evaluatedCount})`);
        logger.info(`  规则: ${report.legacy.rule}`);
    } else {
        logger.info(`旧口径对照: 不适用（${report.legacy.rule}）`);
    }
    logger.info('');
    logger.info('Top 配置（按同日同池超额下界排序）:');
    logger.info('entry            rank       K   H   exit      n     dates  fb%    netEq%  excess%  CI                win%   PF     MFE%   MAE%');
    for (const item of report.summary.slice(0, 12)) {
        logger.info(formatSummaryRow(item));
    }

    logger.info('');
    const rec = report.recommendation;
    if (rec.entryMode == null) {
        logger.warn(`推荐: 无 (${rec.reason})`);
    } else {
        logger.info(`推荐: entry=${String(rec.entryMode)} rank=${String(rec.rankBy)} K=${String(rec.topK)} horizon=${String(rec.horizon)} exit=${String(rec.exitRule)} confidence=${rec.confidence}`);
        logger.info(`理由: ${rec.reason}`);
        if (rec.netExBestYear != null) {
            logger.info(`稳健性: 正收益年份 ${rec.positiveYearCount} / 负收益年份 ${rec.negativeYearCount}，剔除最佳年份后 ${rec.netExBestYear}%，最近两年 ${rec.lastTwoYearsNet}%`);
        }
        logger.info(`有效期建议: ${rec.validUntil}`);
    }

    if (report.horizonCurve.length > 0) {
        logger.info('');
        logger.info('持有期曲线:');
        logger.info('H   net%    excess%  CI                 n');
        for (const point of report.horizonCurve) {
            logger.info([
                String(point.horizon).padEnd(3),
                formatPct(point.meanNet).padEnd(7),
                formatPct(point.meanExcess).padEnd(8),
                point.ciLow == null || point.ciHigh == null
                    ? '-'
                    : `[${formatPct(point.ciLow)}, ${formatPct(point.ciHigh)}]`,
                String(point.signalCount),
            ].join('  '));
        }
    }

    const recommended = report.summary.find(item =>
        rec.entryMode != null
        && item.entryMode === rec.entryMode
        && item.rankBy === rec.rankBy
        && item.topK === rec.topK
        && item.horizon === rec.horizon
        && item.exitRule === rec.exitRule,
    );
    if (recommended) {
        logger.info('');
        logger.info('推荐配置分年:');
        for (const year of Object.keys(recommended.byYear).sort()) {
            const item = recommended.byYear[year];
            logger.info([
                year,
                `n=${item.signalCount}`,
                `dates=${item.dateCount}`,
                `net=${formatPct(item.meanNet)}`,
                `excess=${formatPct(item.meanExcess)}`,
                item.excessCiLow == null || item.excessCiHigh == null
                    ? ''
                    : `CI=[${formatPct(item.excessCiLow)}, ${formatPct(item.excessCiHigh)}]`,
                `win=${item.winRate}%`,
            ].join('  '));
        }
        logger.info('推荐配置分市场:');
        for (const regime of Object.keys(recommended.byRegime).sort()) {
            const item = recommended.byRegime[regime];
            logger.info([
                regime,
                `n=${item.signalCount}`,
                `net=${formatPct(item.meanNet)}`,
                `excess=${formatPct(item.meanExcess)}`,
                `win=${item.winRate}%`,
            ].join('  '));
        }
        if (Object.keys(recommended.excludeReasons).length > 0) {
            logger.info(`剔除原因: ${JSON.stringify(recommended.excludeReasons)}`);
        }
    }

    if (cacheFile) {
        logger.info('');
        logger.info(`JSON: ${cacheFile}`);
    }
}

function formatSummaryRow(item: ConfigSummary): string {
    const excess = item.samePoolExcess;
    return [
        item.entryMode.padEnd(16),
        item.rankBy.padEnd(10),
        String(item.topK).padEnd(3),
        String(item.horizon).padEnd(3),
        item.exitRule.padEnd(9),
        String(item.eligibleCount).padEnd(5),
        String(item.dateCount).padEnd(6),
        `${item.fallbackRate.toFixed(1)}`.padEnd(6),
        formatPct(item.dateEqualNet).padEnd(7),
        formatPct(excess?.mean ?? null).padEnd(8),
        (excess == null ? '-' : `[${formatPct(excess.ciLow)},${formatPct(excess.ciHigh)}]`).padEnd(17),
        `${item.net.winRate}%`.padEnd(6),
        item.profitFactor.toFixed(2).padEnd(6),
        formatPct(item.mfe.median).padEnd(6),
        formatPct(item.mae.median).padEnd(6),
    ].join('  ');
}

function formatPct(value: number | null | undefined): string {
    if (value == null || !Number.isFinite(value)) { return '-'; }
    return `${value >= 0 ? '+' : ''}${value.toFixed(2)}`;
}
