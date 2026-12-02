import { Prisma, PrismaClient } from '@prisma/client';
import prisma from '@repos/prisma';
import logger from 'jet-logger';

/**
 * 参考数据：复权事件 / 股本 / 板块。
 *
 * 数据来源（东方财富，非官方接口）：
 * - 分红送配：datacenter-web.eastmoney.com RPT_SHAREBONUS_DET
 * - 股本变动：datacenter-web.eastmoney.com RPT_F10_EH_EQUITY
 * - 行业分类：emweb.securities.eastmoney.com PC_HSF10/CompanySurvey（东财三级）
 * - 指数成分：datacenter-web.eastmoney.com RPT_INDEX_TS_COMPONENT
 *
 * 注意：东财的「后复权 K 线」是加法复权（adj = a * raw + b），不能直接算收益；
 * 这里的复权因子由分红送配事件自行按乘法公式计算。
 */

type DbClient = PrismaClient | Prisma.TransactionClient;

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36';
const DATACENTER = 'https://datacenter-web.eastmoney.com/api/data/v1/get';
const EMWEB = 'https://emweb.securities.eastmoney.com/PC_HSF10/CompanySurvey/PageAjax';

/** 指数 TYPE -> 指数代码。TYPE 由东财 RPT_INDEX_TS_COMPONENT 定义。 */
export const INDEX_TYPES: Record<string, { code: string; name: string }> = {
    '1': { code: '000300', name: '沪深300' },
    '2': { code: '000016', name: '上证50' },
    '3': { code: '000905', name: '中证500' },
    '4': { code: '000688', name: '科创50' },
    '7': { code: '000852', name: '中证1000' },
};

// ---------------------------------------------------------------- 限流 / HTTP

let active = 0;
const waiters: Array<() => void> = [];
let concurrency = 3;
let minIntervalMs = 120;
let lastStart = 0;

export interface RefDataFetchOptions {
    concurrency?: number;
    minIntervalMs?: number;
}

export function configureRefDataFetch(options: RefDataFetchOptions = {}): void {
    if (options.concurrency != null) { concurrency = Math.max(1, options.concurrency); }
    if (options.minIntervalMs != null) { minIntervalMs = Math.max(0, options.minIntervalMs); }
}

function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function acquire(): Promise<void> {
    if (active < concurrency) { active++; } else {
        await new Promise<void>(resolve => waiters.push(resolve));
    }
    const wait = lastStart + minIntervalMs - Date.now();
    if (wait > 0) { await sleep(wait); }
    lastStart = Date.now();
}

function release(): void {
    const next = waiters.shift();
    if (next) { next(); } else { active--; }
}

async function httpJson<T>(url: string, label: string, retries = 5): Promise<T> {
    let lastError = '';
    for (let attempt = 0; attempt < retries; attempt++) {
        await acquire();
        try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 25000);
            try {
                const response = await fetch(url, {
                    headers: { 'User-Agent': UA, Referer: 'https://data.eastmoney.com/' },
                    signal: controller.signal,
                });
                if (!response.ok) { throw new Error(`HTTP ${response.status}`); }
                const text = await response.text();
                if (text.trimStart().startsWith('<')) { throw new Error('HTML response'); }
                return JSON.parse(text) as T;
            } finally {
                clearTimeout(timer);
            }
        } catch (error) {
            lastError = error instanceof Error ? error.message : String(error);
            if (attempt < retries - 1) {
                await sleep(700 * (attempt + 1) + Math.floor(Math.random() * 400));
            }
        } finally {
            release();
        }
    }
    throw new Error(`${label} 请求失败: ${lastError}`);
}

// ---------------------------------------------------------------- 类型

export interface DividendEvent {
    code: string;
    exDate: string;
    cashDividend: number;
    shareRatio: number;
    plan: string;
}

export interface AdjustRow {
    stockCode: string;
    exDate: string;
    cashDividend: number;
    shareRatio: number;
    factor: number;
}

export interface ShareRow {
    stockCode: string;
    effectiveDate: string;
    totalShares: number | null;
    floatShares: number | null;
    limitedShares: number | null;
    changeReason: string | null;
}

export interface SectorRow {
    stockCode: string;
    sectorType: 'industry' | 'index';
    sectorCode: string;
    sectorName: string;
    sectorLevel: number | null;
    inDate: string;
    outDate: string | null;
    asOf: string;
}

export interface AdjustEventPoint {
    date: string;
    factor: number;
    cashDividend: number;
}

