/**
 * dsh-skill-fast — DSH 技能发现提速插件（host-only，零第三方依赖）
 *
 * 解决的问题：
 *   DSH 的 skill-filesystem provider 在首轮/新会话里串行扫描每个技能目录（stat + readText），
 *   技能一多（本项目实测 111~146 个）就会在第一个 pre-step 卡几十秒。
 *
 * 做法（不修改 DSH 本体、不改变技能语义）：
 *   1. 包住现有及后续注册的本地 skill provider 的 list()；
 *   2. 仍调用上游 provider.roots() 与 provider.get()，因此根目录规则、frontmatter 解析、
 *      name/description/invocation 完全沿用上游实现，只把“逐个串行读取”改成有界并发读取；
 *   3. 结果放进进程内存缓存，并按 (provider 配置 + cwd) 写入磁盘缓存，下一次启动直接复用；
 *   4. 用文件 mtime/size + 根目录 mtime 作为指纹校验磁盘缓存；文件变化时由上游 watcher 的
 *      control.invalidate() 触发清空内存与磁盘缓存；
 *   5. 任何异常或 options.host 指定的远程场景都回退到原始 list()，不影响可用性。
 */

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

export const name = 'skill-fast'
export const inject = ['skills']

const VERSION = '0.1.0'
const DISK_VERSION = 1
const WRAPPED = Symbol('dsh-skill-fast.wrapped')
const PATCHED = Symbol('dsh-skill-fast.patched')
const ABSENT_CODES = new Set(['ENOENT', 'ENOTDIR', 'FS_NOT_FOUND', 'FS_NOT_DIRECTORY'])

const states = new WeakMap()

function isAbsent(error) {
  return error !== null && typeof error === 'object' && ABSENT_CODES.has(error.code)
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

function clampInt(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(n)))
}

function readConfig(config) {
  const c = config && typeof config === 'object' ? (typeof config.get === 'function' ? config.get() : config) : {}
  return {
    enabled: c.enabled !== false,
    concurrency: clampInt(c.concurrency, 16, 1, 64),
    cacheTtlHours: Math.max(0.1, Math.min(168, Number.isFinite(Number(c.cacheTtlHours)) ? Number(c.cacheTtlHours) : 12)),
    cacheDir: typeof c.cacheDir === 'string' && c.cacheDir.length > 0 ? path.resolve(c.cacheDir) : undefined,
    logStats: c.logStats === true,
  }
}

function getState() {
  return {
    dshHome: path.resolve(process.env.DSH_HOME || path.join(os.homedir(), '.dsh')),
    diskLoaded: false,
    diskFile: undefined,
    diskEntries: new Map(),
    memory: new Map(),
    inflight: new Map(),
    generation: 0,
    persistTimer: undefined,
    stats: { scans: 0, diskHits: 0, memoryHits: 0, lastScanMs: null, lastCount: null },
  }
}

function cacheFile(st, cfg) {
  const dir = cfg.cacheDir || path.join(st.dshHome, 'skill-fast')
  st.diskFile = path.join(dir, 'cache.json')
  return st.diskFile
}

function loadDisk(st, cfg) {
  if (st.diskLoaded) return
  st.diskLoaded = true
  const file = cacheFile(st, cfg)
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (data && data.version === DISK_VERSION && data.entries && typeof data.entries === 'object') {
      for (const [key, entry] of Object.entries(data.entries)) {
        if (entry && typeof entry.t === 'number' && Array.isArray(entry.candidates)) {
          st.diskEntries.set(key, entry)
        }
      }
    }
  } catch {
    // 缓存不存在、损坏或版本不符：当作首次运行，重新扫描即可。
  }
}

