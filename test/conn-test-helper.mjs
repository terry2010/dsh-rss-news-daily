/**
 * conn-api 测试挂载助手：把认证路由挂到假 connection 上，返回 legacy 风味调用器。
 * call(method, path, body) → { statusCode, body, headers }——断言形状与旧 mkRes 一致。
 * path 不带命名空间前缀（helper 自动补 /api/rss-news-daily），可带 query。
 */
export async function mountApiForTest(deps) {
  const { mountConnApi } = await import('../lib/conn-api.js')
  const routes = []
  mountConnApi({ fetch: { register: (r) => { routes.push(r); return async () => {} } } }, deps)
  return async function call(method, path, body, extraHeaders = {}) {
    const pathname = path.split('?')[0]
    const route = routes.find((r) => r.path === `/api/rss-news-daily${pathname}`)
    if (!route) throw new Error(`route not found: ${pathname}`)
    const headers = { ...extraHeaders }
    let payload
    if (body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body) }
    else if (method === 'POST') { headers['content-type'] = 'application/json'; payload = '{}' }
    const req = new Request(`http://x/api/rss-news-daily${path}`, { method, headers, body: payload })
    const res = await route.fetch(req)
    return { statusCode: res.status, body: await res.text(), headers: res.headers }
  }
}
