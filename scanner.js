/**
 * 全盘扫描与清理核心（鲸鱼娘深蓝小姐）
 *
 * 设计原则：
 * 1. 扫描只读，不修改任何文件。
 * 2. 删除只针对扫描时列出的已知缓存/临时目录内容，绝不删除目录本身。
 * 3. 默认护片：任何视频类文件（见 VIDEO_EXTENSIONS）默认不删除；清理时逐文件校验，
 *    即使视频藏在临时目录或回收站里也会被保留并报告数量。只有用户明确发话授权后，
 *    才可通过显式参数或 whale_delete_videos 删除用户指定的视频文件。
 */
import { promises as fsp } from 'node:fs'
import { join, extname, dirname, basename, sep } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/** 视频/影像类扩展名：这些文件在任何磁盘上都不会被删除。 */
export const VIDEO_EXTENSIONS = new Set([
  '.mp4', '.mkv', '.avi', '.mov', '.wmv', '.flv', '.rmvb', '.rm',
  '.webm', '.m4v', '.mpg', '.mpeg', '.3gp', '.vob', '.iso', '.m2ts', '.asf',
  '.mts', '.m2t', '.f4v', '.ts', '.tp', '.divx', '.xvid', '.av1',
])

/** 目录名命中这些词时整目录保护（保守策略，宁可多留不可误删）。 */
const PROTECTED_DIR_RE = /^(影片|视频|电影|日本特色影片|成人|福利|porn|adult|movies?|videos?)$/i

/** 检查单个文件路径是否属于受保护视频（按扩展名，任何磁盘都生效）。 */
export function isProtectedMediaPath(filePath) {
  return VIDEO_EXTENSIONS.has(extname(String(filePath)).toLowerCase())
}

function normalizeDrives(env, ctx) {
  if (Array.isArray(env.drives)) {
    return env.drives.map((d) => {
      const root = d.root.endsWith(sep) ? d.root : d.root + sep
      return { root, letter: d.letter ?? root.slice(0, 2), label: d.label ?? '' }
    })
  }
  if (env.root) {
    const root = env.root.endsWith(sep) ? env.root : env.root + sep
    return [{ root, letter: env.root.slice(0, 2), label: '' }]
  }
  return null
}

/**
 * 枚举本地固定磁盘（DriveType=3），不包含移动盘和网络映射盘。
 */
export async function listFixedDrives() {
  try {
    const script = "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | Select-Object DeviceID,VolumeName,Size,FreeSpace | ConvertTo-Json -Compress"
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      timeout: 20000,
      windowsHide: true,
      encoding: 'utf8',
    })
    let data = JSON.parse(stdout.trim() || '[]')
    if (!Array.isArray(data)) data = [data]
    const drives = data
      .filter((d) => typeof d?.DeviceID === 'string' && /^[A-Za-z]:$/.test(d.DeviceID))
      .map((d) => ({
        root: d.DeviceID + '\\',
        letter: d.DeviceID.toUpperCase(),
        label: typeof d.VolumeName === 'string' ? d.VolumeName : '',
      }))
    if (drives.length > 0) return drives
  } catch {
    /* fall through to letter probing */
  }
  const drives = []
  for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
    const root = `${letter}:\\`
    try {
      const st = await fsp.statfs(root)
      if (st.blocks > 0) drives.push({ root, letter: `${letter}:`, label: '' })
    } catch {
      /* not mounted */
    }
  }
  return drives
}

function resolveContext(env = {}) {
  const userHome = env.userHome ?? homedir()
  return {
    root: env.root,
    userHome,
    localAppData: env.localAppData ?? join(userHome, 'AppData', 'Local'),
    appData: env.appData ?? join(userHome, 'AppData', 'Roaming'),
    tempDir: env.tempDir ?? process.env.TEMP ?? process.env.TMP ?? tmpdir(),
    windowsDirOverride: env.windowsDir,
  }
}

const low = (s) => s.toLowerCase()
const gb = (n) => `${(n / 1024 ** 3).toFixed(2)} GB`
const human = (n) => (n >= 1024 ** 3 ? gb(n) : `${(n / 1024 ** 2).toFixed(1)} MB`)
const count = (n) => n.toLocaleString('en-US')

async function isDir(p) {
  try {
    const st = await fsp.stat(p)
    return st.isDirectory()
  } catch {
    return false
  }
}

async function mapLimit(items, limit, signal, fn) {
  const results = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (true) {
      if (signal?.aborted) return
      const i = next++
      if (i >= items.length) return
      results[i] = await fn(items[i], i)
    }
  }
  const n = Math.min(Math.max(1, limit), Math.max(1, items.length))
  await Promise.all(Array.from({ length: n }, worker))
  return results
}

/**
 * 递归统计一个目录的字节数与文件数。跳过符号链接/目录联接，避免环路。
 */
