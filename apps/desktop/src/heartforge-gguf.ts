/**
 * Heartforge local GGUF service (main process).
 *
 * The desktop app starts as usual; this service only listens on a loopback
 * OpenAI-compatible endpoint (http://127.0.0.1:18080/v1). Its model list is
 * the *.gguf files of a folder chosen later from the tray menu, and the first
 * request for a model starts (or switches) the local `llama-server` with that
 * file. Add the endpoint once under Settings > Models > Custom model API with
 * the "GGUF 自动启动" preset. llama-server stops when the app quits.
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, relative, sep } from 'node:path'
import type { MenuItemConstructorOptions } from 'electron'

/** Settings kept in the Electron user-data folder. */
interface GgufSettings {
  modelsDir: string
  llamaServer: string
  ctxSize: number
  gpuLayers: string
  extraArgs: string[]
}

interface GgufModel {
  readonly id: string
  readonly file: string
  readonly name: string
}

/** Dependencies the service needs from the main process. */
export interface LocalGgufOptions {
  readonly settingsPath: string
  readonly chineseLabels: () => boolean
  readonly chooseDirectory: (title: string) => Promise<string | undefined>
  readonly chooseFile: (title: string) => Promise<string | undefined>
  readonly openPath: (path: string) => void
  readonly changed: () => void
}

const PROXY_PORT = 18080
const LLAMA_PORT = 18081
const MAX_TOKENS = 8192
const STARTUP_TIMEOUT_MS = 600_000

const DEFAULTS: GgufSettings = { modelsDir: '', llamaServer: 'llama-server', ctxSize: 32768, gpuLayers: '', extraArgs: [] }

function readSettings(path: string): GgufSettings {
  try {
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (typeof raw !== 'object' || raw === null) return { ...DEFAULTS }
    const value = raw as Record<string, unknown>
    return {
      modelsDir: typeof value['modelsDir'] === 'string' ? value['modelsDir'] : DEFAULTS.modelsDir,
      llamaServer: typeof value['llamaServer'] === 'string' && value['llamaServer'] !== '' ? value['llamaServer'] : DEFAULTS.llamaServer,
      ctxSize: typeof value['ctxSize'] === 'number' && value['ctxSize'] > 0 ? value['ctxSize'] : DEFAULTS.ctxSize,
      gpuLayers: typeof value['gpuLayers'] === 'string' || typeof value['gpuLayers'] === 'number' ? String(value['gpuLayers']) : DEFAULTS.gpuLayers,
      extraArgs: Array.isArray(value['extraArgs']) ? value['extraArgs'].filter((arg): arg is string => typeof arg === 'string') : [],
    }
  } catch {
    return { ...DEFAULTS }
  }
}

function scanModels(modelsDir: string): GgufModel[] {
  if (modelsDir === '' || !existsSync(modelsDir)) return []
  const found: GgufModel[] = []
  const walk = (dir: string, depth: number): void => {
    if (depth > 6) return
    let names: string[]
    try { names = readdirSync(dir) } catch { return }
    for (const name of names) {
      const full = join(dir, name)
      let isDirectory = false
      try { isDirectory = statSync(full).isDirectory() } catch { continue }
      if (isDirectory) { walk(full, depth + 1); continue }
      if (!/\.gguf$/i.test(name)) continue
      // Vision projectors and the 2nd+ shards of split models are loaded through the first file.
      if (/^mmproj/i.test(name) || /-0*(?:[2-9]|\d{2,})-of-\d+\.gguf$/i.test(name)) continue
      const id = relative(modelsDir, full).split(sep).join('__').replace(/\.gguf$/i, '')
      found.push({ id, file: full, name: basename(full).replace(/\.gguf$/i, '') })
    }
  }
  walk(modelsDir, 0)
  return found.sort((a, b) => a.id.localeCompare(b.id))
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) { res.destroy(); return }
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Loopback endpoint plus the llama-server it starts on demand. */
export class LocalGgufService {
  private settings: GgufSettings
  private server: Server | undefined
  private listening = false
  private child: ChildProcess | undefined
  private current: string | undefined
  private switching: Promise<void> | undefined
  private lastError = ''

