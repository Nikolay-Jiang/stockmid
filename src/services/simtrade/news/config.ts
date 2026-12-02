/**
 * 新闻舆情（TrendRadar 归档）配置。
 *
 * 数据源：https://news.blfrp.cn/html/YYYY-MM-DD/HH-MM.html
 * 每个交易日约 48 个快照，页面为「热点新闻分析」静态报告。
 */

export const NEWS_ARCHIVE_BASE = 'https://news.blfrp.cn/html';

/** 快照选择：取截止时间之前最近的一个快照 */
export const SNAPSHOT_CUTOFF_MINUTES: Record<NewsSnapshotType, number> = {
    // 10:05 前，用于当日盘中/收盘前的市场状态判断
    am: 10 * 60 + 5,
    // 15:35 前，用于 T+1 的 regime 判断
    pm: 15 * 60 + 35,
};

export type NewsSnapshotType = 'am' | 'pm';

export const NEWS_SNAPSHOTS: NewsSnapshotType[] = ['am', 'pm'];

/**
 * 风险词。命中标题即计为 risk_heat。
 * 这些词只用于「市场风险偏好」判断，不区分个股。
 */
export const RISK_KEYWORDS: string[] = [
    '制裁',
    '出口管制',
    '管制',
    '关税',
    '贸易战',
    '冲突',
    '战争',
    '袭击',
    '暴跌',
    '大跌',
    '崩盘',
    '危机',
    '违约',
    '爆雷',
    '退市',
    '停牌',
    '监管',
    '调查',
    '处罚',
    '罚款',
    '立案',
    '禁令',
    '限制',
    '裁员',
    '下调',
    '通胀',
    '加息',
    '衰退',
    '流动性',
    '风险',
];

/** 主题词（可选，先只统计不做主因子） */
export const THEME_KEYWORDS: Record<string, string[]> = {
    ai: ['AI', '人工智能', '大模型', '算力', 'GPU', '芯片', 'DeepSeek', 'OpenAI'],
    robot: ['机器人', '具身智能', '人形机器人', '宇树'],
    space: ['航天', '卫星', '火箭', '商业航天'],
    energy: ['光伏', '储能', '核电', '水电', '锂电', '固态电池'],
    auto: ['汽车', '新能源车', '比亚迪', '特斯拉', '自动驾驶'],
};
