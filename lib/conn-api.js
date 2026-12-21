/**
 * 认证连接 API：全部 JSON 端点经 connection.fetch exact 路由暴露。
 * 宿主在分发前完成 owner 认证 + Origin/Host 检查（非 owner 一律 403），
 * webServer 因此只服务静态页面——本文件是阅读器唯一数据面。
 *
 * 实现形状：业务 handler 复用 api.ts 的 legacy (req,res) 工厂一字不动，
 * 本层负责 Request/Response ↔ legacy 适配、exact 路由无路径参数的
 * action/id 分派翻译，以及补充防线（sec-fetch-site + 强制 JSON content-type）。
 */
import { existsSync } from 'node:fs';
import { copyFile, cp, mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { platform } from 'node:os';
import { fileURLToPath } from 'node:url';
import { apiItems, apiArchive, apiDigest, apiBriefTypes, apiBriefs, apiFeedback, apiSources, apiTopics, apiOpml, apiPrefs, apiLlm, readBody, } from './api.js';
import { zonedDayKey, isValidDayKey } from './core/time.js';
import { loopDetectStatus } from './dsh-llm.js';
import { backupDirOf, runBackupZip, stageRestore } from './backup.js';
import { parseTune } from './core/tune.js';
const NS = '/api/rss-news-daily';
/** exports/ 留存：自动导出产物（store-*.db 快照可达 GB 级）无界增长——
    每次导出后只留最新 10 个同前缀文件（audit-r7）。文件名带时间戳，字典序即新→旧。 */
const EXPORT_KEEP = 10;
async function pruneExports(dir) {
    const names = (await readdir(dir).catch(() => []))
        .filter((n) => /^(rss-export-|store-|dsh-rss-news-daily-sources-)/.test(n))
        .sort().reverse();
    for (const old of names.slice(EXPORT_KEEP))
        await rm(join(dir, old), { force: true }).catch(() => { });
}
function jsonResponse(value, status = 200) {
    return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
}
/** legacy Req  shim：body 预读成单 chunk，on('data'/'end') 按注册序微任务回放。
 *  readBody 同步注册全部监听器，微任务序保证 data 先于 end。 */
function legacyReq(request, body, method, url) {
    const u = new URL(request.url);
    const headers = {};
    request.headers.forEach((v, k) => { headers[k] = v; });
    return {
        method: method ?? request.method,
        url: url ?? (u.pathname + u.search),
        headers,
        on(ev, cb) {
            if (ev === 'data') {
                if (body.length)
                    queueMicrotask(() => cb(body));
            }
            else if (ev === 'end')
                queueMicrotask(() => cb());
        },
    };
}
function legacyRes() {
    const headers = new Headers();
    let body;
    const res = {
        statusCode: 200,
        setHeader(k, v) { headers.set(k, v); },
        end(b) { body = b; },
    };
    return {
        res,
        response: () => new Response(body ?? null, { status: res.statusCode, headers }),
    };
}
/** 以 legacy 形状调用一个 handler：method/url 可被分派层改写，body 可预读传入。 */
async function invoke(request, handler, opts = {}) {
    const body = opts.body ?? Buffer.from(await request.arrayBuffer());
    const req = legacyReq(request, body, opts.method, opts.url);
    const { res, response } = legacyRes();
    await handler(req, res);
    return response();
}
/** 注册全部认证 JSON 路由；返回 disposer。MOUNT 于 ctx.inject(['connection']) 内调用。 */
export function mountConnApi(conn, deps) {
    const disposers = [];
    let firstReqMarked = false;
    /** 每路由统一防线：心跳打点 → sec-fetch-site 补充检查 → POST 强制 JSON content-type → 错误兜底。
     *  认证/授权由宿主 connection 层完成（owner-only），这里是纵深补充。 */
    const wrap = (methods, handler) => async (request) => {
        if (!firstReqMarked) {
            firstReqMarked = true;
            deps.bootMark?.(`first authed request: ${new URL(request.url).pathname}`);
        }
        // exact 路由按 methods 白名单 owning——生产里非 owner 方法落回 shared-channel；
        // 这里补一道 405 对齐语义（直连 handler 的调用面与生产一致）
        if (!methods.includes(request.method))
            return jsonResponse({ ok: false, error: `unsupported ${request.method}` }, 405);
        const site = (request.headers.get('sec-fetch-site') || '').toLowerCase();
        if (site === 'cross-site' || site === 'same-site')
            return new Response('forbidden', { status: 403 });
        if (request.method === 'POST' && !(request.headers.get('content-type') || '').includes('application/json')) {
            return jsonResponse({ ok: false, error: 'POST requires application/json' }, 415);
        }
        deps.onApiHit?.();
        try {
            return await handler(request);
        }
        catch (e) {
            return jsonResponse({ ok: false, error: String(e?.message || e) }, 500);
        }
    };
    const reg = (path, methods, handler) => {
        disposers.push(conn.fetch.register({ path: `${NS}${path}`, methods, requestBody: 'buffered', fetch: wrap(methods, handler) }));
    };
    /** legacy 直挂：handler 工厂产出 (req,res) 形态，exact 路由无路径参数的从 query/body 翻译。 */
    const direct = (legacy) => (request) => invoke(request, legacy);
    /** POST body JSON 解析：畸形 → 400（裸 JSON.parse 抛进 wrap 兜底会变 500，语义不对）；
     *  顶层必须是对象——'null'/123 这类合法 JSON 的 .action 访问会 TypeError，同样该落 400 而非 500（audit-r19） */
    const tryJson = (body) => {
        try {
            const v = JSON.parse(body.toString('utf8') || '{}');
            if (typeof v !== 'object' || v === null || Array.isArray(v))
                return { ok: false, res: jsonResponse({ ok: false, error: 'invalid JSON body' }, 400) };
            return { ok: true, v: v };
        }
        catch {
            return { ok: false, res: jsonResponse({ ok: false, error: 'invalid JSON body' }, 400) };
        }
    };
    // ---- 纯平移：handler 内部自做方法/参数分发 ----
    reg('/items', ['GET'], direct(apiItems(deps)));
    reg('/archive', ['GET'], direct(apiArchive(deps))); // op/year 等全走 query（handler 内 searchParams 解析）
    reg('/digest', ['GET'], (request) => {
        const day = new URL(request.url).searchParams.get('day') || zonedDayKey(new Date(), deps.timezone);
        return invoke(request, (q, r) => apiDigest(deps)(q, r, day));
    });
    reg('/briefs', ['GET'], direct(apiBriefs(deps)));
    reg('/feedback', ['POST'], direct(apiFeedback(deps)));
    reg('/opml', ['GET', 'POST'], direct(apiOpml(deps)));
    reg('/prefs', ['GET', 'POST'], direct(apiPrefs(deps)));
    reg('/llm', ['GET', 'POST'], direct(apiLlm(deps)));
    // ---- 快报类型：POST body action 翻译成 legacy method+sub ----
    const briefTypes = apiBriefTypes(deps);
    reg('/brief-types', ['GET', 'POST'], async (request) => {
        if (request.method === 'GET')
            return invoke(request, (q, r) => briefTypes(q, r, ''));
        const body = Buffer.from(await request.arrayBuffer());
        const pj = tryJson(body);
        if (!pj.ok)
            return pj.res;
        const parsed = pj.v;
        const id = encodeURIComponent(String(parsed.id || ''));
        if (parsed.action === 'add')
            return invoke(request, (q, r) => briefTypes(q, r, ''), { method: 'POST', body });
        if (parsed.action === 'patch')
            return invoke(request, (q, r) => briefTypes(q, r, id), { method: 'PATCH', body });
        if (parsed.action === 'delete')
            return invoke(request, (q, r) => briefTypes(q, r, id), { method: 'DELETE', body });
        return jsonResponse({ ok: false, error: `unknown action: ${parsed.action}` }, 400);
    });
    // ---- 订阅源：POST body action → legacy method+sub；id 含特殊字符经 encodeURIComponent 过 legacy decode 还原 ----
    const sources = apiSources(deps);
    reg('/sources', ['GET', 'POST'], async (request) => {
        if (request.method === 'GET')
            return invoke(request, (q, r) => sources(q, r, ''));
        const body = Buffer.from(await request.arrayBuffer());
        const pj = tryJson(body);
        if (!pj.ok)
            return pj.res;
        const parsed = pj.v;
        const id = encodeURIComponent(String(parsed.id || ''));
        if (parsed.action === 'add')
            return invoke(request, (q, r) => sources(q, r, ''), { method: 'POST', body });
        if (parsed.action === 'preview')
            return invoke(request, (q, r) => sources(q, r, 'preview'), { method: 'POST', body });
        // patch/retry/restore 共用 legacy PATCH 通道：body.action 原样透传（retry/restore 在 legacy 内分支）
        if (parsed.action === 'patch' || parsed.action === 'retry' || parsed.action === 'restore') {
            return invoke(request, (q, r) => sources(q, r, id), { method: 'PATCH', body });
        }
        if (parsed.action === 'delete')
            return invoke(request, (q, r) => sources(q, r, id), { method: 'DELETE', body });
        return jsonResponse({ ok: false, error: `unknown action: ${parsed.action}` }, 400);
    });
    // ---- AI 专题：GET ?id= 详情 / 无参列表；POST action 翻译 ----
    const topics = apiTopics(deps);
    reg('/topics', ['GET', 'POST'], async (request) => {
        if (request.method === 'GET') {
            const id = new URL(request.url).searchParams.get('id') || '';
            return invoke(request, (q, r) => topics(q, r, id));
        }
        const body = Buffer.from(await request.arrayBuffer());
        const pj = tryJson(body);
        if (!pj.ok)
            return pj.res;
        const parsed = pj.v;
        const id = String(parsed.id || '');
        if (parsed.action === 'create')
            return invoke(request, (q, r) => topics(q, r, ''), { method: 'POST', body });
        if (parsed.action === 'preview')
            return invoke(request, (q, r) => topics(q, r, 'preview'), { method: 'POST', body });
        if (parsed.action === 'regen' || parsed.action === 'delete' || parsed.action === 'export') {
            return invoke(request, (q, r) => topics(q, r, `${id}/${parsed.action}`), { method: 'POST', body });
        }
        return jsonResponse({ ok: false, error: `unknown action: ${parsed.action}` }, 400);
    });
    // ---- fetch-test/export：写操作改 POST，body 字段翻译回 legacy query 形状 ----
    reg('/fetch-test', ['POST'], async (request) => {
        const reqBody = Buffer.from(await request.arrayBuffer());
        const pj = tryJson(reqBody);
        if (!pj.ok)
            return pj.res;
        const parsed = pj.v;
        const qs = `url=${encodeURIComponent(String(parsed.url || ''))}&proxy=${parsed.proxy === true || parsed.proxy === '1' || parsed.proxy === 'true' ? '1' : ''}`;
        return invoke(request, async (q, r) => {
            const u = new URL(q.url || '/', 'http://x').searchParams;
            const url = u.get('url') || '';
            if (!/^https?:\/\//.test(url)) {
                r.statusCode = 400;
                r.setHeader('content-type', 'application/json; charset=utf-8');
                r.end(JSON.stringify({ ok: false, error: '需要 http(s) URL' }));
                return;
            }
            const pv = u.get('proxy');
            const result = await deps.svc.testFetch(url, pv === '1' || pv === 'true' ? true : undefined);
            r.statusCode = 200;
            r.setHeader('content-type', 'application/json; charset=utf-8');
            r.end(JSON.stringify({ ok: !('error' in result) || result.error === undefined, ...result }));
        }, { url: `/api/fetch-test?${qs}`, body: reqBody });
    });
    // ---- 以下为原 mountApi 内联 handler，形状不变逐字搬迁 ----
    reg('/views', ['GET'], direct((_q, r) => {
        r.statusCode = 200;
        r.setHeader('content-type', 'application/json; charset=utf-8');
        r.end(JSON.stringify({ ok: true, views: deps.listViews?.() ?? [] }));
    }));
    reg('/digest-stop', ['POST'], direct(async (_q, r) => {
        r.statusCode = 200;
        r.setHeader('content-type', 'application/json; charset=utf-8');
        r.end(JSON.stringify({ ok: true, result: await deps.svc.stopDigest?.() }));
    }));
    reg('/brief-run', ['POST'], direct(async (q, r) => {
        const body = await readBody(q).catch(() => ({}));
        r.setHeader('content-type', 'application/json; charset=utf-8');
        if (!deps.svc.runBriefNow) {
            r.statusCode = 501;
            r.end(JSON.stringify({ ok: false, error: 'brief runner unavailable' }));
            return;
        }
        r.statusCode = 200;
        r.end(JSON.stringify(deps.svc.runBriefNow(body.type || 'all', { holdInPeak: body.holdInPeak === true, peakBypass: body.peakBypass === true })));
    }));
    reg('/topic-progress', ['GET'], direct(async (_q, r) => {
        r.statusCode = 200;
        r.setHeader('content-type', 'application/json; charset=utf-8');
        r.end(JSON.stringify({ ok: true, ...(await deps.svc.topicProgress?.() ?? { running: false, done: 0, total: 0 }) }));
    }));
    reg('/topic-stop', ['POST'], direct(async (q, r) => {
        const b = await readBody(q).catch(() => ({}));
        r.statusCode = 200;
        r.setHeader('content-type', 'application/json; charset=utf-8');
        r.end(JSON.stringify({ ok: true, result: await deps.svc.stopTopic?.(typeof b.id === 'string' ? b.id : undefined) }));
    }));
    reg('/opml-export', ['POST'], direct(async (_q, r) => {
        // guest webview 会话禁了 will-download——文件落盘是插件侧唯一可靠的"下载"
        const { writeFile } = await import('node:fs/promises');
        const dir = join(dirname(deps.store.path), 'exports');
        await mkdir(dir, { recursive: true });
        const file = join(dir, `dsh-rss-news-daily-sources-${new Date().toISOString().slice(0, 10)}.opml`);
        await writeFile(file, await deps.svc.exportOpml(), 'utf8');
        await pruneExports(dir).catch(() => { });
        r.statusCode = 200;
        r.setHeader('content-type', 'application/json; charset=utf-8');
        r.end(JSON.stringify({ ok: true, path: file }));
    }));
    // 手动备份：rss-backup-<stamp>.zip（store.db 快照 + digests/ + prefs.json 单文件打包）
    reg('/backup', ['POST'], direct(async (_q, r) => {
        const b = deps.prefs.get().backup;
        r.setHeader('content-type', 'application/json; charset=utf-8');
        if (!b?.dir) {
            r.statusCode = 400;
            r.end(JSON.stringify({ ok: false, error: '先在设置里填备份文件夹' }));
            return;
        }
        try {
            const file = await runBackupZip(dirname(deps.store.path), deps.store, backupDirOf(b.dir), b.keep ?? 7, deps.log);
            r.statusCode = 200;
            r.end(JSON.stringify({ ok: true, file }));
        }
        catch (e) {
            r.statusCode = 500;
            r.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
        }
    }));
    // 恢复：先停在跑任务（抓取/翻译/评分/日报生成）→ 解 zip → 热替换库+设置+日报，免重启
    reg('/restore', ['POST'], direct(async (q, r) => {
        const body = await readBody(q);
        r.setHeader('content-type', 'application/json; charset=utf-8');
        const fail = (status, error) => { r.statusCode = status; r.end(JSON.stringify({ ok: false, error })); };
        if (!body.path?.trim())
            return fail(400, 'path required');
        // 只吃本插件备份包（audit P2 纵深防御）：扩展名门控拦掉任意文件路径探测；真正解析校验在 stageRestore
        if (!/\.zip$/i.test(body.path.trim()))
            return fail(400, '备份文件必须是 .zip');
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
            if (!stopped.every(Boolean))
                return fail(409, '任务停止超时，请稍后再试');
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
                r.statusCode = 200;
                r.end(JSON.stringify({ ok: true, ...staged }));
            }
            else {
                // 无热恢复能力的 store：留在 pending，重启生效
                r.statusCode = 200;
                r.end(JSON.stringify({ ok: true, ...staged, needsRestart: true }));
            }
        }
        catch (e) {
            fail(400, String(e?.message || e));
        }
    }));
    reg('/loopguard', ['GET'], direct(async (_q, r) => {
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
        r.statusCode = 200;
        r.setHeader('content-type', 'application/json; charset=utf-8');
        r.end(JSON.stringify({ ok: true, installed, enabled, pref: deps.prefs.get().loopGuard ?? null, active: loopDetectStatus() === 'active' }));
    }));
    // 系统目录选择：借宿主 directoryPicker 的 native 能力弹一次 OS 对话框；
    // browse 能力只有逐级浏览原语、无单次 pick，远程部署降级为手动输入
    reg('/pick-dir', ['POST'], direct(async (_q, r) => {
        const cap = deps.getDirectoryPicker?.()?.capability?.();
        r.setHeader('content-type', 'application/json; charset=utf-8');
        if (cap?.kind !== 'native' || typeof cap.pick !== 'function') {
            r.statusCode = 200;
            r.end(JSON.stringify({ ok: true, supported: false, path: null }));
            return;
        }
        try {
            const path = await cap.pick(AbortSignal.timeout(300_000));
            r.statusCode = 200;
            r.end(JSON.stringify({ ok: true, supported: true, path }));
        }
        catch (e) {
            r.statusCode = 200;
            r.end(JSON.stringify({ ok: true, supported: true, path: null, error: String(e?.message || e) }));
        }
    }));
    // 开发日志：状态查询 + 系统文件管理器打开日志目录（路径固定为插件数据目录下的 devlog/，不接受外部输入）
    reg('/devlog', ['GET'], direct(async (_q, r) => {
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
        r.statusCode = 200;
        r.setHeader('content-type', 'application/json; charset=utf-8');
        r.end(JSON.stringify({ ok: true, enabled, dir: dir ?? null, files }));
    }));
    reg('/devlog/open', ['POST'], direct(async (_q, r) => {
        const dir = deps.devlogDir;
        r.setHeader('content-type', 'application/json; charset=utf-8');
        if (!dir) {
            r.statusCode = 200;
            r.end(JSON.stringify({ ok: false, error: 'devlog dir not configured' }));
            return;
        }
        try {
            await mkdir(dir, { recursive: true });
            const p = platform();
            const [cmd, args] = p === 'darwin' ? ['open', [dir]]
                : p === 'win32' ? ['explorer.exe', [dir]]
                    : ['xdg-open', [dir]];
            const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
            child.unref();
            child.once('error', (e) => { r.statusCode = 200; r.end(JSON.stringify({ ok: false, error: String(e) })); });
            child.once('spawn', () => { r.statusCode = 200; r.end(JSON.stringify({ ok: true })); });
        }
        catch (e) {
            r.statusCode = 200;
            r.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
        }
    }));
    reg('/schedule', ['GET', 'POST'], direct(async (q, r) => {
        const method = String(q.method || 'GET').toUpperCase();
        const ui = deps.prefs.get().schedule;
        const def = deps.configSchedule ?? { digestTimes: [], fetchTimes: [] };
        r.setHeader('content-type', 'application/json; charset=utf-8');
        if (method === 'GET') {
            r.statusCode = 200;
            r.end(JSON.stringify({ ok: true, effective: ui ? 'ui' : 'config', schedule: ui ?? def }));
            return;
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
            r.statusCode = 200;
            r.end(JSON.stringify({ ok: true, schedule: deps.prefs.get().schedule ?? def }));
            return;
        }
        r.statusCode = 405;
        r.end(JSON.stringify({ ok: false, error: `unsupported ${method}` }));
    }));
    reg('/tune', ['POST'], direct(async (q, r) => {
        const body = await readBody(q);
        const res2 = parseTune(String(body.text || ''), deps.prefs.get());
        if (res2.ok && res2.patch) {
            deps.prefs.applyTune(String(body.text || ''), res2.actions.map((a) => `${a.kind}:${a.target}`), res2.patch);
        }
        r.setHeader('content-type', 'application/json; charset=utf-8');
        r.statusCode = res2.ok ? 200 : 400;
        r.end(JSON.stringify({ ok: res2.ok, error: res2.error, actions: res2.actions.map((a) => `${a.kind}:${a.target}${a.factor ? `×${a.factor}` : ''}`), prefs: deps.prefs.get() }));
    }));
    reg('/fetch', ['POST'], direct(async (q, r) => {
        const body = await readBody(q);
        // fire-and-forget：autoTranslate 串行翻译远超 HTTP 超时,立即返回+前端轮询 /fetch-progress
        // merged 透出：同 id 'fetch' 在跑/在排（非挂起）时本次请求被 dup 合并
        const tl = await deps.svc.taskList?.().catch(() => undefined);
        const merged = !!tl && (tl.running.some((t) => t.id === 'fetch') || tl.waiting.some((t) => t.id === 'fetch' && !t.held));
        deps.svc.runFetch(!!body?.force, !!body?.onlyFailed, { source: body?.source, category: body?.category })
            .catch(() => { });
        r.statusCode = 200;
        r.setHeader('content-type', 'application/json; charset=utf-8');
        r.end(JSON.stringify({ ok: true, started: true, ...(merged ? { merged: true } : {}) }));
    }));
    reg('/digests/clear', ['POST'], direct(async (_q, r) => {
        const { unlink } = await import('node:fs/promises');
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
        r.statusCode = 200;
        r.setHeader('content-type', 'application/json; charset=utf-8');
        r.end(JSON.stringify({ ok: true, deleted }));
    }));
    reg('/items/clear', ['POST'], direct(async (_q, r) => {
        const deleted = await deps.store.clearItems();
        deps.store.meta.lastFetchAdded = 0; // 上轮新增计数同步归零
        await deps.store.save();
        r.statusCode = 200;
        r.setHeader('content-type', 'application/json; charset=utf-8');
        r.end(JSON.stringify({ ok: true, deleted }));
    }));
    reg('/fetch-progress', ['GET'], direct(async (_q, r) => {
        r.statusCode = 200;
        r.setHeader('content-type', 'application/json; charset=utf-8');
        r.end(JSON.stringify({ ok: true, ...(await deps.svc.fetchProgress?.() ?? { running: false, done: 0, total: 0 }) }));
    }));
    reg('/digest-progress', ['GET'], direct(async (_q, r) => {
        r.statusCode = 200;
        r.setHeader('content-type', 'application/json; charset=utf-8');
        r.end(JSON.stringify({ ok: true, ...(await deps.svc.digestProgress?.() ?? { running: false, done: 0, total: 0 }) }));
    }));
    // 全局任务队列：悬停提示渲染全部在跑/排队任务；task-cancel 按 id 取消（waiting 撤队 / running abort）
    reg('/tasks', ['GET'], direct(async (_q, r) => {
        r.statusCode = 200;
        r.setHeader('content-type', 'application/json; charset=utf-8');
        r.end(JSON.stringify({ ok: true, ...(await deps.svc.taskList?.() ?? { limit: 1, running: [], waiting: [] }) }));
    }));
    reg('/task-cancel', ['POST'], direct(async (q, r) => {
        const body = await readBody(q);
        r.setHeader('content-type', 'application/json; charset=utf-8');
        if (!body?.id) {
            r.statusCode = 400;
            r.end(JSON.stringify({ ok: false, error: 'missing id' }));
            return;
        }
        r.statusCode = 200;
        r.end(JSON.stringify({ ok: true, result: await deps.svc.cancelTask?.(body.id) ?? { ok: false } }));
    }));
    reg('/fetch-cancel', ['POST'], direct(async (_q, r) => {
        r.statusCode = 200;
        r.setHeader('content-type', 'application/json; charset=utf-8');
        r.end(JSON.stringify({ ok: true, result: await deps.svc.cancelFetch?.() }));
    }));
    reg('/digest-run', ['POST'], direct(async (q, r) => {
        const body = await readBody(q);
        // 形合法非真实日（2025-13-45）会让 runDailyDigest 的 zonedDayBounds/toISOString 抛 RangeError——任务白跑一场
        const day = body?.day && isValidDayKey(body.day) ? body.day : undefined;
        // fire-and-forget：大 digestItems 下 LLM 全链路远超 HTTP 请求超时，
        // 改为立即返回 + 前端轮询 /digest-progress 收尾；peakBypass=高峰「仍执行」
        deps.runDigest(!!body?.force, day, { peakBypass: body?.peakBypass === true }).catch(() => { });
        r.statusCode = 200;
        r.setHeader('content-type', 'application/json; charset=utf-8');
        r.end(JSON.stringify({ ok: true, started: true }));
    }));
    // P7 导出/导入：NDJSON 流式 bundle + .db 快照（写操作统一 POST，kind/scope 由 body 翻回 query 形状）
    reg('/export', ['POST'], async (request) => {
        const reqBody = Buffer.from(await request.arrayBuffer());
        const pj = tryJson(reqBody);
        if (!pj.ok)
            return pj.res;
        const parsed = pj.v;
        const qs = `kind=${encodeURIComponent(parsed.kind || 'ndjson')}&scope=${encodeURIComponent(parsed.scope || 'all')}`;
        return invoke(request, async (_q, r) => {
            const st = deps.store;
            r.setHeader('content-type', 'application/json; charset=utf-8');
            if (!st.exportNdjson) {
                r.statusCode = 400;
                r.end(JSON.stringify({ ok: false, error: 'sqlite backend required' }));
                return;
            }
            const u = new URL(_q.url || '', 'http://x');
            const kind = u.searchParams.get('kind') || 'ndjson'; // ndjson | db
            const scope = (u.searchParams.get('scope') || 'all');
            const dir = join(dirname(deps.store.path), 'exports');
            const file = join(dir, kind === 'db' ? `store-${Date.now()}.db` : `rss-export-${Date.now()}.ndjson`);
            if (kind === 'db') {
                st.snapshot(file);
                await pruneExports(dir).catch(() => { });
                r.statusCode = 200;
                r.end(JSON.stringify({ ok: true, file }));
                return;
            }
            const n = await st.exportNdjson(file, deps.digestsDir, scope);
            await pruneExports(dir).catch(() => { });
            r.statusCode = 200;
            r.end(JSON.stringify({ ok: true, file, items: n }));
        }, { url: `/api/export?${qs}`, body: reqBody });
    });
    reg('/import', ['POST'], direct(async (q, r) => {
        const st = deps.store;
        r.setHeader('content-type', 'application/json; charset=utf-8');
        if (!st.importNdjson) {
            r.statusCode = 400;
            r.end(JSON.stringify({ ok: false, error: 'sqlite backend required' }));
            return;
        }
        const body = await readBody(q);
        if (!body.path) {
            r.statusCode = 400;
            r.end(JSON.stringify({ ok: false, error: 'path required' }));
            return;
        }
        // 只吃 NDJSON 导出（audit P2）：前端无此入口、路径全凭请求给定——扩展名门控防任意文件被当 NDJSON 解析
        if (!/\.(ndjson|jsonl)$/i.test(body.path)) {
            r.statusCode = 400;
            r.end(JSON.stringify({ ok: false, error: '导入文件必须是 .ndjson/.jsonl' }));
            return;
        }
        const counts = await st.importNdjson(body.path, deps.digestsDir);
        r.statusCode = 200;
        r.end(JSON.stringify({ ok: true, ...counts }));
    }));
    reg('/status', ['GET'], direct((q, r) => {
        if (new URL(q.url || '', 'http://x').searchParams.get('act') === '1')
            deps.onGesture?.();
        r.statusCode = 200;
        r.setHeader('content-type', 'application/json; charset=utf-8');
        r.end(JSON.stringify({ ok: true, ...deps.svc.status() }));
    }));
    return async () => { for (const d of disposers.splice(0))
        await d(); };
}
/** 在 plugin apply 内调用：connection 可用则挂载认证 API，缺失时 fail-closed（不暴露任何数据面）。 */
export function injectConnApi(ctx, deps) {
    ctx.inject(['connection'], (c) => {
        const conn = c.connection;
        if (!conn?.fetch?.register) {
            deps.bootMark?.('connection service unavailable: authed API NOT mounted (fail-closed)');
            return;
        }
        c.effect(() => mountConnApi(conn, deps), 'rss-news-daily: authed api');
        deps.bootMark?.('authed api mounted on connection.fetch');
    });
}
//# sourceMappingURL=conn-api.js.map