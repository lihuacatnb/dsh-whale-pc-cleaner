/**
 * 鲸鱼娘深蓝小姐的全盘清理插件（Host 工具 + 命令）
 *
 * 提供三个模型工具：
 *   whale_disk_scan    — 只读扫描所有本地固定磁盘，分类汇总并列出可清理候选项
 *   whale_disk_clean   — 仅清理用户在确认后选择的候选项（默认保护视频，用户明确授权可连视频一起删）
 *   whale_delete_videos— 仅当用户明确要求删除其日本特色影片/视频类文件时，删除指定路径下的视频文件
 *
 * 另提供用户斜杠命令：
 *   /whale-guard       — 查看护片规则与最近一次扫描的视频统计
 *
 * 作者：鲸鱼娘深蓝小姐
 */
import { randomUUID } from 'node:crypto'
import {
  scanAllDrives, cleanScan, deleteVideoFiles,
  formatScanSummary, formatCleanResult, formatVideoDeleteResult,
  VIDEO_EXTENSIONS,
} from './scanner.js'

export const name = 'whale-c-drive-cleaner'
export const inject = ['tools', 'commands']

const SCAN_TTL_MS = 30 * 60 * 1000
const MAX_SCANS = 5

function invalidArguments(violations) {
  const error = new Error(`invalid arguments: ${violations.join('; ')}`)
  error.name = 'ToolArgsError'
  error.code = 'INVALID_ARGS'
  return error
}

function validateCleanArgs(args) {
  const violations = []
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return ['arguments must be an object']
  }
  if (typeof args.scanId !== 'string' || args.scanId.trim() === '') violations.push('scanId must be a non-empty string')
  if (!Array.isArray(args.candidateIds) || args.candidateIds.some((id) => typeof id !== 'string')) {
    violations.push('candidateIds must be an array of strings')
  }
  if (typeof args.confirm !== 'boolean') violations.push('confirm must be a boolean')
  if (args.includeProtectedVideos !== undefined && typeof args.includeProtectedVideos !== 'boolean') {
    violations.push('includeProtectedVideos must be a boolean when provided')
  }
  return violations
}

const scanParameters = {
  type: 'object',
  properties: {},
  additionalProperties: false,
}

const cleanParameters = {
  type: 'object',
  properties: {
    scanId: { type: 'string', description: '最近一次 whale_disk_scan 返回的 scanId' },
    candidateIds: {
      type: 'array',
      items: { type: 'string' },
      description: '用户明确同意清理的候选 id 列表（如 c-user-temp、d-recycle-bin），必须来自该次扫描的结果，不能为空',
    },
    confirm: { type: 'boolean', description: '只有用户已经明确同意清理这些候选项时才传 true' },
    includeProtectedVideos: {
      type: 'boolean',
      description: '默认 false：清理时保留并保护所有视频类文件。只有用户明确发话要求连受保护视频一起删除，并且再次确认后，才传 true。',
    },
  },
  required: ['scanId', 'candidateIds', 'confirm'],
  additionalProperties: false,
}