export async function walkSize(root, { signal, onFile, concurrency = 6, statConcurrency = 12 } = {}) {
  let bytes = 0
  let files = 0
  let dirs = 0
  let aborted = false
  const stack = [root]
  let active = 0

  return await new Promise((resolve) => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      resolve({ bytes, files, dirs, aborted })
    }
    const pump = () => {
      if (settled) return
      if (signal?.aborted) {
        aborted = true
        finish()
        return
      }
      if (active === 0 && stack.length === 0) {
        finish()
        return
      }
      while (active < concurrency && stack.length > 0 && !settled) {
        const dir = stack.pop()
        active++
        ;(async () => {
          try {
            const entries = await fsp.readdir(dir, { withFileTypes: true })
            dirs++
            const filePaths = []
            for (const e of entries) {
              if (e.isSymbolicLink()) continue
              const full = join(dir, e.name)
              if (e.isDirectory()) stack.push(full)
              else if (e.isFile()) filePaths.push(full)
            }
            if (filePaths.length > 0) {
              let index = 0
              const consume = async () => {
                while (index < filePaths.length) {
                  if (signal?.aborted) return
                  const fp = filePaths[index++]
                  try {
                    const st = await fsp.stat(fp)
                    if (st.isFile()) {
                      bytes += st.size
                      files++
                      if (onFile) onFile(fp, st.size)
                    }
                  } catch {
                    /* 忽略单个无法读取的文件 */
                  }
                }
              }
              const workers = []
              for (let i = 0; i < Math.min(statConcurrency, filePaths.length); i++) workers.push(consume())
              await Promise.all(workers)
            }
          } catch {
            /* 无法读取的目录跳过 */
          } finally {
            active--
            pump()
          }
        })()
      }
    }
    pump()
  })
}

async function measureDirWithChildren(dirPath, { signal, onFile } = {}) {
  let entries
  try {
    entries = await fsp.readdir(dirPath, { withFileTypes: true })
  } catch {
    return { bytes: 0, files: 0, children: [] }
  }
  const items = entries.filter((e) => !e.isSymbolicLink())
  const measured = await mapLimit(items, 3, signal, async (e) => {
    const full = join(dirPath, e.name)
    if (e.isFile()) {
      try {
        const st = await fsp.stat(full)
        if (onFile) onFile(full, st.size)
        return { name: e.name, path: full, bytes: st.size, files: 1, isDir: false }
      } catch {
        return null
      }
    }
    if (e.isDirectory()) {
      const r = await walkSize(full, { signal, onFile, concurrency: 6 })
      return { name: e.name, path: full, bytes: r.bytes, files: r.files, isDir: true }
    }
    return null
  })
  const children = measured.filter(Boolean).sort((a, b) => b.bytes - a.bytes)
  return {
    bytes: children.reduce((s, c) => s + c.bytes, 0),
    files: children.reduce((s, c) => s + c.files, 0),
    children,
  }
}

async function browserCachePaths(userDataDir) {
  const paths = []
  if (!(await isDir(userDataDir))) return paths
  let entries
  try {
    entries = await fsp.readdir(userDataDir, { withFileTypes: true })
  } catch {
    return paths
  }
  const profiles = entries
    .filter((e) => e.isDirectory() && (e.name === 'Default' || e.name === 'Guest Profile' || e.name === 'System Profile' || /^Profile \d+$/.test(e.name)))
    .map((e) => join(userDataDir, e.name))
  const rels = [
    'Cache', 'Code Cache', 'GPUCache', 'DawnCache', 'DawnGraphiteCache',
    'DawnWebGPUCache', 'GrShaderCache', 'ShaderCache',
    join('Service Worker', 'CacheStorage'), join('Service Worker', 'ScriptCache'),
  ]
  for (const profile of profiles) {
    for (const rel of rels) {
      const p = join(profile, rel)
      if (await isDir(p)) paths.push(p)
    }
  }
  for (const rel of ['ShaderCache', 'GrShaderCache', 'GraphiteDawnCache']) {
    const p = join(userDataDir, rel)
    if (await isDir(p)) paths.push(p)
  }
  return paths
}

