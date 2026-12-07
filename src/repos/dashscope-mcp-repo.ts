/* eslint-disable max-len */
import logger from 'jet-logger';
import {
    AI_SEARCH_CACHE_TTL_MS,
    AI_SEARCH_RESULT_COUNT,
    AI_SEARCH_SNIPPET_MAX,
} from '@shared/constants/ai-constants';
import {
    SearchResult,
    SearchTimeRange,
} from '@shared/types/ai-search';

const MCP_URLS = {
    enhanced: 'https://dashscope.aliyuncs.com/api/v1/mcps/EnhancedSearch/mcp',
    web: 'https://dashscope.aliyuncs.com/api/v1/mcps/WebSearch/mcp',
} as const;

const MCP_TIMEOUT_MS = 30 * 1000;
const VALID_TIME_RANGES: SearchTimeRange[] = ['OneDay', 'OneWeek', 'OneMonth', 'OneYear', 'NoLimit'];

type McpProvider = keyof typeof MCP_URLS;

interface SearchCacheEntry {
    expiresAt: number;
    results: SearchResult[];
}

const searchCache = new Map<string, SearchCacheEntry>();

function apiKey(): string {
    const key = (
        process.env.ALIYUN_API_KEY
        || process.env.DASHSCOPE_API_KEY
        || process.env.DASHSCOPE_MCP_API_KEY
        || ''
    ).trim();
    if (!key) {
        throw new Error('ALIYUN_API_KEY 未配置，无法调用搜索 MCP');
    }
    return key;
}

function normalizeTimeRange(value: unknown): SearchTimeRange {
    return VALID_TIME_RANGES.includes(value as SearchTimeRange)
        ? value as SearchTimeRange
        : 'OneWeek';
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

function parseMcpBody(text: string): unknown[] {
    const messages: unknown[] = [];
    for (const line of text.split(/\r?\n/)) {
        if (!line.startsWith('data:')) {
            continue;
        }
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') {
            continue;
        }
        try {
            messages.push(JSON.parse(data));
        } catch {
            // 忽略无法解析的 SSE 片段。
        }
    }
    if (messages.length === 0) {
        try {
            messages.push(JSON.parse(text));
        } catch {
            // 交给调用方处理空响应。
        }
    }
    return messages;
}