export interface SharePoint {
    date: string;
    totalShares: number | null;
    floatShares: number | null;
}

export interface IndustryEntry {
    l1: string | null;
    l2: string | null;
    l3: string | null;
}

export interface LoadedRefDataRaw {
    adjust: Map<string, AdjustEventPoint[]>;
    shares: Map<string, SharePoint[]>;
    industry: Map<string, IndustryEntry>;
    indices: Map<string, Set<string>>;
    /** 当前名称含 ST 的股票（仅当前快照，无历史） */
    stCodes: Set<string>;
}

// ---------------------------------------------------------------- 代码工具

/** 交易所代码（sh600000）-> 东财 secucode（600000.SH）。 */
export function toSecuCode(code: string): string | null {
    if (!/^(sh|sz)\d{6}$/.test(code)) { return null; }
    return `${code.slice(2)}.${code.slice(0, 2).toUpperCase()}`;
}

/** 东财 6 位代码 -> 内部带前缀代码。 */
export function toStockCode(numericCode: string): string | null {
    if (!/^\d{6}$/.test(numericCode)) { return null; }
    if (numericCode.startsWith('6')) { return `sh${numericCode}`; }
    if (numericCode.startsWith('0') || numericCode.startsWith('3')) { return `sz${numericCode}`; }
    return null;
}

function dayString(value: unknown): string | null {
    if (value == null) { return null; }
    if (value instanceof Date) { return value.toISOString().slice(0, 10); }
    const text = String(value);
    if (!/^\d{4}-\d{2}-\d{2}/.test(text)) { return null; }
    return text.slice(0, 10);
}

function toNumber(value: unknown): number | null {
    if (value == null || value === '') { return null; }
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
}

// ---------------------------------------------------------------- 分红送配

interface BonusApiRow {
    SECURITY_CODE: string;
    EX_DIVIDEND_DATE: string;
    PRETAX_BONUS_RMB: unknown;
    BONUS_IT_RATIO: unknown;
    IT_RATIO: unknown;
    BONUS_RATIO: unknown;
    IMPL_PLAN_PROFILE: string | null;
    ASSIGN_PROGRESS: string | null;
}

interface DataCenterResponse<T> {
    success?: boolean;
    message?: string;
    result?: { pages: number; count: number; data: T[] } | null;
}

/**
 * 拉取指定起始日之后的全部分红送配事件。
 * 返回每股口径的现金分红与送转比例；只保留“实施分配”。
 */
export async function fetchDividendEvents(startDay: string): Promise<DividendEvent[]> {
    const columns = 'SECURITY_CODE,EX_DIVIDEND_DATE,PRETAX_BONUS_RMB,BONUS_IT_RATIO,IT_RATIO,'
        + 'BONUS_RATIO,IMPL_PLAN_PROFILE,ASSIGN_PROGRESS';
    const filter = `(EX_DIVIDEND_DATE>='${startDay}')`;
    const rows: DividendEvent[] = [];
    let page = 1;
    let pages = 1;
    do {
        const url = `${DATACENTER}?reportName=RPT_SHAREBONUS_DET&columns=${columns}`
            + `&filter=${encodeURIComponent(filter)}&pageNumber=${page}&pageSize=500`
            + '&sortTypes=1&sortColumns=EX_DIVIDEND_DATE&source=WEB&client=WEB';
        const response = await httpJson<DataCenterResponse<BonusApiRow>>(url, `分红送配 p${page}`);
        if (!response.result) { break; }
        pages = response.result.pages;
        for (const row of response.result.data) {
            if (row.ASSIGN_PROGRESS && row.ASSIGN_PROGRESS !== '实施分配') { continue; }
            const code = toStockCode(row.SECURITY_CODE);
            const exDate = dayString(row.EX_DIVIDEND_DATE);
            if (!code || !exDate) { continue; }
            const bonus = toNumber(row.PRETAX_BONUS_RMB) ?? 0;
            const ratio = toNumber(row.BONUS_IT_RATIO) ?? (
                (toNumber(row.IT_RATIO) ?? 0) + (toNumber(row.BONUS_RATIO) ?? 0)
            );
            if (!(bonus > 0) && !(ratio > 0)) { continue; }
            rows.push({
                code,
                exDate,
                cashDividend: bonus / 10,
                shareRatio: ratio / 10,
                plan: row.IMPL_PLAN_PROFILE ?? '',
            });
        }
        page++;
        logger.info(`分红送配 ${page - 1}/${pages} 页，累计 ${rows.length} 条`);
    } while (page <= pages);
    return rows;
}

