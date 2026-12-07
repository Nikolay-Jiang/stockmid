/* eslint-disable max-len */
import logger from 'jet-logger';
import {
    AI_GO_TOTAL_TIMEOUT_MS,
    AI_MAX_OUTPUT_TOKENS,
    AI_MAX_SEARCHES,
    AI_REASONING_EFFORT,
    AI_TEMPERATURE,
    AI_TIMEOUT_MS,
    AI_TOOL_LOOP_MAX_ROUNDS,
} from '@shared/constants/ai-constants';

export interface GoToolDefinition {
    type: 'function';
    name: string;
    description: string;
    parameters: Record<string, unknown>;
}

export interface GoToolCall {
    name: string;
    args: Record<string, unknown>;
    callId: string;
}

export interface CallGoOptions {
    model: string;
    systemPrompt: string;
    userPrompt: string;
    tools: GoToolDefinition[];
    executeTool: (call: GoToolCall) => Promise<string>;
    sessionId: string;
    maxRounds?: number;
    maxSearches?: number;
    totalTimeoutMs?: number;
    maxOutputTokens?: number;
    temperature?: number;
    reasoningEffort?: string;
}

export interface CallGoResult {
    content: string;
    usage: Record<string, unknown> | null;
    toolCalls: number;
    durationMs: number;
}

export interface GoUsageMeter {
    status?: string;
    percent?: number;
    resetsAt?: string;
}

export interface GoUsage {
    rolling?: GoUsageMeter;
    weekly?: GoUsageMeter;
    monthly?: GoUsageMeter;
}

const DEFAULT_BASE_URL = 'https://opencode.ai/inference/go';
const USAGE_CACHE_TTL_MS = 5 * 60 * 1000;

let usageCache: { expiresAt: number; value: GoUsage | null } | null = null;

function apiKey(): string {
    const key = (process.env.OPENCODE_GO_API_KEY || '').trim();
    if (!key) {
        throw new Error('OPENCODE_GO_API_KEY 未配置');
    }
    return key;
}

