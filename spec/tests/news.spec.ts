import {
    buildNewsRegimeSeries,
    computeNewsMetrics,
    metricsToRows,
    parseNewsSnapshot,
    titleHash,
} from '@services/simtrade/news';
import { configHash, createConfig } from '@services/simtrade/evaluation';
import { pickSnapshot } from '@repos/news-repo';

function item(options: {
    category?: string;
    platform?: string;
    title: string;
    rank?: number;
    count?: number;
    isNew?: boolean;
    url?: string;
}): string {
    return `<div class="news-item${options.isNew ? ' new' : ' '}">
<div class="news-number">${options.rank ?? 1}</div>
<div class="news-content">
<div class="news-header"><span class="source-name">${options.platform ?? '财联社'}</span>
<span class="rank-num top">1</span><span class="time-info">08:32~13:31</span>
<span class="count-info">${options.count ?? 1}次</span></div>
<div class="news-title"><a href="${options.url ?? 'https://example.com/a'}"
class="news-link">${options.title}</a></div>
</div></div>`;
}

function group(name: string, items: string[]): string {
    return `<div class="word-group"><div class="word-header"><div class="word-info">
<div class="word-name">${name}</div><div class="word-count hot">${items.length} 条</div></div>
<div class="word-index">1/2</div></div>${items.join('\n')}</div>`;
}

function page(groups: string[]): string {
    return `<html><head><style>.news-item { color: red }</style></head><body>
<div class="header-info">
<div class="info-item"><span class="info-label">生成时间</span>
<span class="info-value">12-01 13:32</span></div>
<div class="info-item"><span class="info-label">新闻总数</span>
<span class="info-value">787 条</span></div>
<div class="info-item"><span class="info-label">热点新闻</span>
<span class="info-value">206 条</span></div>
</div><div class="content">${groups.join('\n')}</div></body></html>`;
}

describe('news parser', () => {
    it('parses categories, items and header counts.', () => {
        const html = page([
            group('中国', [item({ title: 'A股大涨', rank: 1, count: 11 })]),
            group('AI 相关', [
                item({ title: 'AI 芯片 &amp; 算力', platform: '华尔街见闻', rank: 2, count: 3 }),
            ]),
        ]);
        const parsed = parseNewsSnapshot(html);
        expect(parsed.totalItems).toBe(787);
        expect(parsed.hotItems).toBe(206);
        expect(parsed.generatedAt).toBe('12-01 13:32');
        expect(parsed.items.length).toBe(2);
        const ai = parsed.items.find(row => row.title.includes('AI'));
        expect(ai?.category).toBe('AI 相关');
        expect(ai?.platform).toBe('华尔街见闻');
        expect(ai?.title).toBe('AI 芯片 & 算力');
        expect(ai?.countNo).toBe(3);
        expect(ai?.timeWindow).toBe('08:32~13:31');
    });

    it('deduplicates the same title across categories and keeps the higher count.', () => {
        const html = page([
            group('中国', [item({ title: '重复标题', count: 2 })]),
            group('东亚', [item({ title: '重复标题', count: 9 })]),
        ]);
        const parsed = parseNewsSnapshot(html);
        expect(parsed.items.length).toBe(1);
        expect(parsed.items[0].countNo).toBe(9);
    });

    it('marks NEW items and ignores the style block.', () => {
        const html = page([group('中国', [item({ title: '新消息', isNew: true })])]);
        const parsed = parseNewsSnapshot(html);
        expect(parsed.items.length).toBe(1);
        expect(parsed.items[0].isNew).toBe(true);
    });

    it('normalizes titles before hashing.', () => {
        expect(titleHash('  同一个 标题 ')).toBe(titleHash('同一个 标题'));
        expect(titleHash('A')).not.toBe(titleHash('B'));
    });
});

describe('news metrics', () => {
    it('computes attention, risk ratio, breadth and novelty.', () => {
        const html = page([
            group('中国', [
                item({ title: '监管处罚落地', platform: '财联社', count: 10, isNew: true }),
                item({ title: '普通新闻', platform: '微博', count: 2 }),
            ]),
            group('AI 相关', [item({ title: 'AI 芯片突破', platform: '华尔街见闻', count: 3 })]),
        ]);
        const metrics = computeNewsMetrics(parseNewsSnapshot(html).items);
        expect(metrics.items).toBe(3);
        expect(metrics.attention).toBe(15);
        expect(metrics.riskHeat).toBe(1);
        expect(metrics.riskRatio).toBeCloseTo(1 / 3, 6);
        expect(metrics.breadth).toBe(3);
        expect(metrics.novelty).toBeCloseTo(1 / 3, 6);
        expect(metrics.themes.ai).toBe(1);
        const rows = metricsToRows(metrics);
        expect(rows.find(row => row.metric === 'risk_heat')?.value).toBe(1);
        expect(rows.find(row => row.metric === 'theme_ai')?.value).toBe(1);
    });
});

describe('snapshot selection', () => {
    it('picks the latest snapshot before the cutoff.', () => {
        const times = ['09-32', '10-02', '10-32', '15-02', '15-34'];
        expect(pickSnapshot(times, 10 * 60 + 5)).toBe('10-02');
        expect(pickSnapshot(times, 15 * 60 + 35)).toBe('15-34');
    });

    it('falls back to the earliest snapshot when all are after the cutoff.', () => {
        expect(pickSnapshot(['11-03', '11-32'], 10 * 60 + 5)).toBe('11-03');
        expect(pickSnapshot([], 600)).toBeNull();
    });
});

describe('news regime score', () => {
    it('scores persistent topics positive and new-topic bursts negative.', () => {
        const daily = new Map<string, Record<string, number>>();
        for (let index = 0; index < 20; index++) {
            const date = `2026-03-${String(index + 1).padStart(2, '0')}`;
            const persistent = index < 10;
            daily.set(date, {
                items: 100,
                attention: persistent ? 2000 : 500,
                novelty: persistent ? 0.05 : 0.5,
            });
        }
        const series = buildNewsRegimeSeries(daily);
        expect(series.size).toBe(20);
        expect(series.get('2026-03-01')!.score).toBeGreaterThan(0);
        expect(series.get('2026-03-20')!.score).toBeLessThan(0);
    });

    it('returns empty when there are too few days.', () => {
        expect(buildNewsRegimeSeries(new Map()).size).toBe(0);
    });
});

describe('news regime config', () => {
    it('changes the eval hash when the news filter changes.', () => {
        const base = createConfig({ startDay: '2026-03-03', endDay: '2026-12-01' });
        const high = createConfig({
            startDay: '2026-03-03', endDay: '2026-12-01', newsRegimeSide: 'high',
        });
        expect(configHash(base)).not.toBe(configHash(high));
    });

    it('validates the quantile and snapshot.', () => {
        expect(() => createConfig({
            startDay: '2026-03-03', endDay: '2026-12-01', newsRegimeQuantile: 1.5,
        })).toThrow();
        expect(() => createConfig({
            startDay: '2026-03-03', endDay: '2026-12-01', newsSnapshot: 'noon' as 'pm',
        })).toThrow();
    });
});