// ---------------------------------------------------------------- 股本

interface EquityApiRow {
    SECUCODE: string;
    END_DATE: string;
    LISTING_DATE: string | null;
    TOTAL_SHARES: unknown;
    UNLIMITED_SHARES: unknown;
    LISTED_A_SHARES: unknown;
    LIMITED_SHARES: unknown;
    CHANGE_REASON: string | null;
}

/** 单只股票的全部股本变动；按生效日升序，并去掉股本未变化的中间点。 */
export async function fetchShareCapital(code: string): Promise<ShareRow[]> {
    const secuCode = toSecuCode(code);
    if (!secuCode) { return []; }
    const columns = 'SECUCODE,END_DATE,LISTING_DATE,TOTAL_SHARES,UNLIMITED_SHARES,LISTED_A_SHARES,'
        + 'LIMITED_SHARES,CHANGE_REASON';
    const filter = `(SECUCODE="${secuCode}")`;
    const url = `${DATACENTER}?reportName=RPT_F10_EH_EQUITY&columns=${columns}`
        + `&filter=${encodeURIComponent(filter)}&pageNumber=1&pageSize=500`
        + '&sortTypes=-1&sortColumns=END_DATE&source=WEB&client=WEB';
    const response = await httpJson<DataCenterResponse<EquityApiRow>>(url, `股本 ${code}`);
    if (!response.result) { return []; }

    const byDate = new Map<string, ShareRow>();
    const today = new Date().toISOString().slice(0, 10);
    for (const row of response.result.data) {
        const effectiveDate = dayString(row.LISTING_DATE) ?? dayString(row.END_DATE);
        if (!effectiveDate) { continue; }
        // 尚未生效的股本变动不能提前使用，避免未来信息
        if (effectiveDate > today) { continue; }
        const total = toNumber(row.TOTAL_SHARES);
        const float = toNumber(row.LISTED_A_SHARES) ?? toNumber(row.UNLIMITED_SHARES);
        const limited = toNumber(row.LIMITED_SHARES);
        if (total == null && float == null) { continue; }
        byDate.set(effectiveDate, {
            stockCode: code,
            effectiveDate,
            totalShares: total == null ? null : Math.round(total),
            floatShares: float == null ? null : Math.round(float),
            limitedShares: limited == null ? null : Math.round(limited),
            changeReason: row.CHANGE_REASON,
        });
    }

    const ordered = [...byDate.values()]
        .sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate));
    const result: ShareRow[] = [];
    let prevTotal: number | null = null;
    let prevFloat: number | null = null;
    for (const row of ordered) {
        if (row.totalShares === prevTotal && row.floatShares === prevFloat) { continue; }
        result.push(row);
        prevTotal = row.totalShares;
        prevFloat = row.floatShares;
    }
    return result;
}

// ---------------------------------------------------------------- 行业

interface CompanySurveyResponse {
    jbzl?: Array<{ EM2016?: string | null; INDUSTRYCSRC1?: string | null }>;
}

/** 东财三级行业：EM2016 形如 “金融-银行-股份制与城商行”。 */
export interface IndustryLevels {
    l1: string;
    l2: string;
    l3: string;
}

export async function fetchIndustry(code: string): Promise<IndustryLevels | null> {
    if (!/^(sh|sz)\d{6}$/.test(code)) { return null; }
    const url = `${EMWEB}?code=${code.slice(0, 2).toUpperCase()}${code.slice(2)}`;
    const response = await httpJson<CompanySurveyResponse>(url, `行业 ${code}`);
    const raw = response.jbzl?.[0]?.EM2016;
    if (!raw) { return null; }
    const parts = raw.split('-').map(item => item.trim()).filter(item => item.length > 0);
    if (parts.length < 2) { return null; }
    return {
        l1: parts[0],
        l2: parts[1],
        l3: parts[2] ?? parts[1],
    };
}

// ---------------------------------------------------------------- 指数成分

interface IndexMemberRow {
    SECURITY_CODE: string;
}