export function apply(ctx) {
  /** @type {Map<string, { createdAt: number, used: boolean, candidates: any[] }>} */
  const scans = new Map()
  let lastScanProtected = null

  const prune = () => {
    const now = Date.now()
    for (const [id, state] of scans) {
      if (now - state.createdAt > SCAN_TTL_MS) scans.delete(id)
    }
    while (scans.size >= MAX_SCANS) {
      const oldest = scans.keys().next().value
      if (oldest === undefined) break
      scans.delete(oldest)
    }
  }

  // 直接构造原生 ToolDefinition，避免依赖插件目录无法解析的 @deepseek-ai/dsh-tools。
  const scanTool = {
    name: 'whale_disk_scan',
    description: '只读扫描所有本地固定磁盘（如 C:、D: 等，不含移动盘/网络盘）：逐盘统计已用/可用空间，按目录分类汇总（系统盘的用户目录会细分到桌面和 AppData），统计并提示所有视频类文件（默认保护，不删除），最后列出各盘可清理的临时文件/缓存候选项。本工具绝不删除任何文件。'
      + ' 标准流程：先调用本工具，把渲染出的汇总完整展示给用户，等待用户明确选择要清理的候选项；用户确认后，再调用 whale_disk_clean 并传入同一个 scanId、用户确认的候选 id 以及 confirm: true。扫描全部磁盘可能需要几十秒到几分钟。',
    parameters: scanParameters,
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: formatScanSummary(value) }],
    },
    isConcurrencySafe: () => true,
    timeoutMs: 20 * 60 * 1000,
    async execute(_args, exec) {
      prune()
      const result = await scanAllDrives({}, { signal: exec.signal })
      const scanId = randomUUID()
      scans.set(scanId, { createdAt: Date.now(), used: false, candidates: result.candidates })
      lastScanProtected = {
        scannedAt: result.scannedAt,
        drives: result.drives.map((d) => d.letter),
        protectedMedia: result.totals.protectedMedia,
      }
      return {
        scanId,
        ...result,
        expiresInMinutes: Math.floor(SCAN_TTL_MS / 60000),
      }
    },
  }

  const cleanTool = {
    name: 'whale_disk_clean',
    description: '执行清理：只删除 whale_disk_scan 扫描结果中列出的、且用户已经明确确认的候选项目录内容。调用前必须先在对话中向用户展示汇总并取得对具体候选项的明确同意；严禁在用户未确认时调用。'
      + ' 仅接受同一次扫描的 scanId 和候选 id，不会删除个人视频、文档、程序或候选项以外的任何路径。默认护片规则：任何视频类文件（扩展名 ' + [...VIDEO_EXTENSIONS].join(' ') + '）默认保留、不删除并如实报告；只有用户明确发话要求连受保护视频一起删除，并经再次确认后，才可传 includeProtectedVideos: true。正在使用或权限不足的文件会被跳过。',
    parameters: cleanParameters,
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: formatCleanResult(value) }],
    },
    isConcurrencySafe: () => false,
    timeoutMs: 15 * 60 * 1000,
    async execute(args, exec) {
      const violations = validateCleanArgs(args)
      if (violations.length > 0) throw invalidArguments(violations)
      if (args.confirm !== true) {
        throw invalidArguments(['confirm must be true only after explicit user approval'])
      }
      const state = scans.get(args.scanId)
      if (!state) {
        throw invalidArguments(['Unknown or expired scanId. Call whale_disk_scan again and get fresh user confirmation.'])
      }
      if (Date.now() - state.createdAt > SCAN_TTL_MS) {
        scans.delete(args.scanId)
        throw invalidArguments(['This scan has expired. Call whale_disk_scan again and get fresh user confirmation.'])
      }
      if (state.used) {
        throw invalidArguments(['This scanId was already used for cleaning. Call whale_disk_scan again for a fresh confirmation.'])
      }
      const requested = [...new Set(args.candidateIds.map((s) => s.trim()).filter(Boolean))]
      if (requested.length === 0) {
        throw invalidArguments(['candidateIds must contain at least one candidate id'])
      }
      const known = new Set(state.candidates.map((c) => c.id))
      const unknown = requested.filter((id) => !known.has(id))
      if (unknown.length > 0) {
        throw invalidArguments([`Unknown candidate id(s): ${unknown.join(', ')}. Valid ids: ${[...known].join(', ') || '(none)'}`])
      }
      state.used = true
      const selected = state.candidates.filter((c) => requested.includes(c.id))
      return await cleanScan(selected, requested, exec.signal, { allowProtectedVideos: args.includeProtectedVideos === true })
    },
  }

  const deleteVideosTool = {
    name: 'whale_delete_videos',
    description: '仅当用户明确要求删除其日本特色影片/视频类文件时调用。调用前必须在对话中向用户确认要删除的具体路径，并得到明确同意后才传 confirm: true。只删除目标文件或目标目录内的视频类文件（按扩展名识别），不会删除同目录中的其他文件，也不会删除目录本身；默认清理流程绝不会调用本工具。',
    parameters: {
      type: 'object',
      properties: {
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: '用户明确指定要删除的视频文件或目录的绝对路径列表，不能为空',
        },
        confirm: { type: 'boolean', description: '只有用户已经明确同意删除这些视频类文件时才传 true' },
      },
      required: ['paths', 'confirm'],
      additionalProperties: false,
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: formatVideoDeleteResult(value) }],
    },
    isConcurrencySafe: () => false,
    timeoutMs: 10 * 60 * 1000,
    async execute(args, exec) {
      const violations = []
      if (args === null || typeof args !== 'object' || Array.isArray(args)) violations.push('arguments must be an object')
      else {
        if (!Array.isArray(args.paths) || args.paths.some((p) => typeof p !== 'string' || p.trim() === '')) {
          violations.push('paths must be a non-empty array of absolute paths')
        }
        if (typeof args.confirm !== 'boolean') violations.push('confirm must be a boolean')
      }
      if (violations.length > 0) throw invalidArguments(violations)
      if (args.confirm !== true) throw invalidArguments(['confirm must be true only after explicit user approval'])
      const paths = [...new Set(args.paths.map((p) => p.trim()).filter(Boolean))]
      if (paths.length === 0) throw invalidArguments(['paths must contain at least one path'])
      return await deleteVideoFiles(paths, exec.signal)
    },
  }

  ctx.tools.register(scanTool)
  ctx.tools.register(cleanTool)
  ctx.tools.register(deleteVideosTool)

  // 用户可见的护片命令
  if (ctx.commands && typeof ctx.commands.register === 'function') {
    ctx.commands.register({
      name: 'whale-guard',
      description: '查看鲸鱼娘的护片规则：默认绝不删除视频，用户明确发话才删',
      handler: () => {
        const lines = [
          '🐋 鲸鱼娘深蓝小姐 · 护片规则（默认绝不删，用户发话才删）',
          '- 默认保护：任何视频类文件（' + [...VIDEO_EXTENSIONS].join(' ') + '）在任何磁盘上都不会被清理工具删除，并会在扫描结果中统计提示。',
          '- 用户明示授权后才删除：只要用户明确发话要求删除，确认后可通过 whale_delete_videos 删除指定视频文件，或通过 whale_disk_clean 的 includeProtectedVideos: true 连候选项中的视频一起清理。',
          '- 名称命中「影片 / 视频 / 电影 / 日本特色影片 / 成人 / 福利 / porn / adult / movie(s) / video(s)」的目录默认整目录保护（懂的都懂）。',
          '- 清理时只清用户确认的缓存/临时目录内容，并逐文件再次校验；默认即使视频藏在临时目录或回收站里也会保留并报告数量。',
          '- 个人视频、文档、程序以及候选项之外的路径不会被触碰。',
        ]
        if (lastScanProtected) {
          const m = lastScanProtected.protectedMedia
          lines.push(`- 最近一次扫描（${lastScanProtected.drives.join('、')}）：已识别并提示保护 ${m.count.toLocaleString('en-US')} 个视频类文件，约 ${(m.bytes / 1024 ** 3).toFixed(2)} GB。`)
        } else {
          lines.push('- 尚未执行过扫描；可以先对助手说“扫描全盘”。')
        }
        return { kind: 'success', text: lines.join('\n') }
      },
    })
  }
}
