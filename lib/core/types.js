/** 核心类型：rss-digest 兼容字段名（移植模块直接用）+ 本项目扩展字段。 */
/** 旧闻阈值：publishedAt 早于抓取时间 7 天（Google News 搜索源会用相关度回填旧文） */
export const STALE_MS = 7 * 24 * 3600 * 1000;
export function isStaleItem(it) {
    const pub = Date.parse(it.publishedAt || ''), got = Date.parse(it.fetchedAt || '');
    return Number.isFinite(pub) && Number.isFinite(got) && got - pub > STALE_MS;
}
export const noopLog = {
    info() { },
    warn() { },
    error() { },
};
/** 未评分条目配额清退宽限（毫秒）：score-on-fetch 在 runFetchCycle 的 save→prune 之后才跑，
 *  若不设宽限，llmScore=NULL 的新条目按 COALESCE 低分永远垫底先清——评分永远轮不到，
 *  撞上限后整库冻结（2026-12-06 起 store.db 停更的生产死锁）。宽限内未评分条目不参与配额清退。 */
export const UNSCORED_PRUNE_GRACE_MS = 24 * 3600e3;
//# sourceMappingURL=types.js.map