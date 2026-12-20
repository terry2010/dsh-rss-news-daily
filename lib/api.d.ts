/**
 * 阅读器 web 面：静态文件服务（webServer）+ 全部 JSON endpoint 的 legacy handler 工厂。
 * 静态路由由 mountStatic 挂在 webServer；JSON handler 工厂被 conn-api.ts 经
 * connection.fetch 认证 exact 路由复用——本文件不再直接向 webServer 暴露数据端点。
 */
import type { StoreLike } from './core/store.js';
import type { PrefsStore } from './core/prefs.js';
import type { NewsService } from './tools.js';
export interface Req {
    method?: string;
    url?: string;
    headers?: Record<string, string | string[] | undefined>;
    on(ev: string, cb: (c?: unknown) => void): void;
    destroy?(): void;
}
export interface Res {
    statusCode: number;
    setHeader(k: string, v: string): void;
    end(b?: string): void;
}
interface WebServerLike {
    register(opts: {
        kind: string;
        path: string;
        handler: (req: Req, res: Res) => void;
    }): () => void;
}
export declare function sendJson(res: Res, status: number, value: unknown): void;
export declare function readBody(req: Req, limit?: number): Promise<unknown>;
/** 同源防护：拒绝 cross-site 与 same-site 请求（阅读器只服务本实例页面）。
 *  same-site 也拒（audit P2）：本机其他端口的应用发 fetch 属 same-site——text/plain
 *  POST 可免 preflight 直达写接口（restore/import/prefs）。现代浏览器直开页面=
 *  none、同源 fetch=same-origin，均放行；无该头的非浏览器客户端不受浏览器攻击面约束。 */
export declare function sameSite(req: Req): boolean;
export interface ApiDeps {
    store: StoreLike;
    prefs: PrefsStore;
    svc: NewsService;
    configSources: Array<{
        url: string;
        title?: string;
        category?: string;
        enabled?: boolean;
    }>;
    timezone: string;
    readerPageSize: number;
    digestsDir: string;
    runDigest: (force?: boolean, day?: string, opts?: {
        peakBypass?: boolean;
    }) => Promise<unknown>;
    /** 宿主 LLM runtime（可选能力）；用于 /api/llm 列 provider/model */
    getLlm?: () => {
        listProviders(): Array<{
            id: string;
        }>;
        listModels(p: string): Promise<Array<{
            id: string;
        }>>;
        /** 可配置 provider 目录：拿到 settingsNs/settingsPath 才能去 settings 里读该路由的 baseURL */
        listConfigurableProviders?(): Array<{
            provider: string;
            settingsNs: string;
            settingsPath: readonly string[];
            declared?: boolean;
        }>;
        /** 在线询问 provider 端点 /models（pi-ai 按 provider 自解析已存凭据）；宿主未注册该 ns 的 discovery 会抛 */
        discoverModels?(ns: string, req: {
            provider?: string;
            baseURL?: string;
            api?: string;
        }, signal?: AbortSignal): Promise<Array<{
            id: string;
        }>>;
    } | undefined;
    /** 宿主 settings 服务（可选能力）；读 provider profile 的 baseURL/api 供在线模型发现 */
    getSettings?: () => {
        get?(ns: string): unknown;
    } | undefined;
    /** llm 路由保存后触发：探测翻译路由推理档位，未声明的推理模型自动生成 cordis 配置 */
    probeLlmEffort?: () => void;
    /** 宿主目录选择服务（可选能力）；native 能力弹系统对话框，browse/缺失时 pick-dir 返回 supported:false */
    getDirectoryPicker?: () => {
        capability?: () => {
            kind?: string;
            pick?: (s: AbortSignal) => Promise<string | null>;
        };
    } | undefined;
    /** config 层的 llm 路由对（用于 effective 判定展示） */
    configLlm?: {
        provider: string;
        model: string;
    };
    /** config 层的调度默认（UI 覆盖的回落） */
    configSchedule?: {
        digestTimes: string[];
        fetchTimes: string[];
    };
    /** 开发日志目录（prefs.devLog 开启时 LLM 全量对话 JSONL 落这里） */
    devlogDir?: string;
    /** 页面活跃心跳：每个 API/静态请求都打一下——无心跳=页面已关（statusbar 2s 轮询天然是心跳） */
    onApiHit?: () => void;
    /** 用户真实手势信号：前端只在最近 60s 内有鼠标/键盘/滚动/触屏交互时在 status 轮询上带 act=1——区分"页面挂机"和"人在用" */
    onGesture?: () => void;
    /** 伴随插件注册的阅读器视图（/api/views；iframe tab 列表） */
    listViews?: () => Array<{
        id: string;
        title: string;
        url: string;
        provider?: string;
    }>;
    /** 启动时间线打点（devlog/boot.log）——定位冷启动占位屏的真实空档 */
    bootMark?: (mark: string) => void;
    /** 内置「时段快报」种子参数（svc.listBriefTypes 缺失时的回落——测试挂载可省略） */
    briefDefaults?: {
        enabled: boolean;
        minScore: number;
    };
    /** 备份等旁路的告警出口（超限跳过文件等） */
    log?: {
        warn: (m: string) => void;
    };
}
export declare function apiItems(deps: ApiDeps): (req: Req, res: Res) => Promise<void>;
/** 年库档案：list 扫同目录 archive-YYYY.db；items 只读按年查询（FTS/LIKE+分页，与热库同字段）。
    连接按文件复用（旧实现每请求新建 DatabaseSync——页缓存永远冷、schema 探测每回重跑）。
    计数器/状态列是按需探测的——新年库经 ensureArchiveSchema 同构硬化后走 O(1) 读数+索引筛选；
    未收敛的旧年库回落 COUNT(*)/json_extract（巡检会逐个补上）。 */
