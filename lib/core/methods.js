/**
 * 非标抓取方法注册表：伴随插件经 rndSources.registerMethod 注入自定义源适配器。
 * FeedSource.method 原是预留字段——这里启用它：method !== 'direct' 时
 * fetchOne 查本表分发，handler 返回 RawItem[] 后与 RSS 路径汇合
 * （toItem/去重/入库/健康度全部由 fetchOne 统一处理，adapter 只管拿数+映射）。
 *
 * 公开面：MethodHandler / RawItem / MethodCtx / SourceDef 经 index.ts re-export
 * 给伴随插件（devDependencies: file: 引用拿类型），进公开 API semver。
 */
export const registry = new Map();
export const registerMethod = (name, h) => { registry.set(name, h); };
export const methodHandler = (name) => registry.get(name);
/** adapter 游标 kv：写进 store.meta.methodState[srcId]，持久化随后续 store.save() 落盘 */
export function methodKv(store, srcId) {
    const bucket = () => {
        const m = store.meta;
        if (typeof m.methodState !== 'object' || m.methodState === null)
            m.methodState = {};
        return m.methodState;
    };
    // srcId 来自源数据（NDJSON 可导入/库可手改）：'__proto__'/'constructor'/'hasOwnProperty'
    // 等继承名会让 ??= 落到 Object.prototype 或共享函数上写游标——hasOwn+defineProperty
    // 强制 own 数据属性，任何键名都收敛在 methodState 自身（audit-r14）
    const inner = () => {
        const b = bucket();
        const cur = Object.hasOwn(b, srcId) ? b[srcId] : undefined;
        if (cur !== null && typeof cur === 'object')
            return cur;
        const fresh = {};
        Object.defineProperty(b, srcId, { value: fresh, writable: true, enumerable: true, configurable: true });
        return fresh;
    };
    return {
        get: (k) => {
            const b = bucket();
            const m = Object.hasOwn(b, srcId) ? b[srcId] : undefined;
            const v = m !== null && typeof m === 'object' ? m[k] : undefined;
            return typeof v === 'string' ? v : undefined;
        },
        set: (k, v) => { const m = inner(); if (m)
            m[k] = v; },
    };
}
//# sourceMappingURL=methods.js.map