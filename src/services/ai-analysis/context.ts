/* eslint-disable max-len */
import { getStockSectors } from '@repos/refdata-repo';
import dayrptService from '@services/dayrpt-service';
import stocknameService from '@services/stockname-service';
import { AI_CONTEXT_DAYS, AI_RECENT_DAYS } from '@shared/constants/ai-constants';
import { BuiltContext } from './types';

const toNumber = (value: unknown): number | null => {
    const numberValue = Number(value);
    return Number.isFinite(numberValue) ? numberValue : null;
};

const fmt = (value: unknown, digits = 2): string => {
    const numberValue = toNumber(value);
    return numberValue === null ? '-' : numberValue.toFixed(digits);
};

const fmtIndicator = (value: unknown): string => {
    const numberValue = toNumber(value);
    return numberValue === null || numberValue <= 0 ? '缺失' : numberValue.toFixed(2);
};

const dateStr = (date: Date): string => date.toISOString().slice(0, 10);

const beijingDateStr = (): string => {
    return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
};

const sumAverage = (values: number[]): number | null => {
    if (values.length === 0) { return null; }
    return values.reduce((sum, value) => sum + value, 0) / values.length;
};

function industryName(sectors: Array<{ sectorType: string; sectorName: string }>): string {
    const names = sectors
        .filter(sector => sector.sectorType === 'industry')
        .map(sector => sector.sectorName)
        .filter(Boolean);
    return names.length > 0 ? names.join('/') : '未同步';
}

/**
 * 构建 AI 分析用的“系统行情快照”。
 * 数据只来自本地日报库，不依赖实时行情或额外外部接口。
 */
export async function buildContext(code: string): Promise<BuiltContext> {
    const stock = await stocknameService.getOne(code);
    const rowsDesc = await dayrptService.getdayRptCountByDayBefore(new Date(), code, AI_CONTEXT_DAYS);
    const rows = [...rowsDesc].reverse();

    if (rows.length < 2) {
        throw new Error(`股票 ${code} 的历史行情不足，无法生成 AI 分析`);
    }

    let industry = '未同步';
    try {
        industry = industryName(await getStockSectors(code));
    } catch {
        // 行业表缺失或未同步时不影响主流程。
    }

    const last = rows[rows.length - 1];
    const prev = rows[rows.length - 2];
    const lastClose = toNumber(last.TodayClosePrice);
    const prevClose = toNumber(prev.TodayClosePrice);
    const changePct = lastClose !== null && prevClose !== null && prevClose !== 0
        ? ((lastClose - prevClose) / prevClose) * 100
        : null;

    const recent = rows.slice(-AI_RECENT_DAYS);
    const highs = recent.map(row => toNumber(row.TodayMaxPrice))
        .filter((value): value is number => value !== null);
    const lows = recent.map(row => toNumber(row.TodayMinPrice))
        .filter((value): value is number => value !== null);
    const volumes = recent.map(row => toNumber(row.TradingVol))
        .filter((value): value is number => value !== null);
    const amplitudes = recent.map(row => {
        const high = toNumber(row.TodayMaxPrice);
        const low = toNumber(row.TodayMinPrice);
        return high !== null && low !== null && low > 0 ? ((high - low) / low) * 100 : null;
    }).filter((value): value is number => value !== null);

    const high20 = highs.length > 0 ? Math.max(...highs) : null;
    const low20 = lows.length > 0 ? Math.min(...lows) : null;
    const avgVolume = sumAverage(volumes);
    const avgAmplitude = sumAverage(amplitudes);

    const table = recent.map(row => {
        const volume = toNumber(row.TradingVol);
        const amount = toNumber(row.TradingPrice);
        return `| ${dateStr(row.ReportDay)} | ${fmt(row.TodayOpenPrice)} | ${fmt(row.TodayMaxPrice)} | ${fmt(row.TodayMinPrice)} | ${fmt(row.TodayClosePrice)} | ${volume === null ? '-' : (volume / 10000).toFixed(2)} | ${amount === null ? '-' : (amount * 100 / 1e8).toFixed(2)} |`;
    }).join('\n');

    const latestVolume = toNumber(last.TradingVol);
    const latestAmount = toNumber(last.TradingPrice);
    const dataAsOf = dateStr(last.ReportDay);
    const analysisDate = beijingDateStr();

    const text = `【系统数据（优先使用，来源：本地行情库）】
股票：${code} ${stock.StockName}
行业：${industry}
分析日期：${analysisDate}
数据截止：${dataAsOf} 收盘
最新行情：收盘 ${fmt(last.TodayClosePrice)}，涨跌幅 ${changePct === null ? '-' : changePct.toFixed(2)}%，开 ${fmt(last.TodayOpenPrice)}，高 ${fmt(last.TodayMaxPrice)}，低 ${fmt(last.TodayMinPrice)}，成交量 ${latestVolume === null ? '-' : (latestVolume / 10000).toFixed(2)}万手，成交额 ${latestAmount === null ? '-' : (latestAmount * 100 / 1e8).toFixed(2)}亿元
近${AI_RECENT_DAYS}日统计：最高 ${high20 === null ? '-' : high20.toFixed(2)}，最低 ${low20 === null ? '-' : low20.toFixed(2)}，平均成交量 ${avgVolume === null ? '-' : (avgVolume / 10000).toFixed(2)}万手，平均振幅 ${avgAmplitude === null ? '-' : avgAmplitude.toFixed(2)}%
技术指标：MA=${fmtIndicator(last.MA)}，RSI7=${fmtIndicator(last.RSI7)}，RSI14=${fmtIndicator(last.RSI14)}，BOLL上轨=${fmtIndicator(last.bollUP)}，BOLL下轨=${fmtIndicator(last.bollDown)}
近${AI_RECENT_DAYS}日行情（成交量单位：万手，成交额单位：亿元）：
| 日期 | 开 | 高 | 低 | 收 | 成交量 | 成交额 |
|---|---|---|---|---|---|---|
${table}

注意：系统数据是截至上述日期的权威快照；检索信息只能用于补充基本面、公告和新闻，不得用检索到的价格覆盖系统数据。`;

    return {
        code,
        stockName: stock.StockName,
        industry,
        dataAsOf,
        analysisDate,
        text,
    };
}
