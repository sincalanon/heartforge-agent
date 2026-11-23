#!/usr/bin/env node
/**
 * Heartforge local GGUF launcher.
 *
 * Pick a .gguf model in the model picker and it starts: this script scans a
 * models folder, serves an OpenAI-compatible endpoint whose model list is
 * those files, and on the first request for a model starts (or switches) the
 * local `llama-server` with that file, waits until it is healthy, and forwards
 * the request. Switching models restarts llama-server with the new file;
 * quitting stops it.
 *
 * It is additive: it only adds one pi-ai provider route (`local-gguf`) through
 * a `--patch` overlay and leaves every existing provider and feature as is.
 *
 * Usage:
 *   node scripts/heartforge-gguf.mjs --models ~/models            # proxy + web UI
 *   node scripts/heartforge-gguf.mjs --models ~/models --no-web   # proxy only
 *   node scripts/heartforge-gguf.mjs --models D:\models --ngl 99 --ctx 32768 -- --flash-attn on
 *
 * Options (environment variable in brackets):
 *   --models <dir>         folder scanned recursively for *.gguf      [HEARTFORGE_GGUF_DIR]
 *   --llama-server <path>  llama-server executable (default: from PATH) [LLAMA_SERVER]
 *   --port <n>             proxy port the app talks to (default 18080)
 *   --llama-port <n>       port llama-server listens on (default 18081)
 *   --ctx <n>              context size passed as --ctx-size (default 32768)
 *   --ngl <n>              GPU layers passed as -ngl (default: llama-server's own)
 *   --max-tokens <n>       per-request output cap shown to the app (default 8192)
 *   --idle-minutes <n>     stop llama-server after n idle minutes (default 0 = never)
 *   --startup-timeout <s>  seconds to wait for a model to load (default 600)
 *   --no-web               do not start `dsh web`
 *   --web-args "<args>"    extra arguments for `dsh web`
 *   -- <args...>           extra arguments passed to llama-server
 */
import { spawn } from 'node:child_process'
import { createServer, request as httpRequest } from 'node:http'
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROUTE = 'local-gguf'
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

// ---------- arguments ----------
const argv = process.argv.slice(2)
const passIndex = argv.indexOf('--')
const llamaExtra = passIndex === -1 ? [] : argv.slice(passIndex + 1)
const own = passIndex === -1 ? argv : argv.slice(0, passIndex)
const flags = new Map()
for (let i = 0; i < own.length; i++) {
  const arg = own[i]
  if (!arg.startsWith('--')) continue
  const key = arg.slice(2)
  const next = own[i + 1]
  if (next === undefined || next.startsWith('--')) flags.set(key, true)
  else { flags.set(key, next); i++ }
}
if (flags.has('help') || flags.has('h')) {
  const text = (await import('node:fs')).readFileSync(fileURLToPath(import.meta.url), 'utf8')
  console.log(text.split('*/')[0].replace(/^#!.*\n\/\*\*?/, '').replace(/^ \* ?/gm, ''))
  process.exit(0)
}
const expandHome = p => (p.startsWith('~') ? join(homedir(), p.slice(1)) : p)
const num = (key, fallback) => (flags.has(key) ? Number(flags.get(key)) : fallback)

const modelsDir = resolve(expandHome(String(flags.get('models') ?? process.env.HEARTFORGE_GGUF_DIR ?? join(homedir(), 'models'))))
const llamaServer = String(flags.get('llama-server') ?? process.env.LLAMA_SERVER ?? 'llama-server')
const proxyPort = num('port', 18080)
const llamaPort = num('llama-port', 18081)
const ctxSize = num('ctx', 32768)
const gpuLayers = flags.has('ngl') ? String(flags.get('ngl')) : undefined
const maxTokens = num('max-tokens', 8192)
const idleMinutes = num('idle-minutes', 0)
const startupTimeoutMs = num('startup-timeout', 600) * 1000
const withWeb = !flags.has('no-web')
const webArgs = flags.has('web-args') ? String(flags.get('web-args')).split(/\s+/).filter(Boolean) : []

const log = (...parts) => console.log('[gguf]', ...parts)

// ---------- model discovery ----------
/** Scan the models folder; ids are paths relative to it without `.gguf`, sub-folders joined by `__`. */
function scanModels() {
  if (!existsSync(modelsDir)) return []
  const found = []
  const walk = dir => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name)
      let st
      try { st = statSync(full) } catch { continue }
      if (st.isDirectory()) walk(full)
      else if (/\.gguf$/i.test(name)) {
        // Skip vision projectors and the 2nd+ shards of split models; llama-server loads shards from the first.
        if (/^mmproj/i.test(name) || /-0*(?:[2-9]|\d{2,})-of-\d+\.gguf$/i.test(name)) continue
        const id = relative(modelsDir, full).split(sep).join('__').replace(/\.gguf$/i, '')
        found.push({ id, file: full, name: basename(full).replace(/\.gguf$/i, '') })
      }
    }
  }
  walk(modelsDir)
  return found.sort((a, b) => a.id.localeCompare(b.id))
}

