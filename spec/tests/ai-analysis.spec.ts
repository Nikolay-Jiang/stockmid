import { generateReport } from '@services/ai-analysis/provider';
import { BuiltContext } from '@services/ai-analysis/types';
import opencodeGoRepo from '@repos/opencode-go-repo';
import qwenRepo from '@repos/qwen-repo';
import { isValidStockCode, normalizeStockCode } from '@shared/utils/stock-code';

describe('ai-analysis', () => {
    const context: BuiltContext = {
        code: 'sz000001',
        stockName: '平安银行',
        industry: '金融/银行',
        dataAsOf: '2026-12-04',
        analysisDate: '2026-12-07',
        text: '【系统数据】测试上下文',
    };

    const envKeys = [
        'OPENCODE_GO_API_KEY',
        'ALIYUN_API_KEY',
        'DASHSCOPE_API_KEY',
        'AI_PRIMARY_PROVIDER',
    ];
    let savedEnv: Record<string, string | undefined> = {};

    beforeEach(() => {
        savedEnv = {};
        for (const key of envKeys) {
            savedEnv[key] = process.env[key];
        }
        process.env.AI_PRIMARY_PROVIDER = 'opencode-go';
    });

    afterEach(() => {
        for (const key of envKeys) {
            if (savedEnv[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = savedEnv[key];
            }
        }
    });

    describe('stock code validation', () => {
        it('accepts valid sh/sz/bj codes', () => {
            expect(isValidStockCode('sz000001')).toBe(true);
            expect(isValidStockCode('sh600519')).toBe(true);
            expect(isValidStockCode('bj430047')).toBe(true);
            expect(normalizeStockCode('SZ000001')).toBe('sz000001');
        });

        it('rejects invalid or traversal codes', () => {
            expect(isValidStockCode('invalid-code')).toBe(false);
            expect(isValidStockCode('../etc/passwd')).toBe(false);
            expect(isValidStockCode('sh00001')).toBe(false);
        });
    });

    describe('provider fallback', () => {
        it('uses DashScope when OpenCode Go is not configured', async () => {
            delete process.env.OPENCODE_GO_API_KEY;
            process.env.ALIYUN_API_KEY = 'test-key';
            spyOn(qwenRepo, 'callQwen').and.returnValue(Promise.resolve({
                content: 'dashscope report',
                usage: null,
                webSearchCount: 0,
            }));

            const result = await generateReport('sz000001', 'qwen4-max', context);

            expect(result.provider).toBe('dashscope');
            expect(result.fallback).toBe(true);
            expect(result.fallbackReason).toBe('opencode-go unavailable');
            expect(result.content).toBe('dashscope report');
        });

        it('prefers OpenCode Go when configured', async () => {
            process.env.OPENCODE_GO_API_KEY = 'test-key';
            spyOn(opencodeGoRepo, 'getGoUsage').and.returnValue(Promise.resolve(null));
            spyOn(opencodeGoRepo, 'isGoRateLimited').and.returnValue(false);
            spyOn(opencodeGoRepo, 'callGoModel').and.returnValue(Promise.resolve({
                content: 'go report',
                usage: null,
                toolCalls: 1,
                durationMs: 10,
            }));

            const result = await generateReport('sz000001', 'deepseek-v4.1-flash', context);

            expect(result.provider).toBe('opencode-go');
            expect(result.fallback).toBe(false);
            expect(result.fallbackReason).toBeNull();
            expect(result.content).toBe('go report');
        });
    });
});