async function buildCandidates(ctx, drive, isSystemDrive) {
  const specs = []
  const letterLower = drive.letter.replace(':', '').toLowerCase()
  const add = (baseId, label, risk, note, paths) => specs.push({
    id: `${letterLower}-${baseId}`, drive: drive.letter, label, risk, note, paths,
  })
  const existsPaths = async (paths) => {
    const out = []
    for (const p of paths) if (await isDir(p)) out.push(p)
    return out
  }

  // 所有磁盘都检查的项目
  add('recycle-bin', '回收站', 'medium', '清空后不可恢复，可能需要管理员权限；其中的视频文件仍会被保留', await existsPaths([join(drive.root, '$Recycle.Bin')]))
  add('windows-old', '旧系统目录 Windows.old', 'low', '旧系统备份，可能需要管理员权限', await existsPaths([join(drive.root, 'Windows.old')]))

  if (isSystemDrive) {
    const windowsDir = ctx.windowsDirOverride ?? join(drive.root, 'Windows')
    add('user-temp', '用户临时文件', 'low', '当前被占用的文件会自动跳过；视频文件会被保留', await existsPaths([ctx.tempDir]))
    add('windows-temp', 'Windows 临时文件', 'low', '可能需要管理员权限', await existsPaths([join(windowsDir, 'Temp')]))
    add('windows-update-cache', 'Windows 更新下载缓存', 'low', '已下载的更新可能需要重新下载；可能需要管理员权限', await existsPaths([join(windowsDir, 'SoftwareDistribution', 'Download')]))
    add('windows-upgrade-leftovers', '系统升级残留', 'low', '$WINDOWS.~BT 与 $WinREAgent；可能需要管理员权限', await existsPaths([join(drive.root, '$WINDOWS.~BT'), join(drive.root, '$WinREAgent')]))
    add('crash-dumps', '崩溃转储与错误报告', 'low', '崩溃转储及 WER 报告', await existsPaths([
      join(ctx.localAppData, 'CrashDumps'),
      join(windowsDir, 'Minidump'),
      join(ctx.localAppData, 'Microsoft', 'Windows', 'WER', 'ReportArchive'),
      join(ctx.localAppData, 'Microsoft', 'Windows', 'WER', 'ReportQueue'),
    ]))
    add('chrome-cache', 'Chrome 浏览器缓存', 'low', '只清缓存，不动书签、密码、Cookie；请先关闭浏览器', await browserCachePaths(join(ctx.localAppData, 'Google', 'Chrome', 'User Data')))
    add('edge-cache', 'Edge 浏览器缓存', 'low', '只清缓存，不动书签、密码、Cookie；请先关闭浏览器', await browserCachePaths(join(ctx.localAppData, 'Microsoft', 'Edge', 'User Data')))
    add('npm-cache', 'npm / pnpm 缓存', 'low', '下次安装依赖时会重新下载', await existsPaths([
      join(ctx.localAppData, 'npm-cache'),
      join(ctx.appData, 'npm-cache'),
      join(ctx.localAppData, 'pnpm-cache'),
      join(ctx.appData, 'pnpm-cache'),
      join(ctx.localAppData, 'pnpm', 'store'),
      join(ctx.appData, 'pnpm', 'store'),
    ]))
    add('pip-cache', 'pip 缓存', 'low', '下次安装 Python 包时会重新下载', await existsPaths([join(ctx.localAppData, 'pip', 'cache')]))
    add('conda-pkgs', 'Conda 包缓存', 'low', '只清 pkgs 缓存，不动虚拟环境；部分为硬链接，实际释放可能少于显示值', await existsPaths([
      join(ctx.userHome, '.conda', 'pkgs'),
      join(ctx.userHome, 'Anaconda3', 'pkgs'),
      join(ctx.userHome, 'miniconda3', 'pkgs'),
    ]))
    add('ollama-installers', 'Ollama 旧安装包', 'low', '只清 updates_v2 中残留的安装包', await existsPaths([join(ctx.localAppData, 'Ollama', 'updates_v2')]))
    add('d3d-shader-cache', 'DirectX 着色器缓存', 'low', '游戏/图形程序的着色器缓存，会自动重建', await existsPaths([join(ctx.localAppData, 'D3DSCache')]))
  }

  return specs.filter((s) => s.paths.length > 0)
}

function topCategory(name) {
  if (name === 'Windows' || /^\$|^System Volume Information$|^Recovery$|^boot$|^EFI$/i.test(name)) return 'Windows 系统'
  if (name === 'Program Files' || name === 'Program Files (x86)' || name === 'ProgramData' || name === 'Apps') return '程序与公共数据'
  if (name === 'Users') return '用户数据'
  if (/game|steam|riot/i.test(name)) return '游戏'
  return '其他目录'
}

const categoryOrder = ['Windows 系统', '程序与公共数据', '用户数据', '游戏', '其他目录']

