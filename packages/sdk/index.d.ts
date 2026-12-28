/**
 * THZH：上吧爱丽丝！v24.1 — Frozen AL-1S Cordis SDK v1 type definitions
 * Aligned with src/kernel/{cordis,snapshot-pipeline,ui-registry,plugin-loader,plugin-storage,track-spec}.mjs
 */

export type Disposer = () => void

export type PluginCategory = 'flagship' | 'core' | 'gui' | 'feature' | 'external'
export type UiTone = 'ok' | 'warn' | 'danger' | 'accent' | 'muted'
export type ConfigFieldType = 'boolean' | 'number' | 'string' | 'select' | 'secret' | 'tracks'

export interface ConfigSchemaField {
  key: string
  type: ConfigFieldType
  label: string
  description?: string
  default?: unknown
  min?: number
  max?: number
  step?: number
  maxLength?: number
  options?: Array<[string, string] | string>
}

export interface ConfigSchemaV1 {
  v: 1
  fields: ConfigSchemaField[]
}

export interface DeclarativeTrackV1 {
  version: 1
  match: { kind: 'prefix' | 'contains' | 'any-contains'; literals: string[]; caseInsensitive?: boolean }
  decodePairs: Array<[string, string]>
  fstOptions?: { cleanCjkSpaces?: boolean }
  promptPrefix?: string
  promptSuffix?: string
}

export interface PluginStorageApi {
  get<T = unknown>(key: string): Promise<T | undefined>
  set(key: string, value: unknown): Promise<boolean>
  delete(key: string): Promise<boolean>
  keys(): Promise<string[]>
  clear(): Promise<boolean>
}

export interface PluginManifest {
  id: string
  apiVersion?: 1
  version: string
  entry: string
  /** Required relative path to a validated .svg (<=16KB, viewBox, safe) or square .png (32..512px, <=64KB). */
  icon: string
  displayName?: string
  description?: string
  inject?: string[] | { required?: string[]; optional?: string[] }
  provides?: string[]
  capabilities?: string[]
  engines?: { alice?: string; node?: string }
  configSchema?: ConfigSchemaV1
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
  spec?: DeclarativeTrackV1
  match?: (text: string, opts?: Record<string, unknown>) => boolean
  buildPlan?: (text: string, opts?: Record<string, unknown>) => unknown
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
  method?: 'GET' | 'POST'
  endpoint?: string
  action?: string
}

export interface UiCardDef {
  id?: string
  owner?: string
  tab?: string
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
  storage?: PluginStorageApi
  effect(fn: () => Disposer | void): Disposer
  provide(serviceName: string, impl: unknown): Disposer
  on?(event: string, fn: (...args: unknown[]) => void): Disposer
  setInterval?(fn: () => void, ms: number): Disposer
  setTimeout?(fn: () => void, ms: number): Disposer
  log?: (msg: string) => void
  [service: string]: unknown
}

export interface AlicePlugin<TConfig extends Record<string, unknown> = Record<string, unknown>> {
  name: string
  /** Required sanitized inline SVG icon string (viewBox, <=16KB) for builtin plugins. */
  icon: string
  displayName?: string
  description?: string
  category?: PluginCategory
  version?: string
  inject?: string[] | { required?: string[]; optional?: string[] }
  provides?: string[]
  defaultConfig?: TConfig
  configSchema?: ConfigSchemaV1
  getMetrics?: () => Record<string, unknown>
  onConfigUpdate?: (nextConfig: TConfig, prevConfig: TConfig, ctx: AliceContext) => void | Promise<void>
  apply(ctx: AliceContext, config?: TConfig): void | Promise<void>
}