/** 拉取某个 TYPE 对应指数的当前成分股。 */
export async function fetchIndexMembers(typeId: string): Promise<string[]> {
    const meta = INDEX_TYPES[typeId];
    if (!meta) { return []; }
    const filter = `(TYPE="${typeId}")`;
    const codes: string[] = [];
    let page = 1;
    let pages = 1;
    do {
        const url = `${DATACENTER}?reportName=RPT_INDEX_TS_COMPONENT&columns=SECURITY_CODE`
            + `&filter=${encodeURIComponent(filter)}&pageNumber=${page}&pageSize=500`
            + '&source=WEB&client=WEB';
        const response = await httpJson<DataCenterResponse<IndexMemberRow>>(
            url, `指数 ${meta.name} p${page}`,
        );
        if (!response.result) { break; }
        pages = response.result.pages;
        for (const row of response.result.data) {
            const code = toStockCode(row.SECURITY_CODE);
            if (code) { codes.push(code); }
        }
        page++;
    } while (page <= pages);
    return [...new Set(codes)];
}

// ---------------------------------------------------------------- 数据库写入

const INSERT_BATCH = 500;

function chunks<T>(items: T[], size: number): T[][] {
    const result: T[][] = [];
    for (let index = 0; index < items.length; index += size) {
        result.push(items.slice(index, index + size));
    }
    return result;
}

/** 用给定事件整表重建复权事件（Factor 先置 1，由调用方随后回填）。 */
export async function replaceAdjustRows(rows: AdjustRow[], db: DbClient = prisma): Promise<void> {
    await db.$executeRaw`DELETE FROM t_StockAdjust`;
    for (const batch of chunks(rows, INSERT_BATCH)) {
        const values = batch.map(row => Prisma.sql`(
            ${row.stockCode}, ${row.exDate}, ${row.cashDividend.toFixed(6)},
            ${row.shareRatio.toFixed(6)},
            ${row.factor.toFixed(8)}, 'eastmoney'
        )`);
        await db.$executeRaw(Prisma.sql`
            INSERT INTO t_StockAdjust (StockCode, ExDate, CashDividend, ShareRatio, Factor, Source)
            VALUES ${Prisma.join(values)}
        `);
    }
}

/** 已入库复权事件的“前收盘价”查询，用于计算因子。 */
export async function loadAdjustPrevCloses(db: DbClient = prisma): Promise<Array<{
    stockCode: string;
    exDate: string;
    cashDividend: number;
    shareRatio: number;
    prevClose: number | null;
}>> {
    const rows = await db.$queryRaw<Array<{
        StockCode: string;
        ExDate: Date;
        CashDividend: unknown;
        ShareRatio: unknown;
        prevClose: unknown;
    }>>(Prisma.sql`
        SELECT a.StockCode, a.ExDate, a.CashDividend, a.ShareRatio,
               (SELECT r.TodayClosePrice FROM t_StockDayReport r
                WHERE r.StockCode = a.StockCode AND r.ReportDay < a.ExDate
                ORDER BY r.ReportDay DESC LIMIT 1) AS prevClose
        FROM t_StockAdjust a
        ORDER BY a.StockCode ASC, a.ExDate ASC
    `);
    return rows.map(row => ({
        stockCode: row.StockCode,
        exDate: dayString(row.ExDate) ?? '',
        cashDividend: toNumber(row.CashDividend) ?? 0,
        shareRatio: toNumber(row.ShareRatio) ?? 0,
        prevClose: toNumber(row.prevClose),
    }));
}

export async function replaceShareRows(rows: ShareRow[]): Promise<void> {
    for (const batch of chunks(rows, INSERT_BATCH)) {
        const values = batch.map(row => Prisma.sql`(
            ${row.stockCode}, ${row.effectiveDate}, ${row.totalShares}, ${row.floatShares},
            ${row.limitedShares}, ${row.changeReason}, 'eastmoney'
        )`);
        await prisma.$executeRaw(Prisma.sql`
            INSERT INTO t_StockShareCapital
                (StockCode, EffectiveDate, TotalShares, FloatShares,
                 LimitedShares, ChangeReason, Source)
            VALUES ${Prisma.join(values)}
            ON DUPLICATE KEY UPDATE
                TotalShares = VALUES(TotalShares), FloatShares = VALUES(FloatShares),
                LimitedShares = VALUES(LimitedShares), ChangeReason = VALUES(ChangeReason)
        `);
    }
}