// ---------- llama-server lifecycle ----------
let child = null
let current = null // model id the running child serves
let switching = null // promise of an in-flight start
let idleTimer = null
let inflight = 0

function stopChild() {
  if (child === null) return Promise.resolve()
  const proc = child
  child = null
  current = null
  return new Promise(done => {
    const timer = setTimeout(() => { try { proc.kill('SIGKILL') } catch {} }, 8000)
    proc.once('exit', () => { clearTimeout(timer); done() })
    try { proc.kill() } catch { clearTimeout(timer); done() }
  })
}

function health() {
  return new Promise(ok => {
    const req = httpRequest({ host: '127.0.0.1', port: llamaPort, path: '/health', method: 'GET', timeout: 2000 }, res => {
      res.resume(); ok(res.statusCode === 200)
    })
    req.on('error', () => ok(false))
    req.on('timeout', () => { req.destroy(); ok(false) })
    req.end()
  })
}

async function startModel(model) {
  await stopChild()
  const args = ['-m', model.file, '--host', '127.0.0.1', '--port', String(llamaPort), '--ctx-size', String(ctxSize), '--jinja', '--alias', model.id]
  if (gpuLayers !== undefined) args.push('-ngl', gpuLayers)
  args.push(...llamaExtra)
  log(`starting llama-server for ${model.id}`)
  const proc = spawn(llamaServer, args, { stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true })
  child = proc
  let exited = false
  let spawnError
  proc.once('error', error => { spawnError = error; exited = true })
  proc.once('exit', code => {
    exited = true
    if (child === proc) { child = null; current = null; log(`llama-server exited (${code ?? 'signal'})`) }
  })
  const deadline = Date.now() + startupTimeoutMs
  while (Date.now() < deadline) {
    if (exited) {
      throw new Error(spawnError?.code === 'ENOENT'
        ? `llama-server not found ("${llamaServer}"). Put it on PATH or pass --llama-server <path>.`
        : `llama-server exited while loading ${model.id}; see its output above.`)
    }
    if (await health()) { current = model.id; log(`ready: ${model.id}`); return }
    await new Promise(r => setTimeout(r, 500))
  }
  await stopChild()
  throw new Error(`timed out loading ${model.id} after ${startupTimeoutMs / 1000}s`)
}

/** Make sure llama-server serves `model`, serialising concurrent switches. */
async function ensureModel(model) {
  while (switching !== null) await switching.catch(() => {})
  if (current === model.id && child !== null) return
  switching = startModel(model)
  try { await switching } finally { switching = null }
}

function touchIdle() {
  if (idleMinutes <= 0) return
  if (idleTimer !== null) clearTimeout(idleTimer)
  idleTimer = setTimeout(() => {
    if (inflight === 0 && child !== null) { log('idle, stopping llama-server'); void stopChild() }
  }, idleMinutes * 60_000)
}

