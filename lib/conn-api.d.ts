/**
 * 认证连接 API：全部 JSON 端点经 connection.fetch exact 路由暴露。
 * 宿主在分发前完成 owner 认证 + Origin/Host 检查（非 owner 一律 403），
 * webServer 因此只服务静态页面——本文件是阅读器唯一数据面。
 *
 * 实现形状：业务 handler 复用 api.ts 的 legacy (req,res) 工厂一字不动，
 * 本层负责 Request/Response ↔ legacy 适配、exact 路由无路径参数的
 * action/id 分派翻译，以及补充防线（sec-fetch-site + 强制 JSON content-type）。
 */
import type { Context } from '@deepseek-ai/cordis';
import type { ApiDeps } from './api.js';
/** connection.fetch 的最小结构类型——不依赖未发布的宿主内部包。 */
interface ConnectionFetchRoute {
    path: string;
    methods: readonly ('GET' | 'HEAD' | 'POST')[];
    requestBody: 'buffered' | 'streaming';
    fetch: (request: Request) => Promise<Response>;
}
interface ConnectionLike {
    fetch: {
        register(route: ConnectionFetchRoute): () => Promise<void>;
    };
}
/** 注册全部认证 JSON 路由；返回 disposer。MOUNT 于 ctx.inject(['connection']) 内调用。 */
export declare function mountConnApi(conn: ConnectionLike, deps: ApiDeps): () => void;
/** 在 plugin apply 内调用：connection 可用则挂载认证 API，缺失时 fail-closed（不暴露任何数据面）。 */
export declare function injectConnApi(ctx: Context, deps: ApiDeps): void;
export {};
//# sourceMappingURL=conn-api.d.ts.map