async function scanOneDrive(ctx, drive, { signal } = {}) {
  const isSystemDrive = low(ctx.userHome).startsWith(low(drive.root))
  const specs = await buildCandidates(ctx, drive, isSystemDrive)

  const candidateStats = new Map()
  for (const spec of specs) for (const p of spec.paths) candidateStats.set(low(p), { path: p, bytes: 0, files: 0 })
  const trackers = [...candidateStats.values()].map((s) => ({
    stat: s, lower: low(s.path), prefix: low(s.path) + sep.toLowerCase(),
  }))

  const media = { count: 0, bytes: 0 }
  const onFile = (filePath, size) => {
    const fp = low(filePath)
    for (const t of trackers) {
      if (fp === t.lower || fp.startsWith(t.prefix)) {
        t.stat.bytes += size
        t.stat.files += 1
      }
    }
    if (VIDEO_EXTENSIONS.has(extname(fp))) {
      media.count += 1
      media.bytes += size
    }
  }

  let rootEntries
  try {
    rootEntries = await fsp.readdir(drive.root, { withFileTypes: true })
  } catch (err) {
    return { letter: drive.letter, root: drive.root, label: drive.label, error: err?.message ?? '无法读取磁盘根目录', categories: [], topDirs: [], user: null, protectedMedia: media, candidates: [], disk: { totalBytes: 0, usedBytes: 0, freeBytes: 0 } }
  }
  const usersRoot = dirname(ctx.userHome)
  const topDirs = []
  const dirTasks = []
  let usersEntry = null

  for (const e of rootEntries) {
    if (e.isSymbolicLink()) continue
    const full = join(drive.root, e.name)
    if (e.isFile()) {
      try {
        const st = await fsp.stat(full)
        onFile(full, st.size)
        topDirs.push({ name: e.name, path: full, bytes: st.size, files: 1, category: topCategory(e.name) })
      } catch { /* ignore */ }
    } else if (e.isDirectory()) {
      if (isSystemDrive && low(full) === low(usersRoot)) usersEntry = { e, full }
      else dirTasks.push({ e, full })
    }
  }

  const dirResults = await mapLimit(dirTasks, 2, signal, async ({ e, full }) => {
    const r = await walkSize(full, { signal, onFile, concurrency: 6 })
    return { name: e.name, path: full, bytes: r.bytes, files: r.files, category: topCategory(e.name) }
  })
  topDirs.push(...dirResults.filter(Boolean))

  let userInfo = null
  if (usersEntry) {
    const usersResult = await scanUsers(usersEntry.full, ctx, onFile, signal)
    userInfo = usersResult.profile
    topDirs.push({ name: usersEntry.e.name, path: usersEntry.full, bytes: usersResult.bytes, files: usersResult.files, category: '用户数据' })
  }

  const candidates = []
  for (const spec of specs) {
    let bytes = 0
    let files = 0
    for (const p of spec.paths) {
      const s = candidateStats.get(low(p))
      if (s) { bytes += s.bytes; files += s.files }
    }
    if (bytes > 0 || files > 0) {
      candidates.push({ id: spec.id, drive: drive.letter, label: spec.label, risk: spec.risk, note: spec.note, paths: spec.paths, bytes, files })
    }
  }
  candidates.sort((a, b) => b.bytes - a.bytes)

  topDirs.sort((a, b) => b.bytes - a.bytes)
  const categoryMap = new Map()
  for (const d of topDirs) {
    const prev = categoryMap.get(d.category) ?? { name: d.category, bytes: 0, files: 0 }
    prev.bytes += d.bytes
    prev.files += d.files
    categoryMap.set(d.category, prev)
  }
  const categories = [...categoryMap.values()].sort((a, b) => categoryOrder.indexOf(a.name) - categoryOrder.indexOf(b.name))

  let disk = { totalBytes: 0, usedBytes: 0, freeBytes: 0 }
  try {
    const st = await fsp.statfs(drive.root)
    const total = st.blocks * st.bsize
    const free = st.bavail * st.bsize
    disk = { totalBytes: total, usedBytes: total - free, freeBytes: free }
  } catch { /* 某些环境不支持 statfs */ }

  return {
    letter: drive.letter,
    root: drive.root,
    label: drive.label,
    disk,
    categories,
    topDirs,
    user: userInfo,
    protectedMedia: media,
    candidates,
  }
}

async function scanUsers(usersRoot, ctx, onFile, signal) {
  let totalBytes = 0
  let totalFiles = 0
  let profile = null
  let entries = []
  try {
    entries = await fsp.readdir(usersRoot, { withFileTypes: true })
  } catch {
    return { bytes: 0, files: 0, profile: null }
  }
  for (const e of entries) {
    if (e.isSymbolicLink()) continue
    const full = join(usersRoot, e.name)
    if (e.isFile()) {
      try {
        const st = await fsp.stat(full)
        onFile(full, st.size)
        totalBytes += st.size
        totalFiles += 1
      } catch { /* ignore */ }
      continue
    }
    if (!e.isDirectory()) continue
    if (low(full) === low(ctx.userHome)) {
      profile = await measureProfile(full, onFile, signal)
      totalBytes += profile.bytes
      totalFiles += profile.files
    } else {
      const r = await walkSize(full, { signal, onFile, concurrency: 6 })
      totalBytes += r.bytes
      totalFiles += r.files
    }
  }
  return { bytes: totalBytes, files: totalFiles, profile }
}

