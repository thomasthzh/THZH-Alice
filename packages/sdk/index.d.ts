/**
 * THZH：上吧爱丽丝！v23.0 — Zero-dependency thin SDK type definitions
 * Aligned with src/kernel/{cordis,snapshot-pipeline,ui-registry,plugin-loader}.mjs
 */

export type Disposer = () => void

export type PluginCategory = 'flagship' | 'core' | 'gui' | 'feature' | 'external'
export type UiTone = 'ok' | 'warn' | 'danger' | 'accent' | 'muted'

export interface PluginManifest {
  id: string
  version: string
  entry: string
  displayName?: string
  description?: string
  inject?: string[] | { required?: string[]; optional?: string[] }
  provides?: string[]
  capabilities?: string[]
  engines?: { alice?: string; node?: string }
}

export interface RequestHookContext {
  phase: string
  method?: string
  path?: string
  url?: string
  headers: Record<string, string | string[] | undefined>
  agent?: string
  upstream?: string
  meta?: Record<string, unknown>
}

export interface TrackEntry {
  id: string
  owner?: string
  kind?: string
  priority?: number
  match: (text: string, opts?: Record<string, unknown>) => boolean
  buildPlan: (text: string, opts?: Record<string, unknown>) => unknown
  decodePairs?: Array<[string, string]>
  macros?: Record<string, unknown> | null
  fstOptions?: Record<string, unknown> | null
  blueprint?: unknown | null
}

export interface RefusalDetectorEntry {
  id: string
  owner?: string
  priority?: number
  detect: (text: string) => boolean
}

export interface RequestHookEntry {
  id: string
  owner?: string
  priority?: number
  phase?: 'pre-route' | 'pre-send' | 'post-response' | string
  run: (reqCtx: RequestHookContext) => void | Promise<void>
}

export interface PipelineApi {
  registerTrack(entry: TrackEntry): Disposer
  registerRefusalDetector(entry: RefusalDetectorEntry): Disposer
  registerRequestHook(entry: RequestHookEntry): Disposer
  compileNow(): boolean
  acquire(): { snapshot: Readonly<Record<string, unknown>> | null; acquiredAt: number; release: Disposer }
  peek(): Readonly<Record<string, unknown>> | null
  getStats(): {
    version: number
    registrySeq: number
    activeRefs: number
    retiredPending: number
    oldestRefAgeMs: number
    compileCount: number
    compileErrors: number
    lastCompileError: string
    trackCount: number
    detectorCount: number
    hookCount: number
  }
}

export interface UiTabDef {
  id: string
  owner?: string
  no?: string
  label: string
  shortLabel?: string
  title?: string
  subtitle?: string
  order?: number
  builtin?: boolean
}

export interface UiStatusPillDef {
  id: string
  owner?: string
  label: string
  value?: string
  tone?: UiTone
  order?: number
}

export interface UiCommandDef {
  id: string
  owner?: string
  title: string
  subtitle?: string
  tab?: string
  action?: string
}

export interface UiCardDef {
  id?: string
  owner?: string
  title: string
  subtitle?: string
  badge?: string
  badgeTone?: UiTone
  order?: number
  fields?: Array<{ label: string; value: string; tone?: UiTone }>
  actions?: Array<{ id: string; label: string; endpoint: string; method?: 'GET' | 'POST' }>
}

export interface UiRegistryApi {
  registerTab(def: UiTabDef): Disposer
  registerWidget(def: { id: string; owner?: string; slot?: string; title?: string; order?: number; data?: Record<string, unknown> }): Disposer
  registerStatusPill(def: UiStatusPillDef): Disposer
  registerCommand(def: UiCommandDef): Disposer
  registerCard(def: UiCardDef, owner?: string): Disposer
  registerSurface(surfaceId: string, owner: string, provider: unknown): Disposer
  hasSurface(surfaceId: string): boolean
  getSurface(surfaceId: string): unknown | null
}

export interface AliceContext {
  pipeline: PipelineApi
  ui: UiRegistryApi
  effect(fn: () => Disposer | void): Disposer
  provide(serviceName: string, impl: unknown): Disposer
  log?: (msg: string) => void
  [service: string]: unknown
}

export interface AlicePlugin<TConfig extends Record<string, unknown> = Record<string, unknown>> {
  name: string
  displayName?: string
  description?: string
  category?: PluginCategory
  version?: string
  inject?: string[] | { required?: string[]; optional?: string[] }
  provides?: string[]
  defaultConfig?: TConfig
  getMetrics?: () => Record<string, unknown>
  apply(ctx: AliceContext, config?: TConfig): void
}