  /** @param options - Settings location, dialogs, and the change callback. */
  constructor(private readonly options: LocalGgufOptions) {
    this.settings = readSettings(options.settingsPath)
  }

  /** Start listening; a busy port (for example a source checkout running `pnpm gguf`) is logged and skipped. */
  start(): void {
    if (this.server !== undefined) return
    const server = createServer((req, res) => { void this.handle(req, res) })
    server.on('error', (error) => {
      this.lastError = errorMessage(error)
      console.warn('heartforge gguf: endpoint unavailable', error)
      this.listening = false
      this.options.changed()
    })
    server.listen(PROXY_PORT, '127.0.0.1', () => {
      this.listening = true
      this.options.changed()
    })
    this.server = server
  }

  /** Stop llama-server and close the endpoint; called once when the app quits. */
  dispose(): void {
    this.killChild()
    this.server?.close()
    this.server = undefined
    this.listening = false
  }

  /** Tray submenu: folder, executable, status, and stop. */
  menu(): MenuItemConstructorOptions {
    const zh = this.options.chineseLabels()
    const models = scanModels(this.settings.modelsDir)
    const status = !this.listening
      ? (zh ? `端点未启动${this.lastError === '' ? '' : `：${this.lastError}`}` : `Endpoint not running${this.lastError === '' ? '' : `: ${this.lastError}`}`)
      : this.current !== undefined
        ? (zh ? `运行中：${this.current}` : `Running: ${this.current}`)
        : (zh ? `待命（${models.length} 个模型）` : `Idle (${models.length} models)`)
    return {
      label: zh ? '本地 GGUF 模型' : 'Local GGUF models',
      submenu: [
        { label: status, enabled: false },
        { label: `http://127.0.0.1:${PROXY_PORT}/v1`, enabled: false },
        { type: 'separator' },
        {
          label: zh
            ? `选择模型文件夹…${this.settings.modelsDir === '' ? '' : `（${this.settings.modelsDir}）`}`
            : `Choose models folder…${this.settings.modelsDir === '' ? '' : ` (${this.settings.modelsDir})`}`,
          click: () => { void this.chooseModelsDir() },
        },
        {
          label: zh ? `选择 llama-server…（${this.settings.llamaServer}）` : `Choose llama-server… (${this.settings.llamaServer})`,
          click: () => { void this.chooseLlamaServer() },
        },
        { label: zh ? '打开设置文件' : 'Open settings file', click: () => { this.openSettings() } },
        { type: 'separator' },
        { label: zh ? '停止本地模型' : 'Stop local model', enabled: this.child !== undefined, click: () => { this.killChild(); this.options.changed() } },
      ],
    }
  }

  private save(): void {
    try { writeFileSync(this.options.settingsPath, `${JSON.stringify(this.settings, null, 2)}\n`) } catch (error) { console.warn('heartforge gguf: settings not saved', error) }
    this.options.changed()
  }

  private openSettings(): void {
    if (!existsSync(this.options.settingsPath)) this.save()
    this.options.openPath(this.options.settingsPath)
  }

  private async chooseModelsDir(): Promise<void> {
    const zh = this.options.chineseLabels()
    const dir = await this.options.chooseDirectory(zh ? '选择存放 .gguf 模型的文件夹' : 'Choose the folder with .gguf models')
    if (dir === undefined) return
    this.settings.modelsDir = dir
    this.save()
  }

  private async chooseLlamaServer(): Promise<void> {
    const zh = this.options.chineseLabels()
    const file = await this.options.chooseFile(zh ? '选择 llama-server 可执行文件' : 'Choose the llama-server executable')
    if (file === undefined) return
    this.settings.llamaServer = file
    this.save()
  }