export async function replaceSectorRows(
    rows: SectorRow[],
    sectorTypes: string[] = ['industry', 'index'],
): Promise<void> {
    const types = sectorTypes.length > 0 ? sectorTypes : ['industry', 'index'];
    await prisma.$executeRaw(Prisma.sql`
        DELETE FROM t_StockSector WHERE SectorType IN (${Prisma.join(types)})
    `);
    for (const batch of chunks(rows, INSERT_BATCH)) {
        const values = batch.map(row => Prisma.sql`(
            ${row.stockCode}, ${row.sectorType}, ${row.sectorCode}, ${row.sectorName},
            ${row.sectorLevel}, ${row.inDate}, ${row.outDate}, ${row.asOf}, 'eastmoney'
        )`);
        await prisma.$executeRaw(Prisma.sql`
            INSERT INTO t_StockSector
                (StockCode, SectorType, SectorCode, SectorName, SectorLevel,
                 InDate, OutDate, AsOf, Source)
            VALUES ${Prisma.join(values)}
        `);
    }
}

export async function listStockCodes(): Promise<string[]> {
    const rows = await prisma.$queryRaw<Array<{ StockCode: string }>>(Prisma.sql`
        SELECT DISTINCT StockCode FROM t_StockDayReport ORDER BY StockCode
    `);
    return rows.map(row => row.StockCode);
}

/** 已有股本数据的股票，用于断点续跑。 */
export async function listSyncedShareCodes(): Promise<Set<string>> {
    const rows = await prisma.$queryRaw<Array<{ StockCode: string }>>(Prisma.sql`
        SELECT DISTINCT StockCode FROM t_StockShareCapital
    `);
    return new Set(rows.map(row => row.StockCode));
}

// ---------------------------------------------------------------- 数据库读取（评估器）

export interface RefDataStatus {
    universeStocks: number;
    adjustRows: number;
    adjustStocks: number;
    adjustLastSync: string | null;
    adjustMaxExDate: string | null;
    shareRows: number;
    shareStocks: number;
    shareLastSync: string | null;
    shareMaxEffective: string | null;
    sectorRows: number;
    sectorStocks: number;
    sectorAsOf: string | null;
}

/** 参考数据新鲜度，用于 npm run sync:status / cron 巡检。 */
export async function loadRefStatus(): Promise<RefDataStatus> {
    const [universe, adjust, shares, sector] = await Promise.all([
        prisma.$queryRaw<Array<{ cnt: bigint | number }>>(Prisma.sql`
            SELECT COUNT(DISTINCT StockCode) AS cnt FROM t_StockDayReport
        `),
        prisma.$queryRaw<Array<{
            cnt: bigint | number;
            stocks: bigint | number;
            lastSync: Date | null;
            maxEx: Date | null;
        }>>(Prisma.sql`
            SELECT COUNT(*) AS cnt, COUNT(DISTINCT StockCode) AS stocks,
                   MAX(UpdateAt) AS lastSync, MAX(ExDate) AS maxEx
            FROM t_StockAdjust
        `),
        prisma.$queryRaw<Array<{
            cnt: bigint | number;
            stocks: bigint | number;
            lastSync: Date | null;
            maxEff: Date | null;
        }>>(Prisma.sql`
            SELECT COUNT(*) AS cnt, COUNT(DISTINCT StockCode) AS stocks,
                   MAX(UpdateAt) AS lastSync, MAX(EffectiveDate) AS maxEff
            FROM t_StockShareCapital
        `),
        prisma.$queryRaw<Array<{
            cnt: bigint | number; stocks: bigint | number; asOf: Date | null;
        }>>(Prisma.sql`
            SELECT COUNT(*) AS cnt, COUNT(DISTINCT StockCode) AS stocks, MAX(AsOf) AS asOf
            FROM t_StockSector
        `),
    ]);
    const toNumberValue = (value: bigint | number | undefined): number => Number(value ?? 0);
    return {
        universeStocks: toNumberValue(universe[0]?.cnt),
        adjustRows: toNumberValue(adjust[0]?.cnt),
        adjustStocks: toNumberValue(adjust[0]?.stocks),
        adjustLastSync: adjust[0]?.lastSync ? adjust[0].lastSync.toISOString() : null,
        adjustMaxExDate: adjust[0]?.maxEx ? dayString(adjust[0].maxEx) : null,
        shareRows: toNumberValue(shares[0]?.cnt),
        shareStocks: toNumberValue(shares[0]?.stocks),
        shareLastSync: shares[0]?.lastSync ? shares[0].lastSync.toISOString() : null,
        shareMaxEffective: shares[0]?.maxEff ? dayString(shares[0].maxEff) : null,
        sectorRows: toNumberValue(sector[0]?.cnt),
        sectorStocks: toNumberValue(sector[0]?.stocks),
        sectorAsOf: sector[0]?.asOf ? dayString(sector[0].asOf) : null,
    };
}

