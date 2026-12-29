/**
 * dsh-rss-news-daily 插件入口。
 *
 * 契约（cordis bundle）：
 *  - name    'rss-news-daily'（cordis.patch.yml 里 id 必须一致）
 *  - inject  ['tools']（静态依赖；timer 走运行期双键探测，webServer/llm 为可选能力走 ctx.inject）
 *  - Config  Schemastery schema（src/config.ts）
 *  - apply   挂载点：store → fetcher → tools → scheduler
 *
 * 会话零注入：apply 只注册工具/定时器/路由，不写 systemPrompt、不发 followup。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { copyFile, cp, mkdir, readdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Config } from './config.js';
import { Store } from './core/store.js';
import { PrefsStore } from './core/prefs.js';
import { createFetcher } from './core/fetcher.js';
import { effectiveSources, runFetchCycle, addSource, previewSource, removeSource, restoreBuiltinSource, setSourceEnabled, setSourceSummarize, updateSource, importOpml, exportOpml, toFeedSource } from './service.js';
import { RndSourceHub } from './source-hub.js';
import { startScheduler } from './scheduler.js';
import { registerTools } from './tools.js';
import { runDailyDigest, scoreNewItems, appendHourlyBrief, textLooksForeign, zhTitleOf, MAX_TRANSLATE_RETRIES } from './digest-pipeline.js';
import { DshLlmClient, llmCallAvgMs, llmQueueSnapshot, resolveDshRoute, setDevLogDir, setDevLogEnabled, setLlmConcurrency, setLlmDiagFile, setLlmDurPersistence, setLlmDurState, setLoopGuardEnabled, isSystemicLlmError, LLM_SYSTEMIC_STREAK, LLM_FAIL_STREAK } from './dsh-llm.js';
import { ensureEffortConfig } from './effort-config.js';
import { inBlocklist, isShortLead, leadKey, truncateCodePoints } from './core/parser.js';
import { coerceTopicParams, listTopics, newTopicId, queryTopicCandidatesA, runTopicPipeline, topicKeyOf, upsertTopicMeta } from './topic-pipeline.js';
import { mountStatic } from './api.js';
import { injectConnApi } from './conn-api.js';
import { parseTune, parseTuneWithLlm, learnFromFeedback, unlearnFromFeedback } from './core/tune.js';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { digestFileName } from './digest.js';
import { applyPendingRestore, backupDirOf, runBackupZip } from './backup.js';
import { desktopNotify } from './notify.js';
import { normalizeUrl } from './service.js';
import { zonedDayKey, zonedDayBounds } from './core/time.js';
import { scoreAndSelect } from './core/scorer.js';
import { probeSqlite, SqliteStore } from './core/sqlite-store.js';
import { addTokenStats } from './core/token-stats.js';
import { createTaskQueue } from './task-queue.js';
import { isPeak, nextPeakTransition, peakRangeValid } from './core/peak.js';
import { briefDue, briefFileOf, briefWindowStart, nextBriefMs, resolveBriefTypes } from './brief-types.js';
import { compareSemver, listCompanions, startUpdateCheck } from './update-check.js';
export { Config };
export { RndSourceHub };
export { createFetcher } from './core/fetcher.js'; // 伴随插件自建抓取管线时复用主插件策略 fetcher（SSRF/超时/代理）
export const name = 'rss-news-daily';
/** 本插件对外提供的服务（cordis loaders 读取）——伴随插件经 inject 消费。 */
export const provide = 'rndSources';
/** 静态依赖：模型工具——缺了核心不成立。
 *  timer 服务键在 dsh 0.4.0-alpha.2 迁到 `std:timer`，旧版 dsh 仍是 `timer`；静态 inject 写死任一键都会在另一版本永久 pending，
 *  所以不在静态 inject 声明 timer，改为运行期同时探测两套键。
 *  webServer/llm 走 ctx.inject 可选声明（无 webServer 的 headless profile 也要能加载）。 */
