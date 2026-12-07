/* eslint-disable max-len */
import { AI_SEARCH_RESULT_COUNT, AI_SEARCH_SNIPPET_MAX } from '@shared/constants/ai-constants';
import { SearchExecutionResult, SearchResult, SearchTimeRange, SearchToolArgs } from '@shared/types/ai-search';
import dashscopeMcpRepo from '@repos/dashscope-mcp-repo';
import type { GoToolDefinition } from '@repos/opencode-go-repo';

export const WEB_SEARCH_TOOL: GoToolDefinition = {
    type: 'function',
    name: 'web_search',
    description: '搜索个股基本面、财报、公告、新闻或通用信息。默认使用金融搜索；只有需要通用/实时信息时才使用 general。价格、涨跌幅、成交量、技术指标必须以系统数据为准。',
    parameters: {
        type: 'object',
        properties: {
            query: {
                type: 'string',
                description: '搜索问题，尽量包含股票名称、代码、报告期或事件。',
            },
            scope: {
                type: 'string',
                enum: ['finance', 'general'],
                default: 'finance',
                description: 'finance：金融/财经搜索（优先）；general：通用网页搜索。',
            },
            timeRange: {
                type: 'string',
                enum: ['OneDay', 'OneWeek', 'OneMonth', 'OneYear', 'NoLimit'],
                default: 'OneWeek',
                description: '时间范围。财报/业绩可用 OneYear；近期新闻用 OneWeek。',
            },
        },
        required: ['query'],
    },
};

function normalizeArgs(input: unknown): SearchToolArgs {
    if (typeof input === 'string') {
        return { query: input };
    }
    if (!input || typeof input !== 'object') {
        return { query: '' };
    }
    const record = input as Record<string, unknown>;
    return {
        query: typeof record.query === 'string' ? record.query.trim() : '',
        scope: record.scope === 'general' ? 'general' : 'finance',
        timeRange: typeof record.timeRange === 'string'
            ? record.timeRange as SearchTimeRange
            : 'OneWeek',
    };
}

function formatResults(results: SearchResult[], provider: string): string {
    if (results.length === 0) {
        return '没有找到相关搜索结果。请基于系统数据和你已有的知识作答，并明确说明数据缺失。';
    }
    const lines = [`搜索结果（来源：${provider}）：`];
    results.slice(0, AI_SEARCH_RESULT_COUNT).forEach((result, index) => {
        const snippet = result.snippet.slice(0, AI_SEARCH_SNIPPET_MAX);
        lines.push(`${index + 1}. ${result.title}`);
        if (result.url) {
            lines.push(`   URL: ${result.url}`);
        }
        if (result.date) {
            lines.push(`   日期: ${result.date}`);
        }
        lines.push(`   摘要: ${snippet}`);
    });
    lines.push('注意：搜索结果只用于补充基本面、公告和新闻；不得覆盖系统行情数据。');
    return lines.join('\n');
}

async function trySearch(
    query: string,
    scope: 'finance' | 'general',
    timeRange: SearchTimeRange,
): Promise<{ results: SearchResult[]; provider: 'enhanced' | 'web'; error?: string }> {
    if (scope === 'general') {
        try {
            return { results: await dashscopeMcpRepo.searchWeb(query), provider: 'web' };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            try {
                return {
                    results: await dashscopeMcpRepo.searchEnhanced(query, timeRange, 'internet'),
                    provider: 'enhanced',
                    error: message,
                };
            } catch {
                return { results: [], provider: 'web', error: message };
            }
        }
    }

    try {
        return {
            results: await dashscopeMcpRepo.searchEnhanced(query, timeRange, 'finance'),
            provider: 'enhanced',
        };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        try {
            return {
                results: await dashscopeMcpRepo.searchWeb(query),
                provider: 'web',
                error: message,
            };
        } catch {
            return { results: [], provider: 'enhanced', error: message };
        }
    }
}

export async function executeWebSearch(input: unknown): Promise<SearchExecutionResult & { output: string }> {
    const args = normalizeArgs(input);
    if (!args.query) {
        return {
            results: [],
            provider: 'enhanced',
            fallback: false,
            error: '搜索 query 不能为空',
            output: '搜索 query 不能为空。',
        };
    }

    const scope = args.scope === 'general' ? 'general' : 'finance';
    const timeRange = args.timeRange ?? 'OneWeek';
    const primary = await trySearch(args.query, scope, timeRange);
    const fallback = primary.provider === 'web' && scope === 'finance';
    const output = formatResults(primary.results, primary.provider === 'enhanced' ? 'EnhancedSearch' : 'WebSearch');
    return {
        ...primary,
        fallback,
        output,
    };
}

export default {
    WEB_SEARCH_TOOL,
    executeWebSearch,
} as const;
