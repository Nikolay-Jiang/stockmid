import logger from 'jet-logger';
import {
    AI_MAX_OUTPUT_TOKENS,
    AI_REASONING_EFFORT,
    AI_TEMPERATURE,
    AI_TIMEOUT_MS,
} from '@shared/constants/ai-constants';

const DEFAULT_BASE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1';

export interface CallQwenOptions {
    model: string;
    systemPrompt: string;
    timeoutMs?: number;
    maxOutputTokens?: number;
    temperature?: number;
    reasoningEffort?: string;
}

export interface CallQwenResult {
    content: string;
    usage: Record<string, unknown> | null;
    webSearchCount: number;
}

class QwenApiError extends Error {
    public readonly status: number | null;
    public readonly retryable: boolean;

    constructor(message: string, status: number | null = null, retryable = false) {
        super(message);
        this.name = 'QwenApiError';
        this.status = status;
        this.retryable = retryable;
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

function extractOutputText(data: unknown): string | null {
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
            const isOutputText = isRecord(content) && content.type === 'output_text';
            if (isOutputText && typeof content.text === 'string') {
                parts.push(content.text);
            }
        }
    }
    return parts.length > 0 ? parts.join('\n') : null;
}

function extractWebSearchCount(data: unknown): number {
    if (!isRecord(data)) {
        return 0;
    }
    const tools = data.x_tools;
    if (isRecord(tools) && isRecord(tools.web_search)
        && typeof tools.web_search.count === 'number') {
        return tools.web_search.count;
    }
    if (Array.isArray(data.output)) {
        return data.output.filter(item => isRecord(item) && item.type === 'web_search_call').length;
    }
    return 0;
}

function extractUsage(data: unknown): Record<string, unknown> | null {
    if (isRecord(data) && isRecord(data.usage)) {
        return data.usage;
    }
    return null;
}

function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function requestOnce(prompt: string, options: CallQwenOptions): Promise<CallQwenResult> {
    const apiKey = (
        process.env.ALIYUN_API_KEY
        || process.env.DASHSCOPE_API_KEY
        || ''
    ).trim();
    if (!apiKey) {
        throw new QwenApiError('ALIYUN_API_KEY / DASHSCOPE_API_KEY 未配置', null, false);
    }

    const baseUrl = (process.env.DASHSCOPE_BASE_URL || DEFAULT_BASE_URL).replace(/\/$/, '');
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), options.timeoutMs ?? AI_TIMEOUT_MS);

    try {
        const response = await fetch(`${baseUrl}/responses`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${apiKey}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                model: options.model,
                input: [
                    { role: 'system', content: options.systemPrompt },
                    { role: 'user', content: prompt },
                ],
                tools: [{ type: 'web_search' }],
                temperature: options.temperature ?? AI_TEMPERATURE,
                max_output_tokens: options.maxOutputTokens ?? AI_MAX_OUTPUT_TOKENS,
                reasoning: { effort: options.reasoningEffort ?? AI_REASONING_EFFORT },
                stream: false,
            }),
            signal: controller.signal,
        });

        const responseText = await response.text();
        if (!response.ok) {
            const retryable = response.status === 429 || response.status >= 500;
            throw new QwenApiError(
                `Qwen API 请求失败: ${response.status} - ${responseText.slice(0, 300)}`,
                response.status,
                retryable,
            );
        }

        let data: unknown;
        try {
            data = JSON.parse(responseText) as unknown;
        } catch {
            throw new QwenApiError('Qwen API 响应不是合法 JSON', response.status, true);
        }

        const content = extractOutputText(data);
        if (!content) {
            throw new QwenApiError('Qwen API 响应中没有可用文本', response.status, true);
        }

        return {
            content,
            usage: extractUsage(data),
            webSearchCount: extractWebSearchCount(data),
        };
    } catch (error) {
        if (error instanceof QwenApiError) {
            throw error;
        }
        if (error instanceof Error && error.name === 'AbortError') {
            throw new QwenApiError(
                `Qwen API 请求超时（${options.timeoutMs ?? AI_TIMEOUT_MS}ms）`,
                null,
                false,
            );
        }
        throw new QwenApiError(error instanceof Error ? error.message : String(error), null, true);
    } finally {
        clearTimeout(timeoutId);
    }
}

async function callQwen(prompt: string, options: CallQwenOptions): Promise<CallQwenResult> {
    let lastError: unknown = null;

    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            return await requestOnce(prompt, options);
        } catch (error) {
            lastError = error;
            const retryable = error instanceof QwenApiError && error.retryable;
            if (!retryable || attempt === 1) {
                break;
            }
            const message = error instanceof Error ? error.message : String(error);
            logger.warn(`[qwen-repo] ${options.model} 请求失败，准备重试: ${message}`);
            await sleep(1500);
        }
    }

    throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export default {
    callQwen,
} as const;