export async function loadRefDataRaw(): Promise<LoadedRefDataRaw> {
    const [adjustRows, shareRows, sectorRows, stRows] = await Promise.all([
        prisma.$queryRaw<Array<{
            StockCode: string; ExDate: Date; Factor: unknown; CashDividend: unknown;
        }>>(Prisma.sql`
            SELECT StockCode, ExDate, Factor, CashDividend FROM t_StockAdjust
            ORDER BY StockCode ASC, ExDate ASC
        `),
        prisma.$queryRaw<Array<{
            StockCode: string; EffectiveDate: Date; TotalShares: unknown; FloatShares: unknown;
        }>>(Prisma.sql`
            SELECT StockCode, EffectiveDate, TotalShares, FloatShares FROM t_StockShareCapital
            ORDER BY StockCode ASC, EffectiveDate ASC
        `),
        prisma.$queryRaw<Array<{
            StockCode: string; SectorType: string; SectorCode: string; SectorLevel: unknown;
        }>>(Prisma.sql`
            SELECT StockCode, SectorType, SectorCode, SectorLevel FROM t_StockSector
            WHERE OutDate IS NULL
        `),
        prisma.$queryRaw<Array<{ StockCode: string }>>(Prisma.sql`
            SELECT StockCode FROM t_StockNameList WHERE StockName LIKE '%ST%'
        `),
    ]);

    const adjust = new Map<string, Array<{ date: string; factor: number; cashDividend: number }>>();
    for (const row of adjustRows) {
        const date = dayString(row.ExDate);
        if (!date) { continue; }
        let list = adjust.get(row.StockCode);
        if (!list) { list = []; adjust.set(row.StockCode, list); }
        list.push({
            date,
            factor: toNumber(row.Factor) ?? 1,
            cashDividend: toNumber(row.CashDividend) ?? 0,
        });
    }

    const shares = new Map<string, SharePoint[]>();
    for (const row of shareRows) {
        const date = dayString(row.EffectiveDate);
        if (!date) { continue; }
        let list = shares.get(row.StockCode);
        if (!list) { list = []; shares.set(row.StockCode, list); }
        list.push({
            date,
            totalShares: toNumber(row.TotalShares),
            floatShares: toNumber(row.FloatShares),
        });
    }

    const industry = new Map<string, IndustryEntry>();
    const indices = new Map<string, Set<string>>();
    for (const row of sectorRows) {
        if (row.SectorType === 'industry') {
            let entry = industry.get(row.StockCode);
            if (!entry) {
                entry = { l1: null, l2: null, l3: null };
                industry.set(row.StockCode, entry);
            }
            const level = toNumber(row.SectorLevel) ?? 2;
            if (level === 1) { entry.l1 = row.SectorCode; }
            else if (level === 2) { entry.l2 = row.SectorCode; }
            else { entry.l3 = row.SectorCode; }
        } else if (row.SectorType === 'index') {
            let set = indices.get(row.StockCode);
            if (!set) { set = new Set<string>(); indices.set(row.StockCode, set); }
            set.add(row.SectorCode);
        }
    }

    return {
        adjust,
        shares,
        industry,
        indices,
        stCodes: new Set(stRows.map(row => row.StockCode)),
    };
}

export interface StockSectorEntry {
    sectorType: string;
    sectorCode: string;
    sectorName: string;
    sectorLevel: number | null;
}

/**
 * 读取单只股票当前的行业/板块归属，供 AI 分析上下文使用。
 */
export async function getStockSectors(stockCode: string): Promise<StockSectorEntry[]> {
    const rows = await prisma.$queryRaw<Array<{
        SectorType: string; SectorCode: string; SectorName: string; SectorLevel: unknown;
    }>>(Prisma.sql`
        SELECT SectorType, SectorCode, SectorName, SectorLevel
        FROM t_StockSector
        WHERE StockCode = ${stockCode} AND OutDate IS NULL
        ORDER BY SectorType ASC, SectorLevel ASC, SectorCode ASC
    `);
    return rows.map(row => ({
        sectorType: row.SectorType,
        sectorCode: row.SectorCode,
        sectorName: row.SectorName,
        sectorLevel: toNumber(row.SectorLevel),
    }));
}