async function postMcp(
    url: string,
    body: Record<string, unknown>,
    sessionId?: string,
): Promise<{ status: number; sessionId: string | null; messages: unknown[]; text: string }> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), MCP_TIMEOUT_MS);
    const headers: Record<string, string> = {
        'Authorization': `Bearer ${apiKey()}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json, text/event-stream',
    };
    if (sessionId) {
        headers['Mcp-Session-Id'] = sessionId;
    }

    try {
        const response = await fetch(url, {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            signal: controller.signal,
        });
        const text = await response.text();
        if (!response.ok) {
            throw new Error(`MCP 请求失败: ${response.status} - ${text.slice(0, 200)}`);
        }
        return {
            status: response.status,
            sessionId: response.headers.get('mcp-session-id'),
            messages: parseMcpBody(text),
            text,
        };
    } finally {
        clearTimeout(timeoutId);
    }
}

async function initialize(url: string): Promise<string | null> {
    const init = await postMcp(url, {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'stockmid', version: '1.0.0' },
        },
    });
    const sessionId = init.sessionId;
    if (sessionId) {
        await postMcp(url, {
            jsonrpc: '2.0',
            method: 'notifications/initialized',
        }, sessionId);
    }
    return sessionId;
}

function toolResultText(messages: unknown[]): string {
    const response = messages.find(message => isRecord(message) && message.id === 3) ?? messages[0];
    const responseRecord = isRecord(response) ? response : null;
    const result = responseRecord?.result;
    if (!isRecord(result)) {
        const error = responseRecord?.error;
        const errorMessage = isRecord(error) && typeof error.message === 'string' ? error.message : null;
        throw new Error(errorMessage ? `MCP 工具调用失败: ${errorMessage}` : 'MCP 工具调用没有返回结果');
    }
    const content = Array.isArray(result.content) ? result.content : [];
    const text = content
        .filter(isRecord)
        .filter(item => item.type === 'text')
        .map(item => (typeof item.text === 'string' ? item.text : ''))
        .join('\n');
    if (result.isError === true) {
        throw new Error(`MCP 工具返回错误: ${text || 'unknown'}`);
    }
    return text;
}

async function callTool(
    provider: McpProvider,
    toolName: string,
    args: Record<string, unknown>,
): Promise<string> {
    const url = MCP_URLS[provider];
    const sessionId = await initialize(url);
    const response = await postMcp(url, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: toolName, arguments: args },
    }, sessionId ?? undefined);
    return toolResultText(response.messages);
}

function toResults(text: string, limit = AI_SEARCH_RESULT_COUNT): SearchResult[] {
    let parsed: any;
    try {
        parsed = JSON.parse(text);
    } catch {
        return [];
    }
    const pages: any[] = Array.isArray(parsed?.pages)
        ? parsed.pages
        : Array.isArray(parsed?.results)
            ? parsed.results
            : Array.isArray(parsed?.data)
                ? parsed.data
                : [];
    return pages
        .map(page => {
            const snippet = String(page?.snippet || page?.content || page?.summary || '')
                .replace(/<[^>]+>/g, ' ')
                .replace(/\s+/g, ' ')
                .trim()
                .slice(0, AI_SEARCH_SNIPPET_MAX);
            return {
                title: String(page?.title || page?.name || page?.url || '').trim(),
                url: String(page?.url || page?.link || '').trim(),
                snippet,
                source: page?.hostname || page?.source ? String(page.hostname || page.source).trim() : undefined,
                date: page?.date || page?.publish_time ? String(page.date || page.publish_time).trim() : undefined,
            };
        })
        .filter(item => item.title || item.snippet)
        .slice(0, limit);
}

function cacheKey(provider: McpProvider, query: string, extra: string): string {
    return `${provider}|${query}|${extra}`;
}

function readCache(key: string): SearchResult[] | null {
    const entry = searchCache.get(key);
    if (!entry || entry.expiresAt <= Date.now()) {
        searchCache.delete(key);
        return null;
    }
    return entry.results;
}

function writeCache(key: string, results: SearchResult[]): void {
    if (results.length === 0) {
        return;
    }
    searchCache.set(key, {
        expiresAt: Date.now() + AI_SEARCH_CACHE_TTL_MS,
        results,
    });
}

export async function searchEnhanced(
    query: string,
    timeRangeInput: unknown = 'OneWeek',
    category = 'finance',
): Promise<SearchResult[]> {
    const timeRange = normalizeTimeRange(timeRangeInput);
    const key = cacheKey('enhanced', query, `${category}|${timeRange}`);
    const cached = readCache(key);
    if (cached) {
        return cached;
    }
    const text = await callTool('enhanced', 'search_pro', { query, category, timeRange });
    const results = toResults(text);
    writeCache(key, results);
    logger.info(`[dashscope-mcp] EnhancedSearch "${query.slice(0, 40)}" -> ${results.length} results`);
    return results;
}

export async function searchWeb(
    query: string,
    count = AI_SEARCH_RESULT_COUNT,
): Promise<SearchResult[]> {
    const key = cacheKey('web', query, String(count));
    const cached = readCache(key);
    if (cached) {
        return cached;
    }
    const text = await callTool('web', 'bailian_web_search', { query, count });
    const results = toResults(text, count);
    writeCache(key, results);
    logger.info(`[dashscope-mcp] WebSearch "${query.slice(0, 40)}" -> ${results.length} results`);
    return results;
}

export default {
    searchEnhanced,
    searchWeb,
} as const;