async function measureProfile(userHome, onFile, signal) {
  let entries
  try {
    entries = await fsp.readdir(userHome, { withFileTypes: true })
  } catch {
    return { home: userHome, bytes: 0, files: 0, items: [], desktop: [], local: [], roaming: [] }
  }
  const items = []
  let desktop = []
  let local = []
  let roaming = []

  for (const e of entries) {
    if (e.isSymbolicLink()) continue
    const full = join(userHome, e.name)
    if (e.isFile()) {
      try {
        const st = await fsp.stat(full)
        onFile(full, st.size)
        items.push({ name: e.name, path: full, bytes: st.size, files: 1, isDir: false })
      } catch { /* ignore */ }
      continue
    }
    if (!e.isDirectory()) continue
    if (e.name === 'AppData') {
      let appBytes = 0
      let appFiles = 0
      let appEntries = []
      try { appEntries = await fsp.readdir(full, { withFileTypes: true }) } catch { /* ignore */ }
      for (const ae of appEntries) {
        if (ae.isSymbolicLink()) continue
        const ap = join(full, ae.name)
        if (ae.isFile()) {
          try {
            const st = await fsp.stat(ap)
            onFile(ap, st.size)
            appBytes += st.size
            appFiles += 1
          } catch { /* ignore */ }
        } else if (ae.isDirectory()) {
          const m = await measureDirWithChildren(ap, { signal, onFile })
          appBytes += m.bytes
          appFiles += m.files
          if (ae.name === 'Local') local = m.children
          else if (ae.name === 'Roaming') roaming = m.children
        }
      }
      items.push({ name: e.name, path: full, bytes: appBytes, files: appFiles, isDir: true })
    } else {
      const m = await measureDirWithChildren(full, { signal, onFile })
      if (e.name === 'Desktop') desktop = m.children
      items.push({ name: e.name, path: full, bytes: m.bytes, files: m.files, isDir: true })
    }
  }

  items.sort((a, b) => b.bytes - a.bytes)
  return {
    home: userHome,
    bytes: items.reduce((s, i) => s + i.bytes, 0),
    files: items.reduce((s, i) => s + i.files, 0),
    items,
    desktop: desktop.sort((a, b) => b.bytes - a.bytes),
    local: local.sort((a, b) => b.bytes - a.bytes),
    roaming: roaming.sort((a, b) => b.bytes - a.bytes),
  }
}

/**
 * 只读扫描所有本地固定磁盘并返回结构化汇总。不修改任何文件。
 */
export async function scanAllDrives(env = {}, opts = {}) {
  const ctx = resolveContext(env)
  const signal = opts.signal
  const driveDefs = normalizeDrives(env, ctx) ?? await listFixedDrives()
  const drives = []
  for (const drive of driveDefs) {
    if (signal?.aborted) break
    drives.push(await scanOneDrive(ctx, drive, { signal }))
  }
  const allCandidates = drives.flatMap((d) => d.candidates ?? [])
  const totalBytes = drives.reduce((s, d) => s + (d.disk?.totalBytes ?? 0), 0)
  const usedBytes = drives.reduce((s, d) => s + (d.disk?.usedBytes ?? 0), 0)
  const freeBytes = drives.reduce((s, d) => s + (d.disk?.freeBytes ?? 0), 0)
  const protectedMedia = {
    count: drives.reduce((s, d) => s + (d.protectedMedia?.count ?? 0), 0),
    bytes: drives.reduce((s, d) => s + (d.protectedMedia?.bytes ?? 0), 0),
  }
  return {
    scannedAt: new Date().toISOString(),
    drives,
    candidates: allCandidates,
    totals: { totalBytes, usedBytes, freeBytes, protectedMedia, candidateBytes: allCandidates.reduce((s, c) => s + c.bytes, 0) },
  }
}

/** 兼容旧入口：扫描单个根目录。 */
export async function scanDrive(env = {}, opts = {}) {
  const ctx = resolveContext(env)
  const root = env.root ?? 'C:\\'
  const drive = { root: root.endsWith(sep) ? root : root + sep, letter: root.slice(0, 2), label: '' }
  return await scanOneDrive(ctx, drive, opts)
}

/**
 * 安全移除：删除文件/目录内容，但任何受保护视频文件一律保留；
 * 含受保护视频的目录也不会被删除（保留原路径和文件名）。
 */
