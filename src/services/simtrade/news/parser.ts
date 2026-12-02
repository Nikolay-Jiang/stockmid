import crypto from 'crypto';

/**
 * 解析 TrendRadar 的「热点新闻分析」静态页面。
 *
 * 页面结构（2026-03 起一致）：
 *   <div class="word-group">
 *     <div class="word-name">中国</div>
 *     <div class="news-item ">
 *       <div class="news-number">1</div>
 *       <div class="news-header">
 *         <span class="source-name">凤凰网</span>
 *         <span class="rank-num top">1</span>
 *         <span class="time-info">08:32~13:31</span>
 *         <span class="count-info">11次</span>
 *       </div>
 *       <div class="news-title"><a href="..." class="news-link">标题</a></div>
 *     </div>
 *   </div>
 */

export interface NewsItem {
    category: string;
    platform: string;
    title: string;
    url: string;
    rankNo: number | null;
    countNo: number | null;
    timeWindow: string;
    isNew: boolean;
    titleHash: string;
}

export interface NewsSnapshot {
    generatedAt: string | null;
    totalItems: number | null;
    hotItems: number | null;
    items: NewsItem[];
}

const RE_CATEGORY = /<div class="word-name">([\s\S]*?)<\/div>/;
const RE_PLATFORM = /<span class="source-name">([\s\S]*?)<\/span>/;
const RE_TIME = /<span class="time-info">([\s\S]*?)<\/span>/;
const RE_LINK = /<div class="news-title"><a href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/;

const ENTITY_MAP: Record<string, string> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
};

function decodeEntities(text: string): string {
    return text
        .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => safeCodePoint(parseInt(hex, 16)))
        .replace(/&#(\d+);/g, (_, dec: string) => safeCodePoint(parseInt(dec, 10)))
        .replace(/&([a-zA-Z]+);/g, (match, name: string) => ENTITY_MAP[name] ?? match);
}

function safeCodePoint(value: number): string {
    if (!Number.isFinite(value) || value < 0 || value > 0x10ffff) { return ''; }
    try {
        return String.fromCodePoint(value);
    } catch {
        return '';
    }
}

export function textOf(html: string): string {
    return decodeEntities(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function firstMatch(html: string, pattern: RegExp): string | null {
    const match = html.match(pattern);
    return match ? match[1] : null;
}

function toInt(value: string | null): number | null {
    if (value == null) { return null; }
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
}

export function normalizeTitle(title: string): string {
    return title.replace(/\s+/g, ' ').trim();
}

export function titleHash(title: string): string {
    return crypto.createHash('md5').update(normalizeTitle(title)).digest('hex');
}

/** 从页面头部读取「新闻总数 / 热点新闻 / 生成时间」。 */
function parseHeader(body: string): Pick<NewsSnapshot, 'generatedAt' | 'totalItems' | 'hotItems'> {
    const pairs = new Map<string, string>();
    const tag = '(?:div|span)';
    const pattern = new RegExp(
        `<${tag} class="info-label">([\\s\\S]*?)<\\/${tag}>\\s*`
        + `<${tag} class="info-value">([\\s\\S]*?)<\\/${tag}>`,
        'g',
    );
    let match = pattern.exec(body);
    while (match) {
        pairs.set(textOf(match[1]), textOf(match[2]));
        match = pattern.exec(body);
    }
    const countOf = (label: string): number | null => {
        const raw = pairs.get(label);
        if (!raw) { return null; }
        const parsed = Number(raw.replace(/[^\d]/g, ''));
        return Number.isFinite(parsed) ? parsed : null;
    };
    return {
        generatedAt: pairs.get('生成时间') ?? null,
        totalItems: countOf('新闻总数'),
        hotItems: countOf('热点新闻'),
    };
}

export function parseNewsSnapshot(html: string): NewsSnapshot {
    const styleEnd = html.indexOf('</style>');
    const body = styleEnd >= 0 ? html.slice(styleEnd) : html;
    const header = parseHeader(body);

    const deduped = new Map<string, NewsItem>();
    const groups = body.split('<div class="word-group">').slice(1);
    for (const group of groups) {
        const category = textOf(firstMatch(group, RE_CATEGORY) ?? '');
        const chunks = group.split('<div class="news-item').slice(1);
        for (const chunk of chunks) {
            const isNew = chunk.startsWith(' new');
            const platform = textOf(firstMatch(chunk, RE_PLATFORM) ?? '');
            const linkMatch = chunk.match(RE_LINK);
            if (!linkMatch || !platform) { continue; }
            const title = textOf(linkMatch[2]);
            if (!title) { continue; }
            const item: NewsItem = {
                category,
                platform,
                title,
                url: linkMatch[1],
                rankNo: toInt(firstMatch(chunk, /<div class="news-number">(\d+)</)),
                countNo: toInt(firstMatch(chunk, /<span class="count-info">(\d+)次/)),
                timeWindow: textOf(firstMatch(chunk, RE_TIME) ?? ''),
                isNew,
                titleHash: titleHash(title),
            };
            // 同一标题可能出现在多个分类下，按平台+标题去重，保留出现次数更高的记录
            const key = `${platform}|${item.titleHash}`;
            const existing = deduped.get(key);
            if (!existing || (item.countNo ?? 0) > (existing.countNo ?? 0)) {
                deduped.set(key, item);
            }
        }
    }

    return { ...header, items: [...deduped.values()] };
}
