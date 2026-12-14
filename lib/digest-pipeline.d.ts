/**
 * 日报管线：候选 → 打分精选 → 逐条摘要（逐条降级）→ 整体总结（整段降级）
 * → 渲染落盘 → 标记已推 + meta.lastDigestDay。
 *
 * 铁律 2：任何一条/一段 LLM 失败只降级该处，日报永远产出。
 */
import type { DigestDocument, DigestLanguage, FeedItem, LogSink } from './core/types.js';
import type { StoreLike } from './core/store.js';
import type { LlmClient } from './summarizer.js';
import type { Prefs } from './core/scorer.js';
export interface DigestPipelineOptions {
    store: StoreLike;
    configSources: Array<{
        url: string;
        title?: string;
        category?: string;
        enabled?: boolean;
    }>;
    llmClient?: LlmClient;
    llmEnabled: boolean;
    summaryEnabled: boolean;
    summaryMaxItems: number;
    summaryConcurrency: number;
    summaryMaxLength: number;
    /** LLM 单次调用超时（流挂起兜底，防 digestRunning 闩锁） */
    llmTimeoutMs: number;
    /** 外部取消信号（「停止生成」）；与 llmTimeoutMs 合并为任一触发即停 */
    signal?: AbortSignal;
    /** 指定生成的目标日（yyyy-mm-dd），缺省按 now 所在日 */
    day?: string;
    /** 订阅分类（缺省/空=全部订阅）；不在表内的 topic 不进日报候选池 */
    subscribedTopics?: string[];
    /** 日报补评无分候选（存量/评分失败兜底），默认 true */
    rescoreMissing?: boolean;
    /** 翻译用 LLM client（translateLlm 路由）；存在时对英文条目生成中英对照译文 */
    translateClient?: LlmClient;
    /** 自动翻译只译标题（prefs.translateTitleOnly 透传）：译文存单行译题，摘要译文不进 LLM */
    translateTitleOnly?: boolean;
    /** 每完成一条回调（done, total, stage）——stage: cluster/score/summaries/translate/finishing，进度上报用；阶段入口先发 (0,N,stage) 让 ETA 立即可算 */
    onItemDone?: (done: number, total: number, stage?: string) => void;
    /** LLM maxTokens（config 透传，不再用 summarizer 内算值） */
    llmMaxTokens: number;
    digestItems: number;
    perTopicLimit: number;
    digestMaxLength: number;
    language: DigestLanguage;
    timezone: string;
    digestsDir: string;
    prefs?: Prefs;
    log?: LogSink;
    now?: Date;
    /** 候选池 = 该日报日终点前最近 N 小时抓取的条目；0=不限。缺省 72h——
        全库无界会让高 llmScore 旧条目按分数永久霸榜（旧闻混入日报的根因） */
    candidateHours?: number;
    /** 重推窗口（天）：digestedDay 距今 N 天内（含今天）的条目不再入候选池；缺省 3。
        digestedDay 只标"入选日"，不排除会让昨日入选条目次日原样回炉 */
    redigestDays?: number;
    /** 跨日降权的窗口天数（dedupe.windowDays；0=不罚） */
    penaltyWindowDays?: number;
    /** force 重跑：纳入当日已推条目重算（news_regen /api/digest-run force 语义） */
    force?: boolean;
    /** 候选池上限（SQL 直取，默认 50000）：窗口不再是数据边界——高摄入下全天未消化条目
        都该进评分视野；超上限按 fetchedAt 倒序取最新（旧条目饿死与旧窗口语义一致） */
    candidateMax?: number;
    /** P1 抓取后评分进度回调（done,total=已处理块覆盖/待评条数）——fetch-progress 的 score 段用 */
    onScoreProgress?: (done: number, total: number) => void;
    /** v2：LLM 评分候选池上限（启发式粗排后取前 N）；0=关闭用纯启发式 */
    llmScoreCandidates?: number;
    /** v2：LLM 评分入选阈值（1-10），评过分的低于此值不入选 */
    minLlmScore?: number;
    /** v2：同题新闻合并去重（标题 token 重叠聚类） */
    dedupeStories?: boolean;
    /** v2：分类→输出指令映射（覆盖内置默认） */
    categoryPrompts?: Record<string, string>;
}
/** 中文展示题：aiTitle（日报重写题）→ 译文首行（抓取期译题）→ 原标题（专题管线复用） */
export declare function zhTitleOf(item: FeedItem): string;
/** 外文判定：非汉字"词"（连续非汉字字母串，拉丁/谚文/假名/西里尔等）≥3 个且数量
 *  超过汉字数才算外文——分母是 外文词数+汉字数，即词级占比 >50%。
 *  按词而非字母计数：产品名「Ultrafast」是 1 个词而非 9 个字母，中文标题夹带
 *  型号/产品名（GPT-6.2 Astra、Windows 8GB）不会再被字母数放大成"外文"。 */
