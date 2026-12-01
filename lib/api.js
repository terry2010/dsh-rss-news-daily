/**
 * webServer 路由：静态阅读器 /dsh-rss-news-daily/ + /api/* JSON 端点。
 * 全部 handler 是原生 req/res；sendJson 统一响应。同源检查拦 cross-site。
 */
import { existsSync } from 'node:fs';
import { copyFile, cp, mkdir, readFile, readdir, rm, stat } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { homedir, platform } from 'node:os';
import { fileURLToPath } from 'node:url';
import { zonedDayBounds } from './core/time.js';
import { effectiveSources } from './service.js';
import { loopDetectStatus } from './dsh-llm.js';
import { backupDirOf, runBackupZip, stageRestore } from './backup.js';
import { zonedDayKey } from './core/time.js';
import { parseTune, learnFromFeedback } from './core/tune.js';
import { normalizeTopicParams, listTopics, deleteTopic, exportTopic, topicsDirOf } from './topic-pipeline.js';
import { briefFileFor, briefScheduleText, briefsDirOf, mergeBriefMarkdown, newBriefTypeId, normalizeBriefType, normalizeBriefTypes, resolveBriefTypes } from './brief-types.js';
import { declareModelEntry } from './effort-config.js';
const BASE = '/dsh-rss-news-daily';
function sendJson(res, status, value) {
    res.statusCode = status;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(value));
}
function readBody(req, limit = 1024 * 1024) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        req.on('data', (c) => {
            const buf = c;
            size += buf.length;
            if (size > limit) {
                reject(new Error('body too large'));
                return;
            }
            chunks.push(buf);
        });
        req.on('end', () => {
            try {
                resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
            }
            catch {
                resolve({});
            }
        });
        req.on('error', reject);
    });
}
const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
};
/** 同源防护：拒绝 cross-site 与 same-site 请求（阅读器只服务本实例页面）。
 *  same-site 也拒（audit P2）：本机其他端口的应用发 fetch 属 same-site——text/plain
 *  POST 可免 preflight 直达写接口（restore/import/prefs）。现代浏览器直开页面=
 *  none、同源 fetch=same-origin，均放行；无该头的非浏览器客户端不受浏览器攻击面约束。 */
function sameSite(req) {
    const site = String(req.headers?.['sec-fetch-site'] || '').toLowerCase();
    return site !== 'cross-site' && site !== 'same-site';
}
/** 日历日 key 白名单（audit P2）：day 进文件路径前必须过它，防 ../ 穿越 */
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
// === API 端点 ===
function apiItems(deps) {
    let itemsMarked = 0;
    return async (req, res) => {
        const u = new URL(req.url || '', 'http://x');
        const day = u.searchParams.get('day') || '';
        const category = u.searchParams.get('category') || '';
        const source = u.searchParams.get('source') || '';
        const q = (u.searchParams.get('q') || '').toLowerCase();
        const after = u.searchParams.get('after') || ''; // ISO 下界（含）；优先于 day
        const before = u.searchParams.get('before') || ''; // ISO 上界（含）
        const unread = u.searchParams.get('unread') === '1';
        const page = Math.max(1, Number(u.searchParams.get('page')) || 1);
        const dayStart = /^\d{4}-\d{2}-\d{2}$/.test(day) ? new Date(`${day}T00:00:00`).getTime() : 0;
        const dayEnd = dayStart ? dayStart + 86400e3 : 0;
        const sortKey = u.searchParams.get('sort') === 'fetched' ? 'fetched' : 'published';
        const qi = deps.store.queryItems;
        if (qi) { // SQLite 后端:filter/sort/FTS/分页全下推——先判再走，不碰内存窗口（冷启动时触碰会惰性引爆全量加载）
            const b = day ? zonedDayBounds(day, deps.timezone || undefined) : undefined;
            const t0 = Date.now();
            const r = qi.call(deps.store, { day: day || undefined, fetchedAfter: after || b?.after, fetchedBefore: before || b?.before, category: category || undefined, source: source || undefined, unread, q: q || undefined, sort: sortKey, page, pageSize: deps.readerPageSize, skipTotal: true }); // skipTotal 只在预热期生效：冷启动先回页数据，COUNT 留到窗口就绪后
            if (itemsMarked++ === 0)
                deps.bootMark?.(`first /api/items handler: ${Date.now() - t0}ms total=${r.total}`);
            // 响应剥 content：列表渲染只用 summary/aiSummary/translation——全文 ~14KB/条 是纯传输税（50条≈700KB JSON）
            const items = r.items.map(({ content: _c, ...rest }) => rest);
            sendJson(res, 200, { ok: true, total: r.total, ...(r.totalPending ? { totalPending: true } : {}), page, pageSize: deps.readerPageSize, items });
            return;
        }
        let items = deps.store.items;
        if (dayStart)
            items = items.filter((i) => { const t = new Date(i.fetchedAt).getTime(); return t >= dayStart && t < dayEnd; });
        const afterMs = after ? Date.parse(after) : NaN, beforeMs = before ? Date.parse(before) : NaN;
        if (Number.isFinite(afterMs))
            items = items.filter((i) => Date.parse(i.fetchedAt) >= afterMs);
        if (Number.isFinite(beforeMs))
            items = items.filter((i) => Date.parse(i.fetchedAt) <= beforeMs);
        if (category)
            items = items.filter((i) => i.topic === category);
        if (source)
            items = items.filter((i) => i.sourceId === source || i.sourceId.includes(source));
        if (unread)
            items = items.filter((i) => !i.state.read && !i.state.hidden);
        items = items.filter((i) => !i.state.hidden);
        if (q)
            items = items.filter((i) => `${i.title} ${i.summary}`.toLowerCase().includes(q));
        const keyOf = (i) => sortKey === 'fetched' ? i.fetchedAt : (i.publishedAt || i.fetchedAt);
        const sorted = [...items].sort((a, b) => keyOf(b).localeCompare(keyOf(a))); // sort=fetched 按抓取时间;默认按发布时间缺则回退抓取时间
        const pageSize = deps.readerPageSize;
        sendJson(res, 200, {
            ok: true,
            total: sorted.length,
            page,
            pageSize,
            items: sorted.slice((page - 1) * pageSize, page * pageSize).map((i) => ({
                id: i.id, title: i.title, link: i.link, summary: i.summary,
                aiSummary: i.aiSummary, aiSummaryError: i.aiSummaryError, publishedAt: i.publishedAt, fetchedAt: i.fetchedAt,
                sourceId: i.sourceId, topic: i.topic, score: i.score, reasons: i.reasons,
                state: i.state, digestedDay: i.digestedDay,
            })),
        });
    };
}
/** 年库档案：list 扫同目录 archive-YYYY.db；items 只读按年查询（FTS/LIKE+分页，与热库同字段）。
    连接按文件复用（旧实现每请求新建 DatabaseSync——页缓存永远冷、schema 探测每回重跑）。
    计数器/状态列是按需探测的——新年库经 ensureArchiveSchema 同构硬化后走 O(1) 读数+索引筛选；
    未收敛的旧年库回落 COUNT(*)/json_extract（巡检会逐个补上）。 */
