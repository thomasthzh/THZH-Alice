// @ts-check
/** @type {import('../../packages/sdk/index.d.ts').AlicePlugin<{ stripHeaders?: string[], injectHeaders?: Record<string, string> }>} */
export default {
  name: 'header-guard',
  displayName: 'Header Guard',
  description: '最小示例：pre-route 剥离/注入指定请求头，并在状态栏注册精简徽标。',
  category: 'external',
  version: '1.0.0',
  inject: ['pipeline', 'ui'],
  defaultConfig: {
    stripHeaders: ['x-debug-trace'],
    injectHeaders: { 'x-alice-ext': 'header-guard/1.0' },
  },
  apply(ctx, config = {}) {
    const strip = (config.stripHeaders || ['x-debug-trace']).map((h) => String(h).toLowerCase())
    const inject = config.injectHeaders || { 'x-alice-ext': 'header-guard/1.0' }
    ctx.effect(() => ctx.pipeline.registerRequestHook({
      id: 'header-guard:pre-route',
      owner: 'header-guard',
      phase: 'pre-route',
      priority: 50,
      run(reqCtx) {
        if (!reqCtx || !reqCtx.headers) return
        for (const key of strip) delete reqCtx.headers[key]
        for (const [k, v] of Object.entries(inject)) reqCtx.headers[k.toLowerCase()] = v
      },
    }))
    ctx.effect(() => ctx.ui.registerStatusPill({
      id: 'header-guard.status',
      owner: 'header-guard',
      label: 'Header Guard',
      value: 'Active',
      tone: 'ok',
      order: 90,
    }))
  },
}