  private killChild(): void {
    const proc = this.child
    this.child = undefined
    this.current = undefined
    if (proc === undefined || proc.exitCode !== null) return
    if (process.platform === 'win32' && proc.pid !== undefined) {
      // taskkill /T also ends any helper process llama-server started.
      try { spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => { proc.kill() }) } catch { proc.kill() }
    } else {
      proc.kill()
    }
  }

  private health(): Promise<boolean> {
    return new Promise((resolve) => {
      const req = httpRequest({ host: '127.0.0.1', port: LLAMA_PORT, path: '/health', method: 'GET', timeout: 2000 }, (res) => {
        res.resume()
        resolve(res.statusCode === 200)
      })
      req.on('error', () => { resolve(false) })
      req.on('timeout', () => { req.destroy(); resolve(false) })
      req.end()
    })
  }

  private async startModel(model: GgufModel): Promise<void> {
    this.killChild()
    const args = ['-m', model.file, '--host', '127.0.0.1', '--port', String(LLAMA_PORT), '--ctx-size', String(this.settings.ctxSize), '--jinja', '--alias', model.id]
    if (this.settings.gpuLayers !== '') args.push('-ngl', this.settings.gpuLayers)
    args.push(...this.settings.extraArgs)
    const proc = spawn(this.settings.llamaServer, args, { stdio: 'ignore', windowsHide: true })
    this.child = proc
    let exited = false
    let spawnError: NodeJS.ErrnoException | undefined
    proc.once('error', (error: Error) => { spawnError = error as NodeJS.ErrnoException; exited = true })
    proc.once('exit', () => {
      exited = true
      if (this.child === proc) { this.child = undefined; this.current = undefined; this.options.changed() }
    })
    const deadline = Date.now() + STARTUP_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (exited) {
        throw new Error(spawnError?.code === 'ENOENT'
          ? `llama-server not found ("${this.settings.llamaServer}"). Choose it from the tray menu: Local GGUF models.`
          : `llama-server exited while loading ${model.id}.`)
      }
      if (await this.health()) {
        this.current = model.id
        this.options.changed()
        return
      }
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    this.killChild()
    throw new Error(`timed out loading ${model.id}`)
  }

  private async ensureModel(model: GgufModel): Promise<void> {
    while (this.switching !== undefined) await this.switching.catch(() => undefined)
    if (this.current === model.id && this.child !== undefined) return
    const switching = this.startModel(model)
    this.switching = switching
    try { await switching } finally { this.switching = undefined }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = url.pathname.replace(/^\/v1(?=\/)/, '')
    const models = scanModels(this.settings.modelsDir)
    if (req.method === 'GET' && path === '/models') {
      sendJson(res, 200, { object: 'list', data: models.map(m => ({ id: m.id, object: 'model', owned_by: 'local', name: m.name, context_window: this.settings.ctxSize, max_tokens: MAX_TOKENS })) })
      return
    }
    if (req.method === 'GET' && (path === '/health' || path === '/')) { sendJson(res, 200, { status: 'ok', model: this.current ?? null }); return }
    if (req.method !== 'POST') { sendJson(res, 404, { error: { message: 'not found' } }); return }

    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
    const raw = Buffer.concat(chunks)
    let requested: unknown
    try { requested = (JSON.parse(raw.toString('utf8')) as Record<string, unknown>)['model'] } catch { sendJson(res, 400, { error: { message: 'invalid JSON body' } }); return }
    const model = models.find(m => m.id === requested)
    if (model === undefined) {
      sendJson(res, 404, { error: { message: this.settings.modelsDir === '' ? 'No models folder chosen yet (tray menu: Local GGUF models).' : `model "${String(requested)}" not found in ${this.settings.modelsDir}` } })
      return
    }
    try {
      await this.ensureModel(model)
    } catch (error) {
      this.lastError = errorMessage(error)
      sendJson(res, 503, { error: { message: this.lastError, type: 'server_error' } })
      return
    }
    const headers = { ...req.headers, host: `127.0.0.1:${LLAMA_PORT}`, 'content-length': String(raw.length) }
    const upstream = httpRequest({ host: '127.0.0.1', port: LLAMA_PORT, path: url.pathname + url.search, method: 'POST', headers }, (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers)
      up.pipe(res)
    })
    upstream.on('error', (error) => { sendJson(res, 502, { error: { message: `llama-server: ${error.message}` } }) })
    // Aborting the stream in the app aborts the generation too.
    res.on('close', () => { if (!res.writableFinished) upstream.destroy() })
    upstream.end(raw)
  }
}