async function removeSafely(target, state, signal) {
  if (signal?.aborted) {
    if (typeof signal.throwIfAborted === 'function') signal.throwIfAborted()
    return
  }
  let st
  try {
    st = await fsp.lstat(target)
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      state.skipped += 1
      if (state.errors.length < 5) state.errors.push(`${target}: ${err?.code ?? err?.message ?? 'lstat failed'}`)
    }
    return
  }
  if (st.isSymbolicLink()) {
    state.skipped += 1
    return
  }
  if (st.isFile()) {
    if (!state.allowProtectedVideos && isProtectedMediaPath(target)) {
      state.protectedFiles += 1
      state.protectedBytes += st.size
      return
    }
    try {
      await fsp.unlink(target)
      state.removedBytes += st.size
      state.removedFiles += 1
    } catch (err) {
      state.skipped += 1
      if (state.errors.length < 5) state.errors.push(`${target}: ${err?.code ?? err?.message ?? 'unlink failed'}`)
    }
    return
  }
  if (st.isDirectory()) {
    if (!state.allowProtectedVideos && PROTECTED_DIR_RE.test(basename(target))) {
      const r = await walkSize(target, { signal })
      state.protectedFiles += r.files
      state.protectedBytes += r.bytes
      return
    }
    let entries
    try {
      entries = await fsp.readdir(target, { withFileTypes: true })
    } catch (err) {
      state.skipped += 1
      if (state.errors.length < 5) state.errors.push(`${target}: ${err?.code ?? err?.message ?? 'readdir failed'}`)
      return
    }
    const beforeProtected = state.protectedFiles
    for (const e of entries) {
      if (signal?.aborted) {
        if (typeof signal.throwIfAborted === 'function') signal.throwIfAborted()
        return
      }
      await removeSafely(join(target, e.name), state, signal)
    }
    if (state.protectedFiles > beforeProtected) return // 保留目录及其中受保护视频
    try {
      await fsp.rmdir(target)
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTEMPTY') {
        state.skipped += 1
        if (state.errors.length < 5) state.errors.push(`${target}: ${err?.code ?? err?.message ?? 'rmdir failed'}`)
      }
    }
    return
  }
  state.skipped += 1
}

/**
 * 只清理给定候选项中的路径内容（不清空根目录本身）。默认保留受保护视频；
 * options.allowProtectedVideos === true 时（用户明确授权）才连同视频一起清理。
 * @param {Array} scanCandidates - 来自 scanAllDrives 的候选项
 * @param {string[]} candidateIds - 用户确认的候选 id
 */
export async function cleanScan(scanCandidates, candidateIds, signal, options = {}) {
  const allowProtectedVideos = options.allowProtectedVideos === true
  const byId = new Map(scanCandidates.map((c) => [c.id, c]))
  const results = []
  let totalRemovedBytes = 0
  let totalRemovedFiles = 0
  let totalSkipped = 0
  let totalProtectedFiles = 0
  let totalProtectedBytes = 0

  for (const id of candidateIds) {
    const cand = byId.get(id)
    if (!cand) {
      results.push({ id, label: id, ok: false, removedBytes: 0, removedFiles: 0, skipped: 0, protectedFiles: 0, protectedBytes: 0, errors: ['候选项不在本次扫描结果中'] })
      continue
    }
    const state = {
      removedBytes: 0, removedFiles: 0, removedEntries: 0,
      skipped: 0, protectedFiles: 0, protectedBytes: 0, errors: [],
      allowProtectedVideos,
    }

    for (const dir of cand.paths) {
      let entries
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true })
      } catch (err) {
        if (err?.code !== 'ENOENT') {
          state.skipped += 1
          if (state.errors.length < 5) state.errors.push(`${dir}: ${err?.code ?? err?.message ?? 'readdir failed'}`)
        }
        continue
      }
      for (const e of entries) {
        if (signal?.aborted) {
          if (typeof signal.throwIfAborted === 'function') signal.throwIfAborted()
          break
        }
        const child = join(dir, e.name)
        const beforeRemoved = state.removedFiles
        await removeSafely(child, state, signal)
        if (state.removedFiles > beforeRemoved) state.removedEntries += 1
      }
    }

    const ok = state.errors.length === 0 || state.removedEntries > 0 || state.protectedFiles > 0
    results.push({
      id: cand.id, label: cand.label, ok,
      removedBytes: state.removedBytes, removedFiles: state.removedFiles, removedEntries: state.removedEntries,
      skipped: state.skipped, protectedFiles: state.protectedFiles, protectedBytes: state.protectedBytes,
      errors: state.errors,
    })
    totalRemovedBytes += state.removedBytes
    totalRemovedFiles += state.removedFiles
    totalSkipped += state.skipped
    totalProtectedFiles += state.protectedFiles
    totalProtectedBytes += state.protectedBytes
  }

  return {
    cleanedAt: new Date().toISOString(),
    allowProtectedVideos,
    results,
    totals: {
      requested: candidateIds.length,
      completed: results.filter((r) => r.ok).length,
      removedBytes: totalRemovedBytes,
      removedFiles: totalRemovedFiles,
      skipped: totalSkipped,
      protectedFiles: totalProtectedFiles,
      protectedBytes: totalProtectedBytes,
    },
  }
}

/**
 * 用户明确要求删除视频时，仅删除给定路径下的视频类文件，同目录其他文件不动。
 */
