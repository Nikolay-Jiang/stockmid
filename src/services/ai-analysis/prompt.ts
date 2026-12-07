/* eslint-disable max-len */
import { AI_MAX_SEARCHES } from '@shared/constants/ai-constants';
import { BuiltContext } from './types';

export const SYSTEM_PROMPT = `你是一名严谨的A股证券研究分析师。你同时拥有“系统行情快照”和“联网检索”两类信息。系统行情快照优先，价格、涨跌幅、成交量、技术指标必须以系统数据为准；检索只用于补充基本面、公告、新闻和行业背景。分析日期由上下文给出，必须优先使用最新已披露报告期，不得默认使用更早年份的财报。数据缺失或不确定时必须明确说明，禁止编造数字；不给出确定性涨跌预测或直接买卖指令。输出中文，结构清晰。`;

export function buildUserPrompt(context: BuiltContext): string {
    return `${context.text}

请分析 ${context.code} ${context.stockName}。分析日期：${context.analysisDate}。
最新报告期要求：优先使用最新已披露报告期（例如 2026 年三季报）；只有检索结果明确显示更新报告期时才使用更新数据；不要默认使用 2025 年或更早的财报。

要求：
1. 先用一句话给出公司名称、行业、最新收盘价（必须引用系统数据）、数据日期；
2. 基本面：主营业务、最新已披露报告期的营收/利润/增速（注明报告期；严格区分营业总收入/营业收入、归母净利润/扣非净利润、同比/环比）；
3. 消息面：近3个月重要公告或新闻（注明日期和来源；无法核实的信息标注“未核实”）；
4. 技术面：结合系统数据判断趋势、关键支撑/压力位、量价与指标状态；
5. 主要风险；
6. 数据来源清单，区分“系统数据”和“检索来源”。
搜索时优先 scope=finance；财报/业绩查询使用 timeRange=OneYear，新闻/公告使用 timeRange=OneWeek。最多检索${AI_MAX_SEARCHES}次。价格、涨跌幅、成交量、技术指标不得使用检索结果覆盖系统数据。缺失数据必须明确说明，禁止编造。结尾注明“不构成投资建议”。`;
}