// ---------- proxy ----------
const sendJson = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}
const modelEntry = m => ({ id: m.id, object: 'model', owned_by: 'local', name: m.name, context_window: ctxSize, max_tokens: maxTokens })

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const path = url.pathname.replace(/^\/v1(?=\/)/, '')
  if (req.method === 'GET' && path === '/models') return sendJson(res, 200, { object: 'list', data: scanModels().map(modelEntry) })
  if (req.method === 'GET' && (path === '/health' || path === '/')) return sendJson(res, 200, { status: 'ok', model: current })
  if (req.method !== 'POST') return sendJson(res, 404, { error: { message: 'not found' } })

  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const raw = Buffer.concat(chunks)
  let body
  try { body = JSON.parse(raw.toString('utf8')) } catch { return sendJson(res, 400, { error: { message: 'invalid JSON body' } }) }
  const model = scanModels().find(m => m.id === body.model)
  if (model === undefined) return sendJson(res, 404, { error: { message: `model "${body.model}" not found in ${modelsDir}` } })

  inflight++
  try {
    await ensureModel(model)
  } catch (error) {
    inflight--
    log(String(error.message ?? error))
    return sendJson(res, 503, { error: { message: String(error.message ?? error), type: 'server_error' } })
  }
  const headers = { ...req.headers, host: `127.0.0.1:${llamaPort}`, 'content-length': String(raw.length) }
  const upstream = httpRequest({ host: '127.0.0.1', port: llamaPort, path: url.pathname + url.search, method: 'POST', headers }, up => {
    res.writeHead(up.statusCode ?? 502, up.headers)
    up.pipe(res)
    up.on('end', () => { inflight--; touchIdle() })
  })
  upstream.on('error', error => {
    inflight--
    if (!res.headersSent) sendJson(res, 502, { error: { message: `llama-server: ${error.message}` } })
    else res.destroy()
  })
  // The app aborting a stream aborts the upstream generation too.
  res.on('close', () => { if (!res.writableFinished) upstream.destroy() })
  upstream.end(raw)
})

// ---------- app wiring ----------
function writePatch(models) {
  const dir = join(repoRoot, '.local')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'local-gguf.patch.yml')
  const q = s => JSON.stringify(s)
  const lines = [
    '# Generated by scripts/heartforge-gguf.mjs; regenerated on every launch.',
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    `      ${ROUTE}:`,
    `        displayName: ${q('本地 GGUF')}`,
    '        api: openai-completions',
    `        baseURL: ${q(`http://127.0.0.1:${proxyPort}/v1`)}`,
    `        defaultContextWindow: ${ctxSize}`,
    `        defaultMaxTokens: ${maxTokens}`,
    '        models:',
    ...models.flatMap(m => [
      `          - id: ${q(m.id)}`,
      `            name: ${q(m.name)}`,
      `            contextWindow: ${ctxSize}`,
      `            maxTokens: ${maxTokens}`,
    ]),
  ]
  writeFileSync(file, lines.join('\n') + '\n')
  return file
}

let web = null
async function shutdown(code = 0) {
  if (web !== null) { try { web.kill() } catch {} }
  server.close()
  await stopChild()
  process.exit(code)
}
process.on('SIGINT', () => { void shutdown(0) })
process.on('SIGTERM', () => { void shutdown(0) })

const models = scanModels()
log(`models folder: ${modelsDir}`)
if (models.length === 0) log('no .gguf files found yet; add some and restart (or pass --models <dir>)')
else for (const m of models) log(`  - ${m.id}`)

server.listen(proxyPort, '127.0.0.1', () => {
  log(`endpoint: http://127.0.0.1:${proxyPort}/v1  (llama-server: ${llamaServer}, port ${llamaPort})`)
  if (!withWeb) return
  if (models.length === 0) { log('not starting the web UI: no models to register'); return }
  const patch = writePatch(models)
  log('starting web UI; pick a model under "本地 GGUF" and send a message to load it')
  web = spawn(process.execPath, ['--import', 'tsx/esm', join(repoRoot, 'apps/cli/src/bin.ts'), 'web', '--patch', patch, ...webArgs], {
    cwd: repoRoot, stdio: 'inherit',
  })
  web.on('exit', code => { web = null; void shutdown(code ?? 0) })
})
server.on('error', error => { log(`cannot listen on ${proxyPort}: ${error.message}`); void shutdown(1) })