function apiArchive(deps) {
    const dir = () => dirname(deps.store.path);
    const cache = new Map();
    const open = (p) => {
        let e = cache.get(p);
        if (!e) {
            // DatabaseSync 对不存在路径会新建空库——探测任意 4 位年份都会在数据目录
            // 落一个空 archive-YYYY.db，从此混进 list 且永不消失；先查存在性再开
            if (!existsSync(p))
                throw new Error(`archive not found: ${p}`);
            const db = new DatabaseSync(p);
            // table_xinfo 不用 table_info：VIRTUAL 生成列对后者不可见
            const cols = new Set(db.prepare('PRAGMA table_xinfo(items)').all().map((r) => r.name));
            let counters;
            try {
                const t = db.prepare("SELECT n FROM counters WHERE key='total'").get();
                const h = db.prepare("SELECT n FROM counters WHERE key='hidden'").get();
                if (t && h)
                    counters = { total: t.n, hidden: h.n };
            }
            catch { /* 旧年库无 counters 表 */ }
            e = { db, stateCols: cols.has('state_hidden'), counters };
            cache.set(p, e);
        }
        return e;
    };
    return async (req, res) => {
        const u = new URL(req.url || '', 'http://x');
        const tail = (u.pathname.split('/api/archive/')[1] || '').replace(/\/+$/, '');
        if (tail === 'list' || tail === '') {
            const { readdir, stat } = await import('node:fs/promises');
            const files = (await readdir(dir()).catch(() => [])).filter((f) => /^archive-\d{4}\.db$/.test(f));
            const out = [];
            for (const f of files) {
                const p = join(dir(), f);
                let n = -1;
                try {
                    const e = open(p);
                    n = e.counters ? e.counters.total : e.db.prepare('SELECT COUNT(*) c FROM items').get().c;
                }
                catch {
                    cache.delete(p); /* 打不开给 -1 */
                }
                const st = await stat(p).catch(() => null);
                out.push({ file: f, year: f.slice(8, 12), items: n, sizeKB: st ? Math.round(st.size / 1024) : 0 });
            }
            sendJson(res, 200, { ok: true, archives: out.sort((a, b) => b.year.localeCompare(a.year)) });
            return;
        }
        if (tail === 'items') {
            const sp = u.searchParams;
            const year = sp.get('year') || '';
            if (!/^\d{4}$/.test(year)) {
                sendJson(res, 400, { ok: false, error: 'year 必须是 4 位数字' });
                return;
            }
            let e;
            try {
                e = open(join(dir(), `archive-${year}.db`));
            }
            catch {
                sendJson(res, 404, { ok: false, error: `无 ${year} 年档案` });
                return;
            }
            try {
                const { db, stateCols, counters } = e;
                const where = [stateCols ? 'state_hidden = 0' : "json_extract(state,'$.hidden') IS NOT 1"];
                const args = [];
                const cat = sp.get('category'), src = sp.get('source'), q = (sp.get('q') || '').trim();
                if (cat) {
                    where.push('topic = ?');
                    args.push(cat);
                }
                if (src) {
                    where.push('sourceId LIKE ?');
                    args.push(`%${src}%`);
                }
                let from = 'FROM items';
                if (q) {
                    let fts = false;
                    if (q.length >= 3) {
                        try {
                            db.prepare('SELECT rowid FROM items_fts LIMIT 1').get();
                            fts = true;
                        }
                        catch { /* 无 FTS 表 */ }
                    }
                    if (fts) {
                        from = 'FROM items_fts JOIN items ON items.rowid = items_fts.rowid';
                        where.push('items_fts MATCH ?');
                        args.push(`"${q.replace(/"/g, '""')}"`);
                    }
                    else {
                        where.push('(title LIKE ? OR summary LIKE ?)');
                        args.push(`%${q}%`, `%${q}%`);
                    }
                }
                const w = where.join(' AND ');
                const page = Math.max(1, Number(sp.get('page') || 1) | 0);
                const size = deps.readerPageSize;
                // 无筛选且年库有计数器 → total-hidden O(1)；否则真实 COUNT（有筛选必需评估）
                const unfiltered = !cat && !src && !q;
                const total = unfiltered && counters ? counters.total - counters.hidden
                    : db.prepare(`SELECT COUNT(*) c ${from} WHERE ${w}`).get(...args).c;
                const sortKey = sp.get('sort') === 'fetched' ? 'fetchedAt' : "COALESCE(NULLIF(publishedAt,''),fetchedAt)";
                const rows = db.prepare(`SELECT items.* ${from} WHERE ${w} ORDER BY ${sortKey} DESC LIMIT ? OFFSET ?`).all(...args, size, (page - 1) * size);
                // 同热库列表：剥 content 省 ~700KB/页传输（档案视图复用列表渲染，同样不读 content）
                const items = rows.map((r) => ({ ...r, content: undefined, tags: r.tags ? JSON.parse(r.tags) : undefined, reasons: r.reasons ? JSON.parse(r.reasons) : [], state: r.state ? JSON.parse(r.state) : {} }));
                sendJson(res, 200, { ok: true, total, page, pageSize: size, items });
            }
            catch (err) {
                sendJson(res, 500, { ok: false, error: String(err?.message || err) });
            }
            return;
        }
        sendJson(res, 404, { ok: false, error: 'unknown archive endpoint' });
    };
}
function apiDigest(deps) {
    return async (req, res, day) => {
        if (!DAY_RE.test(day)) {
            sendJson(res, 404, { ok: false, error: `no digest for ${day}` });
            return;
        }
        const { readFile: rf } = await import('node:fs/promises');
        try {
            const kind = new URL(req.url || '', 'http://x').searchParams.get('kind');
            const file = kind === 'hourly' ? `${day}-hourly.md` : `${day}-rss-briefing.md`;
            const md = await rf(join(deps.digestsDir, file), 'utf8');
            sendJson(res, 200, { ok: true, day, markdown: md });
        }
        catch {
            sendJson(res, 404, { ok: false, error: `no digest for ${day}` });
        }
    };
}
/** 已生效的快报类型列表（svc 注入优先；测试挂载回落到 prefs+briefDefaults 种子） */
const resolvedBriefTypes = (deps) => deps.svc.listBriefTypes?.() ?? resolveBriefTypes(deps.prefs.get(), deps.briefDefaults ?? { enabled: true, minScore: 6 });
/** 把整份类型列表落 prefs（resolve 出的虚拟内置随之固化）；变更后重挂调度钟 */
const saveBriefTypes = (deps, types) => {
    deps.prefs.save({ briefTypes: types });
    deps.svc.briefsChanged?.();
};
/** 快报类型 CRUD：GET 列表 / POST 新增 / PATCH :id 改 / DELETE :id 删 */
function apiBriefTypes(deps) {
    return async (req, res, sub) => {
        const method = String(req.method || 'GET').toUpperCase();
        if (method === 'GET' && !sub) {
            const types = resolvedBriefTypes(deps).map((t) => ({ ...t, scheduleText: briefScheduleText(t) }));
            // pools=伴随插件注册的条目池（UI「条目池」下拉+源 picker 用其 sourceNames）
            const pools = deps.svc?.listBriefPools?.() ?? [];
            return sendJson(res, 200, { ok: true, types, pools });
        }
        if (method === 'POST' && !sub) {
            const body = await readBody(req);
            if (!String(body.name ?? '').trim())
                return sendJson(res, 400, { ok: false, error: '快报名称不能为空' });
            const type = normalizeBriefType({ ...body, id: newBriefTypeId() });
            if (!type)
                return sendJson(res, 400, { ok: false, error: '快报类型参数无效' });
            saveBriefTypes(deps, [...resolvedBriefTypes(deps), type]);
            return sendJson(res, 200, { ok: true, type: { ...type, scheduleText: briefScheduleText(type) } });
        }
        const id = decodeURIComponent(sub || '');
        if (!id)
            return sendJson(res, 404, { ok: false, error: 'not found' });
        const types = resolvedBriefTypes(deps);
        const idx = types.findIndex((t) => t.id === id);
        if (method === 'PATCH') {
            if (idx < 0)
                return sendJson(res, 404, { ok: false, error: '快报类型不存在' });
            const body = await readBody(req);
            // 白名单字段合并；schedule 整体替换（前端总是提交完整频率对象）
            const merged = { ...types[idx] };
            for (const k of ['name', 'enabled', 'builtin', 'schedule', 'sourceIds', 'keywords', 'minScore', 'maxItems', 'focus', 'poolId']) {
                if (body[k] !== undefined)
                    merged[k] = body[k];
            }
            const type = normalizeBriefType({ ...merged, id });
            if (!type)
                return sendJson(res, 400, { ok: false, error: '快报类型参数无效' });
            types[idx] = type;
            saveBriefTypes(deps, types);
            return sendJson(res, 200, { ok: true, type: { ...type, scheduleText: briefScheduleText(type) } });
        }
        if (method === 'DELETE') {
            if (idx < 0)
                return sendJson(res, 404, { ok: false, error: '快报类型不存在' });
            // 注册类型（伴随插件提供、prefs 未固化）删除 → enabled:false 墓碑；否则下次 resolve 又被注册表复活
            const inPrefs = (normalizeBriefTypes(deps.prefs.get().briefTypes) ?? []).some((t) => t.id === id);
            if (inPrefs)
                types.splice(idx, 1);
            else
                types[idx] = { ...types[idx], enabled: false };
            saveBriefTypes(deps, types);
            return sendJson(res, 200, { ok: true });
        }
        sendJson(res, 405, { ok: false, error: `unsupported ${method} ${sub}` });
    };
}
/** 今日快报列表读取：type=all→各类型文件按节合并（时倒序）；type=<key>→单类型文件直读（已删类型历史文件也读得到） */
function apiBriefs(deps) {
    return async (req, res) => {
        const u = new URL(req.url || '', 'http://x');
        const day = u.searchParams.get('day') || zonedDayKey(new Date(), deps.timezone || undefined);
        const type = u.searchParams.get('type') || 'all';
        // day/type 白名单（audit P2）：两者都进 briefFileFor 的拼路径——不校验即 ../ 任意读
        if (!DAY_RE.test(day))
            return sendJson(res, 400, { ok: false, error: 'day 必须是 YYYY-MM-DD' });
        if (type !== 'all' && !/^[A-Za-z0-9_-]{1,60}$/.test(type))
            return sendJson(res, 400, { ok: false, error: 'type 非法' });
        if (type !== 'all') {
            try {
                const md = await readFile(briefFileFor(deps.digestsDir, type, day), 'utf8');
                return sendJson(res, 200, { ok: true, day, markdown: md });
            }
            catch {
                return sendJson(res, 404, { ok: false, error: `no brief for ${day}` });
            }
        }
        const bodies = [];
        try {
            bodies.push(await readFile(join(deps.digestsDir, `${day}-hourly.md`), 'utf8'));
        }
        catch { /* 无内置快报文件 */ }
        try {
            const bdir = briefsDirOf(deps.digestsDir);
            for (const f of await readdir(bdir)) {
                if (f.startsWith(`${day}-`) && f.endsWith('.md'))
                    bodies.push(await readFile(join(bdir, f), 'utf8'));
            }
        }
        catch { /* 无 briefs 目录 */ }
        const md = mergeBriefMarkdown(day, bodies);
        if (!md)
            return sendJson(res, 404, { ok: false, error: `no brief for ${day}` });
        sendJson(res, 200, { ok: true, day, markdown: md });
    };
}
function apiFeedback(deps) {
    return async (req, res) => {
        const body = await readBody(req);
        // getItem：窗口未命中走主键点查——高摄入下被挤出窗口的库内条目照常可操作（旧逻辑直接 404）
        const item = deps.store.getItem?.(body.id ?? '')
            ?? deps.store.items.find((i) => i.id === body.id);
        if (!item)
            return sendJson(res, 404, { ok: false, error: 'item not found' });
        switch (body.action) {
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
            case 'translate': {
                const tr = await deps.svc.translateItem(item.id);
                if (!tr.ok)
                    return sendJson(res, 400, tr);
                return sendJson(res, 200, { ok: true, state: item.state, translation: tr.translation });
            }
            case 'unhide':
                item.state.hidden = false;
                break;
            default: return sendJson(res, 400, { ok: false, error: `unknown action: ${body.action}` });
        }
        await deps.store.save();
        // 反馈学习：👍/👎 直接微调偏好权重（不进 tuningHistory——反馈不是显式调教）
        if (body.action === 'like' || body.action === 'dislike') {
            const { patch, learned } = learnFromFeedback(deps.prefs.get(), item, body.action);
            deps.prefs.save(patch);
            return sendJson(res, 200, { ok: true, state: item.state, learned });
        }
        sendJson(res, 200, { ok: true, state: item.state });
    };
}
function apiSources(deps) {
    return async (req, res, sub) => {
        const method = String(req.method || 'GET').toUpperCase();
        if (method === 'GET' && !sub) {
            return sendJson(res, 200, {
                ok: true,
                deletedBuiltins: (deps.store.meta.deletedBuiltin || []),
                sources: deps.svc.listSources()
                    .sort((a, b) => (a.builtin === b.builtin ? (a.builtin ? 0 : (b.addedAt || '').localeCompare(a.addedAt || '')) : a.builtin ? 1 : -1)) // 用户源在最上且按添加时间倒序
                    .map((s) => ({
                    id: s.id, url: s.url, title: s.title, category: s.category, tier: s.tier, lang: s.lang,
                    enabled: s.enabled, builtin: s.builtin, summarize: s.summarize, stream: s.stream, proxy: s.proxy, cooldownHours: s.cooldownHours,
                    score: s.score, translate: s.translate, brief: s.brief, digest: s.digest, health: s.health,
                })),
            });
        }
        if (method === 'POST' && sub === 'preview') { // 预览：验证+抓取不落库，确认后再走 add
            const body = await readBody(req);
            try {
                const pv = await deps.svc.previewSource({ url: String(body.url || ''), title: body.title, category: body.category });
                return sendJson(res, 200, { ok: true, ...pv });
            }
            catch (e) {
                return sendJson(res, 400, { ok: false, error: String(e?.message || e) });
            }
        }
        if (method === 'POST' && !sub) {
            const body = await readBody(req);
            try {
                const flags = Object.fromEntries(['score', 'translate', 'brief', 'digest'].filter((k) => typeof body[k] === 'boolean').map((k) => [k, body[k]]));
                const src = await deps.svc.addSource({ url: String(body.url || ''), title: body.title, category: body.category, ...flags });
                return sendJson(res, 200, { ok: true, source: { id: src.id, url: src.url, title: src.title } });
            }
            catch (e) {
                return sendJson(res, 400, { ok: false, error: String(e?.message || e) });
            }
        }
        const id = decodeURIComponent((sub || '').split('?')[0]);
        if (method === 'PATCH') {
            const body = await readBody(req);
            if (body.action === 'restore') {
                const ok = await deps.svc.restoreSource?.(id);
                return sendJson(res, ok ? 200 : 404, { ok: !!ok });
            }
            if (body.action === 'retry') {
                const found = await deps.svc.retrySource(id); // 冷却源手动复活：清 cooldownUntil + failStreak
                return sendJson(res, found ? 200 : 404, { ok: found });
            }
            if (typeof body.enabled === 'boolean')
                await deps.svc.setEnabled(id, body.enabled);
            if (typeof body.summarize === 'boolean')
                await deps.svc.setSummarize(id, body.summarize);
            await deps.svc.updateSource(id, body);
            return sendJson(res, 200, { ok: true });
        }
        if (method === 'DELETE') {
            const removed = await deps.svc.removeSource(id);
            return sendJson(res, removed ? 200 : 404, { ok: removed });
        }
        sendJson(res, 405, { ok: false, error: `unsupported ${method} ${sub}` });
    };
}
/** AI 专题：列表/详情/生成/预览/再生成/导出/删除。读操作走 topics/ 目录文件；写操作经 svc。 */
function apiTopics(deps) {
    const activeIds = async () => {
        const p = deps.svc.topicProgress ? await deps.svc.topicProgress().catch(() => undefined) : undefined;
        return { activeId: p?.running ? (p.id || '') : '', queuedIds: p?.queuedIds || [] };
    };
    return async (req, res, sub) => {
        const method = String(req.method || 'GET').toUpperCase();
        const parts = sub.split('/').filter(Boolean); // '' | '<id>' | '<id>/<act>' | 'preview'
        // GET /api/topics —— 列表（generating/queued 懒修复，排除在跑的与在内存队列里的）
        if (method === 'GET' && parts.length === 0) {
            const topics = await listTopics(deps.digestsDir, await activeIds());
            return sendJson(res, 200, { ok: true, topics });
        }
        // POST /api/topics —— 校验后同步落 generating/queued 元数据，fire-and-forget；busy 时进内存队列
        if (method === 'POST' && parts.length === 0) {
            const body = await readBody(req);
            const norm = normalizeTopicParams(body);
            if (!norm.ok)
                return sendJson(res, 400, { ok: false, error: norm.error });
            if (!deps.svc.runTopic)
                return sendJson(res, 501, { ok: false, error: 'topic service unavailable' });
            const r = await deps.svc.runTopic(norm.params, { peakBypass: body.peakBypass === true });
            return sendJson(res, r.ok ? 200 : 409, r);
        }
        // POST /api/topics/preview —— 只读候选预览；不调 LLM、不受生成锁限制；page 翻页入文集
        if (method === 'POST' && parts[0] === 'preview' && parts.length === 1) {
            const body = await readBody(req);
            const norm = normalizeTopicParams(body);
            if (!norm.ok)
                return sendJson(res, 400, { ok: false, error: norm.error });
            if (!deps.svc.previewTopic)
                return sendJson(res, 501, { ok: false, error: 'topic service unavailable' });
            const page = typeof body.page === 'number' ? body.page : 1;
            const filterSourceId = typeof body.filterSourceId === 'string' && body.filterSourceId
                ? body.filterSourceId : undefined;
            const r = await deps.svc.previewTopic(norm.params, page, filterSourceId);
            return sendJson(res, 200, { ok: true, ...r });
        }
        const id = parts[0] || '';
        if (!/^[A-Za-z0-9_-]{4,40}$/.test(id))
            return sendJson(res, 404, { ok: false, error: 'unknown topics endpoint' });
        const act = parts[1] || '';
        // GET /api/topics/:id —— {meta, markdown?}；generating/queued/error 无 markdown，前端渲状态卡
        if (method === 'GET' && !act) {
            const meta = (await listTopics(deps.digestsDir, await activeIds())).find((m) => m.id === id);
            if (!meta)
                return sendJson(res, 404, { ok: false, error: 'not found' });
            // markdown 只要落过盘就返回——重生成/排队/失败期间旧版仍可读，前端按 meta.status 叠状态条
            const markdown = await readFile(join(topicsDirOf(deps.digestsDir), `${id}.md`), 'utf8').catch(() => undefined);
            return sendJson(res, 200, { ok: true, meta, ...(markdown !== undefined ? { markdown } : {}) });
        }
        if (method !== 'POST')
            return sendJson(res, 405, { ok: false, error: `unsupported ${method}` });
        // 写动作与列表同口径：listTopics+activeIds——僵死 generating/queued 先修成 error（可删可再生），真在跑/排队的才挡住
        const metas = await listTopics(deps.digestsDir, await activeIds());
        const meta = metas.find((m) => m.id === id);
        if (!meta)
            return sendJson(res, 404, { ok: false, error: 'not found' });
        if (act === 'regen') { // 覆盖重生成：body 带 keywords=修改专题按新参数重跑，空 body=沿用 meta 参数；generating/queued 行禁用
            if (meta.status === 'generating' || meta.status === 'queued')
                return sendJson(res, 409, { ok: false, error: '生成中/排队中不可重生成' });
            if (!deps.svc.regenTopic)
                return sendJson(res, 501, { ok: false, error: 'topic service unavailable' });
            const body = await readBody(req).catch(() => ({}));
            let params;
            if (Array.isArray(body.keywords)) { // 修改专题提交：整包新参数归一化后落 meta 重跑
                const n = normalizeTopicParams(body);
                if (!n.ok)
                    return sendJson(res, 400, { ok: false, error: n.error });
                params = n.params;
            }
            const r = await deps.svc.regenTopic(id, params, { peakBypass: body.peakBypass === true });
            return sendJson(res, r.ok ? 200 : 409, r);
        }
        if (act === 'delete') { // 前端二次确认已到才到；generating 行禁用；queued 先摘内存队列再删档
            if (meta.status === 'generating')
                return sendJson(res, 409, { ok: false, error: '生成中不可删除' });
            if (meta.status === 'queued')
                deps.svc.dequeueTopic?.(id);
            await deleteTopic(deps.digestsDir, id);
            return sendJson(res, 200, { ok: true });
        }
        if (act === 'export') {
            if (meta.status !== 'done')
                return sendJson(res, 409, { ok: false, error: '仅已完成的专题可导出' });
            const body = await readBody(req);
            const target = (typeof body.dir === 'string' && body.dir.trim()) ? body.dir.trim() : join(dirname(deps.store.path), 'exports');
            try {
                const file = await exportTopic(deps.digestsDir, id, target);
                return sendJson(res, 200, { ok: true, file });
            }
            catch (e) {
                return sendJson(res, 500, { ok: false, error: String(e?.message || e) });
            }
        }
        sendJson(res, 404, { ok: false, error: 'unknown topics endpoint' });
    };
}
function apiOpml(deps) {
    return async (req, res) => {
        const method = String(req.method || 'GET').toUpperCase();
        if (method === 'GET') {
            const opml = await deps.svc.exportOpml();
            res.statusCode = 200;
            res.setHeader('content-type', 'text/xml; charset=utf-8');
            res.setHeader('content-disposition', 'attachment; filename="dsh-rss-news-daily.opml"');
            res.end(opml);
            return;
        }
        if (method === 'POST') {
            const body = await readBody(req, 4 * 1024 * 1024);
            try {
                const r = await deps.svc.importOpml(String(body.opml || ''));
                return sendJson(res, 200, { ok: true, ...r });
            }
            catch (e) {
                return sendJson(res, 400, { ok: false, error: String(e?.message || e) });
            }
        }
        sendJson(res, 405, { ok: false, error: `unsupported ${method}` });
    };
}
function apiPrefs(deps) {
    return async (req, res) => {
        const method = String(req.method || 'GET').toUpperCase();
        if (method === 'GET')
            return sendJson(res, 200, { ok: true, prefs: deps.prefs.get() });
        if (method === 'POST') {
            const body = await readBody(req);
            // 只落显式给出的字段——undefined 会让 normalizePrefs 把已学权重清成默认
            const patch = Object.fromEntries(Object.entries({
                topics: body.topics, keywords: body.keywords,
                bannedKeywords: body.bannedKeywords, sourceWeight: body.sourceWeight,
                proxyUrl: body.proxyUrl, autoTranslate: body.autoTranslate, translateTitleOnly: body.translateTitleOnly,
                showNavEntry: body.showNavEntry, loopGuard: body.loopGuard, backup: body.backup,
                devLog: body.devLog, notifyDesktop: body.notifyDesktop,
                digestOpts: body.digestOpts, subscribedTopics: body.subscribedTopics,
                fontSize: body.fontSize, llmConcurrency: body.llmConcurrency, wide: body.wide,
                contentBlocklist: body.contentBlocklist, stubLimits: body.stubLimits, tokenPrice: body.tokenPrice,
                peak: body.peak, briefTypes: body.briefTypes,
            }).filter(([, v]) => v !== undefined));
            deps.prefs.save(patch);
            // 名单变更后回扫存量：新加词条命中的短正文条目立刻隐藏（删词条不解隐——hidden 可能来自别的途径）
            if (body.contentBlocklist !== undefined)
                await deps.svc?.rescanStubContent?.();
            // 高峰窗口变更：重挂边界定时器；若已在峰外立刻放行挂起任务+补跑欠账
            if (body.peak !== undefined)
                deps.svc?.peakChanged?.();
            // 快报类型整表覆盖写入（UI 之外的直接改表路径）：重挂调度钟
            if (body.briefTypes !== undefined)
                deps.svc?.briefsChanged?.();
            return sendJson(res, 200, { ok: true, prefs: deps.prefs.get() });
        }
        sendJson(res, 405, { ok: false, error: `unsupported ${method}` });
    };
}
/** ?provider= 的在线补单：手写目录 provider（omlx 类本地网关）的 models 清单是配路时刻的
 *  快照——端点删模型/下新模型后快照照旧。仅对用户声明型路由（declared，宿主目录不提供兜底
 *  catalog、清单本就来自端点或手填）走 model discovery 问 {baseURL}/models；答了就用活清单
 *  （已删模型才会消失），任何一步不可用/失败回落配置快照。目录型 provider 不问——在线列表会
 *  冲掉用户在配置里精选的模型子集。 */
