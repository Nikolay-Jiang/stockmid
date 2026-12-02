/**
 * 新闻 regime 综合分。
 *
 * score = z(attention_avg) - z(novelty)
 *   attention_avg = attention / items（每条热榜的平均出现次数，越高越持续）
 *   novelty       = NEW 条目占比（越高越是新信息冲击）
 *
 * 正值偏 risk-on，负值偏 risk-off。z 分数在传入的样本区间内计算。
 */

export interface NewsRegimePoint {
    date: string;
    score: number;
    attentionAvg: number;
    novelty: number;
}

function mean(values: number[]): number {
    if (values.length === 0) { return 0; }
    return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function std(values: number[]): number {
    if (values.length < 2) { return 0; }
    const avg = mean(values);
    const variance = values.reduce((sum, value) => sum + (value - avg) ** 2, 0);
    return Math.sqrt(variance / (values.length - 1));
}

export function buildNewsRegimeSeries(
    daily: Map<string, Record<string, number>>,
    startDay?: string,
    endDay?: string,
): Map<string, NewsRegimePoint> {
    const base: Array<{ date: string; attention: number; novelty: number }> = [];
    for (const [date, metrics] of daily) {
        if (startDay && date < startDay) { continue; }
        if (endDay && date > endDay) { continue; }
        const items = metrics.items;
        const attention = metrics.attention;
        const novelty = metrics.novelty;
        if (!(items > 0) || attention == null || novelty == null) { continue; }
        if (!Number.isFinite(attention) || !Number.isFinite(novelty)) { continue; }
        base.push({ date, attention: attention / items, novelty });
    }
    if (base.length < 20) { return new Map(); }

    const attentionMean = mean(base.map(item => item.attention));
    const attentionStd = std(base.map(item => item.attention));
    const noveltyMean = mean(base.map(item => item.novelty));
    const noveltyStd = std(base.map(item => item.novelty));
    if (attentionStd <= 0 || noveltyStd <= 0) { return new Map(); }

    const result = new Map<string, NewsRegimePoint>();
    for (const item of base) {
        result.set(item.date, {
            date: item.date,
            score: (item.attention - attentionMean) / attentionStd
                - (item.novelty - noveltyMean) / noveltyStd,
            attentionAvg: item.attention,
            novelty: item.novelty,
        });
    }
    return result;
}