export async function deleteVideoFiles(paths, signal) {
  const state = {
    removedBytes: 0, removedFiles: 0, skipped: 0, errors: [],
  }
  const deleted = []
  const walk = async (target) => {
    if (signal?.aborted) {
      if (typeof signal.throwIfAborted === 'function') signal.throwIfAborted()
      return
    }
    let st
    try {
      st = await fsp.lstat(target)
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        state.skipped += 1
        if (state.errors.length < 5) state.errors.push(`${target}: ${err?.code ?? err?.message ?? 'lstat failed'}`)
      }
      return
    }
    if (st.isSymbolicLink()) {
      state.skipped += 1
      return
    }
    if (st.isFile()) {
      if (!isProtectedMediaPath(target)) {
        state.skipped += 1
        return
      }
      try {
        await fsp.unlink(target)
        state.removedBytes += st.size
        state.removedFiles += 1
        deleted.push(target)
      } catch (err) {
        state.skipped += 1
        if (state.errors.length < 5) state.errors.push(`${target}: ${err?.code ?? err?.message ?? 'unlink failed'}`)
      }
      return
    }
    if (st.isDirectory()) {
      let entries
      try {
        entries = await fsp.readdir(target, { withFileTypes: true })
      } catch (err) {
        state.skipped += 1
        if (state.errors.length < 5) state.errors.push(`${target}: ${err?.code ?? err?.message ?? 'readdir failed'}`)
        return
      }
      for (const e of entries) await walk(join(target, e.name))
    }
  }
  for (const p of paths) await walk(p)
  return {
    deletedAt: new Date().toISOString(),
    deletedCount: state.removedFiles,
    deletedBytes: state.removedBytes,
    skipped: state.skipped,
    deleted,
    errors: state.errors,
  }
}

export function formatVideoDeleteResult(value) {
  const lines = []
  lines.push('## 视频文件删除结果（用户明示授权）')
  lines.push(`- 已删除 **${count(value.deletedCount)}** 个视频类文件，释放约 **${human(value.deletedBytes)}**`)
  if (value.skipped > 0) lines.push(`- 跳过 ${count(value.skipped)} 项非视频文件、符号链接或无法删除项`)
  if (value.deleted.length > 0) {
    lines.push('')
    lines.push('| 已删除文件 |')
    lines.push('|---|')
    for (const p of value.deleted.slice(0, 20)) lines.push(tableRow([`\`${p}\``]))
    if (value.deleted.length > 20) lines.push(`（其余 ${value.deleted.length - 20} 个已删除文件未列出）`)
  }
  if (value.errors.length > 0) {
    lines.push('')
    lines.push('**部分文件删除失败：**')
    for (const e of value.errors) lines.push(`- ${e}`)
  }
  lines.push('')
  lines.push('> 本次删除由用户明确指示授权，只删除了目标路径下的视频类文件，同目录其他文件未动。')
  return lines.join('\n')
}

function pathHint(cand) {
  if (cand.paths.length === 1) return cand.paths[0]
  return `${cand.paths[0]} 等 ${cand.paths.length} 处`
}

function tableRow(cells) {
  return `| ${cells.join(' | ')} |`
}