export const inject = ['tools'];
function resolveDataDir(configured) {
    if (configured)
        return configured;
    const home = process.env.DSH_HOME;
    if (home)
        return join(home, 'data', 'rss-news-daily');
    return join(process.env.HOME || '.', '.dsh', 'rss-news-daily');
}
export function apply(ctx, config) {
    const log = ctx.logger('rss-news-daily');
    if (!config.enabled) {
        log.info('disabled by config; loaded inert');
        return;
    }
    // undici/Node 已知 bug：中止在飞 HTTP 请求（取消任务、超时）时 socket 竞态——writeH1 对已销毁 fd
    // 调 setTypeOfService 抛 EINVAL，异常发生在 socket 事件回调里，逃出所有 async catch 直达
    // uncaughtException 把宿主弹崩。窄签名守卫：只吞这个签名（socket 已死，吞了无副作用），
    // 其余错误 rethrow 保持默认崩溃语义。挂 globalThis 防插件重载重复注册。
    {
        const g = globalThis;
        if (!g.__rndUndiciGuard) {
            g.__rndUndiciGuard = { log: (m) => console.warn(m) };
            process.on('uncaughtException', (err) => {
                if (err?.message?.includes('setTypeOfService')) {
                    g.__rndUndiciGuard?.log(`suppressed undici abort-race crash: ${err.message}`);
                    return;
                }
                throw err;
            });
        }
        g.__rndUndiciGuard.log = (m) => log.warn(m);
    }
    const dataDir = resolveDataDir(config.dataDir);
    const pkgVersion = (() => { try {
        return JSON.parse(readFileSync(join(fileURLToPath(new URL('.', import.meta.url)), '..', 'package.json'), 'utf8')).version;
    }
    catch {
        return undefined;
    } })();
    setLlmDiagFile(join(dataDir, 'llm.log')); // LLM 每次调用落一行：死循环/空回复排查证据
    setLoopGuardEnabled(() => prefs.get().loopGuard !== false); // 用户显式关才停；装了 loop-recover 默认开
    const devlogDir = join(dataDir, 'devlog');
    setDevLogDir(devlogDir); // 完整 prompt/response 只在 prefs.devLog 开启时写
    // 启动时间线打点：定位冷启动占位屏的真实空档。默认关闭——只有 prefs.devLog 或 DSH_BOOT_DEBUG=1 时才写 devlog/boot.log，发布版客户机器不落盘
    const bootT0 = Date.now();
    const bootLogFile = join(devlogDir, 'boot.log');
    const bootPending = [];
    let bootOn; // undefined = prefs 未就绪，先缓存行
    const bootMark = (mark) => {
        const line = `${new Date().toISOString()} +${Date.now() - bootT0}ms ${mark}`;
        if (bootOn === undefined) {
            bootPending.push(line);
            return;
        }
        if (!bootOn)
            return;
        try {
            appendFileSync(bootLogFile, line + '\n');
        }
        catch { /* 目录未就绪忽略 */ }
    };
    const bootSetEnabled = (on) => {
        if (on === bootOn)
            return;
        bootOn = on;
        if (!on) {
            bootPending.length = 0;
            return;
        }
        try {
            mkdirSync(devlogDir, { recursive: true });
            writeFileSync(bootLogFile, bootPending.join('\n') + (bootPending.length ? '\n' : ''));
            bootPending.length = 0;
        }
        catch { /* ignore */ }
    };
    bootMark('apply enter');
    setDevLogEnabled(() => prefs.get().devLog === true);
    setLlmConcurrency(() => prefs.get().llmConcurrency ?? 1); // 全局 AI 并发：默认 1 全串行，改设置即生效
    const probe = probeSqlite();
    if (!probe.ok)
        throw new Error('node:sqlite unavailable in this host (requires Node >=22.5)');
    if (!probe.fts)
        log.warn('SQLite FTS5/trigram unavailable in this host; search falls back to LIKE');
    applyPendingRestore(dataDir, log); // 上次请求过恢复：开库前整体覆盖写回
    const uiActive = { apiAt: 0, gestureAt: 0 }; // 双戳：apiAt=页面开着的心跳（statusbar 2s 轮询）；gestureAt=真实手势——开页面挂机≠在用
    const store = new SqliteStore({
        path: join(dataDir, 'store.db'), maxItems: () => prefs.get().digestOpts?.storeMaxItems ?? config.fetch.maxStoredItems, log,
        windowItems: 5_000, // 内存工作集硬顶——与库配额解耦：storeMaxItems 调再大，窗口也只背最近 5 千条（全列物化 ~300MB→~50MB；窗口外查询走 queryItems 下推）
        retentionDays: () => prefs.get().digestOpts?.retentionDays ?? 90,
        pruneLowQuality: () => prefs.get().digestOpts?.pruneLowQuality ?? true,
        fts: probe.fts,
        // 每日 integrity_check 只在真·空闲时跑：任务队列全空，且（页面已关 >15s 无请求，或页面挂机 >15min 无手势）——闭包惰性读 taskQ/uiActive
        isIdle: () => taskQ.runningList().length === 0 && taskQ.waitingCount() === 0
            && (Date.now() - uiActive.apiAt > 15_000 || Date.now() - uiActive.gestureAt > 15 * 60_000),
    });
    const prefs = new PrefsStore(join(dataDir, 'prefs.json'), log);
    // ---- 高峰时段暂停：窗口内只抓取不调 AI；推迟的工作记 store.meta.peakDefer，出峰补跑 ----
    const peakCfg = () => prefs.get().peak;
    const peakNow = () => { const p = peakCfg(); return p?.enabled === true && isPeak(new Date(), { start: p.start ?? '', end: p.end ?? '' }, config.timezone || undefined); };
    /** 任务是否被高峰挂起：digest/topic 默认挂（peakBypass 豁免），fetch 默认放行（AI 段由管线自己跳），holdInPeak 显式挂 */
    const taskHeld = (t) => peakNow() && !t.peakBypass && (t.kind !== 'fetch' || t.holdInPeak === true);
    // 全局任务队列：抓取/日报/专题按「任务」排队，同时在跑的任务数 = llmConcurrency；
    // 满了进 FIFO 等位——不再让各管线的单次 LLM 调用在调用级信号量里互相交错
    const taskQ = createTaskQueue({
        limit: () => prefs.get().llmConcurrency ?? 1,
        canStart: (t) => !taskHeld(t), // 高峰挂起的任务留在等待队列，出峰 pump 放行
        log,
    });
    const fetcher = createFetcher({
        proxyUrl: () => prefs.get().proxyUrl || config.fetch.proxyUrl,
        timeoutMs: config.fetch.requestTimeoutMs,
        sizeLimitBytes: config.fetch.sizeLimitBytes,
        retries: config.fetch.retries,
    });
    const sources = effectiveSources(config.sources, store);
    const enabledCount = sources.filter((s) => s.enabled).length;
    // ---- rndSources 服务：伴随插件的公开注册面（registerMethod/addSources）。
    //   源落 store 用户源层，effectiveSources 每轮重算——apply 期注册的下个抓取周期即生效。
    //   provider 源在提供方卸载后 method 查不到 → 走 unknown method → 既有健康度冷却降级。 ----
    let sourceHub;
    try {
        sourceHub = new RndSourceHub(ctx, (provider, defs) => {
            const existing = new Set(store.sources.map((s) => normalizeUrl(s.url)));
            let n = 0, dirty = false;
            for (const d of defs) {
                if (!d?.url || !d?.title)
                    continue;
                const key = normalizeUrl(d.url);
                const have = store.sources.find((s) => normalizeUrl(s.url) === key);
                if (have) {
                    // 同 provider 重推：刷新 provider 拥有、用户 UI 不可编辑的字段（stream/method/tier/lang）；
                    // 用户可编辑的 title/category/enabled/summarize/proxy/cooldown 不动
                    if (have.provider === provider && (have.stream !== (d.stream === true)
                        || (d.method !== undefined && have.method !== d.method)
                        || (d.tier !== undefined && have.tier !== d.tier)
                        || (d.lang !== undefined && have.lang !== d.lang))) {
                        const next = {
                            ...have,
                            stream: d.stream === true,
                            method: d.method ?? have.method,
                            tier: d.tier ?? have.tier,
                            lang: d.lang ?? have.lang,
                        };
                        // store.save() 不写 sources 表（sqlite 只回写脏条目+meta）——addSource 的
                        // INSERT OR REPLACE 才是 sources 的持久化通道
                        store.addSource(next);
                        dirty = true;
                    }
                    continue;
                }
                store.addSource(toFeedSource({
                    url: d.url, title: d.title, category: d.category, tier: d.tier, lang: d.lang,
                    method: d.method ?? 'direct', enabled: d.enabled, builtin: false,
                    summarize: d.summarize, stream: d.stream, proxy: d.proxy, cooldownHours: d.cooldownHours,
                    score: d.score, translate: d.translate, brief: d.brief, digest: d.digest, provider,
                }));
                existing.add(key);
                n += 1;
            }
            if (n || dirty) {
                void store.save().catch((e) => log.warn(`background save failed: ${e.message}`));
                log.info(`rndSources: ${provider} registered ${n} source(s)${dirty ? ' (+updated)' : ''}`);
            }
        }, async (provider) => {
            // 伴随插件卸载主库数据（转独立存储）：删 provider 名下源行+连带条目+methodState 游标
            const doomed = store.sources.filter((s) => s.provider === provider);
            let n = 0;
            for (const s of doomed) {
                if (await store.removeSource(s.id))
                    n += 1;
                const ms = store.meta.methodState;
                if (ms)
                    delete ms[s.id];
            }
            if (n) {
                void store.save().catch((e) => log.warn(`background save failed: ${e.message}`));
                log.info(`rndSources: ${provider} removed ${n} source(s) + items`);
            }
            return n;
        });
    }
    catch (e) {
        // 非完整 cordis 宿主（stub ctx 测试/极简宿主）无 reflect 层——服务注册失败只影响伴随插件，不拖垮主插件
        log.warn(`rndSources service unavailable: ${e.message}`);
    }
    let fetchProg = { running: false, done: 0, total: 0, stage: '', current: '' };
    let digestProg = { running: false, done: 0, total: 0, stage: '' };
    // ---- 进度 ETA：优先本轮实测速率（自动吸收并发/排队），冷启动退 purpose EMA；非 LLM 阶段无兜底只认实测 ----
    const etaClock = new Map();
    const progressEta = (key, p, opts = {}) => {
        if (!p.running || !p.total) {
            etaClock.delete(key);
            return undefined;
        }
        let cur = etaClock.get(key);
        if (!cur || cur.stage !== p.stage)
            etaClock.set(key, (cur = { stage: p.stage, t0: Date.now(), done0: p.done }));
        const made = p.done - cur.done0; // 本阶段内已完成的单位数
        const left = Math.max(0, p.total - p.done);
        const tail = opts.tail?.() ?? 0;
        if (made >= 1)
            return Math.max(0, Math.round(left * ((Date.now() - cur.t0) / made) + tail));
        if (opts.purpose === null)
            return tail > 0 ? Math.round(tail) : undefined;
        const avg = opts.purpose ? llmCallAvgMs(opts.purpose) : llmCallAvgMs();
        return avg == null ? (tail > 0 ? Math.round(tail) : undefined) : Math.round(left * avg + tail);
    };
    const FETCH_STAGE_PURPOSE = { fetch: null, score: 'score', judge: 'judge', translate: 'translate' }; // fetch 是网络抓取：非 LLM 阶段不给模型均值兜底
    const fetchEta = () => progressEta('fetch', fetchProg, { purpose: FETCH_STAGE_PURPOSE[fetchProg.stage] ?? null });
    // 阶段→EMA 桶：cluster/score/summaries/translate 各有自己的耗时画像；finishing 用尾巴估算
    const DIGEST_STAGE_PURPOSE = { cluster: 'cluster', score: 'score', summaries: 'item-summary', translate: 'translate' };
    const digestEta = () => progressEta('digest', digestProg, digestProg.stage === 'finishing'
        ? { purpose: null, tail: () => llmCallAvgMs('digest-prose') ?? llmCallAvgMs() ?? 0 }
        : { purpose: DIGEST_STAGE_PURPOSE[digestProg.stage] ?? 'item-summary' });
    const topicTailEst = () => (llmCallAvgMs('topic-merge') ?? llmCallAvgMs() ?? 0) + (llmCallAvgMs('topic-title') ?? 0);
    const topicEta = () => progressEta('topic', topicProg, topicProg.stage === 'chunks'
        ? { purpose: 'topic-chunk', tail: topicTailEst }
        : { purpose: null, tail: topicTailEst });
    // ---- LLM 队列归属：三条管线各自的客户端 tag 集合——进度端据此显示「排队等待中」而非干等 ----
    const FETCH_QUEUE_TAGS = ['brief', 'brief-translate', 'score', 'stub-judge', 'translate', 'classify'];
    const DIGEST_QUEUE_TAGS = ['digest', 'digest-translate'];
    const TOPIC_QUEUE_TAGS = ['topic'];
    let topicProg = { running: false, done: 0, total: 0, stage: '', id: '' };
    let fetchAbort;
    let fetchCancelled = false; // 「停止」请求标记：进度接口透出，前端区分"已取消"与"已完成"
    let digestCancelled = false;
    log.info(`loaded: ${sources.length} sources (${enabledCount} enabled) digestItems=${config.digest.digestItems} `
        + `dailyTime=${config.dailyTime} tz=${config.timezone || 'host-local'} dataDir=${dataDir}`);
    const makeFetchOpts = (sources) => ({
        fetch: fetcher,
        store,
        onSourceStart: (src) => { fetchProg.current = src.url; },
        onSourceDone: () => { fetchProg.done += 1; },
        sources: sources ?? effectiveSources(config.sources, store), // 每轮重取：用户改源/健康度实时生效
        maxItemsPerSource: config.fetch.maxItemsPerSource,
        storeContentChars: config.fetch.storeContentChars,
        concurrency: config.fetch.concurrency,
        dedupeThreshold: config.dedupe.threshold,
        dedupeWindowDays: config.dedupe.windowDays,
        log,
    });
    // token 用量分账：把 client.usage 累计进 meta.tokenStats（按日+按功能，实现在 core/token-stats）
    const addTokens = (feature, usage) => addTokenStats(store.meta, feature, usage, zonedDayKey(new Date(), config.timezone || undefined));
    // P1+P8：评分+快报——fetch 完成后 fire-and-forget（调度/手动路径共用，不阻塞 fetch 返回）
    let scoringInFlight = false; // 闩锁：与 digest rescoreMissing 互斥，防同批双评
    // 「仍然执行」等显式意图被同 id dup 合并时的暂存：force 由下一个起抓的任务消费（先到先得）
    const pendingFetch = { force: false };
    const dbgScore = (phase, extra) => {
        try {
            writeFileSync(join(dataDir, 'score-debug.json'), JSON.stringify({
                at: new Date().toISOString(), phase, scoringInFlight, ...extra,
            }, null, 1));
        }
        catch { /* 调试写盘失败不影响主流程 */ }
    };
    // ---- 快报类型：prefs.briefTypes 未配置时虚拟内置「时段快报」（旧 hourlyBrief 开关/minScore 合成种子，频率=每整点） ----
    const briefTypesOf = () => resolveBriefTypes(prefs.get(), {
        enabled: prefs.get().digestOpts?.hourlyBrief ?? config.fetch.hourlyBrief,
        minScore: config.fetch.hourlyMinScore,
    }, sourceHub?.listBriefTypes() ?? []);
    /** 各类型上次运行时刻台账（typeId → ISO）：槽位覆盖判定与候选窗口起点；持久在 store.meta.briefRuns */
    const briefRuns = () => (store.meta.briefRuns ??= {});
    // 桌面通知的点击目标：desktop 走 dsh://open 深链唤起主窗口（pending-view.json
    // 让 client.js 自动切到快报视图）；web 走浏览器直达阅读器 ?kind=hourly；
    // headless（无 webServer）只有通知没有点击。
    // desktop 判别：桌面版宿主由 Electron main 以 ELECTRON_RUN_AS_NODE=1 + ipc
    // spawn 拉起（dsh-desktop-host）；`dsh web`/CLI 两者皆无 → 浏览器直达。
    let wsGetOrigin;
    const isDesktopHost = () => process.env.ELECTRON_RUN_AS_NODE === '1' || process.connected === true;
    const pendingViewFile = join(dataDir, 'pending-view.json');
    const notifyBrief = (hm, brief, name = '时段快报') => {
        if (!prefs.get().notifyDesktop)
            return;
        let click = {};
        if (isDesktopHost()) {
            // pending-view.json 由 helper 在「点击时」写——通知弹出只展示，
            // 真点下去才让 client.js 切快报视图，不打断用户当前操作。
            click = { url: 'dsh://open', flagFile: pendingViewFile };
        }
        else {
            try {
                const o = wsGetOrigin?.();
                if (o)
                    click = { url: `${o.replace(/\/+$/, '')}/dsh-rss-news-daily/?kind=hourly` };
            }
            catch { /* 未 listen 则无点击 */ }
        }
        desktopNotify(`📰 ${hm} ${name}`, brief.replace(/\s+/g, ' ').slice(0, 500), click);
    };
    // 伴随插件桌面通知（rndSources.notify）：同一 notifyDesktop 门控；点击打开 path 指向的页面
    // （如 '/dsh-news-kuaixun/'）。pending-view 接力标记只支持快报视图，这里直接给可点 URL。
    sourceHub?.setNotifier((title, body, path) => {
        if (!prefs.get().notifyDesktop)
            return;
        let click = {};
        if (isDesktopHost()) {
            // desktop：深链唤起主窗口 + 接力标记切到伴随视图 tab（path '/dsh-rss-news-flash-kuaixun/' → view id 'dsh-rss-news-flash-kuaixun'）
            const viewId = (path ?? '').replace(/^\/+|\/+$/g, '');
            click = { url: 'dsh://open', flagFile: pendingViewFile, flagKind: viewId ? `view:${viewId}` : 'hourly' };
        }
        else {
            try {
                const o = wsGetOrigin?.();
                if (o && path)
                    click = { url: `${o.replace(/\/+$/, '')}${path}` };
            }
            catch { /* 未 listen 则无点击 */ }
        }
        desktopNotify(title, body.replace(/\s+/g, ' ').slice(0, 500), click);
    });
    // en-GB + hour12:false 的 ICU 怪癖：子夜时段可能产 '24:04'（time.ts 的 readParts/minutesOfDay 均已 %24 防御）。
    // 这里用 formatToParts 重建并取模——'24:04' 落成 '00:04'，否则节标题/槽位标签/同刻覆盖全错位。
    const hmOf = (d) => {
        const parts = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: config.timezone || undefined }).formatToParts(d);
        const h = String(Number(parts.find((p) => p.type === 'hour')?.value ?? 0) % 24).padStart(2, '0');
        return `${h}:${parts.find((p) => p.type === 'minute')?.value ?? '00'}`;
    };
    /** stream 源（快讯类纯流）id 集——评分/翻译/stub 判定统一剔除；每次现算（源可热改） */
    const streamIds = () => new Set(effectiveSources(config.sources, store).filter((s) => s.stream).map((s) => s.id));
    const methodIds = () => new Set(effectiveSources(config.sources, store).filter((s) => s.method).map((s) => s.id));
    /** 源级 AI 开关（false=跳出对应管线；缺省=开）：评分/翻译/快报/日报各自独立剔除集 */
    const flagOff = (f) => new Set(effectiveSources(config.sources, store).filter((s) => s[f] === false).map((s) => s.id));
    // 按快报类型写一节：文件/节名/源/关键字/分数/条数/重点全部来自 BriefType；
    // opts.noTranslate：高峰快报用——只省翻译；概括/评分照样调 AI（峰内快报是正式质量，标「高峰·未译」）
    // opts.heuristicScores：llmScore 未评出的条目启发式兜底入选（高峰/评分关时的兜底）
    const appendBriefFor = async (t, items, signal, opts) => {
        const now = new Date();
        const day = zonedDayKey(now, config.timezone || undefined);
        const hm = hmOf(now);
        const digestsDir = join(dataDir, 'digests');
        // 供给器条目的来源不在主库源表——池 sourceNames + 类型 sourceNames 补显示名；标 stream=true（伴随流语义：跳过翻译/不入通配快报）
        const sourcesById = new Map(effectiveSources(config.sources, store).map((src) => [src.id, { title: src.title, summarize: src.summarize, stream: src.stream, translate: src.translate, brief: src.brief, digest: src.digest }]));
        const pool = t.poolId ? sourceHub?.briefPoolOf(t.poolId) : undefined;
        if (pool)
            for (const [id, name] of Object.entries(pool.sourceNames))
                if (!sourcesById.has(id))
                    sourcesById.set(id, { title: name, summarize: false, stream: true });
        if (t.sourceNames)
            for (const [id, name] of Object.entries(t.sourceNames))
                if (!sourcesById.has(id))
                    sourcesById.set(id, { title: name, summarize: false, stream: true });
        const briefClient = llmRuntime ? new DshLlmClient(llmRuntime, pickRoute(), log, 'brief') : undefined;
        // 快报翻译受「自动翻译」总开关管（原来只管抓取管线——关掉后快报仍逐条调翻译，token 照烧且不入账）。
        // 注意不能只不建 translateClient：appendHourlyBrief 会回退用概括模型翻——必须连翻译步一起关
        const autoTl = prefs.get().autoTranslate === true;
        const briefTlClient = llmRuntime && !opts?.noTranslate && autoTl
            ? new DshLlmClient(llmRuntime, pickTranslateRoute(), log, 'brief-translate') : undefined;
        await appendHourlyBrief({
            items,
            sourcesById,
            day, time: hm,
            minScore: t.minScore,
            digestsDir, log,
            file: briefFileOf(digestsDir, t, day),
            head: `# ${t.name} · ${day}\n\n`,
            sectionName: t.name,
            sourceIds: t.sourceIds, keywords: t.keywords, maxItems: t.maxItems, focus: t.focus,
            prompt: t.prompt, itemTime: t.itemTime, timezone: config.timezone || undefined, fromPool: !!t.poolId,
            // 概括 client 与 noTranslate 解耦：峰内快报也要 AI 概括（用户明示「需要调用ai只是不翻译」）
            llmClient: briefClient,
            translateClient: briefTlClient,
            noTranslate: opts?.noTranslate,
            skipTranslate: !autoTl,
            translateTitleOnly: prefs.get().translateTitleOnly === true,
            heuristicScores: opts?.heuristicScores,
            summaryConcurrency: prefs.get().digestOpts?.summaryConcurrency ?? config.summary.concurrency,
            signal,
            llmTimeoutMs: config.llm.timeoutMs,
            llmMaxTokens: config.llm.maxTokens,
            onBrief: (brief) => notifyBrief(hm, brief, t.name),
        });
        // 快报 LLM 用量分账：概括计入「评分/快报」桶、翻译计入「翻译」桶——此前两路 client 不记账，UI 成本低估
        addTokens('score', briefClient?.usage);
        addTokens('translate', briefTlClient?.usage);
    };
    // 评分本体：抓取管线与快报任务共用一份 LLM 配置（scoringInFlight 防重入——快报任务撞上抓取评分时幂等跳过，
    // 其入选分键回落启发式兜底）
    const scoreItems = async (fresh, signal, opts) => {
        const dopts = prefs.get().digestOpts;
        if (scoringInFlight || !(dopts?.scoreOnFetch ?? config.fetch.scoreOnFetch) || !config.llm.enabled || !llmRuntime)
            return 0;
        scoringInFlight = true;
        try {
            const scoreClient = new DshLlmClient(llmRuntime, pickRoute(), log, 'score');
            let lastWarn = '';
            const slog = Object.create(log);
            slog.warn = (m) => { lastWarn = m; log.warn(m); };
            const streams = streamIds();
            const noScore = flagOff('score');
            // 进度口径：total=实际待评数（未评/未隐藏/非流/未关评分）——不是窗口大小。
            // 低峰补跑的窗口可跨十几天（2.5w 条），但绝大多数已评过幂等跳过，
            // 拿窗口大小当 total 会造成「突然几万条要评分」的虚惊
            const pending = fresh.filter((i) => i.llmScore == null && !i.state.hidden && !streams.has(i.sourceId) && !noScore.has(i.sourceId));
            if (!signal?.aborted && pending.length)
                fetchProg = { ...fetchProg, running: true, done: 0, total: pending.length, stage: 'score', current: '' };
            const scored = await scoreNewItems(pending, scoreClient, {
                llmTimeoutMs: config.llm.timeoutMs,
                llmScoreCandidates: prefs.get().digestOpts?.llmScoreCandidates ?? config.digest.llmScoreCandidates,
                llmMaxTokens: config.llm.maxTokens,
                prefs: prefs.get(),
                signal,
                shouldPause: opts?.ignorePeak ? undefined : () => peakNow(), // 进峰即停：块间让位，已评块保留幂等续评；峰内快报显式要分时不让位
                onScoreProgress: (done, total) => { fetchProg.done = done; fetchProg.total = total; },
            }, slog);
            dbgScore('scored', { scored, lastWarn });
            addTokens('score', scoreClient.usage);
            if (scored)
                await store.save();
            return scored;
        }
        catch (e) {
            dbgScore('error', { error: e instanceof Error ? e.message : String(e) });
            log.warn(`score-on-fetch failed (items kept unscored): ${e instanceof Error ? e.message : e}`);
            return 0;
        }
        finally {
            scoringInFlight = false;
        }
    };
    // 无效正文过滤：短正文（缺省 ≤10汉字/≤6英文词，阈值 prefs.stubLimits 可调）先查 prefs.contentBlocklist
    // ——命中整条 hidden；未命中走一次翻译模型的 YES/NO 判定，无效则 stubLead（列表只显标题）并把正文追加进名单
    // opts.until=槽位快报用：只判 [cycleStart, until] 窗口内的批次（峰内排队槽位不替别的槽干活）
    const judgeStubs = async (cycleStart, signal, opts) => {
        const p = prefs.get();
        const zh = p.stubLimits?.zh ?? 10, en = p.stubLimits?.en ?? 6;
        const list = [...(p.contentBlocklist ?? [])];
        const streams = streamIds();
        const methods = methodIds(); // method 源的正文由插件定义（可能是分类/区域标签等非文章摘要），不做 stub 判定——否则短标签会被 LLM 判无效并进全局 blocklist，整站条目连坐隐藏
        const fresh = store.items.filter((i) => i.fetchedAt >= cycleStart && (!opts?.until || i.fetchedAt <= opts.until) && !i.state.hidden && !streams.has(i.sourceId) && !methods.has(i.sourceId));
        const pending = [];
        let dirty = false, added = false;
        for (const it of fresh) {
            const text = (it.summary || it.content || '').trim();
            if (!isShortLead(text, zh, en))
                continue;
            if (inBlocklist(text, list)) {
                it.state.hidden = true;
                dirty = true;
                continue;
            }
            if (!text) {
                it.state.stubLead = true;
                dirty = true;
                continue;
            } // 空正文：免判直接只显标题
            if (!it.state.stubLead && !it.state.stubJudged)
                pending.push(it); // stubJudged=已判有效——补跑重扫不重复送判
        }
        if (pending.length && llmRuntime) {
            // 按正文归一化分组：100 条同文只调一次 AI，结果套到全组（同题源的短正文完全一致）
            const groups = new Map();
            for (const it of pending) {
                const text = (it.summary || it.content || '').trim();
                const k = leadKey(text);
                if (k.length < 2) {
                    it.state.stubLead = true;
                    dirty = true;
                    continue;
                } // 归一化近空=无信息量，免判
                const g = groups.get(k) ?? { text: text.slice(0, 300), items: [] };
                g.items.push(it);
                groups.set(k, g);
            }
            if (!signal?.aborted && groups.size)
                fetchProg = { ...fetchProg, running: true, done: 0, total: groups.size, stage: 'judge', current: '' };
            const client = new DshLlmClient(llmRuntime, pickTranslateRoute(), log, 'stub-judge');
            let systemicStreak = 0; // 通道故障熔断：凭证/路由坏时逐组白撞（与翻译同款口径）
            for (const g of groups.values()) {
                if (signal?.aborted)
                    break;
                if (systemicStreak >= LLM_SYSTEMIC_STREAK) {
                    log.warn(`stub-judge aborted: ${systemicStreak} consecutive systemic failures`);
                    break;
                }
                if (peakNow()) {
                    markPeakDefer(cycleStart);
                    break;
                } // 进峰即停：未判组出峰重扫（stubJudged 幂等）
                try {
                    const out = await client.generateText({
                        system: '判断给定"新闻正文"是否为无效内容——占位/引导/无实际信息的短文本（如"点击查看原文""视频请见原文""内容已被删除"），有实质摘要信息的判有效。只输出 YES（无效）或 NO（有效），不要解释。',
                        prompt: `正文：${g.text}`,
                        maxTokens: 256, // YES/NO 输出虽短，推理模型 reasoning 也要占预算
                        reasoningEffort: 'off', // 机械判定禁用推理——无关断档则取最低档近似
                        signal,
                        timeoutMs: config.llm.timeoutMs,
                        purpose: 'judge',
                    });
                    systemicStreak = 0;
                    if (/\byes\b/i.test(out)) {
                        for (const it of g.items)
                            it.state.stubLead = true;
                        if (!inBlocklist(g.text, list)) {
                            list.push(g.text);
                            added = true;
                        }
                        dirty = true;
                    }
                    else if (/\bno\b/i.test(out)) {
                        for (const it of g.items)
                            it.state.stubJudged = true; // 判有效也落标：高峰补跑/下轮重扫不再送判
                        dirty = true;
                    }
                }
                catch (e) {
                    if (signal?.aborted)
                        break;
                    systemicStreak = isSystemicLlmError(e) ? systemicStreak + 1 : 0;
                    log.warn(`stub-judge failed: ${String(e?.message || e)}`);
                }
                fetchProg.done += 1;
            }
            addTokens('translate', client.usage); // 走翻译路由的调用计入翻译桶（与 tokenPrice 口径一致：按路由计费）
        }
        if (added)
            prefs.save({ contentBlocklist: list });
        if (dirty)
            await store.save();
    };
    // autoTranslate：本轮新入库外文条目逐条翻译（手动+定时两路径共用）
    // opts.until/backlog=槽位快报用：只译 [cycleStart, until] 槽内批次、不捎带历史积压（那是抓取周期/补跑的活）
    const translateFresh = async (cycleStart, signal, opts) => {
        if (!prefs.get().autoTranslate || !llmRuntime)
            return;
        const streams = streamIds();
        const noTr = flagOff('translate');
        const titleOnly = prefs.get().translateTitleOnly === true; // 「只译标题」开关——摘要译文不进 LLM
        // llmScore!=null 门槛：AI 评分都没轮到的条目（规则负分/dupOf/截断/score=false 源）不自动翻——
        // 翻译预算跟随 AI 注意力，未评条目留阅读器手动「译」；调用方先 scoreItems 再 translateFresh
        const fresh = store.items.filter((i) => i.fetchedAt >= cycleStart && (!opts?.until || i.fetchedAt <= opts.until) && !i.state.hidden && !i.state.translation && !i.aiSummary && i.llmScore != null && !streams.has(i.sourceId) && !noTr.has(i.sourceId) && isForeign(i));
        // 历史失败重试：translationError 且未超次数的旧条目每轮捎带一批；限量防长尾占满抓取周期
        // 外文未翻全部进重试（早退轮次不打 error 标记的条目也会搁浅——不能只挑有 error 的）
        const backlog = opts?.backlog === false ? [] : store.items
            .filter((i) => i.fetchedAt < cycleStart && !i.state.hidden && !i.state.translation && !i.aiSummary && i.llmScore != null
            && (i.state.translationRetries ?? 0) < MAX_TRANSLATE_RETRIES && !streams.has(i.sourceId) && !noTr.has(i.sourceId) && isForeign(i))
            .slice(0, 50);
        const queue = [...fresh, ...backlog];
        if (queue.length && !signal?.aborted)
            fetchProg = { running: true, done: 0, total: queue.length, stage: 'translate', current: '' };
        let translated = 0, systemicStreak = 0, failStreak = 0, lastFail = '';
        for (const it of queue) {
            if (signal?.aborted)
                break; // 抓取/翻译共用信号；取消后不再开始下一条
            // 熔断：系统性失败连击（凭证/路由/连接）或失败长尾——不再逐条徒劳调用（曾单天 9K 次无 credential 白撞）
            if (systemicStreak >= LLM_SYSTEMIC_STREAK || failStreak >= LLM_FAIL_STREAK) {
                log.warn(`autoTranslate aborted: ${systemicStreak >= LLM_SYSTEMIC_STREAK ? 'systemic' : 'consecutive'} failures ×${Math.max(systemicStreak, failStreak)} (last: ${lastFail.slice(0, 140)})`);
                break;
            }
            if (peakNow()) {
                markPeakDefer(cycleStart);
                break;
            } // 进峰即停：未译条目由积压/低峰补跑接走
            try {
                await translateItemCore(it, signal, titleOnly ? 'title' : 'full');
                systemicStreak = 0;
                failStreak = 0;
            }
            catch (e) {
                if (signal?.aborted)
                    break;
                lastFail = e instanceof Error ? e.message : String(e);
                it.state.translationError = lastFail;
                failStreak += 1;
                if (isSystemicLlmError(e))
                    systemicStreak += 1; // 通道故障不消耗条目重试次数
                else {
                    systemicStreak = 0;
                    it.state.translationRetries = (it.state.translationRetries ?? 0) + 1;
                }
            }
            fetchProg.done += 1;
            translated += 1;
            if (fetchProg.done % 10 === 0)
                void store.save().catch((e) => log.warn(`background save failed: ${e.message}`));
        }
        if (queue.length) {
            await store.save();
            log.info(`autoTranslate: ${translated}/${fresh.length} items translated`);
        }
    };
    // 定时备份：单文件 rss-backup-<stamp>.zip（store.db 快照 + digests/ + prefs.json）；超额删最旧
    const runBackup = async () => {
        const b = prefs.get().backup;
        if (!b?.dir)
            return '';
        const dest = await runBackupZip(dataDir, store, backupDirOf(b.dir), b.keep ?? 7, log);
        store.meta.lastBackupAt = new Date().toISOString();
        log.info(`backup done: ${dest}`);
        return dest;
    };
    const maybeBackup = async () => {
        const b = prefs.get().backup;
        if (!b?.enabled || !b.dir)
            return;
        const last = Date.parse(store.meta.lastBackupAt ?? '') || 0;
        const days = b.period === 'week' ? 7 : b.period === 'month' ? 30 : 1;
        if (Date.now() - last >= days * 86_400_000)
            await runBackup().catch((e) => log.warn(`backup failed: ${e}`));
    };
    // ---- 高峰推迟台账：since=首个被跳过的周期起点（补跑窗口并集）；digest=到点日报被推迟；briefSkipped 记数仅供展示 ----
    const markPeakDefer = (cycleStart, extra) => {
        const d = store.meta.peakDefer ??= {};
        if (!d.since || cycleStart < d.since)
            d.since = cycleStart;
        if (extra?.digest)
            d.digest = true;
        if (extra?.briefSkipped)
            d.briefSkipped = (d.briefSkipped ?? 0) + 1;
        void store.save().catch((e) => log.warn(`background save failed: ${e.message}`));
    };
    /**
     * 快报运行任务：一次运行 = 抓取该批类型的源并集 →（峰外）判定/翻译 → 评分 → 按各类型窗口写节。
     *  kind='fetch'：与抓取任务同类互斥——快报跑的时候抓取排队、反之亦然（fetchProg/取消语义共享）。
     *  窗口语义：某类型窗口 = [max(lastRun, 今日0点), now]——从未跑过=覆盖全天（首跑即"今日快报"）。
     *  错过的槽不补：定时到点只产当前一节，窗口把错过时段的条目一并收进本节（合并产出）。
     */
    const briefRunWork = async (types, manual) => {
        const controller = new AbortController();
        fetchAbort = controller;
        fetchCancelled = false;
        const cycleStart = new Date().toISOString();
        store.meta.lastFetchStartedAt = cycleStart; // 「本次新增」计数以本轮抓取为界（快报任务也是抓取任务）
        const empty = () => ({ startedAt: cycleStart, finishedAt: new Date().toISOString(), sources: [], totalFetched: 0, totalAdded: 0, errors: 0 });
        let result = empty();
        try {
            // 源池 = 各类型 sourceIds 并集；任一类型不限源→全部启用源
            const all = effectiveSources(config.sources, store);
            const pool = types.every((t) => t.sourceIds.length > 0)
                ? all.filter((s) => types.some((t) => t.sourceIds.includes(s.id)))
                : all;
            fetchProg = { running: true, done: 0, total: pool.filter((s) => s.enabled).length, stage: 'fetch', current: '' };
            result = await runFetchCycle({ ...makeFetchOpts(pool), force: manual, signal: controller.signal });
            if (controller.signal.aborted)
                return result;
            // 入库即算启发式分：快报入选键/启发式兜底全靠 i.score（同 runFetchWork，CPU 零 AI）
            const day = zonedDayKey(new Date(), config.timezone || undefined);
            const freshBatch = store.items.filter((i) => i.fetchedAt >= cycleStart);
            scoreAndSelect(freshBatch, new Map(effectiveSources(config.sources, store).map((s) => [s.id, s])), freshBatch.length, { prefs: prefs.get(), digestDay: day });
            const inPeak = peakNow();
            if (!inPeak) {
                await judgeStubs(cycleStart, controller.signal);
                await translateFresh(cycleStart, controller.signal);
            }
            // 评分窗口 = 各类型候选窗口并集内的条目（把别周期抓进来还没评的也补上；已评幂等跳过）
            const dayStart = zonedDayBounds(day, config.timezone || undefined).after;
            const runs = briefRuns();
            const winStart = types.map((t) => briefWindowStart(runs[t.id], dayStart)).sort()[0];
            const winItems = store.items.filter((i) => i.fetchedAt >= winStart && !i.state.hidden);
            if (!controller.signal.aborted)
                await scoreItems(winItems, controller.signal, { ignorePeak: inPeak });
            if (controller.signal.aborted)
                return result;
            const dopts = prefs.get().digestOpts;
            const doScore = (dopts?.scoreOnFetch ?? config.fetch.scoreOnFetch) && config.llm.enabled && llmRuntime;
            fetchProg = { ...fetchProg, running: true, stage: 'brief', current: '' };
            for (const t of types) {
                if (controller.signal.aborted)
                    break;
                // 挂池类型走供给器取数：池缺失→盖台账跳过（不写文件不刷 warn）；供给器抛错→不盖台账下槽重试
                const winStart = briefWindowStart(runs[t.id], dayStart);
                const sup = t.poolId ? sourceHub?.briefPoolOf(t.poolId)?.supplier : undefined;
                let items;
                if (t.poolId) {
                    if (!sup) {
                        log.warn(`brief pool "${t.poolId}" missing for "${t.id}"; skipped this slot`);
                        runs[t.id] = cycleStart;
                        continue;
                    }
                    try {
                        items = await sup(winStart);
                    }
                    catch (e) {
                        log.warn(`brief supplier for "${t.id}" failed: ${e.message}`);
                        continue;
                    }
                }
                else
                    items = store.items.filter((i) => i.fetchedAt >= winStart);
                fetchProg.current = t.name;
                await appendBriefFor(t, items, controller.signal, { noTranslate: inPeak, heuristicScores: inPeak || !doScore });
                runs[t.id] = cycleStart; // 台账：窗口已覆盖（空时段也记——空档说明已写进文件，下轮从本轮起点续）
            }
            await store.save();
            return result;
        }
        finally {
            if (fetchAbort === controller) {
                fetchProg = { running: false, done: 0, total: 0, stage: '', current: '' };
                fetchAbort = undefined;
            }
        }
    };
    /** 快报任务 id：同类型集去重——在跑/在排的同类任务撞车合并（dup 时窗口语义保证在排任务覆盖更新的窗口） */
    const briefTaskId = (types) => `brief:${types.map((t) => t.id).sort().join('+')}`;
    /**
     * 入队一次快报运行。manual=true→force 绕过冷却重试全池。
     * 定时调度：峰内默认挂起等出峰（holdInPeak=!peak.brief——「排低峰」即把该类型 AI 平移到低价时段）；
     * peak.brief=true 时峰内照跑（管线内判：评分照跑、翻译省略、节标「高峰·未译」）。
     * 手动「仍执行」peakBypass：峰内立即跑同款（用户显式要求）。
     */
    const enqueueBriefRun = (types, manual, opts) => {
        const id = briefTaskId(types);
        let settle;
        const done = new Promise((res, rej) => { settle = { resolve: res, reject: rej }; });
        done.catch(() => { }); // 无人接的 reject 不得进 unhandledRejection（定时路径不等 done）
        // 用户取消 = 本轮放弃——槽位台账记已覆盖，否则调度钟 1s 后重算 due 会立刻把任务再塞回来（反复取消反复启动）
        const markCovered = () => { const runs = briefRuns(); const now = new Date().toISOString(); for (const t of types)
            runs[t.id] = now; };
        const r = taskQ.enqueue({
            id, kind: 'fetch',
            label: types.length > 1 ? `快报·${types.length} 种` : `快报·${types[0]?.name ?? '快报'}`,
            queuedAt: Date.now(),
            holdInPeak: opts?.holdInPeak ?? (!manual && !peakCfg()?.brief ? true : undefined),
            peakBypass: opts?.peakBypass,
            start: () => briefRunWork(types, manual),
            cancel: () => { if (fetchAbort) {
                fetchAbort.abort();
                fetchCancelled = true;
            } ; markCovered(); },
            onCancelQueued: markCovered,
            settle,
        });
        if (r === 'dup') {
            // 「仍执行」意图不随 dup 蒸发：在排同型任务被高峰挂起时补标放行（同 digestNow 的 dup 处理）
            if (opts?.peakBypass) {
                for (const t of taskQ.waitingList())
                    if (t.id === id)
                        t.peakBypass = true;
                taskQ.pump();
            }
            const now = new Date().toISOString();
            settle.resolve({ startedAt: now, finishedAt: now, sources: [], totalFetched: 0, totalAdded: 0, errors: 0 });
        }
        return { status: r, done };
    };
    // ---- 快报调度器：每类型独立槽位（lastRun 落 meta.briefRuns）——取全部启用类型的最近到期时刻挂一只钟 ----
    // timer 服务键按 dsh 版本二选一（std:timer / timer），只能经 armRuntime 注入后的子上下文 c 访问；
    // 外层 ctx 的静态 inject 不再声明 timer，直接 ctx.timeout 会抛 "cannot get property std:timer without inject"。
    let timerSeam;
    let briefTimer;
    const armBriefs = () => {
        briefTimer?.();
        briefTimer = undefined;
        const now = new Date();
        let best = Infinity;
        for (const t of briefTypesOf()) {
            if (t.enabled === false)
                continue;
            const ms = nextBriefMs(t, briefRuns()[t.id], now, config.timezone || undefined);
            if (ms < best)
                best = ms;
        }
        if (!Number.isFinite(best) || !timerSeam)
            return; // 没有启用类型/全部停用/计时上下文未就绪——不挂钟（就绪后 armRuntime 会再调 armBriefs）
        briefTimer = timerSeam.timeout(() => onBriefDue(), Math.max(1_000, best));
    };
    const onBriefDue = () => {
        try {
            const now = new Date();
            const due = briefTypesOf().filter((t) => t.enabled !== false && briefDue(t, briefRuns()[t.id], now, config.timezone || undefined));
            if (due.length)
                void enqueueBriefRun(due, false).done.catch((e) => log.warn(`scheduled brief run failed: ${String(e)}`));
        }
        finally {
            armBriefs();
        }
    };
    /** prefs.briefTypes 变更后调用：重挂调度钟（增删改/启停立即生效） */
    const briefsChanged = () => armBriefs();
    /** 每日更新检查任务（apply 尾段装配）——挂在抓取入口，内部当日门控 */
    let updateCheckTask;
    // 抓取管线经全局任务队列：id 'fetch' 同类去重（定时器/手动/源重试撞车合并成一个任务）；
    // 返回的 Promise 在任务真正跑完才兑现——调度器的周期锁语义与改造前一致。
    const runFetchPool = (pool, force = false) => {
        let settle;
        const doneP = new Promise((res, rej) => { settle = { resolve: res, reject: rej }; });
        const r = taskQ.enqueue({
            id: 'fetch', kind: 'fetch',
            label: peakNow() ? '抓取（高峰：AI 推迟）' : '抓取+评分', queuedAt: Date.now(),
            start: () => runFetchWork(pool, force),
            cancel: () => { if (fetchAbort) {
                fetchAbort.abort();
                fetchCancelled = true;
            } },
            settle,
        });
        // dup（已有抓取在跑/在排）→ 立即兑现空结果：调用方语义=「本轮已有等效任务」，
        // 不能让 doneP 悬着——调度器 mkCycle 的 running 锁靠它释放。
        // 但显式意图不随 dup 蒸发：force 记进 pendingFetch，由下一个起抓的任务消费
        if (r === 'dup') {
            pendingFetch.force ||= force;
            const now = new Date().toISOString();
            return Promise.resolve({ startedAt: now, finishedAt: now, sources: [], totalFetched: 0, totalAdded: 0, errors: 0 });
        }
        return doneP;
    };
    const runFetchWork = (pool, force = false) => {
        void updateCheckTask?.(); // 每日更新检查：当日第一次抓取时触发（内部门控，重复调零成本）
        const cycleStart = new Date().toISOString();
        store.meta.lastFetchStartedAt = cycleStart; // 本轮起点:「本次」实时计数以此为界
        const mergedForce = force || pendingFetch.force;
        pendingFetch.force = false; // force 只对本任务抓取生效：先到先得
        const controller = new AbortController();
        fetchAbort = controller;
        fetchCancelled = false; // 新一轮清除上轮取消标记
        fetchProg = { running: true, done: 0, total: pool.filter((s) => s.enabled).length, stage: 'fetch', current: '' };
        return runFetchCycle({ ...makeFetchOpts(pool), force: mergedForce, signal: controller.signal })
            .then(async (result) => {
            // 入库即算启发式分：高峰快报入选键/LLM 候选粗排/低质清理/专题兜底全靠 i.score——CPU 本地计算零 AI。
            // 此前只在日报管线算分 → 抓取入库恒为 0 → 启发式快报永远 0 入选（生产级 bug）
            const freshBatch = store.items.filter((i) => i.fetchedAt >= cycleStart);
            scoreAndSelect(freshBatch, new Map(effectiveSources(config.sources, store).map((s) => [s.id, s])), freshBatch.length, { prefs: prefs.get(), digestDay: zonedDayKey(new Date(), config.timezone || undefined) });
            if (peakNow()) {
                // 高峰：抓取后 judge/translate/score 记入 defer 出峰补跑（快报不再挂在抓取尾——按自己的槽位调度）
                markPeakDefer(cycleStart);
            }
            else {
                await judgeStubs(cycleStart, controller.signal);
                await scoreItems(store.items.filter((i) => i.fetchedAt >= cycleStart), controller.signal);
                await translateFresh(cycleStart, controller.signal);
            }
            void maybeBackup();
            return result;
        })
            .finally(() => {
            if (fetchAbort === controller) {
                fetchProg = { running: false, done: 0, total: 0, stage: '', current: '' };
                fetchAbort = undefined;
            }
        });
    };
    // 低峰补跑：高峰 defer 的 AI 工作一次补齐——since 窗口内正文判定/翻译/评分（快报时段不补，日报另行触发）
    const peakBackfill = () => {
        const defer = store.meta.peakDefer;
        if (!defer)
            return;
        delete store.meta.peakDefer; // 先清标再跑：补跑失败不连环重试（正常周期还会捞新条目）
        void store.save().catch((e) => log.warn(`background save failed: ${e.message}`));
        const since = defer.since ?? new Date(Date.now() - 24 * 3600e3).toISOString();
        taskQ.enqueue({
            id: 'peak-backfill', kind: 'fetch', label: '低峰补跑·过滤/翻译/评分', queuedAt: Date.now(),
            holdInPeak: true, // 理论到不了这（出峰才入队），防万一在峰内被 enqueue 仍挂起
            start: async () => {
                const controller = new AbortController();
                fetchAbort = controller;
                fetchCancelled = false;
                fetchProg = { running: true, done: 0, total: 0, stage: 'backfill', current: '' };
                try {
                    await judgeStubs(since, controller.signal);
                    await scoreItems(store.items.filter((i) => i.fetchedAt >= since && !i.state.hidden), controller.signal);
                    await translateFresh(since, controller.signal);
                }
                finally {
                    if (fetchAbort === controller) {
                        fetchProg = { running: false, done: 0, total: 0, stage: '', current: '' };
                        fetchAbort = undefined;
                    }
                }
            },
            cancel: () => { if (fetchAbort) {
                fetchAbort.abort();
                fetchCancelled = true;
            } },
        });
        if (defer.digest) {
            log.info('peak ended: running deferred digest');
            void digestNow().catch((e) => log.warn(`deferred digest failed: ${String(e)}`));
        }
    };
    // 高峰边界定时器：进峰无需动作（各处惰性判定），出峰放行挂起任务+补跑
    let peakTimer;
    const armPeak = () => {
        peakTimer?.();
        peakTimer = undefined;
        const p = peakCfg();
        if (p?.enabled !== true || !timerSeam)
            return;
        const next = nextPeakTransition(new Date(), { start: p.start ?? '', end: p.end ?? '' }, config.timezone || undefined);
        if (next)
            peakTimer = timerSeam.timeout(() => onPeakEdge(), Math.max(1000, next.getTime() - Date.now()));
    };
    const onPeakEdge = () => {
        peakTimer = undefined;
        if (peakNow()) {
            armPeak();
            if (!peakTimer && timerSeam)
                peakTimer = timerSeam.timeout(() => onPeakEdge(), 30_000);
            return;
        } // 提早触发兜底：还在峰内 30s 后重试
        taskQ.pump(); // 放行所有高峰挂起的任务
        if (store.meta.peakDefer) {
            log.info(`peak ended: backfilling deferred AI work since ${store.meta.peakDefer.since ?? 'n/a'}`);
            backfillOrClear();
        }
        armPeak(); // 挂下一次边界（明天的进峰）
    };
    /** 欠账判决：高峰禁用时有遗留标记 → 清标不补跑——评分/翻译即时进行，欠账概念不成立，
     *  古代窗口（可跨数十天数万条）不该在每次重启/改设置时被清算；高峰仍启用才正常补跑 */
    const backfillOrClear = () => {
        if (!store.meta.peakDefer)
            return;
        if (peakCfg()?.enabled === true) {
            peakBackfill();
            return;
        }
        delete store.meta.peakDefer;
        void store.save().catch((e) => log.warn(`background save failed: ${e.message}`));
        log.info('peak disabled: cleared stale peakDefer marker without backfill (scoring is inline now)');
    };
    /** prefs.peak 变更后调用：重挂边界定时器；若此刻已在峰外，立刻放行+补跑（用户手动关高峰也要出效果） */
    const peakChanged = () => { armPeak(); if (!peakNow()) {
        taskQ.pump();
        backfillOrClear();
    } };
    const runFetch = () => runFetchPool(effectiveSources(config.sources, store));
    // 所有 LLM 调用必须带超时——本地模型半死（连接挂起不响应）会把 runFetchPool 永不 settle，
    // 调度 mkCycle 的 running 锁随之卡死，后续每轮定时抓取全部跳过（生产曾停摆 11 小时）。
    // 超时经 timeoutMs 字段由 client 在拿到并发槽位后按次生效——排队等锁不消耗超时预算。
    // 翻译核心：标签协议解析 → 统一存 '标题\n\n正文'；标签缺失回退原样
    // mode: 'title'=只译题（自动翻译省 token 档）；'body'=只译正文（手动补译：已有译题升级全译）；
    //       'full'=标题+正文（手动「译」/「重译」默认）
    const translateItemCore = async (item, signal, mode = 'full') => {
        const client = new DshLlmClient(llmRuntime, pickTranslateRoute(), log, 'translate');
        // title（prefs.translateTitleOnly）：只译题——入/出 token 各砍 ~70%/90%；译文存单行译题（zhTitleOf 取首行天然兼容）
        const text = await client.generateText(mode === 'title' ? {
            system: '你是翻译助手。把给定新闻标题翻译成简体中文。只输出译题一行，不要解释。',
            prompt: `标题：${item.title}`,
            maxTokens: Math.min(config.llm.maxTokens, 256), // 译题输出很短；小预算顺带防推理路由长尾
            reasoningEffort: 'off',
            signal,
            timeoutMs: config.llm.timeoutMs,
            purpose: 'translate',
        } : mode === 'body' ? {
            system: '你是翻译助手。把给定新闻摘要翻译成简体中文。只输出译文，不要解释。',
            prompt: `正文：${item.summary || item.title}`,
            maxTokens: config.llm.maxTokens,
            reasoningEffort: 'off',
            signal,
            timeoutMs: config.llm.timeoutMs,
            purpose: 'translate',
        } : {
            system: '你是翻译助手。把给定新闻标题和摘要翻译成简体中文，严格按此格式输出两行：\n标题：<译题>\n正文：<译文>\n只输出译文，不要解释。',
            prompt: `标题：${item.title}\n\n正文：${item.summary || item.title}`,
            maxTokens: config.llm.maxTokens, // 推理模型 reasoning 计入输出预算——1200 曾被思考吃光产出空回复
            reasoningEffort: 'off', // 翻译禁用推理——无关断档则取最低档近似
            signal,
            timeoutMs: config.llm.timeoutMs,
            purpose: 'translate',
        });
        addTokens('translate', client.usage); // 每条独立 client——usage 即本条用量
        if (mode === 'title') {
            // 取首个非空行，剥掉模型可能带回来的「标题：」前缀——单行存储即完成
            item.state.translation = (text.split('\n').find((l) => l.trim()) ?? text.trim()).replace(/^标题[:：]\s*/, '').trim();
        }
        else if (mode === 'body') {
            // 只译正文：保留已有首行译题，拼回 '译题\n\n正文'——译题不重复调用（省一次 in/out）
            const body = (text.split('\n').filter((l) => l.trim()).join('\n') || text.trim()).replace(/^正文[:：]\s*/, '').trim();
            const head = (item.state.translation || '').split('\n')[0]?.trim() || '';
            item.state.translation = head ? `${head}\n\n${body}` : body;
        }
        else {
            const m = text.match(/标题：\s*([^\n]+)\n+(?:[\s\S]*?)正文：\s*([\s\S]+)/);
            item.state.translation = m ? `${m[1].trim()}\n\n${m[2].trim()}` : text.trim();
        }
        delete item.state.translationError; // 成功后清掉历史失败标记（换模型重试成功后不再误报失败）
        delete item.state.translationRetries; // 成功即重置失败计数——此前满限的条目可重新进入自动翻译
    };
    // 只看标题判定：中文标题的条目不需要翻译——摘要里混英文（促销文案/型号名）
    // 不应把中文标题条目误判成外文送进翻译队列
    const isForeign = (i) => textLooksForeign(i.title);
    // LLM 自动分类：新加源时把频道标题+条目样本丢给翻译模型归到现有分类，不中返回空
    const CLASSIFY_CATS = ['AI', '科技', '国际', '开发', '科学', '财经', '产品', '社会·人文', '综合'];
    const classifyFeed = async (feed) => {
        if (!llmRuntime)
            return ''; // 惰性求值：函数体调用时才读 llmRuntime（声明在下方）
        const client = new DshLlmClient(llmRuntime, pickTranslateRoute(), log, 'classify');
        try {
            const text = await client.generateText({
                system: `把 RSS 源归类到这些分类之一：${CLASSIFY_CATS.join('、')}。只输出分类名，不要解释。`,
                prompt: `频道：${feed.title}\n\n条目：${feed.items.slice(0, 5).map((i) => i.title).join('；')}`,
                maxTokens: 256, // 分类输出虽短，推理模型 reasoning 也要占预算
                reasoningEffort: 'off', // 机械归类禁用推理——无关断档则取最低档近似
                timeoutMs: config.llm.timeoutMs,
                purpose: 'classify',
            });
            return CLASSIFY_CATS.find((c) => text.trim().includes(c)) || '';
        }
        catch {
            return '';
        }
        finally {
            addTokens('translate', client.usage);
        } // 翻译路由调用计入翻译桶
    };
    const enabledBriefTypes = () => briefTypesOf().filter((t) => t.enabled !== false);
    const runFetchForce = (force = false, onlyFailed = false, filter) => {
        // onlyFailed：只重试失败/冷却中的启用源（「重试全部失败源」按钮）；否则默认全量
        let pool = effectiveSources(config.sources, store);
        if (onlyFailed)
            pool = pool.filter((s) => s.enabled && (s.health.lastError || (s.health.cooldownUntil && new Date(s.health.cooldownUntil).getTime() > Date.now())));
        // 界面筛选联动：选了源只抓该源，选了分类只抓该分类下所有源
        if (filter?.source)
            pool = pool.filter((s) => s.id === filter.source || s.url === filter.source);
        else if (filter?.category)
            pool = pool.filter((s) => s.category === filter.category);
        return runFetchPool(pool, force); // 手动抓取与定时/源重试共用进度、取消、翻译和评分流程
    }; // svc/api：手动抓取可带 force 绕冷却；快报生成走 svc.runBriefNow（独立任务，不再是抓取尾产物）
    const runFetchFor = (sources) => {
        return runFetchPool(sources);
    };
    // 对外操作门面：tools（M2）与 HTTP API（M4）共用同一组语义
    const svc = {
        listSources: () => effectiveSources(config.sources, store),
        addSource: (o) => addSource(fetcher, store, o, o.category ? undefined : classifyFeed),
        previewSource: (o) => previewSource(fetcher, store, o, o.category ? undefined : classifyFeed),
        setEnabled: (id, en) => setSourceEnabled(store, id, en),
        setSummarize: (id, s) => {
            const cur = effectiveSources(config.sources, store).find((x) => x.id === normalizeUrl(id) || x.url === id);
            return setSourceSummarize(store, id, s, cur?.enabled ?? true);
        },
        removeSource: (id) => {
            const src = effectiveSources(config.sources, store).find((x) => x.url === id || x.id === id || x.id === normalizeUrl(id));
            return removeSource(store, src?.url || id, src?.builtin === true);
        },
        restoreSource: (url) => restoreBuiltinSource(store, url),
        updateSource: (id, patch) => updateSource(store, id, patch),
        importOpml: (text) => importOpml(store, text, config.sources),
        exportOpml: () => exportOpml(store, config.sources),
        runFetch: runFetchForce,
        fetchProgress: async () => ({ ...fetchProg, running: fetchProg.running || taskQ.isKindRunning('fetch'), cancelled: fetchCancelled, etaMs: fetchEta(), queue: llmQueueSnapshot(FETCH_QUEUE_TAGS), queued: taskQ.waitingList().some((t) => t.kind === 'fetch'), held: taskQ.waitingList().some((t) => t.kind === 'fetch' && taskHeld(t)) || undefined, taskWaiting: taskQ.waitingCount() }), // isKindRunning 补位：任务进 running-map 到 start() 之间有一拍盲区（setImmediate 排水），此间 progress 仍应报忙；queued/held 按 kind 算覆盖快报/补跑任务
        translateItem: async (id) => {
            // getItem 回退（audit P3）：SQLite 窗口外的库内条目照常可译，与 apiFeedback 同口径
            const item = store.getItem?.(id) ?? store.items.find((i) => i.id === id);
            if (!item)
                return { ok: false, error: 'item not found' };
            if (!llmRuntime)
                return { ok: false, error: 'LLM 不可用' };
            // 手动「译」：已有单行译题（titleOnly 产物）→ 只补译正文；无译文或全文已译 → 全文（重）译
            const tr = (item.state.translation || '').trim();
            await translateItemCore(item, undefined, tr && !tr.includes('\n') ? 'body' : 'full');
            await store.save();
            return { ok: true, translation: item.state.translation };
        },
        digestProgress: async () => ({ ...digestProg, running: digestProg.running || taskQ.isRunning('digest'), cancelled: digestCancelled, etaMs: digestEta(), queue: llmQueueSnapshot(DIGEST_QUEUE_TAGS), queued: taskQ.isQueued('digest'), held: taskQ.waitingList().some((t) => t.id === 'digest' && taskHeld(t)) || undefined, taskWaiting: taskQ.waitingCount() }),
        rescanStubContent: async () => {
            const p = prefs.get();
            const list = p.contentBlocklist ?? [];
            if (!list.length)
                return 0;
            const zh = p.stubLimits?.zh ?? 10, en = p.stubLimits?.en ?? 6;
            let n = 0;
            for (const it of store.items) {
                if (it.state.hidden)
                    continue;
                const text = (it.summary || it.content || '').trim();
                if (text && isShortLead(text, zh, en) && inBlocklist(text, list)) {
                    it.state.hidden = true;
                    n++;
                }
            }
            if (n) {
                await store.save();
                log.info(`stub rescan: ${n} items hidden by contentBlocklist`);
            }
            return n;
        },
        testFetch: async (url, proxy) => {
            const d = await fetcher(url, undefined, { proxy });
            return 'error' in d ? { error: d.error } : { status: d.status, body: d.body.slice(0, 600) };
        },
        cancelFetch: async () => {
            let hit = false;
            for (const t of taskQ.waitingList())
                if (t.kind === 'fetch') {
                    taskQ.cancel(t.id);
                    hit = true;
                }
            for (const t of taskQ.runningList())
                if (t.kind === 'fetch') {
                    taskQ.cancel(t.id);
                    hit = true;
                }
            if (fetchAbort) {
                fetchAbort.abort();
                fetchCancelled = true;
            } // running 任务的 abort 钩子无论如何补一刀（cancel 返回非 running 时原逻辑同款兜底）
            return hit || fetchCancelled;
        },
        // ---- 快报类型（今日快报列表）：列表=resolveBriefTypes（未配置=内置时段快报种子）；sel 触发一次手动运行 ----
        listBriefTypes: () => briefTypesOf(),
        // 已注册条目池（伴随插件提供）：GET /brief-types 顺带返回供 UI 池下拉
        listBriefPools: () => sourceHub?.listBriefPools() ?? [],
        runBriefNow: (sel, opts) => {
            const enabled = enabledBriefTypes();
            const picked = !sel || sel === 'all' ? enabled : enabled.filter((t) => t.id === sel);
            if (!picked.length)
                return { ok: false, error: sel && sel !== 'all' ? '快报类型不存在或已停用' : '没有可生成的快报类型' };
            const r = enqueueBriefRun(picked, true, opts);
            return { ok: true, started: r.status === 'started', queued: r.status === 'queued', merged: r.status === 'dup' };
        },
        briefsChanged, // prefs.briefTypes 变更后由 api 调用：重挂调度钟
        tune: async (text) => {
            // LLM 优先：正则只懂固定句式，"不要有教程进入快报"类自然语言会被正则误解出垃圾目标
            let r;
            if (llmRuntime) {
                try {
                    const tuneClient = new DshLlmClient(llmRuntime, pickRoute(), log, 'tune');
                    const llmFn = async (system, user) => tuneClient.generateText({ system, prompt: user, purpose: 'tune', maxTokens: 512, timeoutMs: config.llm.timeoutMs });
                    const lr = await parseTuneWithLlm(text, prefs.get(), llmFn);
                    if (lr.ok)
                        r = lr;
                    else
                        log.info(`tune llm fallback to regex: ${lr.error}`);
                }
                catch (e) {
                    log.warn(`tune llm failed, fallback to regex: ${e.message}`);
                }
            }
            if (!r)
                r = parseTune(text, prefs.get());
            if (!r.ok)
                return { ok: false, actions: [], error: r.error };
            if (r.patch)
                prefs.applyTune(text, r.actions.map((a) => `${a.kind}:${a.target}`), r.patch);
            return { ok: true, actions: r.actions.map((a) => `${a.kind}:${a.target}${a.factor ? `×${a.factor}` : ''}`) };
        },
        getDigest: async (day) => {
            const d = day || zonedDayKey(new Date(), config.timezone || undefined);
            if (!/^\d{4}-\d{2}-\d{2}$/.test(d))
                return { ok: false, day: d, error: `day 必须是 YYYY-MM-DD: ${d}` }; // 进文件路径前白名单（audit P3）
            try {
                const markdown = await readFile(join(dataDir, 'digests', digestFileName(d, 'zh')), 'utf8');
                return { ok: true, day: d, markdown };
            }
            catch {
                return { ok: false, day: d, error: `no digest for ${d}` };
            }
        },
        regenDigest: async (force) => {
            if (peakNow()) { // 高峰中：排低峰队列立即返回——doneP 要等任务跑完，tools 调用会挂住数小时
                // doneP 必须接 catch：任务失败时 settle.reject 无人接住 = unhandledRejection 崩宿主
                void digestNow(force).catch((e) => log.warn(`peak-queued digest failed: ${String(e)}`));
                return { ok: true, queued: true, error: undefined };
            }
            const doc = await digestNow(force);
            return { ok: true, items: doc.itemCount, degraded: doc.degraded };
        },
        searchItems: (q, limit = 20) => {
            // tools 参数来自 agent（新闻内容可间接影响）——limit/q 双钳：无上限 limit 会把全库 lite 条目灌进上下文
            const needle = String(q ?? '').slice(0, 200);
            const cap = Math.min(200, Math.max(1, Math.floor(limit) || 20));
            const qi = store.queryItems;
            if (qi) { // FTS/LIKE 下推 DB——内存窗口只有最近 5000 条，旧条目靠库内 trigram 索引照样搜到
                return qi.call(store, { q: needle, sort: 'fetched', limit: cap, lite: true }).items
                    .map((i) => ({ id: i.id, title: i.title, link: i.link, topic: i.topic, fetchedAt: i.fetchedAt, digestedDay: i.digestedDay }));
            }
            const low = needle.toLowerCase();
            return store.items
                .filter((i) => !i.state.hidden && `${i.title} ${i.summary}`.toLowerCase().includes(low))
                .sort((a, b) => b.fetchedAt.localeCompare(a.fetchedAt))
                .slice(0, cap)
                .map((i) => ({ id: i.id, title: i.title, link: i.link, topic: i.topic, fetchedAt: i.fetchedAt, digestedDay: i.digestedDay }));
        },
        feedback: async (id, action) => {
            // getItem 回退（audit P3）：窗口外条目经 tools 路径照常可操作，与 apiFeedback 同口径
            const item = store.getItem?.(id) ?? store.items.find((i) => i.id === id);
            if (!item)
                return { ok: false, error: 'item not found' };
            const wasLiked = item.state.liked; // unlike 前快照：决定撤销赞的学习还是踩的学习
            switch (action) {
                case 'read':
                    item.state.read = true;
                    break;
                case 'unread':
                    item.state.read = false;
                    break;
                case 'like':
                    item.state.liked = 1;
                    break;
                case 'dislike':
                    item.state.liked = -1;
                    break;
                case 'unlike':
                    item.state.liked = 0;
                    break;
                case 'hide':
                    item.state.hidden = true;
                    break;
                case 'unhide':
                    item.state.hidden = false;
                    break;
                default: return { ok: false, error: `unknown action: ${action}` };
            }
            await store.save();
            if (action === 'like' || action === 'dislike') {
                const { patch, learned } = learnFromFeedback(prefs.get(), item, action);
                prefs.save(patch);
                return { ok: true, learned };
            }
            // 取消赞/踩：连同反馈学习一起撤销（与 apiFeedback 同口径）
            if (action === 'unlike' && (wasLiked === 1 || wasLiked === -1)) {
                const { patch, learned } = unlearnFromFeedback(prefs.get(), item, wasLiked === 1 ? 'like' : 'dislike');
                prefs.save(patch);
                return { ok: true, learned };
            }
            return { ok: true };
        },
        retrySource: async (urlOrId) => {
            const list = effectiveSources(config.sources, store);
            const nid = normalizeUrl(urlOrId);
            const src = list.find((s) => s.id === nid || s.url === urlOrId || s.id === urlOrId);
            if (!src)
                return false;
            const h = store.getHealth(src.id) ?? { ok: 0, fail: 0, avgMs: 0 };
            store.setHealth(src.id, { ok: h.ok, fail: h.fail, avgMs: h.avgMs, cooldownUntil: '', failStreak: 0, lastError: '' });
            // src.health 是 effectiveSources 拍的快照副本，setHealth 不回流——
            // 不同步的话 runFetchFor 的 inCooldown 过滤还会把这个源跳过（点了重试却抓不到）
            src.health = { ok: h.ok, fail: h.fail, avgMs: h.avgMs, cooldownUntil: '', failStreak: 0, lastError: '' };
            await store.save();
            // 清完锁立刻单抓这个源：后台跑（翻译+评分可能几分钟），PATCH 立即返回，
            // 前端走 /fetch-progress 轮询；健康度由 runFetchCycle 落库
            void runFetchFor([src]).catch((e) => log.warn(`retry fetch failed for ${src.id}: ${String(e)}`));
            return true;
        },
        stopDigest: async () => { const r = taskQ.cancel('digest'); if (r !== 'running' && digestAbort) {
            digestAbort.abort();
            digestCancelled = true;
        } return true; },
        // ---- AI 专题 ----
        previewTopic: async (params, page = 1, filterSourceId) => {
            const r = await queryTopicCandidatesA(store, params, config.timezone || undefined); // 异步版：关键词间让渡，预览慢查不连堵事件循环
            const byId = new Map(effectiveSources(config.sources, store).map((s) => [s.id, { title: s.title }]));
            const counts = new Map();
            for (const it of r.items)
                counts.set(it.sourceId, (counts.get(it.sourceId) || 0) + 1);
            const sources = [...counts.entries()].map(([id, count]) => ({ id, title: byId.get(id)?.title || id, count }))
                .sort((a, b) => b.count - a.count || a.title.localeCompare(b.title));
            const filtered = filterSourceId ? r.items.filter((it) => it.sourceId === filterSourceId) : r.items;
            const pg = Math.max(1, Math.min(Math.ceil(page) || 1, Math.max(1, Math.ceil(filtered.length / 15))));
            return {
                hitCount: r.hitCount, dedupCount: r.dedupCount, capCount: r.items.length, filterCount: filtered.length,
                page: pg, pageCount: Math.max(1, Math.ceil(filtered.length / 15)), sources,
                items: filtered.slice((pg - 1) * 15, pg * 15).map((it) => ({
                    id: it.id, title: zhTitleOf(it), link: it.link,
                    source: byId.get(it.sourceId)?.title || it.sourceId,
                    date: (it.publishedAt || it.fetchedAt || '').slice(0, 10),
                    score: Math.round(topicKeyOf(it) * 10) / 10,
                    dupCount: it.dupCount || 0,
                })),
            };
        },
        runTopic: async (params, opts) => {
            if (taskQ.waitingCount() >= TASK_WAIT_MAX)
                return { ok: false, error: `排队已满（${TASK_WAIT_MAX}）` };
            const now = new Date().toISOString();
            const meta = {
                id: newTopicId(), title: truncateCodePoints(params.keywords.join('·'), 40) || '专题',
                keywords: params.keywords, from: params.from, to: params.to,
                sourceIds: params.sourceIds, focus: params.focus,
                minScore: params.minScore, maxItems: params.maxItems,
                createdAt: now, updatedAt: now,
                hitCount: 0, dedupCount: 0, itemCount: 0, usedCount: 0,
                durationMs: 0, degraded: false, excerpt: '', status: 'queued',
            };
            await upsertTopicMeta(join(dataDir, 'digests'), meta);
            const r = enqueueTopicTask(meta, opts);
            return { ok: true, id: meta.id, queued: r !== 'started', peakHeld: r !== 'started' && taskHeld({ kind: 'topic', peakBypass: opts?.peakBypass }) };
        },
        regenTopic: async (id, params, opts) => {
            const old = (await listTopics(join(dataDir, 'digests'), { queuedIds: taskQ.waitingIds('topic').map((t) => t.slice(6)) })).find((m) => m.id === id);
            if (!old)
                return { ok: false, error: 'not found' };
            if (old.status === 'generating' || old.status === 'queued')
                return { ok: false, error: '生成中/排队中不可重生成' };
            if (taskQ.waitingCount() >= TASK_WAIT_MAX)
                return { ok: false, error: `排队已满（${TASK_WAIT_MAX}）` };
            const meta = {
                ...old, status: 'queued', error: undefined,
                ...(params ? {
                    keywords: params.keywords, from: params.from, to: params.to,
                    sourceIds: params.sourceIds, focus: params.focus,
                    minScore: params.minScore, maxItems: params.maxItems,
                    title: truncateCodePoints(params.keywords.join('·'), 40) || '专题',
                } : {}),
                hitCount: 0, dedupCount: 0, itemCount: 0, usedCount: 0,
                durationMs: 0, degraded: false, updatedAt: new Date().toISOString(),
            };
            await upsertTopicMeta(join(dataDir, 'digests'), meta);
            const r = enqueueTopicTask(meta, opts);
            return { ok: true, id: meta.id, queued: r !== 'started', peakHeld: r !== 'started' && taskHeld({ kind: 'topic', peakBypass: opts?.peakBypass }) };
        },
        topicProgress: async () => ({ ...topicProg, running: topicProg.running || taskQ.runningList().some((t) => t.kind === 'topic'), etaMs: topicEta(), queue: llmQueueSnapshot(TOPIC_QUEUE_TAGS), queuedIds: taskQ.waitingIds('topic').map((t) => t.slice(6)), heldIds: taskQ.waitingList().filter((t) => t.kind === 'topic' && taskHeld(t)).map((t) => t.id.slice(6)), taskWaiting: taskQ.waitingCount() }),
        stopTopic: async (id) => {
            const tid = id ? `topic:${id}` : (topicProg.id ? `topic:${topicProg.id}` : '');
            if (tid) {
                const r = taskQ.cancel(tid); // waiting→onCancelQueued 落 error；running→abort
                if (r !== 'none')
                    return { ok: true, cancelled: r };
            }
            if (topicProg.running) { // 无控制器却在"跑"＝发射台同步抛错残留：就地修复，否则该行永远挂 generating
                await listTopics(join(dataDir, 'digests')).catch(() => []); // 懒修复把非活跃 generating 落 error（含本条）
                topicProg = { running: false, done: 0, total: 0, stage: '', id: '' };
            }
            return true;
        },
        dequeueTopic: (id) => taskQ.removeQueued(`topic:${id}`), // 删除排队项前的摘队——只动内存队列，meta 由 deleteTopic 处理
        /** 全局任务队列快照：悬停提示渲染全部在跑/排队任务（前端按 id 发 /api/task-cancel） */
        taskList: async () => {
            const progOf = (kind) => kind === 'fetch'
                ? { stage: fetchProg.stage, done: fetchProg.done, total: fetchProg.total, etaMs: fetchEta() }
                : kind === 'digest'
                    ? { stage: digestProg.stage, done: digestProg.done, total: digestProg.total, etaMs: digestEta() }
                    : { stage: topicProg.stage, done: topicProg.done, total: topicProg.total, etaMs: topicEta() };
            return {
                limit: taskQ.limit(),
                peak: peakNow() || undefined, // 高峰中标记：前端给挂起任务显示「等低峰」而非普通排队
                running: taskQ.runningList().map((t) => ({ id: t.id, kind: t.kind, label: t.label, ...progOf(t.kind) })),
                waiting: taskQ.waitingList().map((t, i) => ({ id: t.id, kind: t.kind, label: t.label, position: i + 1, held: taskHeld(t) || undefined })),
            };
        },
        cancelTask: async (id) => {
            const r = taskQ.cancel(id);
            if (r === 'none' && id.startsWith('topic:') && topicProg.running) { // 残留兜底同 stopTopic
                await listTopics(join(dataDir, 'digests')).catch(() => []);
                topicProg = { running: false, done: 0, total: 0, stage: '', id: '' };
            }
            return { ok: r !== 'none', cancelled: r === 'none' ? undefined : r };
        },
        peakChanged, // prefs.peak 保存后由 api 调用：重挂边界定时器+峰外立刻放行补跑
        status: (() => {
            // 两项范围 COUNT 在高摄入下本身就是大区间扫描（40万/日≈200ms）——60s 缓存摊掉 2s 轮询的常驻税
            let cntCache = { at: 0, today: 0, last: 0 };
            const refreshCounts = () => {
                const now = Date.now();
                if (now - cntCache.at < 60_000)
                    return;
                const qi = store.queryItems;
                if (!qi)
                    return;
                const b = zonedDayBounds(zonedDayKey(new Date(), config.timezone || undefined), config.timezone || undefined);
                const today = qi.call(store, { day: 'x', fetchedAfter: b.after, fetchedBefore: b.before, pageSize: 1 }).total;
                const since = store.meta.lastFetchStartedAt;
                const last = since ? qi.call(store, { fetchedAfter: since, fetchedBefore: '9999-12-31', pageSize: 1 }).total : (store.meta.lastFetchAdded ?? 0);
                cntCache = { at: now, today, last };
            };
            return () => {
                refreshCounts();
                const list = effectiveSources(config.sources, store);
                const failures = list.filter((s) => s.health.lastError).map((s) => ({ name: s.title, error: s.health.lastError }));
                return {
                    sources: list.length,
                    enabled: list.filter((s) => s.enabled).length,
                    items: store.count?.() ?? store.items.length,
                    todayAdded: (() => {
                        const qi = store.queryItems;
                        if (!qi) {
                            const t = new Date();
                            t.setHours(0, 0, 0, 0);
                            return store.items.filter((i) => new Date(i.fetchedAt).getTime() >= t.getTime()).length;
                        }
                        return cntCache.today;
                    })(),
                    lastAdded: cntCache.last,
                    todayTokens: (() => { const d = store.meta.tokenStats?.days?.[zonedDayKey(new Date(), config.timezone || undefined)]; return d ? { total: d.in + d.out, digest: d.digest, score: d.score, translate: d.translate, topic: d.topic ?? 0 } : undefined; })(),
                    tokenStats: store.meta.tokenStats,
                    version: pkgVersion,
                    // hasUpdate 是上次检查的持久化结果——版本可能已升级过（台账还停在旧 latest），
                    // 透出时必须拿 latest 和当前版本复核，否则旧台账会渲染"发现新版本 v旧"的反向横幅
                    update: (() => { const u = store.meta.updateCheck; return u?.latest ? { hasUpdate: u.hasUpdate === true && compareSemver(u.latest, pkgVersion ?? '0.0.0') > 0, latest: u.latest, url: u.url, notes: u.notes, checkedAt: u.lastCheckedAt } : undefined; })(),
                    lastFetchAt: store.meta.lastFetchAt,
                    lastDigestDay: store.meta.lastDigestDay,
                    failures,
                    cooling: list.filter((s) => s.health.cooldownUntil && new Date(s.health.cooldownUntil).getTime() > Date.now()).length,
                    peak: (() => {
                        const p = peakCfg();
                        const range = { start: p?.start ?? '', end: p?.end ?? '' };
                        const enabled = p?.enabled === true && peakRangeValid(range);
                        const defer = store.meta.peakDefer;
                        return {
                            enabled, active: enabled && peakNow(), start: p?.start, end: p?.end, brief: p?.brief === true,
                            nextTransition: enabled ? nextPeakTransition(new Date(), range, config.timezone || undefined)?.toISOString() : undefined,
                            defer: defer ? { since: defer.since, digest: defer.digest === true, briefSkipped: defer.briefSkipped ?? 0 } : undefined,
                        };
                    })(),
                };
            };
        })(),
    };
    let llmRuntime;
    // 宿主 settings 服务（可选能力）：/api/llm 读 provider profile 的 baseURL 做在线模型发现
    let settingsSvc;
    // 宿主目录选择服务（可选能力）：桌面端 = native 系统对话框；browse/无服务时 /api/pick-dir 降级
    let directoryPickerSvc;
    const pickRoute = () => {
        const ui = prefs.get().llm;
        if (ui?.provider && ui?.model)
            return ui; // UI 覆盖 > config 对 > 自动
        return { provider: config.llm.provider, model: config.llm.model };
    };
    const pickTranslateRoute = () => {
        const t = prefs.get().translateLlm;
        if (t?.provider && t?.model)
            return t; // 翻译模型覆盖 > 日报模型 > config
        return pickRoute();
    };
    // 翻译路由 reasoning 档位自检：llm 就绪/路由保存后各跑一次——模型未声明档位且确为推理模型时
    // 按 provider API 方言在 cordis.patch.yml 生成 reasoningEfforts（重启/重载 cordis 生效）。
    // 探测对象是解析后的实际路由——translateLlm 未配时回落到日报路由，「从未配置」同样覆盖。
    const effortProbedRoutes = new Set(); // 终态记号：同一路由同进程不重复探测
    const effortInflight = new Set(); // 在飞探测：并发触发（inject+保存连发）不重复跑
    const kickEffortProbe = () => {
        if (!llmRuntime)
            return;
        const probeRoute = pickTranslateRoute();
        void resolveDshRoute(llmRuntime, probeRoute)
            .then((resolved) => {
            const key = `${resolved.provider}/${resolved.model}`;
            if (effortProbedRoutes.has(key) || effortInflight.has(key))
                return;
            effortInflight.add(key);
            return ensureEffortConfig(llmRuntime, resolved).then((r) => {
                switch (r.kind) {
                    case 'probe-failed': // 不记号——服务没起来/超时是暂时的，下次触发再试
                        log.warn(`effort probe failed for ${key}: ${r.detail}`);
                        break;
                    case 'written':
                        effortProbedRoutes.add(key);
                        log.info(`已为 ${key} 生成 reasoningEfforts（api=${r.api}）：${r.file} —— 重启 dsh 后翻译调用关闭推理`);
                        desktopNotify('RSS 翻译：已生成关断推理配置', `${resolved.model} 的 reasoningEfforts 已写入 cordis.patch.yml，重启 dsh 生效`, { url: '' });
                        break;
                    case 'unsupported':
                        effortProbedRoutes.add(key);
                        log.warn(`无法自动配置 reasoningEfforts（${key}）：${r.detail}`);
                        break;
                    default: // has-efforts / exists / no-reasoning——终态记号不再重跑
                        effortProbedRoutes.add(key);
                }
            }).finally(() => effortInflight.delete(key));
        })
            .catch((e) => log.warn(`effort probe error: ${e instanceof Error ? e.message : e}`));
    };
    let digestAbort; // 「停止生成」：中止在飞的 LLM 调用（流逐条失败→降级收尾，不落半文件）
    let topicAbort;
    const TASK_WAIT_MAX = 16; // 全局等待队列上限（topicQueue 原有 8 条上限升级为统一闸门）
    /** 专题入队：meta 已是 queued 落盘态；start() 在拿到任务槽后翻 generating 再发射；
     *  waiting 态取消落 error「排队中已取消」（与用户手动停止的在跑取消同构——都是主动终止）。
     *  opts.peakBypass=高峰弹层「仍执行」：任务不被高峰挂起 */
    const enqueueTopicTask = (meta, opts) => taskQ.enqueue({
        id: `topic:${meta.id}`, kind: 'topic', label: `专题·${meta.title || meta.id}`, queuedAt: Date.now(),
        peakBypass: opts?.peakBypass,
        start: async () => {
            meta.status = 'generating';
            meta.updatedAt = new Date().toISOString();
            // 落盘再发射：异步甩写与列表懒修复竞态——读到盘上 queued 而内存已开跑会误修成「排队被进程重启中断」
            await upsertTopicMeta(join(dataDir, 'digests'), meta).catch(() => { });
            return launchTopic(meta);
        },
        cancel: () => { if (topicProg.id === meta.id)
            topicAbort?.abort(); },
        onCancelQueued: () => {
            meta.status = 'error';
            meta.error = '排队中已取消';
            meta.updatedAt = new Date().toISOString();
            void upsertTopicMeta(join(dataDir, 'digests'), meta).catch(() => { });
        }, // 注：摘队后 listTopics 不再视其为在排——靠 updatedAt 宽限期挡住这期间的懒修复误伤
    });
    /** 专题发射台：返回管线 Promise——任务队列靠它知道任务何时真正结束再排水下一个 */
    const launchTopic = (meta) => {
        const digestsDir = join(dataDir, 'digests');
        const controller = new AbortController();
        topicAbort = controller;
        topicProg = { running: true, done: 0, total: 0, stage: 'candidates', id: meta.id };
        try {
            const topicClient = llmRuntime ? new DshLlmClient(llmRuntime, pickRoute(), log, 'topic') : undefined;
            return runTopicPipeline({
                store,
                params: coerceTopicParams(meta), // index.json 是本地可写数据：regen 沿用旧 meta 时脏字段先归一再进管线
                meta,
                llmClient: topicClient,
                llmEnabled: config.llm.enabled,
                summaryConcurrency: prefs.get().digestOpts?.summaryConcurrency ?? config.summary.concurrency,
                llmTimeoutMs: config.llm.timeoutMs,
                llmMaxTokens: config.llm.maxTokens,
                signal: controller.signal,
                sourcesById: new Map(effectiveSources(config.sources, store).map((s) => [s.id, { title: s.title }])),
                digestsDir,
                timezone: config.timezone,
                log,
                onProgress: (done, total, stage) => { topicProg.done = done; topicProg.total = total; topicProg.stage = stage; },
            }).then((m) => {
                addTokens('topic', topicClient?.usage);
                log.info(`topic generated: ${m.id} items=${m.itemCount} used=${m.usedCount} degraded=${m.degraded}`);
            }).catch((e) => {
                const reason = controller.signal.aborted ? '手动停止' : (e instanceof Error ? e.message : String(e));
                meta.status = 'error';
                meta.error = reason;
                meta.updatedAt = new Date().toISOString();
                void upsertTopicMeta(digestsDir, meta).catch(() => { });
                log.warn(`topic ${meta.id} failed: ${reason}`);
            }).finally(() => {
                topicAbort = undefined;
                topicProg = { running: false, done: 0, total: 0, stage: '', id: '' };
            });
        }
        catch (e) { // 同步抛出（pickRoute 配置错等）：不留 generating 死档/假活进度——懒修复豁免在跑任务，丢了就没法救
            topicAbort = undefined;
            topicProg = { running: false, done: 0, total: 0, stage: '', id: '' };
            meta.status = 'error';
            meta.error = e instanceof Error ? e.message : String(e);
            meta.updatedAt = new Date().toISOString();
            void upsertTopicMeta(digestsDir, meta).catch(() => { });
            throw e; // 上抛给任务队列——发射失败也要排水，队列不该被哑弹卡死
        }
    };
    // 日报经全局任务队列：dup 时返回兼容的降级 doc；返回的 Promise 在任务跑完才兑现（regenDigest 语义不变）。
    // opts.peakBypass=高峰弹层「仍执行」：任务不被高峰挂起
    const digestNow = (force = false, day, opts) => {
        let settle;
        const doneP = new Promise((res, rej) => { settle = { resolve: res, reject: rej }; });
        const r = taskQ.enqueue({
            id: 'digest', kind: 'digest', label: '日报生成', queuedAt: Date.now(),
            peakBypass: opts?.peakBypass,
            start: () => runDigestWork(force, day),
            cancel: () => { if (digestAbort) {
                digestAbort.abort();
                digestCancelled = true;
            } },
            settle,
        });
        if (r === 'dup') {
            // 「仍然执行」意图不随 dup 蒸发：已有日报被高峰挂起时，dup 的 bypass 补标到在排任务上并放水开跑
            if (opts?.peakBypass) {
                for (const t of taskQ.waitingList())
                    if (t.id === 'digest')
                        t.peakBypass = true;
                taskQ.pump();
            }
            return Promise.resolve({ title: '', date: '', language: 'zh', markdown: '', itemCount: 0, itemIds: [], summarySource: 'extractive', degraded: true, note: 'digest already running' });
        }
        return doneP;
    };
    const runDigestWork = (force = false, day) => {
        digestAbort = new AbortController();
        digestCancelled = false; // 新一轮清除上轮取消标记
        digestProg = { running: true, done: 0, total: 0, stage: '' };
        return digestRun(force, day).then((doc) => { addTokens('digest', doc.tokens); addTokens('translate', doc.translateTokens); return doc; })
            .finally(() => { digestAbort = undefined; digestProg = { running: false, done: 0, total: 0, stage: '' }; });
    };
    const digestRun = (force, day) => runDailyDigest({
        store,
        day,
        configSources: config.sources,
        // 每次 digest 现组 client：UI 换模型后下次立即生效（resolution 缓存在 client 实例上）
        llmClient: llmRuntime ? new DshLlmClient(llmRuntime, pickRoute(), log, 'digest') : undefined,
        translateClient: llmRuntime ? new DshLlmClient(llmRuntime, pickTranslateRoute(), log, 'digest-translate') : undefined,
        translateTitleOnly: prefs.get().translateTitleOnly === true,
        llmEnabled: config.llm.enabled,
        summaryEnabled: config.summary.enabled,
        summaryMaxItems: prefs.get().digestOpts?.summaryMaxItems ?? config.summary.maxItems,
        summaryConcurrency: prefs.get().digestOpts?.summaryConcurrency ?? config.summary.concurrency,
        summaryMaxLength: config.summary.maxLength,
        digestItems: prefs.get().digestOpts?.digestItems ?? config.digest.digestItems,
        perTopicLimit: prefs.get().digestOpts?.perTopicLimit ?? config.digest.perTopicLimit,
        llmScoreCandidates: prefs.get().digestOpts?.llmScoreCandidates ?? config.digest.llmScoreCandidates,
        candidateMax: prefs.get().digestOpts?.candidateMax,
        subscribedTopics: prefs.get().subscribedTopics,
        rescoreMissing: !scoringInFlight && (prefs.get().digestOpts?.rescoreMissing ?? config.digest.rescoreMissing),
        minLlmScore: prefs.get().digestOpts?.minLlmScore ?? config.digest.minLlmScore,
        candidateHours: prefs.get().digestOpts?.candidateHours ?? undefined,
        redigestDays: prefs.get().digestOpts?.redigestDays ?? undefined,
        dedupeStories: config.digest.dedupeStories,
        categoryPrompts: config.digest.categoryPrompts,
        digestMaxLength: prefs.get().digestOpts?.digestMaxLength ?? config.digest.maxLength,
        llmTimeoutMs: config.llm.timeoutMs,
        signal: digestAbort?.signal,
        onItemDone: (done, total, stage) => { digestProg.done = done; digestProg.total = total; digestProg.stage = stage || ''; },
        llmMaxTokens: config.llm.maxTokens,
        language: 'zh',
        timezone: config.timezone,
        digestsDir: join(dataDir, 'digests'),
        prefs: prefs.get(), // 每次取当前值：M5 调教立即生效于下一次打分
        penaltyWindowDays: config.dedupe.windowDays,
        force,
        log,
    }).then((doc) => {
        log.info(`digest written: ${doc.date} ${doc.itemCount} items degraded=${doc.degraded}`);
        // macOS 通知（可选，fire-and-forget，失败静默——通知是锦上添花不是关键路径）
        if (config.notifyEnabled) {
            const top = store.items.filter((i) => doc.itemIds.includes(i.id)).slice(0, config.notifyMaxTitles)
                .map((i) => i.title).join('；');
            execFile('osascript', ['-e',
                // C0/C1 控制符先剥掉：JSON.stringify 会产出 \uXXXX，AppleScript 不认该转义会整句语法错
                `display notification ${JSON.stringify(`${doc.itemCount} 条精选 ${top.slice(0, 120)}`.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' '))} with title ${JSON.stringify(doc.title.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' '))}`], () => { });
        }
        return doc;
    });
    let disposed = false;
    let runtimeArmed = false;
    const disposers = [];
    // store.load 瞬时失败（重载风暴里旧库句柄未释完→SQLITE_BUSY/锁竞争）退避重试；
    // 只重试 load() 本身——init 体含工具/调度注册，不可重入
    const loadStore = (attempt) => store.load().catch((e) => {
        if (disposed || attempt >= 3)
            throw e;
        const msg = e instanceof Error ? e.message : String(e);
        bootMark(`store.load failed #${attempt}: ${msg}; retry in ${attempt * 2}s`);
        log.warn(`store load failed (attempt ${attempt}/3): ${msg}; retrying`);
        return new Promise((r) => setTimeout(r, attempt * 2000)).then(() => loadStore(attempt + 1));
    });
    void loadStore(1)
        .then(() => {
        if (disposed)
            return;
        bootMark('store.load resolved');
        prefs.load();
        bootSetEnabled(prefs.get().devLog === true || process.env.DSH_BOOT_DEBUG === '1'); // 开 devLog 偏好才落盘；发布版默认不写
        bootMark('prefs.load done');
        if (pkgVersion && store.meta.pluginVersion !== pkgVersion)
            store.meta.pluginVersion = pkgVersion; // 记录最后打开此库的插件版本——跨版本数据形状迁移/排障依据（随下次 save 落盘）
        // EMA 跨重启续命：store.load 后灌回历史耗时画像，重启后首个任务即有 ETA；落盘随 store.save()
        setLlmDurState(store.meta.llmDurEma);
        setLlmDurPersistence({ save: (s) => { store.meta.llmDurEma = s; } });
        disposers.push(() => setLlmDurPersistence(null));
        // loopGuard 首装一次性定型：此刻装了 loop-recover→勾，没装→不勾并落盘；
        // 此后不跟随安装状态变——之后装了也要用户手动开
        if (prefs.get().loopGuard === undefined) {
            const nm = dirname(fileURLToPath(new URL('../', import.meta.url)));
            const installed = existsSync(join(nm, 'dsh-loop-recover', 'package.json'));
            prefs.save({ loopGuard: installed });
            log.info(`loopGuard initialized: ${installed ? 'on (dsh-loop-recover installed)' : 'off (not installed)'}`);
        }
        // 每日更新检查：挂在当日第一次抓取上（updateCheckTask 在 runFetchWork 头部触发，
        // 内部 lastAttemptDay 门控，当天已试即跳过），结果落 meta.updateCheck → /api/status
        updateCheckTask = startUpdateCheck({
            enabled: () => config.updateCheck.enabled,
            endpoint: () => config.updateCheck.endpoint,
            timeoutMs: config.updateCheck.timeoutMs,
            timezone: config.timezone,
            selfPkg: 'dsh-rss-news-daily',
            selfVer: pkgVersion ?? '0.0.0',
            companions: () => listCompanions('dsh-rss-news-daily', {
                fromDir: dirname(fileURLToPath(import.meta.url)),
                dshHome: process.env.DSH_HOME || join(homedir(), '.dsh'),
            }),
            meta: () => store.meta,
            save: () => { void store.save().catch((e) => log.warn(`background save failed: ${e.message}`)); },
            onUpdate: config.updateCheck.notify
                ? (info) => desktopNotify('dsh-rss-news-daily 有新版本', `v${info.latest} 可用（当前 v${pkgVersion ?? '?'}）`, { url: info.url ?? '' })
                : undefined,
            log,
        });
        // timer/tools 是宿主服务：静态 inject 只保证 apply 入口时在场，store.load 的
        // 异步窗口内服务层仍可能被抽换（2026-12-21 启动抖动：ctx.tools 中途变 undefined
        // →registerTools TypeError→整条初始化作废、插件永久 inert、面板全空）。
        // 改走 ctx.inject：服务缺席时 pends 不崩，服务恢复/替换时回调重跑自愈；
        // runtimeArmed 保证同一代 apply 只装配一次。
        const armRuntime = (c) => {
            if (disposed || runtimeArmed)
                return;
            try {
                runtimeArmed = true;
                timerSeam = c;
                disposers.push(registerTools(c, svc));
                disposers.push(startScheduler(c, {
                    fetch: {
                        ...config.fetch,
                        intervalMinutes: prefs.get().schedule?.intervalMinutes ?? config.fetch.intervalMinutes,
                        onStartup: prefs.get().schedule?.onStartup ?? config.fetch.onStartup,
                    },
                    dailyTime: config.dailyTime,
                    getSchedule: () => prefs.get().schedule ?? {
                        digestTimes: config.schedule.digestTimes.length ? config.schedule.digestTimes : [config.dailyTime],
                        fetchTimes: config.schedule.fetchTimes,
                    },
                    timezone: config.timezone,
                    catchUpHours: config.catchUpHours,
                    enabled: true,
                    lastDigestDay: () => store.meta.lastDigestDay,
                    runFetchCycle: runFetch,
                    runDailyDigest: digestNow,
                    shouldDeferDigest: () => peakNow(), // 高峰到点不跑日报——记 defer 出峰补（任务挂起会卡 scheduledRunning 闩锁）
                    onDigestDeferred: () => markPeakDefer(new Date().toISOString(), { digest: true }),
                    log,
                }));
                armPeak(); // 高峰边界定时器首次挂钟
                armBriefs(); // 快报类型调度首次挂钟（从未跑过的类型立即到期——首次启动即产一份快报）
                disposers.push(() => { peakTimer?.(); peakTimer = undefined; }); // 插件重载必须清钟：孤儿定时器会拿旧闭包再跑一遍 pump/补跑
                disposers.push(() => { briefTimer?.(); briefTimer = undefined; });
                if (store.meta.peakDefer && !peakNow())
                    backfillOrClear(); // 重启落在峰外且有欠账：高峰仍启用→补跑；已禁用→清标（评分即时，欠账不成立）
                bootMark('tools+scheduler armed');
                log.info('tools registered, scheduler armed');
            }
            catch (e) {
                runtimeArmed = false; // 本代失败不永久锁死——服务下次可用/替换时回调重跑再试
                log.error('runtime services init failed; will retry when timer/tools are (re)provided', e);
            }
        };
        // 新旧 dsh 双兼容：0.4.0-alpha.2+ 提供 std:timer，老版提供 timer；哪个可用都会触发装配，runtimeArmed 防重入。
        // 两个回调必须各自独立（cordis 以 callback 身份登记 runtime，复用同一函数会让两个 inject 声明互相覆盖）。
        ctx.inject(['std:timer', 'tools'], (c) => armRuntime(c));
        ctx.inject(['timer', 'tools'], (c) => armRuntime(c));
    })
        .catch((e) => { bootMark(`store load failed final: ${e instanceof Error ? e.message : e}`); log.error('store load failed; plugin degraded to inert', e); });
    // 可选能力按服务逐项声明：有就用、没有就降级，绝不因缺服务而拒载。
    ctx.inject(['llm'], (c) => {
        const runtime = c.llm;
        if (runtime) {
            llmRuntime = runtime;
            log.info('llm service available: LLM summaries enabled');
            kickEffortProbe(); // llm 就绪：探测翻译路由档位，推理模型未声明则自动生成 cordis 配置
        }
    });
    ctx.inject(['settings'], (c) => {
        settingsSvc = c.settings;
        if (settingsSvc)
            log.info('settings service available: live model discovery enabled');
    });
    // inject 不保证等得到 settings（宿主作用域可见性看版本）——每次请求惰性回退 ctx.get 直读服务表
    const getSettingsSvc = () => settingsSvc ?? ctx.get?.('settings')
        ?? ctx.get?.('settings', false);
    ctx.inject(['directoryPicker'], (c) => {
        directoryPickerSvc = c.directoryPicker;
        if (directoryPickerSvc)
            log.info(`directoryPicker service available: ${directoryPickerSvc.capability?.().kind ?? 'unknown'}`);
    });
    // JSON API 全走 connection.fetch 认证路由（owner-only）；webServer 只剩静态页面。
    // deps 与注入顺序无关——store/prefs/svc 全是 apply 作用域已就绪的引用。
    const apiDeps = {
        store,
        prefs,
        svc,
        configSources: config.sources,
        timezone: config.timezone,
        readerPageSize: config.readerPageSize,
        digestsDir: join(dataDir, 'digests'),
        runDigest: digestNow,
        getLlm: () => llmRuntime,
        getSettings: getSettingsSvc,
        getDirectoryPicker: () => directoryPickerSvc,
        configLlm: { provider: config.llm.provider, model: config.llm.model },
        configSchedule: {
            digestTimes: config.schedule.digestTimes.length ? config.schedule.digestTimes : [config.dailyTime],
            fetchTimes: config.schedule.fetchTimes,
        },
        devlogDir,
        probeLlmEffort: kickEffortProbe, // /api/llm 保存后复探：新路由可能换了推理模型
        briefDefaults: {
            enabled: prefs.get().digestOpts?.hourlyBrief ?? config.fetch.hourlyBrief,
            minScore: config.fetch.hourlyMinScore,
        },
        onApiHit: () => { uiActive.apiAt = Date.now(); },
        onGesture: () => { uiActive.gestureAt = Date.now(); },
        listViews: () => sourceHub?.listViews() ?? [],
        bootMark,
        log,
    };
    injectConnApi(ctx, apiDeps);
    ctx.inject(['webServer'], (c) => {
        bootMark('webServer service injected');
        const ws = c.webServer;
        if (!ws) {
            bootMark('webServer service missing: static reader NOT mounted');
            return;
        }
        wsGetOrigin = typeof ws.getOrigin === 'function' ? () => ws.getOrigin() : undefined;
        // mountStatic 撞 duplicate/服务半成品会同步抛——半注册已由 mountStatic 自回滚，退避重试 3 次
        const mountStaticRetry = (attempt) => {
            try {
                disposers.push(mountStatic(ws, apiDeps));
                bootMark('static reader mounted');
                log.info('reader mounted at /dsh-rss-news-daily/');
            }
            catch (e) {
                const msg = e instanceof Error ? e.message : String(e);
                bootMark(`static reader mount failed #${attempt}: ${msg}${attempt < 3 ? '; retrying' : ''}`);
                log.warn(`static reader mount failed (attempt ${attempt}/3): ${msg}`);
                if (attempt < 3 && !disposed)
                    setTimeout(() => { if (!disposed)
                        mountStaticRetry(attempt + 1); }, attempt * 2000);
            }
        };
        mountStaticRetry(1);
    });
    // apply 返回值即 cordis 插件 disposer：卸载时停调度、反注册工具、收尸在飞管线。
    // 重载风暴里旧实例若不收尸：管线继续抓/调 LLM/写库（孤儿并发写同一 store.db），
    // sqlite 句柄+内存窗口每次 reload 各漏一份——22:18 批量更新事故的另一半根因。
    return () => {
        disposed = true;
        timerSeam = undefined;
        fetchAbort?.abort(); // 三个控制器直接 abort：覆盖不走 taskQ 的直跑路径（retry-fetch 等）
        digestAbort?.abort();
        topicAbort?.abort();
        for (const t of [...taskQ.waitingList(), ...taskQ.runningList()]) {
            try {
                taskQ.cancel(t.id);
            }
            catch { /* 单个失败不挡其余 */ }
        }
        for (const d of disposers.splice(0)) {
            try {
                d();
            }
            catch { /* 清理失败不拖垮卸载 */ }
        }
        // store.close 延迟 2s：给 abort 后的收尾 save()（同步块）留窗口；在飞管线之后访问
        // 已关库会抛错，由各自 catch/log.warn 收尾——unref 不拖宿主退出
        const deadStore = store;
        setTimeout(() => { try {
            deadStore.close();
        }
        catch { /* 幂等 */ } }, 2000).unref?.();
    };
}
//# sourceMappingURL=index.js.map