const liveSkipLogged = new Set(); // 按 provider+原因只记一次——llm.log 不被开页刷量
/** cordis.patch.yml 窄行解析：providers: → <provider>: → baseURL/api 标量。
 *  文件由 `omlx launch dsh` 等工具生成、缩进稳定——不引 yaml 依赖。 */
function patchProviderScalars(text, provider) {
    const lines = text.split('\n');
    const indent = (l) => l.length - l.trimStart().length;
    const meaningful = (l) => l.trim() !== '' && !l.trim().startsWith('#');
    const scalar = (l) => {
        const v = l.slice(l.indexOf(':') + 1).trim().replace(/\s+#.*$/, '').trim();
        if (!v)
            return undefined;
        const q = v[0];
        return v.length > 1 && (q === '"' || q === "'") && v.endsWith(q) ? v.slice(1, -1) : v;
    };
    const keyRe = new RegExp(`^\\s*${provider.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:\\s*(?:#.*)?$`);
    const pi = lines.findIndex((l) => /^\s*providers:\s*(?:#.*)?$/.test(l));
    if (pi < 0)
        return undefined;
    const pIndent = indent(lines[pi]);
    let ki = -1;
    for (let i = pi + 1; i < lines.length; i++) {
        const l = lines[i];
        if (!meaningful(l))
            continue;
        if (indent(l) <= pIndent)
            break;
        if (keyRe.test(l)) {
            ki = i;
            break;
        }
    }
    if (ki < 0)
        return undefined;
    const kIndent = indent(lines[ki]);
    const out = {};
    for (let j = ki + 1; j < lines.length; j++) {
        const l = lines[j];
        if (!meaningful(l))
            continue;
        if (indent(l) <= kIndent)
            break;
        if (/^\s*baseURL\s*:/.test(l))
            out.baseURL = scalar(l);
        else if (/^\s*api\s*:/.test(l))
            out.api = scalar(l);
    }
    return out;
}
/** settings 服务对第三方插件不可见时，直读 profile 的 cordis.patch.yml 拿
 *  providers.<provider> 的 baseURL/api。候选：本包装在 profile/node_modules
 *  下时 lib/api.js 上三级即 profile 根；否则扫 <dshHome>/profiles/*。 */
async function patchProviderEntry(provider) {
    const candidates = [];
    try {
        // fileURLToPath(URL('.')) 本身就是模块目录（lib/）——此前又叠了一层 dirname
        // 把候选顶到了 profiles/ 根（死路径）；lib 上三级 = profile 根
        candidates.push(join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..', 'cordis.patch.yml'));
    }
    catch { /* 非 file: 模块时忽略 */ }
    try {
        const dshHome = process.env.DSH_HOME || join(process.env.HOME || homedir(), '.dsh');
        for (const prof of await readdir(join(dshHome, 'profiles')))
            candidates.push(join(dshHome, 'profiles', prof, 'cordis.patch.yml'));
    }
    catch { /* profiles 目录不存在 */ }
    for (const file of candidates) {
        const text = await readFile(file, 'utf8').catch(() => '');
        const entry = text ? patchProviderScalars(text, provider) : undefined;
        if (entry?.baseURL)
            return entry;
    }
    return undefined;
}
async function listLiveModels(deps, runtime, provider) {
    const skip = (reason) => {
        const key = `${provider}:${reason}`;
        if (!liveSkipLogged.has(key)) {
            liveSkipLogged.add(key);
            deps.bootMark?.(`llm-live skip ${provider}: ${reason}`);
        }
        return undefined;
    };
    if (typeof runtime.listConfigurableProviders !== 'function' || typeof runtime.discoverModels !== 'function')
        return skip('no discovery api');
    const settings = deps.getSettings?.();
    const readNs = (ns) => settings?.get?.(ns) ?? settings?.section?.(ns);
    try {
        const entry = runtime.listConfigurableProviders().find((e) => e.provider === provider);
        if (!entry?.declared)
            return undefined; // 目录型 provider：配置清单即精选子集，不问端点
        let profile = readNs(entry.settingsNs);
        for (const seg of entry.settingsPath)
            profile = profile?.[seg];
        let { baseURL, api } = (profile ?? {});
        if (!baseURL) { // settings 服务拿不到 → 直读 profile 的 cordis.patch.yml
            const patch = await patchProviderEntry(provider);
            baseURL = patch?.baseURL;
            api ??= patch?.api;
        }
        if (!baseURL)
            return skip('no baseURL via settings or patch');
        const ids = (await runtime.discoverModels(entry.settingsNs, { provider, baseURL, api }, AbortSignal.timeout(4_000))).map((m) => m.id);
        if (ids.length === 0)
            return skip('endpoint listed zero models');
        return ids;
    }
    catch (e) {
        return skip(`discover failed: ${(e instanceof Error ? e.message : String(e)).slice(0, 120)}`);
    }
}
/** 保存的模型不在路由声明清单（runtime.listModels）时补登 cordis.patch.yml——
 *  在线发现会把"端点已加载但 pi-ai 未声明"的模型放进下拉，选了必 UNKNOWN_MODEL。
 *  pendingRestart：已写入/已存在但 runtime 不可见，重启生效；undeclared：写不进去的原因。 */
async function declareIfMissing(runtime, provider, model) {
    try {
        const declared = await runtime.listModels(provider).then((ms) => ms.map((m) => m.id)).catch(() => undefined);
        if (declared?.includes(model))
            return {};
        const r = await declareModelEntry(provider, model);
        if (r.kind === 'written' || r.kind === 'exists')
            return { pendingRestart: true };
        return { undeclared: r.detail };
    }
    catch (e) {
        return { undeclared: (e instanceof Error ? e.message : String(e)).slice(0, 120) };
    }
}
/** /api/llm：GET 列 provider（?provider=p 时列其 model）；POST 设/清 UI 模型覆盖 */
function apiLlm(deps) {
    return async (req, res) => {
        const method = String(req.method || 'GET').toUpperCase();
        const runtime = deps.getLlm?.();
        const ui = deps.prefs.get().llm;
        const cfg = deps.configLlm;
        const effective = ui?.provider && ui?.model ? 'ui' : (cfg?.provider && cfg?.model ? 'config' : 'auto');
        const current = effective === 'ui' ? ui : effective === 'config' ? cfg : { provider: '', model: '' };
        if (method === 'GET') {
            if (!runtime)
                return sendJson(res, 200, { ok: true, available: false, providers: [], models: [], current, effective });
            const u = new URL(req.url || '', 'http://x');
            const provider = u.searchParams.get('provider') || '';
            const providers = runtime.listProviders().map((p) => ({ id: p.id }));
            let models = [];
            if (provider) {
                models = (await listLiveModels(deps, runtime, provider))
                    ?? (await runtime.listModels(provider).catch(() => [])).map((m) => m.id);
            }
            // 待重启判定：已选模型不在 runtime 声明清单——多半是补登的条目等重启生效（也可能是配置失效）
            const pendingCheck = async (route) => {
                if (!route?.provider || !route.model)
                    return false;
                const declared = await runtime.listModels(route.provider).then((ms) => ms.map((m) => m.id)).catch(() => undefined);
                return declared !== undefined && !declared.includes(route.model);
            };
            const pending = {};
            if (await pendingCheck(effective === 'ui' ? ui : effective === 'config' ? cfg : undefined))
                pending.llm = true;
            if (await pendingCheck(deps.prefs.get().translateLlm))
                pending.translate = true;
            return sendJson(res, 200, { ok: true, available: true, providers, models, current, effective, ...(pending.llm || pending.translate ? { pending } : {}) });
        }
        if (method === 'POST') {
            const body = await readBody(req);
            const provider = String(body.provider || '').trim();
            const model = String(body.model || '').trim();
            const extra = provider && model && runtime ? await declareIfMissing(runtime, provider, model) : {};
            if (body.scope === 'translate') {
                if (provider && model)
                    deps.prefs.save({ translateLlm: { provider, model } });
                else
                    deps.prefs.save({ translateLlm: undefined });
                deps.probeLlmEffort?.(); // 翻译路由变了：后台探测是否需要生成 effort 配置
                return sendJson(res, 200, { ok: true, translateLlm: deps.prefs.get().translateLlm, ...extra });
            }
            if (provider && model)
                deps.prefs.save({ llm: { provider, model } });
            else
                deps.prefs.save({ llm: undefined }); // 空对 = 清除覆盖回自动
            deps.probeLlmEffort?.(); // 日报路由是翻译的回落——同样复探
            return sendJson(res, 200, { ok: true, llm: deps.prefs.get().llm, ...extra });
        }
        sendJson(res, 405, { ok: false, error: `unsupported ${method}` });
    };
}
async function serveStatic(res, rel) {
    const webDir = join(fileURLToPath(new URL('.', import.meta.url)), 'web');
    const safe = rel.split('?')[0].replace(/^\/+|\.{2,}/g, '') || 'index.html';
    const file = join(webDir, safe);
    try {
        const body = await readFile(file);
        res.statusCode = 200;
        res.setHeader('content-type', MIME[file.slice(file.lastIndexOf('.'))] || 'application/octet-stream');
        res.end(body);
    }
    catch {
        res.statusCode = 404;
        res.end('not found');
    }
}
/** 注册阅读器全部路由；返回 disposer。MOUNT 于 ctx.inject(['webServer']) 内调用。 */
export function mountApi(ws, deps) {
    const disposers = [];
    let firstReqMarked = false;
    const guard = (fn) => (req, res) => {
        if (!firstReqMarked) {
            firstReqMarked = true;
            deps.bootMark?.(`first request: ${req.url}`);
        }
        if (!sameSite(req)) {
            res.statusCode = 403;
            res.end('forbidden');
            return Promise.resolve();
        }
        deps.onApiHit?.(); // 任何请求都算页面活跃——空闲判定（integrity_check 避让）据此
        return Promise.resolve(fn(req, res)).catch((e) => sendJson(res, 500, { ok: false, error: String(e) }));
    };
    // 静态页（exact 匹配目录入口 + prefix 资源）
    disposers.push(ws.register({ kind: 'exact', path: `${BASE}/`, handler: guard((_q, r) => { deps.bootMark?.('index.html served'); serveStatic(r, 'index.html'); }) }));
    disposers.push(ws.register({ kind: 'exact', path: BASE, handler: guard((_q, r) => serveStatic(r, 'index.html')) }));
    // 宿主 prefix 语义 = 精确命中 p 或 p/<x>；注册必须不带尾斜杠（否则要求双斜杠才中）
    disposers.push(ws.register({ kind: 'prefix', path: `${BASE}/web`, handler: guard((q, r) => serveStatic(r, (q.url || '').replace(`${BASE}/web/`, ''))) }));
    // JSON API
    disposers.push(ws.register({ kind: 'exact', path: `${BASE}/api/items`, handler: guard(apiItems(deps)) }));
    disposers.push(ws.register({ kind: 'prefix', path: `${BASE}/api/archive`, handler: guard(apiArchive(deps)) }));
    disposers.push(ws.register({ kind: 'prefix', path: `${BASE}/api/digest`, handler: guard((q, r) => apiDigest(deps)(q, r, ((q.url || '').split('/').pop() || '').split('?')[0] || zonedDayKey(new Date(), deps.timezone))) }));
    disposers.push(ws.register({ kind: 'exact', path: `${BASE}/api/digest`, handler: guard((q, r) => apiDigest(deps)(q, r, zonedDayKey(new Date(), deps.timezone))) }));
    disposers.push(ws.register({ kind: 'exact', path: `${BASE}/api/digest-stop`, handler: guard(async (q, r) => { if (q.method !== 'POST') {
            r.statusCode = 405;
            r.end();
            return;
        } sendJson(r, 200, { ok: true, result: await deps.svc.stopDigest?.() }); }) }));
    // 今日快报列表：类型 CRUD + 读取（all=各类型合并/单类型文件）+ 手动生成
    disposers.push(ws.register({ kind: 'exact', path: `${BASE}/api/brief-types`, handler: guard((q, r) => apiBriefTypes(deps)(q, r, '')) }));
    disposers.push(ws.register({ kind: 'prefix', path: `${BASE}/api/brief-types`, handler: guard((q, r) => apiBriefTypes(deps)(q, r, (q.url || '').replace(`${BASE}/api/brief-types`, '').replace(/^\//, '').split('?')[0])) }));
    disposers.push(ws.register({ kind: 'exact', path: `${BASE}/api/briefs`, handler: guard(apiBriefs(deps)) }));
    disposers.push(ws.register({ kind: 'exact', path: `${BASE}/api/brief-run`, handler: guard(async (q, r) => {
            if (q.method !== 'POST') {
                r.statusCode = 405;
                r.end();
                return;
            }
            const body = await readBody(q).catch(() => ({}));
            if (!deps.svc.runBriefNow)
                return sendJson(r, 501, { ok: false, error: 'brief runner unavailable' });
            sendJson(r, 200, deps.svc.runBriefNow(body.type || 'all', { holdInPeak: body.holdInPeak === true, peakBypass: body.peakBypass === true }));
        }) }));
    disposers.push(ws.register({ kind: 'exact', path: `${BASE}/api/feedback`, handler: guard(apiFeedback(deps)) }));
    disposers.push(ws.register({ kind: 'exact', path: `${BASE}/api/sources`, handler: guard((q, r) => apiSources(deps)(q, r, '')) }));
    disposers.push(ws.register({ kind: 'exact', path: `${BASE}/api/views`, handler: guard((_q, r) => sendJson(r, 200, { ok: true, views: deps.listViews?.() ?? [] })) }));
    disposers.push(ws.register({ kind: 'prefix', path: `${BASE}/api/sources`, handler: guard((q, r) => apiSources(deps)(q, r, (q.url || '').replace(`${BASE}/api/sources`, '').replace(/^\//, ''))) }));
    // AI 专题：prefix 一条覆盖 /topics、/topics/preview、/topics/<id>/<act>
    disposers.push(ws.register({ kind: 'prefix', path: `${BASE}/api/topics`, handler: guard((q, r) => apiTopics(deps)(q, r, (q.url || '').replace(`${BASE}/api/topics`, '').replace(/^\//, '').split('?')[0])) }));
    disposers.push(ws.register({ kind: 'exact', path: `${BASE}/api/topic-progress`, handler: guard(async (_q, r) => sendJson(r, 200, { ok: true, ...(await deps.svc.topicProgress?.() ?? { running: false, done: 0, total: 0 }) })) }));
    disposers.push(ws.register({ kind: 'exact', path: `${BASE}/api/topic-stop`, handler: guard(async (q, r) => { if (q.method !== 'POST') {
            r.statusCode = 405;
            r.end();
            return;
        } const b = await readBody(q).catch(() => ({})); sendJson(r, 200, { ok: true, result: await deps.svc.stopTopic?.(typeof b.id === 'string' ? b.id : undefined) }); }) }));
    disposers.push(ws.register({ kind: 'exact', path: `${BASE}/api/opml`, handler: guard(apiOpml(deps)) }));
    disposers.push(ws.register({ kind: 'exact', path: `${BASE}/api/opml-export`, handler: guard(async (_q, r) => {
            // guest webview 会话禁了 will-download——文件落盘是插件侧唯一可靠的"下载"
            const { writeFile, mkdir } = await import('node:fs/promises');
            const { join, dirname } = await import('node:path');
            const dir = join(dirname(deps.store.path), 'exports');
            await mkdir(dir, { recursive: true });
            const file = join(dir, `dsh-rss-news-daily-sources-${new Date().toISOString().slice(0, 10)}.opml`);
            await writeFile(file, await deps.svc.exportOpml(), 'utf8');
            sendJson(r, 200, { ok: true, path: file });
        }) }));
    disposers.push(ws.register({ kind: 'exact', path: `${BASE}/api/prefs`, handler: guard(apiPrefs(deps)) }));
    // 手动备份：rss-backup-<stamp>.zip（store.db 快照 + digests/ + prefs.json 单文件打包）
    disposers.push(ws.register({ kind: 'exact', path: `${BASE}/api/backup`, handler: guard(async (_q, r) => {
            const b = deps.prefs.get().backup;
            if (!b?.dir) {
                sendJson(r, 400, { ok: false, error: '先在设置里填备份文件夹' });
                return;
            }
            try {
                const file = await runBackupZip(dirname(deps.store.path), deps.store, backupDirOf(b.dir), b.keep ?? 7);
                sendJson(r, 200, { ok: true, file });
            }
            catch (e) {
                sendJson(r, 500, { ok: false, error: String(e?.message || e) });
            }
        }) }));
    // 恢复：先停在跑任务（抓取/翻译/评分/日报生成）→ 解 zip → 热替换库+设置+日报，免重启
    disposers.push(ws.register({ kind: 'exact', path: `${BASE}/api/restore`, handler: guard(async (q, r) => {
            if (q.method !== 'POST') {
                r.statusCode = 405;
                r.end();
                return;
            }
            const body = await readBody(q);
            if (!body.path?.trim()) {
                sendJson(r, 400, { ok: false, error: 'path required' });
                return;
            }
            // 只吃本插件备份包（audit P2 纵深防御）：扩展名门控拦掉任意文件路径探测；真正解析校验在 stageRestore
            if (!/\.zip$/i.test(body.path.trim())) {
                sendJson(r, 400, { ok: false, error: '备份文件必须是 .zip' });
                return;
            }
            const dataDir = dirname(deps.store.path);
            try {
                // 1) 在飞任务全部叫停，等它们真正退出（写库的动作不能与换库并发）
                await Promise.all([
                    deps.svc.cancelFetch?.().catch(() => undefined),
                    deps.svc.stopDigest?.().catch(() => undefined),
                    deps.svc.stopTopic?.().catch(() => undefined),
                ]);
                const waitStop = async (prog) => {
                    if (!prog)
                        return true;
                    for (let i = 0; i < 100; i++) {
                        const p = await prog().catch(() => ({ running: false }));
                        if (!p?.running)
                            return true;
                        await new Promise((s) => setTimeout(s, 300));
                    }
                    return false;
                };
                const stopped = await Promise.all([
                    waitStop(deps.svc.fetchProgress?.bind(deps.svc)),
                    waitStop(deps.svc.digestProgress?.bind(deps.svc)),
                    waitStop(deps.svc.topicProgress?.bind(deps.svc)),
                ]);
                if (!stopped.every(Boolean)) {
                    sendJson(r, 409, { ok: false, error: '任务停止超时，请稍后再试' });
                    return;
                }
                // 2) 解包到 .restore-pending/（boot 兜底路径也走这里）
                const staged = await stageRestore(dataDir, body.path.trim());
                const pending = join(dataDir, '.restore-pending');
                const st = deps.store;
                if (st.restoreFrom && existsSync(join(pending, 'store.db'))) {
                    // 3) 热恢复：库整体替换重载、prefs 重读、日报目录替换
                    await st.restoreFrom(join(pending, 'store.db'));
                    const pp = join(pending, 'prefs.json');
                    if (existsSync(pp)) {
                        await copyFile(pp, join(dataDir, 'prefs.json'));
                        deps.prefs.load?.();
                    }
                    const pd = join(pending, 'digests');
                    if (existsSync(pd)) {
                        await rm(join(dataDir, 'digests'), { recursive: true, force: true });
                        await cp(pd, join(dataDir, 'digests'), { recursive: true });
                    }
                    await rm(pending, { recursive: true, force: true });
                    sendJson(r, 200, { ok: true, ...staged });
                }
                else {
                    // 无热恢复能力的 store：留在 pending，重启生效
                    sendJson(r, 200, { ok: true, ...staged, needsRestart: true });
                }
            }
            catch (e) {
                sendJson(r, 400, { ok: false, error: String(e?.message || e) });
            }
        }) }));
    disposers.push(ws.register({ kind: 'exact', path: `${BASE}/api/loopguard`, handler: guard(async (_q, r) => {
            const nm = dirname(fileURLToPath(new URL('../', import.meta.url))); // 包根的上级 = node_modules/
            const installed = existsSync(join(nm, 'dsh-loop-recover', 'package.json'));
            let enabled = false;
            if (installed) {
                try {
                    const profPkg = JSON.parse(await readFile(join(nm, '..', 'package.json'), 'utf8'));
                    enabled = (profPkg.dsh?.profile?.bundles ?? []).includes('dsh-loop-recover');
                    const patch = await readFile(join(nm, '..', 'cordis.patch.yml'), 'utf8').catch(() => '');
                    // 按条目块判断：disabled 必须落在 loop-recover 自己的块里（下一条目的 disabled 会误伤）
                    const block = patch.split(/^- id:/m).find((b) => /^\s*loop-recover\b/.test(b));
                    if (block && /disabled:\s*true/.test(block))
                        enabled = false;
                }
                catch { /* 读不到 profile 则按未启用 */ }
            }
            sendJson(r, 200, { ok: true, installed, enabled, pref: deps.prefs.get().loopGuard ?? null, active: loopDetectStatus() === 'active' });
        }) }));
    // 系统目录选择：借宿主 directoryPicker 的 native 能力弹一次 OS 对话框；
    // browse 能力只有逐级浏览原语、无单次 pick，远程部署降级为手动输入
    disposers.push(ws.register({ kind: 'exact', path: `${BASE}/api/pick-dir`, handler: guard(async (q, r) => {
            if (q.method !== 'POST') {
                r.statusCode = 405;
                r.end();
                return;
            }
            const cap = deps.getDirectoryPicker?.()?.capability?.();
            if (cap?.kind !== 'native' || typeof cap.pick !== 'function') {
                sendJson(r, 200, { ok: true, supported: false, path: null });
                return;
            }
            try {
                const path = await cap.pick(AbortSignal.timeout(300_000));
                sendJson(r, 200, { ok: true, supported: true, path });
            }
            catch (e) {
                sendJson(r, 200, { ok: true, supported: true, path: null, error: String(e?.message || e) });
            }
        }) }));
    // 开发日志：状态查询 + 系统文件管理器打开日志目录（路径固定为插件数据目录下的 devlog/，不接受外部输入）
    disposers.push(ws.register({ kind: 'exact', path: `${BASE}/api/devlog`, handler: guard(async (_q, r) => {
            const dir = deps.devlogDir;
            const enabled = deps.prefs.get().devLog === true;
            let files = [];
            if (dir && existsSync(dir)) {
                const names = (await readdir(dir).catch(() => [])).filter((n) => n.startsWith('dev-') && n.endsWith('.jsonl')).sort().reverse().slice(0, 7);
                files = await Promise.all(names.map(async (name) => {
                    const st = await stat(join(dir, name)).catch(() => null);
                    return { name, size: st?.size ?? 0, mtime: st ? new Date(st.mtimeMs).toISOString() : '' };
                }));
            }
            sendJson(r, 200, { ok: true, enabled, dir: dir ?? null, files });
        }) }));
    disposers.push(ws.register({ kind: 'exact', path: `${BASE}/api/devlog/open`, handler: guard(async (q, r) => {
            if (q.method !== 'POST') {
                r.statusCode = 405;
                r.end();
                return;
            }
            const dir = deps.devlogDir;
            if (!dir)
                return sendJson(r, 200, { ok: false, error: 'devlog dir not configured' });
            try {
                await mkdir(dir, { recursive: true });
                const p = platform();
                const [cmd, args] = p === 'darwin' ? ['open', [dir]]
                    : p === 'win32' ? ['explorer.exe', [dir]]
                        : ['xdg-open', [dir]];
                const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
                child.unref();
                child.once('error', (e) => sendJson(r, 200, { ok: false, error: String(e) }));
                child.once('spawn', () => sendJson(r, 200, { ok: true }));
            }
            catch (e) {
                sendJson(r, 200, { ok: false, error: String(e?.message || e) });
            }
        }) }));
    disposers.push(ws.register({ kind: 'exact', path: `${BASE}/api/llm`, handler: guard(apiLlm(deps)) }));
    disposers.push(ws.register({ kind: 'exact', path: `${BASE}/api/schedule`, handler: guard(async (q, r) => {
            const method = String(q.method || 'GET').toUpperCase();
            const ui = deps.prefs.get().schedule;
            const def = deps.configSchedule ?? { digestTimes: [], fetchTimes: [] };
            if (method === 'GET') {
                return sendJson(r, 200, { ok: true, effective: ui ? 'ui' : 'config', schedule: ui ?? def });
            }
            if (method === 'POST') {
                const body = await readBody(q);
                if (body.clear)
                    deps.prefs.save({ schedule: undefined });
                else {
                    deps.prefs.save({ schedule: {
                            digestTimes: Array.isArray(body.digestTimes) ? body.digestTimes : [],
                            fetchTimes: Array.isArray(body.fetchTimes) ? body.fetchTimes : [],
                            ...(typeof body.intervalMinutes === 'number' && body.intervalMinutes > 0 ? { intervalMinutes: body.intervalMinutes } : {}),
                            ...(typeof body.onStartup === 'boolean' ? { onStartup: body.onStartup } : {}),
                        } });
                }
                return sendJson(r, 200, { ok: true, schedule: deps.prefs.get().schedule ?? def });
            }
            sendJson(r, 405, { ok: false, error: `unsupported ${method}` });
        }) }));
    disposers.push(ws.register({ kind: 'exact', path: `${BASE}/api/tune`, handler: guard(async (q, r) => {
            const body = await readBody(q);
            const res2 = parseTune(String(body.text || ''), deps.prefs.get());
            if (res2.ok && res2.patch) {
                deps.prefs.applyTune(String(body.text || ''), res2.actions.map((a) => `${a.kind}:${a.target}`), res2.patch);
            }
            sendJson(r, res2.ok ? 200 : 400, { ok: res2.ok, error: res2.error, actions: res2.actions.map((a) => `${a.kind}:${a.target}${a.factor ? `×${a.factor}` : ''}`), prefs: deps.prefs.get() });
        }) }));
    const postOnly = (q) => String(q.method || 'GET').toUpperCase() === 'POST';
    disposers.push(ws.register({ kind: 'exact', path: `${BASE}/api/fetch`, handler: guard(async (q, r) => {
            if (!postOnly(q))
                return sendJson(r, 405, { ok: false, error: 'use POST' });
            const body = await readBody(q);
            // fire-and-forget：autoTranslate 串行翻译远超 HTTP 超时,立即返回+前端轮询 /fetch-progress
            // merged 透出：同 id 'fetch' 在跑/在排（非挂起）时本次请求被 dup 合并
            const tl = await deps.svc.taskList?.().catch(() => undefined);
            const merged = !!tl && (tl.running.some((t) => t.id === 'fetch') || tl.waiting.some((t) => t.id === 'fetch' && !t.held));
            deps.svc.runFetch(!!body?.force, !!body?.onlyFailed, { source: body?.source, category: body?.category })
                .catch(() => { });
            sendJson(r, 200, { ok: true, started: true, ...(merged ? { merged: true } : {}) });
        }) }));
    disposers.push(ws.register({ kind: 'exact', path: `${BASE}/api/digests/clear`, handler: guard(async (q, r) => {
            if (!postOnly(q))
                return sendJson(r, 405, { ok: false, error: 'use POST' });
            const { readdir, unlink } = await import('node:fs/promises');
            let deleted = 0;
            let files;
            try {
                files = await readdir(deps.digestsDir);
            }
            catch (e) {
                if (e.code === 'ENOENT')
                    files = [];
                else
                    throw e;
            }
            for (const f of files) {
                if (!f.endsWith('.md'))
                    continue; // 只清日报/快报,index.json 等保留
                await unlink(join(deps.digestsDir, f));
                deleted += 1;
            }
            // 自定义快报类型的文件在 briefs/ 子目录——漏清会让合并视图继续显示已删快报的旧节
            const briefFiles = await readdir(join(deps.digestsDir, 'briefs')).catch(() => []);
            for (const f of briefFiles) {
                if (!f.endsWith('.md'))
                    continue;
                await unlink(join(deps.digestsDir, 'briefs', f));
                deleted += 1;
            }
            sendJson(r, 200, { ok: true, deleted });
        }) }));
    disposers.push(ws.register({ kind: 'exact', path: `${BASE}/api/items/clear`, handler: guard(async (q, r) => {
            if (!postOnly(q))
                return sendJson(r, 405, { ok: false, error: 'use POST' });
            const deleted = await deps.store.clearItems();
            deps.store.meta.lastFetchAdded = 0; // 上轮新增计数同步归零
            await deps.store.save();
            sendJson(r, 200, { ok: true, deleted });
        }) }));
    disposers.push(ws.register({ kind: 'exact', path: `${BASE}/api/fetch-progress`, handler: guard(async (_q, r) => sendJson(r, 200, { ok: true, ...(await deps.svc.fetchProgress?.() ?? { running: false, done: 0, total: 0 }) })) }));
    disposers.push(ws.register({ kind: 'exact', path: `${BASE}/api/digest-progress`, handler: guard(async (_q, r) => sendJson(r, 200, { ok: true, ...(await deps.svc.digestProgress?.() ?? { running: false, done: 0, total: 0 }) })) }));
    // 全局任务队列：悬停提示渲染全部在跑/排队任务；task-cancel 按 id 取消（waiting 撤队 / running abort）
    disposers.push(ws.register({ kind: 'exact', path: `${BASE}/api/tasks`, handler: guard(async (_q, r) => sendJson(r, 200, { ok: true, ...(await deps.svc.taskList?.() ?? { limit: 1, running: [], waiting: [] }) })) }));
    disposers.push(ws.register({ kind: 'exact', path: `${BASE}/api/task-cancel`, handler: guard(async (q, r) => {
            if (!postOnly(q))
                return sendJson(r, 405, { ok: false, error: 'use POST' });
            const body = await readBody(q);
            if (!body?.id)
                return sendJson(r, 400, { ok: false, error: 'missing id' });
            sendJson(r, 200, { ok: true, result: await deps.svc.cancelTask?.(body.id) ?? { ok: false } });
        }) }));
    disposers.push(ws.register({ kind: 'exact', path: `${BASE}/api/fetch-test`, handler: guard(async (q, r) => {
            const u = new URL(q.url || '/', 'http://x').searchParams;
            const url = u.get('url') || '';
            if (!/^https?:\/\//.test(url)) {
                sendJson(r, 400, { ok: false, error: '需要 http(s) URL' });
                return;
            }
            const pv = u.get('proxy');
            const res = await deps.svc.testFetch(url, pv === '1' || pv === 'true' ? true : undefined);
            sendJson(r, 200, { ok: !('error' in res) || res.error === undefined, ...res });
        }) }));
    disposers.push(ws.register({ kind: 'exact', path: `${BASE}/api/fetch-cancel`, handler: guard(async (q, r) => { if (q.method !== 'POST') {
            r.statusCode = 405;
            r.end();
            return;
        } sendJson(r, 200, { ok: true, result: await deps.svc.cancelFetch?.() }); }) }));
    disposers.push(ws.register({ kind: 'exact', path: `${BASE}/api/digest-run`, handler: guard(async (q, r) => {
            if (!postOnly(q))
                return sendJson(r, 405, { ok: false, error: 'use POST' });
            const body = await readBody(q);
            const day = /^\d{4}-\d{2}-\d{2}$/.test(body?.day || '') ? body.day : undefined;
            // fire-and-forget：大 digestItems 下 LLM 全链路远超 HTTP 请求超时，
            // 改为立即返回 + 前端轮询 /digest-progress 收尾；peakBypass=高峰「仍执行」
            deps.runDigest(!!body?.force, day, { peakBypass: body?.peakBypass === true }).catch(() => { });
            sendJson(r, 200, { ok: true, started: true });
        }) }));
    // P7 导出/导入：NDJSON 流式 bundle + .db 快照
    disposers.push(ws.register({ kind: 'exact', path: `${BASE}/api/export`, handler: guard(async (q, r) => {
            const st = deps.store;
            if (!st.exportNdjson)
                return sendJson(r, 400, { ok: false, error: 'sqlite backend required' });
            const u = new URL(q.url || '', 'http://x');
            const kind = u.searchParams.get('kind') || 'ndjson'; // ndjson | db
            const scope = (u.searchParams.get('scope') || 'all');
            const dir = join(dirname(deps.store.path), 'exports');
            const file = join(dir, kind === 'db' ? `store-${Date.now()}.db` : `rss-export-${Date.now()}.ndjson`);
            if (kind === 'db') {
                st.snapshot(file);
                return sendJson(r, 200, { ok: true, file });
            }
            const n = await st.exportNdjson(file, deps.digestsDir, scope);
            sendJson(r, 200, { ok: true, file, items: n });
        }) }));
    disposers.push(ws.register({ kind: 'exact', path: `${BASE}/api/import`, handler: guard(async (q, r) => {
            if (q.method !== 'POST') {
                r.statusCode = 405;
                r.end();
                return;
            }
            const st = deps.store;
            if (!st.importNdjson)
                return sendJson(r, 400, { ok: false, error: 'sqlite backend required' });
            const body = await readBody(q);
            if (!body.path)
                return sendJson(r, 400, { ok: false, error: 'path required' });
            // 只吃 NDJSON 导出（audit P2）：前端无此入口、路径全凭请求给定——扩展名门控防任意文件被当 NDJSON 解析
            if (!/\.(ndjson|jsonl)$/i.test(body.path))
                return sendJson(r, 400, { ok: false, error: '导入文件必须是 .ndjson/.jsonl' });
            const counts = await st.importNdjson(body.path, deps.digestsDir);
            sendJson(r, 200, { ok: true, ...counts });
        }) }));
    disposers.push(ws.register({ kind: 'exact', path: `${BASE}/api/status`, handler: guard((q, r) => {
            if (new URL(q.url || '', 'http://x').searchParams.get('act') === '1')
                deps.onGesture?.();
            sendJson(r, 200, { ok: true, ...deps.svc.status() });
        }) }));
    return () => disposers.forEach((d) => d());
}
//# sourceMappingURL=api.js.map