function persistNow(st, cfg) {
  if (!st.diskFile) return
  try {
    fs.mkdirSync(path.dirname(st.diskFile), { recursive: true })
    const entries = {}
    for (const [key, entry] of st.diskEntries) entries[key] = entry
    const tmp = `${st.diskFile}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify({ version: DISK_VERSION, pluginVersion: VERSION, entries }), 'utf8')
    try {
      fs.renameSync(tmp, st.diskFile)
    } catch {
      fs.writeFileSync(st.diskFile, fs.readFileSync(tmp))
      try { fs.unlinkSync(tmp) } catch { /* best effort */ }
    }
  } catch {
    // 写缓存失败绝不影响技能列表返回。
  }
}

function persistSoon(st, cfg) {
  if (st.persistTimer !== undefined) return
  st.persistTimer = setTimeout(() => {
    st.persistTimer = undefined
    persistNow(st, cfg)
  }, 250)
  if (typeof st.persistTimer.unref === 'function') st.persistTimer.unref()
}

function invalidateAll(st, cfg) {
  st.generation += 1
  st.memory.clear()
  st.inflight.clear()
  st.diskEntries.clear()
  if (st.persistTimer !== undefined) {
    clearTimeout(st.persistTimer)
    st.persistTimer = undefined
    persistNow(st, cfg)
  } else if (st.diskLoaded) {
    persistSoon(st, cfg)
  }
}

function isLocalFileSkillProvider(provider) {
  return provider !== null && typeof provider === 'object'
    && typeof provider.roots === 'function'
    && typeof provider.get === 'function'
    && provider.watchManager !== undefined
    && Array.isArray(provider.customSkillDirs)
}

function providerConfigFingerprint(provider) {
  return JSON.stringify({
    name: provider.name ?? null,
    dshHome: provider.dshHome ?? null,
    agentsHome: provider.agentsHome ?? null,
    includeDefaultRoots: provider.includeDefaultRoots !== false,
    customSkillDirs: provider.customSkillDirs ?? [],
    bundledSkillDir: provider.bundledSkillDir ?? null,
  })
}

function cacheKey(provider, options) {
  const cwd = typeof options.cwd === 'string' ? path.resolve(options.cwd) : ''
  return `${providerConfigFingerprint(provider)}|${cwd}`
}

async function runPool(items, concurrency, fn) {
  let next = 0
  const width = Math.min(concurrency, items.length)
  const workers = []
  for (let w = 0; w < width; w += 1) {
    workers.push((async () => {
      for (;;) {
        const index = next
        next += 1
        if (index >= items.length) return
        await fn(items[index], index)
      }
    })())
  }
  await Promise.all(workers)
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) {
    const error = new Error('skill-fast: aborted')
    error.name = 'AbortError'
    if (signal.reason !== undefined) error.cause = signal.reason
    throw error
  }
}

async function enumerateRoot(root, signal) {
  throwIfAborted(signal)
  let entries
  try {
    entries = await fsp.readdir(root.path, { withFileTypes: true })
  } catch (error) {
    if (isAbsent(error)) return { root, exists: false, rootMtime: null, items: [] }
    throw error
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  let rootMtime = null
  try {
    rootMtime = (await fsp.stat(root.path)).mtimeMs
  } catch (error) {
    if (!isAbsent(error)) throw error
  }
  const items = []
  for (const dirent of entries) {
    if (root.skipSystem === true && dirent.name === '.system') continue
    if (dirent.isDirectory()) {
      items.push({ kind: 'dir', path: path.join(root.path, dirent.name), name: dirent.name })
    } else if (dirent.isFile() && dirent.name.endsWith('.md')) {
      items.push({ kind: 'file', path: path.join(root.path, dirent.name), name: dirent.name })
    } else if (dirent.isSymbolicLink()) {
      items.push({ kind: 'symlink', path: path.join(root.path, dirent.name), name: dirent.name })
    }
  }
  return { root, exists: true, rootMtime, items }
}

async function processItem(item, root, provider, options, signal) {
  throwIfAborted(signal)
  let locatorPath
  let directory
  if (item.kind === 'dir') {
    locatorPath = path.join(item.path, 'SKILL.md')
    directory = item.path
  } else if (item.kind === 'file') {
    locatorPath = item.path
    directory = root.path
  } else {
    let target
    try {
      target = await fsp.stat(item.path)
    } catch (error) {
      if (isAbsent(error)) return null
      throw error
    }
    if (target.isDirectory()) {
      locatorPath = path.join(item.path, 'SKILL.md')
      directory = item.path
    } else if (target.isFile() && item.name.endsWith('.md')) {
      locatorPath = item.path
      directory = root.path
    } else {
      return null
    }
  }
  let st
  try {
    st = await fsp.stat(locatorPath)
  } catch (error) {
    if (isAbsent(error)) return null
    throw error
  }
  if (!st.isFile()) return null
  const locator = { path: locatorPath, directory }
  const probe = {
    name: '__skill_fast_probe__',
    description: '',
    invocation: { modelInvocable: true, userInvocable: true },
    provider: provider.name,
    source: root.source,
    rank: root.rank,
    locator,
    resourceBase: { kind: 'directory', path: directory },
    path: locatorPath,
  }
  throwIfAborted(signal)
  let definition
  try {
    definition = await provider.get(probe, options)
  } catch (error) {
    if (isAbsent(error)) return null
    throw error
  }
  if (definition === undefined) {
    return { fileFp: { path: locatorPath, mtimeMs: st.mtimeMs, size: st.size }, candidate: null }
  }
  const candidate = {
    name: definition.name,
    description: definition.description,
    ...(definition.whenToUse !== undefined ? { whenToUse: definition.whenToUse } : {}),
    invocation: definition.invocation,
    provider: provider.name,
    source: root.source,
    rank: root.rank,
    locator,
    resourceBase: { kind: 'directory', path: directory },
    path: definition.path,
    ...(definition.metadata !== undefined ? { metadata: definition.metadata } : {}),
  }
  return { fileFp: { path: locatorPath, mtimeMs: st.mtimeMs, size: st.size }, candidate }
}

async function validateFingerprint(fp, signal, concurrency) {
  if (!fp || !Array.isArray(fp.roots) || !Array.isArray(fp.files)) return false
  let ok = true
  const tasks = []
  for (const root of fp.roots) tasks.push({ kind: 'root', ...root })
  for (const file of fp.files) tasks.push({ kind: 'file', ...file })
  await runPool(tasks, concurrency, async (task) => {
    if (!ok) return
    throwIfAborted(signal)
    try {
      const st = await fsp.stat(task.path)
      if (task.kind === 'root') {
        if (st.mtimeMs !== task.mtimeMs) ok = false
      } else if (st.mtimeMs !== task.mtimeMs || st.size !== task.size) {
        ok = false
      }
    } catch (error) {
      if (isAbsent(error)) {
        if (task.kind === 'root') {
          if (task.mtimeMs !== null) ok = false
        } else {
          ok = false
        }
      } else {
        ok = false
      }
    }
  })
  return ok
}

async function scanFast(provider, options, state, cfg) {
  const started = Date.now()
  const signal = options.signal
  throwIfAborted(signal)
  const roots = await provider.roots(options.cwd, signal)
  throwIfAborted(signal)
  let complete = true
  try {
    await provider.watchManager.observeRoots(roots)
  } catch (error) {
    if (provider.disposal !== undefined) throw error
    complete = false
  }
  // 与上游顺序一致：先标准根，再 trusted 根，组内保持 roots() 的顺序。
  const ordered = [...roots.filter(root => root.trustedHost !== true), ...roots.filter(root => root.trustedHost === true)]

  const rootInfos = new Array(ordered.length)
  await runPool(ordered.map((root, index) => ({ root, index })), cfg.concurrency, async ({ root, index }) => {
    try {
      rootInfos[index] = await enumerateRoot(root, signal)
    } catch (error) {
      if (signal && signal.aborted) throw error
      complete = false
      rootInfos[index] = { root, exists: true, rootMtime: null, items: [], failed: true }
    }
  })

  const tasks = []
  for (let r = 0; r < rootInfos.length; r += 1) {
    const info = rootInfos[r]
    if (!info || info.failed) continue
    for (const item of info.items) tasks.push({ rootInfo: info, item })
  }
  const results = new Map()
  await runPool(tasks, cfg.concurrency, async (task) => {
    const { rootInfo, item } = task
    if (rootInfo.failed) return
    try {
      const value = await processItem(item, rootInfo.root, provider, options, signal)
      if (value !== null) {
        let list = results.get(rootInfo)
        if (!list) { list = []; results.set(rootInfo, list) }
        list.push(value)
      }
    } catch (error) {
      if ((signal && signal.aborted) || provider.disposal !== undefined) throw error
      rootInfo.failed = true
      complete = false
    }
  })

  const candidates = []
  const filesFp = []
  const rootsFp = []
  for (const info of rootInfos) {
    if (!info) continue
    rootsFp.push({ path: info.root.path, mtimeMs: info.exists ? info.rootMtime : null })
    if (info.failed) continue
    const list = results.get(info) || []
    for (const value of list) {
      filesFp.push(value.fileFp)
      if (value.candidate !== null) candidates.push(value.candidate)
    }
  }
  const fp = { roots: rootsFp, files: filesFp }
  state.stats.scans += 1
  state.stats.lastScanMs = Date.now() - started
  state.stats.lastCount = candidates.length
  return { candidates, complete, fp }
}

async function doFastList(key, provider, options, state, cfg) {
  const signal = options.signal
  loadDisk(state, cfg)
  const now = Date.now()
  const disk = state.diskEntries.get(key)
  if (disk && now - disk.t <= cfg.cacheTtlHours * 3_600_000 && disk.fp) {
    let valid = false
    try {
      valid = await validateFingerprint(disk.fp, signal, cfg.concurrency)
    } catch (error) {
      if (signal && signal.aborted) throw error
      valid = false
    }
    if (valid) {
      state.memory.set(key, { t: disk.t, candidates: disk.candidates, fp: disk.fp, complete: true })
      state.stats.diskHits += 1
      return { candidates: disk.candidates, complete: true }
    }
    state.diskEntries.delete(key)
  }
  const generation = state.generation
  const result = await scanFast(provider, options, state, cfg)
  if (result.complete && !(signal && signal.aborted) && generation === state.generation) {
    const t = Date.now()
    const entry = { t, candidates: result.candidates, fp: result.fp }
    state.memory.set(key, entry)
    state.diskEntries.set(key, entry)
    persistSoon(state, cfg)
  }
  return result
}

async function fastList(provider, originalList, options, state, cfg, logger) {
  if (!options || typeof options !== 'object' || options.host !== undefined) {
    return originalList.call(provider, options)
  }
  throwIfAborted(options.signal)
  const key = cacheKey(provider, options)
  const memory = state.memory.get(key)
  if (memory && Date.now() - memory.t <= cfg.cacheTtlHours * 3_600_000) {
    state.stats.memoryHits += 1
    return memory.candidates.slice()
  }
  if (state.inflight.has(key)) {
    return (await state.inflight.get(key)).candidates.slice()
  }
  const started = Date.now()
  const task = doFastList(key, provider, options, state, cfg)
  state.inflight.set(key, task)
  let result
  try {
    result = await task
  } finally {
    if (state.inflight.get(key) === task) state.inflight.delete(key)
  }
  if (cfg.logStats) {
    try {
      logger?.info?.(`[skill-fast] ${provider.name}: ${result.candidates.length} 个技能，${Date.now() - started}ms，complete=${result.complete}`)
    } catch { /* logging must never break listing */ }
  }
  if (result.complete) return result.candidates.slice()
  return { candidates: result.candidates.slice(), complete: false }
}

function installProvider(provider, state, cfg, logger, undos) {
  if (!isLocalFileSkillProvider(provider) || provider[WRAPPED] === true) return
  const hadOwn = Object.prototype.hasOwnProperty.call(provider, 'list')
  const originalList = provider.list
  const wrapped = async function list(options = {}) {
    try {
      return await fastList(provider, originalList, options, state, cfg, logger)
    } catch (error) {
      if (options && options.signal && options.signal.aborted) throw error
      if (provider.disposal !== undefined) throw error
      try { logger?.warn?.(`[skill-fast] 快速路径失败，回退原实现：${errorText(error)}`) } catch { /* ignore */ }
      return originalList.call(provider, options)
    }
  }
  provider.list = wrapped
  provider[WRAPPED] = true
  undos.push(() => {
    try {
      if (provider.list === wrapped) {
        if (hadOwn) provider.list = originalList
        else delete provider.list
      }
      provider[WRAPPED] = false
    } catch { /* provider may already be disposed */ }
  })
}

function eachProvider(skills, fn) {
  const layers = skills?.layers
  if (!layers) return
  const visit = (layer) => {
    const data = layer?.providers?.data
    if (data && typeof data.values === 'function') {
      for (const entry of data.values()) if (entry?.provider) fn(entry.provider)
    }
  }
  visit(layers.global)
  if (layers.scoped && typeof layers.scoped.values === 'function') {
    for (const layer of layers.scoped.values()) visit(layer)
  }
}

export function apply(ctx, config) {
  const cfg = readConfig(config)
  if (!cfg.enabled) return
  const skills = ctx?.skills
  if (!skills || skills[PATCHED] === true) return
  const state = getState()
  states.set(skills, state)
  const logger = (() => {
    try { return ctx.logger('skill-fast') ?? ctx.logger } catch { return undefined }
  })()
  const undos = []
  try {
    eachProvider(skills, provider => installProvider(provider, state, cfg, logger, undos))
    const originalRegister = skills.registerProvider
    if (typeof originalRegister === 'function') {
      const wrappedRegister = function registerProvider(create) {
        return originalRegister.call(this, (control) => {
          const wrappedControl = {
            get signal() { return control.signal },
            invalidate() {
              try { invalidateAll(state, cfg) } catch { /* ignore cache errors */ }
              return control.invalidate()
            },
          }
          const provider = create(wrappedControl)
          try { installProvider(provider, state, cfg, logger, undos) } catch { /* never break provider registration */ }
          return provider
        })
      }
      skills.registerProvider = wrappedRegister
      skills[PATCHED] = true
      undos.push(() => {
        if (skills.registerProvider === wrappedRegister) skills.registerProvider = originalRegister
        skills[PATCHED] = false
      })
    }
  } catch (error) {
    try { logger?.warn?.(`[skill-fast] 安装失败：${errorText(error)}`) } catch { /* ignore */ }
  }
  try { logger?.info?.(`[skill-fast] v${VERSION} 已启用（并发 ${cfg.concurrency}，缓存 ${cfg.cacheTtlHours}h）`) } catch { /* ignore */ }
  try {
    ctx.effect?.(() => () => {
      for (const undo of undos.reverse()) { try { undo() } catch { /* ignore */ } }
      try {
        if (state.persistTimer !== undefined) {
          clearTimeout(state.persistTimer)
          state.persistTimer = undefined
        }
        persistNow(state, cfg)
      } catch { /* ignore */ }
    })
  } catch { /* ignore */ }
}

export const __testing = { states, readConfig }
