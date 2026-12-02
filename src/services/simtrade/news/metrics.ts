import { RISK_KEYWORDS, THEME_KEYWORDS } from './config';
import { NewsItem } from './parser';

export interface NewsMetrics {
    /** 去重后的条目数 */
    items: number;
    /** 出现次数之和，衡量整体注意力 */
    attention: number;
    /** 命中风险词的标题数 */
    riskHeat: number;
    /** riskHeat / items */
    riskRatio: number;
    /** 覆盖的平台数 */
    breadth: number;
    /** NEW 条目占比 */
    novelty: number;
    newItems: number;
    /** 分类数 */
    categories: number;
    /** 各主题命中数 */
    themes: Record<string, number>;
}

function includesKeyword(text: string, keyword: string): boolean {
    if (/^[A-Za-z0-9+#.]+$/.test(keyword)) {
        return text.toLowerCase().includes(keyword.toLowerCase());
    }
    return text.includes(keyword);
}

export function computeNewsMetrics(items: NewsItem[]): NewsMetrics {
    const platforms = new Set<string>();
    const categories = new Set<string>();
    let attention = 0;
    let riskHeat = 0;
    let newItems = 0;
    const themes: Record<string, number> = {};
    for (const key of Object.keys(THEME_KEYWORDS)) { themes[key] = 0; }

    for (const item of items) {
        platforms.add(item.platform);
        categories.add(item.category);
        attention += item.countNo ?? 1;
        if (item.isNew) { newItems++; }
        if (RISK_KEYWORDS.some(keyword => item.title.includes(keyword))) { riskHeat++; }
        for (const [theme, keywords] of Object.entries(THEME_KEYWORDS)) {
            if (keywords.some(keyword => includesKeyword(item.title, keyword))) {
                themes[theme]++;
            }
        }
    }

    const itemsCount = items.length;
    return {
        items: itemsCount,
        attention,
        riskHeat,
        riskRatio: itemsCount > 0 ? riskHeat / itemsCount : 0,
        breadth: platforms.size,
        novelty: itemsCount > 0 ? newItems / itemsCount : 0,
        newItems,
        categories: categories.size,
        themes,
    };
}

/** 写入 t_NewsDaily 的指标列表 */
export function metricsToRows(metrics: NewsMetrics): Array<{ metric: string; value: number }> {
    const rows: Array<{ metric: string; value: number }> = [
        { metric: 'items', value: metrics.items },
        { metric: 'attention', value: metrics.attention },
        { metric: 'risk_heat', value: metrics.riskHeat },
        { metric: 'risk_ratio', value: metrics.riskRatio },
        { metric: 'breadth', value: metrics.breadth },
        { metric: 'novelty', value: metrics.novelty },
        { metric: 'new_items', value: metrics.newItems },
        { metric: 'categories', value: metrics.categories },
    ];
    for (const [theme, value] of Object.entries(metrics.themes)) {
        rows.push({ metric: `theme_${theme}`, value });
    }
    return rows;
}