export function formatScanSummary(value) {
  const lines = []
  lines.push('## 全盘扫描结果（只读，未删除任何文件）')
  if (value.scanId) lines.push(`- 扫描编号（scanId）：\`${value.scanId}\``)
  lines.push(`- 扫描磁盘：**${value.drives.map((d) => d.letter).join('、')}**`)
  lines.push(`- 全机已用 **${gb(value.totals.usedBytes)}** / 总计 ${gb(value.totals.totalBytes)}，可用 **${gb(value.totals.freeBytes)}**`)
  lines.push('')

  lines.push('### 磁盘概览')
  lines.push('| 盘符 | 卷标 | 已用 | 可用 | 总计 |')
  lines.push('|---|---|---:|---:|---:|')
  for (const d of value.drives) {
    if (d.error) {
      lines.push(tableRow([`\`${d.letter}\``, d.error, '-', '-', '-']))
    } else {
      lines.push(tableRow([`\`${d.letter}\``, d.label || '-', gb(d.disk.usedBytes), gb(d.disk.freeBytes), gb(d.disk.totalBytes)]))
    }
  }
  lines.push('')

  for (const d of value.drives) {
    if (d.error) continue
    lines.push(`### ${d.letter} 分类汇总`)
    for (const c of d.categories ?? []) {
      lines.push(`- ${c.name}：**${gb(c.bytes)}**（${count(c.files)} 个文件）`)
    }
    lines.push('')
    lines.push(`### ${d.letter} 占用最大的顶层目录`)
    lines.push('| 目录 | 类别 | 大小 | 文件数 |')
    lines.push('|---|---|---:|---:|')
    const top = (d.topDirs ?? []).slice(0, 10)
    for (const t of top) lines.push(tableRow([`\`${t.name}\``, t.category, gb(t.bytes), count(t.files)]))
    if ((d.topDirs ?? []).length > 10) {
      const rest = d.topDirs.slice(10)
      lines.push(tableRow([`其余 ${rest.length} 项`, '-', gb(rest.reduce((s, t) => s + t.bytes, 0)), '-']))
    }
    lines.push('')

    if (d.user) {
      lines.push(`#### ${d.letter} 用户目录明细（\`${d.user.home}\`）`)
      lines.push('| 项目 | 大小 | 文件数 |')
      lines.push('|---|---:|---:|')
      for (const it of (d.user.items ?? []).slice(0, 12)) lines.push(tableRow([`\`${it.name}\``, gb(it.bytes), count(it.files)]))
      if ((d.user.desktop ?? []).length > 0) {
        lines.push('')
        lines.push('**桌面（Desktop）占用前 10**')
        lines.push('| 项目 | 大小 | 文件数 |')
        lines.push('|---|---:|---:|')
        for (const it of d.user.desktop.slice(0, 10)) lines.push(tableRow([`\`${it.name}\``, gb(it.bytes), count(it.files)]))
      }
      const appItems = [...(d.user.local ?? []), ...(d.user.roaming ?? [])].sort((a, b) => b.bytes - a.bytes).slice(0, 8)
      if (appItems.length > 0) {
        lines.push('')
        lines.push('**AppData（Local/Roaming）占用前 8**')
        lines.push('| 项目 | 大小 | 文件数 |')
        lines.push('|---|---:|---:|')
        for (const it of appItems) lines.push(tableRow([`\`${it.name}\``, gb(it.bytes), count(it.files)]))
      }
      lines.push('')
    }

    lines.push(`#### ${d.letter} 视频类文件（默认保护）`)
    lines.push(`- 共 **${count(d.protectedMedia.count)}** 个，约 **${gb(d.protectedMedia.bytes)}**。任何视频文件都不会出现在清理候选项里，默认不会被清理；只有你明确发话要求删除时才会删除。`)
    lines.push('')
  }

  const pm = value.totals.protectedMedia
  lines.push('### 护片汇总（默认不删，用户发话才删）')
  lines.push(`- 全机共识别 **${count(pm.count)}** 个视频类文件、约 **${gb(pm.bytes)}**；默认规则：**绝不主动删除任何视频文件**（按扩展名逐文件校验，即使藏在临时目录或回收站中也会保留）；只有你明确发话授权后才会删除指定视频。`)
  lines.push('')

  lines.push('### 可清理候选项（尚未删除）')
  if ((value.candidates ?? []).length === 0) {
    lines.push('没有发现可清理的候选项。')
  } else {
    lines.push('| id | 盘符 | 项目 | 约占用 | 风险 | 说明 |')
    lines.push('|---|---|---|---:|---|---|')
    for (const c of value.candidates) {
      lines.push(tableRow([`\`${c.id}\``, c.drive ?? '-', c.label, human(c.bytes), c.risk === 'low' ? '低' : '中', `${c.note}（${pathHint(c)}）`]))
    }
    lines.push('')
    lines.push(`共 **${value.candidates.length}** 项候选，合计约 **${human(value.totals.candidateBytes)}**。`)
  }
  lines.push('')
  lines.push('> 现在还没有删除任何文件。请把你要清理的候选 id 告诉助手（例如“清理 c-user-temp 和 c-npm-cache”或“全部低风险”）；助手必须得到你的明确确认后才会执行清理。')
  return lines.join('\n')
}

export function formatCleanResult(value) {
  const lines = []
  lines.push('## 全盘清理结果')
  lines.push(`- 请求候选 ${value.totals.requested} 项，完成 ${value.totals.completed} 项`)
  lines.push(`- 释放约 **${human(value.totals.removedBytes)}**，删除 ${count(value.totals.removedFiles)} 个文件，跳过 ${count(value.totals.skipped)} 项`)
  if (value.totals.protectedFiles > 0) {
    lines.push(`- 🛡️ 默认护片：保留受保护视频类文件 **${count(value.totals.protectedFiles)}** 个（约 ${human(value.totals.protectedBytes)}）`)
  }
  lines.push('')
  lines.push('| id | 项目 | 释放 | 删除文件 | 跳过 | 保护保留 | 备注 |')
  lines.push('|---|---|---:|---:|---:|---:|---|')
  for (const r of value.results) {
    const note = r.errors.length ? r.errors.slice(0, 3).join('；') : (r.removedEntries > 0 ? '已清理' : (r.protectedFiles > 0 ? '仅含受保护视频，未删除' : '无可清理内容'))
    lines.push(tableRow([`\`${r.id}\``, r.label, human(r.removedBytes), count(r.removedFiles), count(r.skipped), count(r.protectedFiles ?? 0), note]))
  }
  lines.push('')
  lines.push('> 正在使用或权限不足的文件会被跳过，插件不会强制结束程序或修改权限；所有视频类文件默认保护不删除，只有用户明确授权才会删除，个人文档和其他未在候选中确认的内容未被触碰。要清理其他项请重新扫描并确认。')
  return lines.join('\n')
}