export declare function apiArchive(deps: ApiDeps): (req: Req, res: Res) => Promise<void>;
export declare function apiDigest(deps: ApiDeps): (req: Req, res: Res, day: string) => Promise<void>;
/** 快报类型 CRUD：GET 列表 / POST 新增 / PATCH :id 改 / DELETE :id 删 */
export declare function apiBriefTypes(deps: ApiDeps): (req: Req, res: Res, sub: string) => Promise<void>;
/** 今日快报列表读取：type=all→各类型文件按节合并（时倒序）；type=<key>→单类型文件直读（已删类型历史文件也读得到） */
export declare function apiBriefs(deps: ApiDeps): (req: Req, res: Res) => Promise<void>;
export declare function apiFeedback(deps: ApiDeps): (req: Req, res: Res) => Promise<void>;
export declare function apiSources(deps: ApiDeps): (req: Req, res: Res, sub: string) => Promise<void>;
/** AI 专题：列表/详情/生成/预览/再生成/导出/删除。读操作走 topics/ 目录文件；写操作经 svc。 */
export declare function apiTopics(deps: ApiDeps): (req: Req, res: Res, sub: string) => Promise<void>;
export declare function apiOpml(deps: ApiDeps): (req: Req, res: Res) => Promise<void>;
export declare function apiPrefs(deps: ApiDeps): (req: Req, res: Res) => Promise<void>;
/** /api/llm：GET 列 provider（?provider=p 时列其 model）；POST 设/清 UI 模型覆盖 */
export declare function apiLlm(deps: ApiDeps): (req: Req, res: Res) => Promise<void>;
/** 注册阅读器静态路由（页面+资源）；返回 disposer。MOUNT 于 ctx.inject(['webServer']) 内调用。
 *  JSON API 已全部迁往 conn-api.ts 的认证连接 exact 路由——webServer 不再暴露任何数据端点。 */
export declare function mountStatic(ws: WebServerLike, deps: ApiDeps): () => void;
export {};
//# sourceMappingURL=api.d.ts.map