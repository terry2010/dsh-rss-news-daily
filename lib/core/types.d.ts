/** 核心类型：rss-digest 兼容字段名（移植模块直接用）+ 本项目扩展字段。 */
export type DigestLanguage = 'zh' | 'en';
export type SummaryMode = 'batch' | 'single';
/** 源健康度（滚动统计，见 SOURCES.md §5） */
export interface SourceHealth {
    ok: number;
    fail: number;
    /** 连续失败计数（成功即清零），≥3 触发 24h 冷却 */
    failStreak: number;
    lastError?: string;
    /** 最近 10 次响应延迟滚动均值（ms） */
    avgMs?: number;
    /** 连续失败冷却截止 ISO；在冷却中跳过抓取 */
    cooldownUntil?: string;
}
/** 订阅源（内置 + 用户源统一结构） */
export interface FeedSource {
    id: string;
    url: string;
    title: string;
    enabled: boolean;
    addedAt: string;
    /** 分类（SOURCES.md §3 的 14 类） */
    category: string;
    /** 质量权重 1最高/2/3，scorer 用 */
    tier: 1 | 2 | 3;
    /** 主要语言 */
    lang: 'zh' | 'en';
    /** 抓取方式（'direct'=常规 RSS；其余经 rndSources.registerMethod 注册的伴随插件 handler） */
    method: string;
    /** 伴随插件来源标识（rndSources.addSources 注入的插件 id）；缺失=用户/内置源 */
    provider?: string;
    /** 内置目录源 */
    builtin: boolean;
    /** 用户权重微调（prefs.sourceWeight 合并结果，默认 1） */
    weight: number;
    /** 该源条目是否生成 AI 逐条摘要（默认 true；false=日报里用 feed 原摘要） */
    summarize: boolean;
    /** 该源走代理：'url'=指定代理，true=走全局 fetch.proxyUrl，缺省=直连 */
    proxy?: string | boolean;
    /** 源级最小冷却小时数（覆盖默认 24h），连续失败时按它锁 */
    cooldownHours?: number;
    /** 纯流源（快讯类）：条目只入库+展示——不 LLM 评分/逐条摘要/翻译/无效正文判定，
     *  不进日报与通配快报；快报类型显式 sourceIds 点名时仍可入选 */
    stream?: boolean;
    /** 逐项 AI 开关（缺省=开；false=该源条目跳过对应管线，只入库展示） */
    score?: boolean;
    translate?: boolean;
    brief?: boolean;
    digest?: boolean;
    health: SourceHealth;
}
export interface ItemState {
    read: boolean;
    hidden: boolean;
    /** +1 like / -1 dislike / 0 */
    liked: 1 | -1 | 0;
    /** AI 判定的无效正文（占位/引导短文本）：列表只显标题 */
    stubLead?: boolean;
    /** AI 已判过短正文（有效也落标——高峰推迟后重扫不重复送判） */
    stubJudged?: boolean;
    /** 中文译文（翻译模型输出） */
    translation?: string;
    /** 翻译失败原因（诊断用） */
    translationError?: string;
    /** 翻译失败重试次数（跨抓取周期重试，限次防长尾） */
    translationRetries?: number;
    /** 源原生重要标记（adapter 上报：CLS 加红电报/金十 important/THS color=2）——stream 不打分，hot 是流条目唯一的「重要」信号 */
    hot?: boolean;
}
/** 旧闻阈值：publishedAt 早于抓取时间 7 天（Google News 搜索源会用相关度回填旧文） */
export declare const STALE_MS: number;
export declare function isStaleItem(it: {
    publishedAt?: string;
    fetchedAt?: string;
}): boolean;
/** 归一化条目 */
export interface FeedItem {
    id: string;
    sourceId: string;
    title: string;
    link: string;
    summary: string;
    content: string;
    publishedAt: string;
    /** 首次入 store 时间（merge 时继承旧值，兼作 firstSeenAt） */
    fetchedAt: string;
    hash: string;
    /** 已进哪天的日报（YYYY-MM-DD） */
    digestedDay: string;
    /** 主题分类（继承 source.category 或后续推断） */
    topic: string;
    /** scorer 输出 */
    score: number;
    /** 推荐理由（"新鲜度+偏好命中"） */
    reasons: string[];
    /** AI 一句话摘要与失败原因（逐条降级字段） */
    aiSummary?: string;
    aiSummaryError?: string;
    /** digest v2：结构化条目块（背景/要点/结论），解析失败回退 aiSummary */
    aiBlocks?: {
        summary: string;
        background: string;
        impact: string;
    };
    /** digest v2：LLM 评分（1-10）与理由；启发式分仍在 score 字段 */
    llmScore?: number;
    llmReason?: string;
    /** digest v2：LLM 主题标签（评分调用顺带产出） */
    tags?: string[];
    /** digest v2：LLM 重写短标题（条目块调用产出） */
    aiTitle?: string;
    /** 当日快报中出现的时段数（≥2=持续热点） */
    hotCycles?: number;
    /** digest v2：合并掉的同题新闻数（本条为主条目时） */
    dupCount?: number;
    /** digest v2：本条被合并进的主条目 id（非主条目时） */
    dupOf?: string;
    state: ItemState;
}
export interface SourceFetchResult {
    sourceId: string;
    sourceUrl: string;
    fetched: number;
    added: number;
    duplicated: number;
    error?: string;
}
export interface FetchCycleResult {
    startedAt: string;
    finishedAt: string;
    sources: SourceFetchResult[];
    totalFetched: number;
    totalAdded: number;
    errors: number;
}
export interface DigestDocument {
    title: string;
    date: string;
    language: DigestLanguage;
    markdown: string;
    itemCount: number;
    itemIds: string[];
    summarySource: 'llm' | 'extractive';
    degraded: boolean;
    note: string;
    /** 本次日报的 LLM token 用量（无 LLM/未上报时为 undefined） */
    tokens?: {
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens?: number;
        estimated?: boolean;
    };
    /** 日报内翻译（translateClient）用量：独立于处理模型，记入翻译桶 */
    translateTokens?: {
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens?: number;
    };
}
export interface ParsedFeedItem {
    title: string;
    link: string;
    summary: string;
    content: string;
    publishedAt: string;
    id: string;
    /** 源原生重要标记（method 路径透传 RawItem.hot） */
    hot?: boolean;
}
export interface ParsedFeed {
    title: string;
    items: ParsedFeedItem[];
}
export interface FetchedDocument {
    url: string;
    status: number;
    body: string;
}
export interface FetchFailure {
    url: string;
    status: number;
    error: string;
    retryable?: boolean;
}
export interface LogSink {
    info(message: string): void;
    warn(message: string): void;
    error(message: string, error?: unknown): void;
}
export declare const noopLog: LogSink;
/** 未评分条目配额清退宽限（毫秒）：score-on-fetch 在 runFetchCycle 的 save→prune 之后才跑，
 *  若不设宽限，llmScore=NULL 的新条目按 COALESCE 低分永远垫底先清——评分永远轮不到，
 *  撞上限后整库冻结（2026-12-06 起 store.db 停更的生产死锁）。宽限内未评分条目不参与配额清退。 */
export declare const UNSCORED_PRUNE_GRACE_MS: number;
//# sourceMappingURL=types.d.ts.map