export declare function textLooksForeign(text: string): boolean;
/** 自动翻译单条重试上限：达上限后快报/日报不再自动重试（手动「译」/积压重扫同款口径）——
 *  此前失败条目每次快报运行都白撞一遍，同一批坏条目一天可被重试几十次。 */
export declare const MAX_TRANSLATE_RETRIES = 3;
/** P1 抓取后评分：本轮新条目本批去重 → 分块批量评分（无分跳过幂等）；返回评出条数。 */
export declare function scoreNewItems(items: FeedItem[], client: LlmClient, opts: Pick<DigestPipelineOptions, 'llmTimeoutMs' | 'llmScoreCandidates' | 'llmMaxTokens' | 'signal' | 'prefs' | 'onScoreProgress'> & {
    shouldPause?: () => boolean;
}, log: LogSink): Promise<number>;
/** P8 时段快报/自定义快报：高分条目按领域分组追加/覆盖 `## HH:mm <节名>` 节（缺省 {day}-hourly.md）。 */
export declare function appendHourlyBrief(opts: {
    items: FeedItem[];
    sourcesById: Map<string, {
        title: string;
        summarize?: boolean;
        stream?: boolean;
        translate?: boolean;
        brief?: boolean;
        digest?: boolean;
    }>;
    day: string;
    time: string;
    minScore: number;
    digestsDir: string;
    llmClient?: LlmClient;
    translateClient?: LlmClient;
    summaryConcurrency?: number;
    signal?: AbortSignal;
    onItemDone?: (done: number, total: number, stage?: string) => void;
    llmTimeoutMs?: number;
    llmMaxTokens?: number;
    /** 实段写入后回调（时段摘要, 入选数）；0 入选的空时段说明不触发 */
    onBrief?: (brief: string, count: number) => void;
    /** 高峰快报：跳过入选条目的翻译步（标题按原文进快报，低峰不补译——由 autoTranslate 积压自愈） */
    noTranslate?: boolean;
    /** 「自动翻译」总开关关闭时跳过翻译步——与 noTranslate 同为闸门但不打「高峰·未译」标 */
    skipTranslate?: boolean;
    /** 自动翻译只译标题（prefs.translateTitleOnly 透传）——摘要译文不进 LLM */
    translateTitleOnly?: boolean;
    /** 高峰快报：llmScore 未评出的条目用启发式 score×8 兜底入选（高峰不跑评分，等低峰补评） */
    heuristicScores?: boolean;
    /** 槽位任务用：同刻已有快报节（峰内生成的正式节）则不重写——连概括/翻译调用一并省掉 */
    keepExisting?: boolean;
    /** 自定义类型：输出文件（缺省 `{digestsDir}/{day}-hourly.md`） */
    file?: string;
    /** 自定义类型：文件头（缺省 `# 时段快报 · day`） */
    head?: string;
    /** 节名（缺省 '时段快报'；`## HH:mm <节名>`） */
    sectionName?: string;
    /** 使用新闻源 id 集；空/未设=全部源 */
    sourceIds?: string[];
    /** 筛选关键字（标题/摘要 OR 命中）；空/未设=不筛 */
    keywords?: string[];
    /** 入文条数上限；0/未设=不限 */
    maxItems?: number;
    /** 快报重点：注入概括 prompt 的侧重说明 */
    focus?: string;
    /** 整段替换概括指令（BriefType.prompt 透传）；空=内置「总起+分点」模板 */
    prompt?: string;
    /** 渲染行加逐条 HH:mm（按 timezone 格式化）——快讯类时序条目用 */
    itemTime?: boolean;
    /** itemTime 的时区（config.timezone 透传）；空=服务器本地 */
    timezone?: string;
    /** 条目来自供给器池：空 sourceIds=全池（跳过 stream 剔除——池成员由供给器定） */
    fromPool?: boolean;
    log?: LogSink;
}): Promise<number>;
/** v2 同题合并：标题归一化后 token 重叠 >0.55 视为同一事件；合并到排序靠前的主条目，dupCount 计数。
 *  倒排索引收敛候选（audit P3）：只跟共享 ≥1 token 的已收条目比 Jaccard（交集 0 必不可能过阈），
 *  结果与全量两两对比完全一致——大候选集（日报候选上限 5 万）从 O(n²) 降到近线性。 */
export declare function dedupeStories(items: FeedItem[]): FeedItem[];
/** 生成并落盘当日日报；返回 DigestDocument（含 degraded/note 元数据）。 */
export declare function runDailyDigest(opts: DigestPipelineOptions): Promise<DigestDocument>;
//# sourceMappingURL=digest-pipeline.d.ts.map