function baseUrl(): string {
    return (process.env.OPENCODE_GO_BASE_URL || DEFAULT_BASE_URL).replace(/\/$/, '');
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

function parseArgs(raw: unknown): Record<string, unknown> {
    if (typeof raw !== 'string') {
        return isRecord(raw) ? raw : {};
    }
    try {
        const parsed = JSON.parse(raw) as unknown;
        return isRecord(parsed) ? parsed : {};
    } catch {
        return {};
    }
}

function extractText(data: unknown): string | null {
    if (!isRecord(data)) {
        return null;
    }
    if (typeof data.output_text === 'string' && data.output_text.trim()) {
        return data.output_text;
    }
    if (!Array.isArray(data.output)) {
        return null;
    }
    const parts: string[] = [];
    for (const item of data.output) {
        if (!isRecord(item) || item.type !== 'message' || !Array.isArray(item.content)) {
            continue;
        }
        for (const content of item.content) {
            if (isRecord(content) && content.type === 'output_text' && typeof content.text === 'string') {
                parts.push(content.text);
            }
        }
    }
    return parts.length > 0 ? parts.join('\n') : null;
}

async function requestResponses(
    body: Record<string, unknown>,
    remainingMs: number,
): Promise<{ data: Record<string, unknown>; usage: Record<string, unknown> | null }> {
    const controller = new AbortController();
    const timeoutMs = Math.max(1000, Math.min(remainingMs, AI_TIMEOUT_MS));
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    const { sessionId, ...payload } = body;

    try {
        const response = await fetch(`${baseUrl()}/openai/v1/responses`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${apiKey()}`,
                'Content-Type': 'application/json',
                'x-opencode-session': String(sessionId || 'ses_stockmid'),
            },
            body: JSON.stringify(payload),
            signal: controller.signal,
        });
        const text = await response.text();
        if (!response.ok) {
            throw new Error(`OpenCode Go 请求失败: ${response.status} - ${text.slice(0, 300)}`);
        }
        let data: unknown;
        try {
            data = JSON.parse(text) as unknown;
        } catch {
            throw new Error('OpenCode Go 返回了非法 JSON');
        }
        if (!isRecord(data)) {
            throw new Error('OpenCode Go 返回格式异常');
        }
        if (data.status === 'incomplete') {
            throw new Error('OpenCode Go 输出被截断（max_output_tokens）');
        }
        return {
            data,
            usage: isRecord(data.usage) ? data.usage : null,
        };
    } finally {
        clearTimeout(timeoutId);
    }
}

export async function callGoModel(options: CallGoOptions): Promise<CallGoResult> {
    const startedAt = Date.now();
    const deadline = startedAt + (options.totalTimeoutMs ?? AI_GO_TOTAL_TIMEOUT_MS);
    const maxRounds = options.maxRounds ?? AI_TOOL_LOOP_MAX_ROUNDS;
    const maxSearches = options.maxSearches ?? AI_MAX_SEARCHES;
    const tools = options.tools;
    let toolCalls = 0;
    const seen = new Map<string, string>();
    const input: unknown[] = [
        { role: 'system', content: options.systemPrompt },
        { role: 'user', content: options.userPrompt },
    ];

    for (let round = 0; round < maxRounds; round++) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
            throw new Error('OpenCode Go 工具回路超时');
        }

        const { data, usage } = await requestResponses({
            sessionId: options.sessionId,
            model: options.model,
            input,
            tools,
            temperature: options.temperature ?? AI_TEMPERATURE,
            max_output_tokens: options.maxOutputTokens ?? AI_MAX_OUTPUT_TOKENS,
            reasoning: { effort: options.reasoningEffort ?? AI_REASONING_EFFORT },
            tool_choice: 'auto',
            parallel_tool_calls: false,
            stream: false,
        }, remaining);

        const output = Array.isArray(data.output) ? data.output : [];
        const functionCalls = output.filter(item => isRecord(item) && item.type === 'function_call');
        const text = extractText(data);

        if (functionCalls.length === 0) {
            if (!text) {
                throw new Error('OpenCode Go 没有返回最终文本');
            }
            logger.info(`[opencode-go] ${options.model} 完成，用时 ${Date.now() - startedAt}ms，搜索 ${toolCalls} 次`);
            return {
                content: text,
                usage,
                toolCalls,
                durationMs: Date.now() - startedAt,
            };
        }

        for (const call of functionCalls) {
            if (!isRecord(call)) {
                continue;
            }
            const name = String(call.name || '');
            const callId = String(call.call_id || '');
            const args = parseArgs(call.arguments);
            const cacheKey = `${name}:${JSON.stringify(args)}`;

            input.push(call);

            let toolOutput = seen.get(cacheKey);
            if (!toolOutput) {
                if (toolCalls >= maxSearches) {
                    toolOutput = '搜索次数已达上限，请基于已有信息完成报告。';
                } else {
                    toolOutput = await options.executeTool({ name, args, callId });
                    toolCalls += 1;
                    seen.set(cacheKey, toolOutput);
                }
            }

            input.push({
                type: 'function_call_output',
                call_id: callId,
                output: toolOutput,
            });
        }
    }

    throw new Error(`OpenCode Go 工具回路超过最大轮数（${maxRounds}）`);
}

export async function getGoUsage(): Promise<GoUsage | null> {
    if (usageCache && usageCache.expiresAt > Date.now()) {
        return usageCache.value;
    }
    if (!process.env.OPENCODE_GO_API_KEY) {
        usageCache = { expiresAt: Date.now() + USAGE_CACHE_TTL_MS, value: null };
        return null;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10 * 1000);
    try {
        const response = await fetch(`${baseUrl()}/v1/usage`, {
            headers: { 'Authorization': `Bearer ${apiKey()}` },
            signal: controller.signal,
        });
        if (!response.ok) {
            throw new Error(`usage ${response.status}`);
        }
        const data = await response.json() as unknown;
        const value = isRecord(data) && isRecord(data.usage) ? data.usage as GoUsage : null;
        usageCache = { expiresAt: Date.now() + USAGE_CACHE_TTL_MS, value };
        return value;
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn(`[opencode-go] 读取 usage 失败: ${message}`);
        usageCache = { expiresAt: Date.now() + USAGE_CACHE_TTL_MS, value: null };
        return null;
    } finally {
        clearTimeout(timeoutId);
    }
}

export function isGoRateLimited(usage: GoUsage | null): boolean {
    if (!usage) {
        return false;
    }
    return [usage.rolling, usage.weekly, usage.monthly]
        .some(meter => meter?.status === 'rate-limited');
}

export default {
    callGoModel,
    getGoUsage,
    isGoRateLimited,
} as const;
