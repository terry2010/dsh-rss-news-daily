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
import type { Context } from '@deepseek-ai/cordis';
import { Config } from './config.js';
import type { Config as ConfigType } from './config.js';
import { RndSourceHub } from './source-hub.js';
export { Config };
export { RndSourceHub };
export { createFetcher } from './core/fetcher.js';
export type { MethodHandler, MethodCtx, RawItem, SourceDef, ViewDef, BriefTypeDef } from './core/methods.js';
export type { BriefItemSupplier } from './source-hub.js';
export type { FeedItem } from './core/types.js';
export declare const name = "rss-news-daily";
/** 本插件对外提供的服务（cordis loaders 读取）——伴随插件经 inject 消费。 */
export declare const provide = "rndSources";
/** 静态依赖：模型工具——缺了核心不成立。
 *  timer 服务键在 dsh 0.4.0-alpha.2 迁到 `std:timer`，旧版 dsh 仍是 `timer`；静态 inject 写死任一键都会在另一版本永久 pending，
 *  所以不在静态 inject 声明 timer，改为运行期同时探测两套键。
 *  webServer/llm 走 ctx.inject 可选声明（无 webServer 的 headless profile 也要能加载）。 */
export declare const inject: string[];
export declare function apply(ctx: Context, config: ConfigType): (() => void) | undefined;
//# sourceMappingURL=index.d.ts.map