/**
 * dsh-ssh — Cordis entry (host half).
 *
 * Exposes:
 *   - POST /dsh-ssh/api              profile CRUD, connect/disconnect, SFTP list/mkdir/delete/rename
 *   - POST /dsh-ssh/upload           raw stream upload into the remote directory
 *   - GET  /dsh-ssh/download         remote file download
 *   - WS   /dsh-ssh/ws?session=...   interactive shell I/O
 *   - GET  /dsh-ssh/vendor/*         vendored xterm assets for the right sidebar panel
 *
 * @module dsh-ssh
 */
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { WebSocketServer } from 'ws'
import { ProfileStore, publicProfile } from './profiles.js'
import { SshSessionManager } from './session-manager.js'

const API_PATH = '/dsh-ssh/api'
const UPLOAD_PATH = '/dsh-ssh/upload'
const DOWNLOAD_PATH = '/dsh-ssh/download'
const WS_PATH = '/dsh-ssh/ws'
const MAX_JSON_BODY = 1024 * 1024

const VENDOR_FILES = {
  '/dsh-ssh/vendor/xterm.js': { file: './vendor/xterm.js', type: 'text/javascript; charset=utf-8' },
  '/dsh-ssh/vendor/addon-fit.js': { file: './vendor/addon-fit.js', type: 'text/javascript; charset=utf-8' },
  '/dsh-ssh/vendor/xterm.css': { file: './vendor/xterm.css', type: 'text/css; charset=utf-8' },
}

const issue = (message, ...path) => ({ message, path: path.length ? path : undefined })

export const Config = {
  '~standard': {
    version: 1,
    vendor: 'dsh-ssh',
    validate(input) {
      if (input === undefined || input === null) return { value: {} }
      if (typeof input !== 'object' || Array.isArray(input)) return { issues: [issue('expected an object')] }
      const issues = []
      const value = {}
      if (input.profilesFile !== undefined) {
        if (typeof input.profilesFile !== 'string' || !input.profilesFile.trim()) issues.push(issue('expected a non-empty string', 'profilesFile'))
        else value.profilesFile = input.profilesFile.trim()
      }
      for (const key of ['agentTools', 'agentExec', 'agentFileWrite', 'agentAutoConnect', 'agentRequireApproval']) {
        if (input[key] === undefined) continue
        if (typeof input[key] !== 'boolean') issues.push(issue('expected a boolean', key))
        else value[key] = input[key]
      }
      return issues.length ? { issues } : { value }
    },
  },
}

function normHost(host) {
  return typeof host === 'string' ? host.replace(/^localhost(?=:)/i, '127.0.0.1').toLowerCase() : ''
}

function sameOrigin(req) {
  const origin = req.headers?.origin
  if (typeof origin !== 'string' || origin === '') return true
  try {
    const originHost = normHost(new URL(origin).host)
    return originHost !== '' && originHost === normHost(req.headers.host)
  } catch {
    return false
  }
}

function sendJson(res, status, payload) {
  try {
    if (!res.headersSent) {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
    }
    res.end(JSON.stringify(payload))
  } catch { /* response already gone */ }
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buf.length
      if (total > MAX_JSON_BODY) {
        reject(new Error('请求体过大 / request body too large'))
        req.destroy()
        return
      }
      chunks.push(buf)
    })
    req.on('end', () => {
      if (chunks.length === 0) return resolve({})
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        reject(new Error('请求体不是合法 JSON / invalid JSON body'))
      }
    })
    req.on('error', reject)
  })
}

function bodyBytes(data) {
  if (Buffer.isBuffer(data)) return data
  if (Array.isArray(data)) return Buffer.concat(data.map((item) => Buffer.from(item)))
  return Buffer.from(data)
}

async function optionalHostImport(specifier) {
  try {
    return await import(specifier)
  } catch {
    const entry = process.argv[1]
    if (typeof entry !== 'string' || entry === '') return null
    try {
      const { createRequire } = await import('node:module')
      const { pathToFileURL } = await import('node:url')
      const resolved = createRequire(entry).resolve(specifier)
      return await import(pathToFileURL(resolved).href)
    } catch {
      return null
    }
  }
}

function activeSessionId(manager, requested) {
  const sessions = manager.listSessions()
  if (sessions.length === 0) {
    throw new Error('当前没有活动的 SSH 会话。请先在右侧 SSH 面板连接一台服务器。 / no active SSH session; connect one in the right-side SSH panel first')
  }
  if (requested) {
    if (!sessions.some((row) => row.id === requested)) {
      throw new Error(`找不到 SSH 会话 "${requested}"。当前活动会话：${sessions.map((row) => `${row.id} (${row.name})`).join(', ')}`)
    }
    return requested
  }
  if (sessions.length === 1) return sessions[0].id
  throw new Error(`有多个活动 SSH 会话，请用 sessionId 指定：${sessions.map((row) => `${row.id} (${row.name})`).join(', ')}`)
}

const MUTATING_SSH_TOOLS = new Set([
  'ssh_exec',
  'ssh_send_input',
  'ssh_upload',
  'ssh_download',
  'ssh_mkdir',
  'ssh_rename_path',
  'ssh_delete_path',
])

function clampInt(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.floor(n)))
}

function tailText(text, limit) {
  const value = String(text ?? '')
  return value.length > limit ? value.slice(-limit) : value
}

function toolOutput(properties) {
  return {
    schema: { type: 'object', properties, additionalProperties: true },
    render: (_args, value) => [{ type: 'text', text: value?.summary ?? '' }],
  }
}

/**
 * Model-facing SSH tools. With a profile store, operational tools can reuse an
 * active session or connect a saved host directly (subject to the capability
 * switches passed in options).
 */
export function buildSshTools(manager, options = {}) {
  const store = options.store ?? null
  const allowExec = options.exec !== false
  const allowFileWrite = options.fileWrite !== false
  const allowAutoConnect = options.autoConnect !== false
  const activeSessionIdParameter = {
    type: 'string',
    description: 'SSH session id from ssh_list_sessions or ssh_connect. Optional when exactly one SSH session is active.',
  }
  const sessionIdParameter = {
    type: 'string',
    description: 'SSH session id from ssh_list_sessions or ssh_connect. Optional when exactly one SSH session is active, or when profile is given.',
  }
  const profileParameter = {
    type: 'string',
    description: 'Saved SSH host profile id or exact name from ssh_list_profiles. Used when sessionId is omitted: reuses an active session for that host, or connects it when auto-connect is enabled.',
  }
  const connecting = new Map()

  async function savedProfile(key) {
    if (!store) throw new Error('dsh-ssh 主机配置不可用 / SSH profile store is unavailable')
    await store.load()
    const text = typeof key === 'string' ? key.trim() : ''
    if (!text) throw new Error('请提供已保存的 SSH 主机名称或 ID / a saved SSH profile name or id is required')
    let raw = store.get(text)
    if (!raw) {
      const rows = Array.isArray(store.profiles) ? store.profiles : []
      raw = rows.find((row) => row.name === text)
        ?? rows.find((row) => typeof row.name === 'string' && row.name.toLowerCase() === text.toLowerCase())
        ?? null
    }
    if (!raw) {
      const available = store.list().map((row) => `${row.name} (${row.id})`).join(', ') || '（无 / none）'
      throw new Error(`找不到已保存的 SSH 主机 "${text}"。已保存的主机：${available}`)
    }
    return raw
  }

  async function connectSaved(key, connectOptions = {}, allowNew = true) {
    const raw = await savedProfile(key)
    const summaryProfile = publicProfile(raw)
    const existing = manager.listSessions().find((row) => row.profileId === raw.id)
    if (existing) return { session: existing, reused: true, profile: summaryProfile }
    if (!allowNew) {
      throw new Error('已禁用助手自动连接已保存主机（agentAutoConnect: false）。请先在右侧 SSH 面板连接，或改用 sessionId 调用 / auto-connect for saved profiles is disabled; connect in the right-side panel or pass a sessionId')
    }
    if (connecting.has(raw.id)) {
      const session = await connecting.get(raw.id)
      return { session, reused: true, profile: summaryProfile }
    }
    const pending = manager.connect(raw, connectOptions)
    connecting.set(raw.id, pending)
    try {
      const session = await pending
      return { session, reused: false, profile: summaryProfile }
    } finally {
      connecting.delete(raw.id)
    }
  }

  async function sessionFor(args) {
    const sid = typeof args?.sessionId === 'string' ? args.sessionId.trim() : ''
    if (sid) {
      const id = activeSessionId(manager, sid)
      return { sessionId: id, session: manager.listSessions().find((row) => row.id === id) }
    }
    const profileKey = typeof args?.profile === 'string' ? args.profile.trim() : ''
    if (profileKey) {
      const result = await connectSaved(profileKey, {}, allowAutoConnect)
      return { sessionId: result.session.id, session: result.session }
    }
    const id = activeSessionId(manager, '')
    return { sessionId: id, session: manager.listSessions().find((row) => row.id === id) }
  }

  const tools = [
    {
      name: 'ssh_list_sessions',
      description: 'List the currently connected SSH sessions (including sessions opened by ssh_connect), with their session ids, profile names and targets. '
        + 'Use the returned sessionId with ssh_read_terminal, ssh_list_files, ssh_exec or the SFTP tools.',
      parameters: {},
      output: toolOutput({
        summary: { type: 'string' },
        sessions: { type: 'array', items: { type: 'object', additionalProperties: true } },
      }),
      async execute() {
        const sessions = manager.listSessions()
        const summary = sessions.length === 0
          ? '当前没有活动的 SSH 会话。 / No active SSH sessions.'
          : `当前有 ${sessions.length} 个活动的 SSH 会话：\n` + sessions.map((row) => `- \`${row.id}\` · ${row.name} · ${row.username}@${row.host}:${row.port}`).join('\n')
        return { summary, sessions }
      },
    },
    {
      name: 'ssh_read_terminal',
      description: 'Read recent terminal output from a connected right-side SSH session (for example the result of a command the user ran there). '
        + 'The output is tail-limited and ANSI control sequences are stripped. Read-only; it does not send input to the terminal.',
      parameters: {
        sessionId: activeSessionIdParameter,
        maxChars: { type: 'number', description: 'Maximum characters to return from the end of the buffer (default 12000, max 100000).' },
      },
      output: toolOutput({
        summary: { type: 'string' },
        session: { type: 'object', additionalProperties: true },
        text: { type: 'string' },
        truncated: { type: 'boolean' },
        totalChars: { type: 'number' },
      }),
      async execute(args) {
        const id = activeSessionId(manager, typeof args?.sessionId === 'string' ? args.sessionId : '')
        const result = manager.readTerminal(id, { maxChars: args?.maxChars })
        const header = `SSH 会话「${result.session.name}」最近终端输出${result.truncated ? `（已截断，仅保留最后 ${result.text.length} 字符）` : ''}：`
        return {
          summary: result.text ? `${header}\n\n${result.text}` : `${header}\n（终端暂无输出）`,
          session: result.session,
          text: result.text,
          truncated: result.truncated,
          totalChars: result.totalChars,
        }
      },
    },
    {
      name: 'ssh_list_files',
      description: 'List a directory in the SFTP file browser of an active SSH session. Read-only; returns names, types and sizes.',
      parameters: {
        sessionId: activeSessionIdParameter,
        path: { type: 'string', description: 'Remote directory path. Omit to list the SSH home directory.' },
      },
      output: toolOutput({
        summary: { type: 'string' },
        path: { type: 'string' },
        entries: { type: 'array', items: { type: 'object', additionalProperties: true } },
        total: { type: 'number' },
      }),
      async execute(args) {
        const id = activeSessionId(manager, typeof args?.sessionId === 'string' ? args.sessionId : '')
        const result = await manager.listFiles(id, typeof args?.path === 'string' ? args.path : '')
        const limited = result.entries.slice(0, 300)
        const lines = limited.map((entry) => `- ${entry.isDirectory ? '[DIR]' : '[FILE]'} ${entry.name}${entry.isDirectory ? '' : ` (${entry.size} bytes)`}`)
        const more = result.entries.length > limited.length ? `\n… 还有 ${result.entries.length - limited.length} 项未列出` : ''
        return {
          summary: `SFTP 目录 ${result.path}（共 ${result.entries.length} 项）：\n${lines.join('\n') || '（空目录）'}${more}`,
          path: result.path,
          entries: limited,
          total: result.entries.length,
        }
      },
    },
  ]

  if (store) {
    tools.push({
      name: 'ssh_list_profiles',
      description: 'List saved SSH host profiles (id, name, host, port, username, auth method) and whether each has an active session. '
        + 'Secrets are never returned. Use a profile name or id with ssh_connect, ssh_exec, or the SFTP tools.',
      parameters: {},
      output: toolOutput({
        summary: { type: 'string' },
        profiles: { type: 'array', items: { type: 'object', additionalProperties: true } },
        sessions: { type: 'array', items: { type: 'object', additionalProperties: true } },
      }),
      async execute() {
        await store.load()
        const sessions = manager.listSessions()
        const profiles = store.list().map((row) => ({
          ...row,
          activeSessionId: sessions.find((session) => session.profileId === row.id)?.id ?? null,
        }))
        const summary = profiles.length === 0
          ? '尚未保存任何 SSH 主机。请先在右侧 SSH 面板新建主机。'
          : `已保存 ${profiles.length} 个 SSH 主机：\n` + profiles.map((row) => `- ${row.name} · ${row.username}@${row.host}:${row.port} · ${row.authMethod} · id=${row.id}${row.activeSessionId ? ` · 活动会话 ${row.activeSessionId}` : ''}`).join('\n')
        return { summary, profiles, sessions }
      },
    })
  }

  if (store && allowAutoConnect) {
    tools.push({
      name: 'ssh_connect',
      description: 'Connect to a saved SSH host profile and return its session id. Reuses an already active session for the same profile. '
        + 'The connection stays open for later tools until ssh_disconnect is called or DSH restarts.',
      parameters: {
        profile: { ...profileParameter, required: true },
        cols: { type: 'number', description: 'Initial terminal columns (20-400, default 100).' },
        rows: { type: 'number', description: 'Initial terminal rows (5-200, default 30).' },
      },
      output: toolOutput({
        summary: { type: 'string' },
        session: { type: 'object', additionalProperties: true },
        reused: { type: 'boolean' },
        profile: { type: 'object', additionalProperties: true },
      }),
      async execute(args) {
        const result = await connectSaved(args?.profile, { cols: args?.cols, rows: args?.rows })
        return {
          summary: `${result.reused ? '复用已有' : '已建立'} SSH 会话「${result.session.name}」· ${result.session.username}@${result.session.host}:${result.session.port} · sessionId=${result.session.id}`,
          session: result.session,
          reused: result.reused,
          profile: result.profile,
        }
      },
    })
  }

  if (allowExec) {
    tools.push({
      name: 'ssh_exec',
      description: 'Run a non-interactive shell command on an SSH host and return exit code, stdout and stderr. '
        + 'Use for deployments and server operations (git pull, build, restart services, inspect logs). '
        + 'Each call starts in the remote home directory unless cwd is given; shell state and environment changes do not persist between calls. '
        + 'Mutating commands change the remote server and must only be run when the user asked for that operation. '
        + 'For interactive prompts use ssh_send_input instead.',
      parameters: {
        sessionId: sessionIdParameter,
        profile: profileParameter,
        command: { type: 'string', required: true, description: 'Shell command to execute on the remote host.' },
        cwd: { type: 'string', description: 'Optional remote working directory; the command runs after cd into it. ~ is supported.' },
        timeoutMs: { type: 'number', description: 'Command timeout in milliseconds (default 120000, max 1800000). On timeout the remote process is signalled and the channel closed.' },
        maxChars: { type: 'number', description: 'Maximum characters of stdout and of stderr to return (default 12000, max 50000).' },
      },
      output: toolOutput({
        summary: { type: 'string' },
        session: { type: 'object', additionalProperties: true },
        command: { type: 'string' },
        exitCode: { type: 'number' },
        signal: { type: 'string' },
        timedOut: { type: 'boolean' },
        durationMs: { type: 'number' },
        stdout: { type: 'string' },
        stderr: { type: 'string' },
        stdoutTruncated: { type: 'boolean' },
        stderrTruncated: { type: 'boolean' },
      }),
      async execute(args) {
        const target = await sessionFor(args)
        const timeoutMs = clampInt(args?.timeoutMs, 120_000, 1_000, 1_800_000)
        const maxChars = clampInt(args?.maxChars, 12_000, 100, 50_000)
        const result = await manager.execCommand(target.sessionId, args?.command, {
          cwd: args?.cwd,
          timeoutMs,
        })
        const stdout = tailText(result.stdout, maxChars)
        const stderr = tailText(result.stderr, maxChars)
        const stdoutTrimmed = result.stdoutTruncated || stdout.length < result.stdout.length
        const stderrTrimmed = result.stderrTruncated || stderr.length < result.stderr.length
        const status = result.timedOut
          ? `超时（${timeoutMs}ms）已终止`
          : (typeof result.exitCode === 'number' ? `退出码 ${result.exitCode}${result.exitCode === 0 ? '' : '（失败）'}` : '命令已结束，未返回退出码')
        const header = `SSH 命令执行结果 · ${target.session.name} (${target.session.username}@${target.session.host}:${target.session.port}) · ${status} · 耗时 ${result.durationMs}ms\n命令：${result.command}`
        const outBlock = stdout ? stdout : '（无输出）'
        const errBlock = stderr ? stderr : '（无输出）'
        const summary = `${header}\n\n--- stdout${stdoutTrimmed ? `（仅末尾 ${stdout.length} 字符）` : ''} ---\n${outBlock}\n\n--- stderr${stderrTrimmed ? `（仅末尾 ${stderr.length} 字符）` : ''} ---\n${errBlock}`
        const response = {
          summary,
          session: target.session,
          command: result.command,
          timedOut: result.timedOut,
          durationMs: result.durationMs,
          stdout,
          stderr,
          stdoutTruncated: stdoutTrimmed,
          stderrTruncated: stderrTrimmed,
        }
        if (typeof result.exitCode === 'number') response.exitCode = result.exitCode
        if (result.signal) response.signal = result.signal
        return response
      },
    })

    tools.push({
      name: 'ssh_send_input',
      description: 'Send text to the interactive terminal of an active or saved SSH session, optionally pressing Enter, then return the terminal tail after a short wait. '
        + 'Use this for interactive prompts (for example a shell waiting for input or Ctrl-C); use ssh_exec for ordinary commands. '
        + 'Input is written as-is and may change the remote server; only use when the user asked for it.',
      parameters: {
        sessionId: sessionIdParameter,
        profile: profileParameter,
        input: { type: 'string', required: true, description: 'Text to type into the terminal. Control characters such as \\u0003 (Ctrl-C) can be included.' },
        enter: { type: 'boolean', description: 'Press Enter after the text (default true). Set false to send raw input without a newline.' },
        waitMs: { type: 'number', description: 'Milliseconds to wait for output after sending (default 1000, max 60000).' },
        maxChars: { type: 'number', description: 'Maximum characters of terminal output to return (default 12000, max 50000).' },
      },
      output: toolOutput({
        summary: { type: 'string' },
        session: { type: 'object', additionalProperties: true },
        text: { type: 'string' },
        truncated: { type: 'boolean' },
        totalChars: { type: 'number' },
        waitedMs: { type: 'number' },
      }),
      async execute(args) {
        const target = await sessionFor(args)
        const result = await manager.sendInput(target.sessionId, args?.input, {
          enter: args?.enter,
          waitMs: args?.waitMs,
          maxChars: args?.maxChars,
        })
        return {
          summary: `已向 SSH 会话「${target.session.name}」发送输入，等待 ${result.waitedMs}ms 后终端输出：\n\n${result.text || '（暂无输出）'}`,
          session: result.session,
          text: result.text,
          truncated: result.truncated,
          totalChars: result.totalChars,
          waitedMs: result.waitedMs,
        }
      },
    })
  }

  if (allowFileWrite) {
    tools.push({
      name: 'ssh_upload',
      description: 'Upload a local file or directory tree to a remote host over SFTP and return counts of uploaded files, directories and bytes. '
        + 'For a local file, remotePath is the exact target file path. For a local directory, remotePath is the target directory the local contents are uploaded into. '
        + 'Missing remote parent directories are created; existing remote files are overwritten. Symlinks are skipped. '
        + 'For deployment, upload built artifacts or configuration when the user asked to copy local files to the server.',
      parameters: {
        sessionId: sessionIdParameter,
        profile: profileParameter,
        localPath: { type: 'string', required: true, description: 'Local file or directory path on the DSH host; ~ is supported.' },
        remotePath: { type: 'string', required: true, description: 'Exact remote target path: file path for a file upload, directory path for a directory upload.' },
      },
      output: toolOutput({
        summary: { type: 'string' },
        session: { type: 'object', additionalProperties: true },
        localPath: { type: 'string' },
        remotePath: { type: 'string' },
        files: { type: 'number' },
        directories: { type: 'number' },
        bytes: { type: 'number' },
        skipped: { type: 'number' },
      }),
      async execute(args) {
        const target = await sessionFor(args)
        const result = await manager.uploadLocalPath(target.sessionId, args?.localPath, args?.remotePath)
        return {
          summary: `已上传 ${result.localPath} → ${target.session.name}:${result.remotePath}：${result.files} 个文件，${result.directories} 个目录，${result.bytes} 字节${result.skipped ? `，跳过 ${result.skipped} 个符号链接/特殊项` : ''}。`,
          session: target.session,
          ...result,
        }
      },
    })

    tools.push({
      name: 'ssh_download',
      description: 'Download a remote file or directory tree over SFTP to an exact local path on the DSH host and return counts of files, directories and bytes. '
        + 'Missing local parent directories are created; existing local files are overwritten. Read-only on the remote server.',
      parameters: {
        sessionId: sessionIdParameter,
        profile: profileParameter,
        remotePath: { type: 'string', required: true, description: 'Remote file or directory path to download.' },
        localPath: { type: 'string', required: true, description: 'Exact local target path on the DSH host; ~ is supported.' },
      },
      output: toolOutput({
        summary: { type: 'string' },
        session: { type: 'object', additionalProperties: true },
        remotePath: { type: 'string' },
        localPath: { type: 'string' },
        files: { type: 'number' },
        directories: { type: 'number' },
        bytes: { type: 'number' },
      }),
      async execute(args) {
        const target = await sessionFor(args)
        const result = await manager.downloadRemotePath(target.sessionId, args?.remotePath, args?.localPath)
        return {
          summary: `已下载 ${target.session.name}:${result.remotePath} → ${result.localPath}：${result.files} 个文件，${result.directories} 个目录，${result.bytes} 字节。`,
          session: target.session,
          ...result,
        }
      },
    })

    tools.push({
      name: 'ssh_mkdir',
      description: 'Create a remote directory and any missing parent directories over SFTP (like mkdir -p).',
      parameters: {
        sessionId: sessionIdParameter,
        profile: profileParameter,
        path: { type: 'string', required: true, description: 'Remote directory path to create; ~ is supported.' },
      },
      output: toolOutput({
        summary: { type: 'string' },
        session: { type: 'object', additionalProperties: true },
        path: { type: 'string' },
        created: { type: 'array', items: { type: 'string' } },
      }),
      async execute(args) {
        const target = await sessionFor(args)
        const result = await manager.ensureDirectory(target.sessionId, args?.path)
        const summary = result.created.length > 0
          ? `已在 ${target.session.name} 创建目录 ${result.path}（新建 ${result.created.length} 级：${result.created.join(', ')}）。`
          : `目录已存在：${target.session.name}:${result.path}`
        return { summary, session: target.session, ...result }
      },
    })

    tools.push({
      name: 'ssh_rename_path',
      description: 'Rename or move a remote file or directory over SFTP. Fails when the target already exists.',
      parameters: {
        sessionId: sessionIdParameter,
        profile: profileParameter,
        from: { type: 'string', required: true, description: 'Existing remote path.' },
        to: { type: 'string', required: true, description: 'New remote path.' },
      },
      output: toolOutput({
        summary: { type: 'string' },
        session: { type: 'object', additionalProperties: true },
        from: { type: 'string' },
        to: { type: 'string' },
      }),
      async execute(args) {
        const target = await sessionFor(args)
        const result = await manager.renamePath(target.sessionId, args?.from, args?.to)
        return {
          summary: `已在 ${target.session.name} 重命名：${result.from} → ${result.to}`,
          session: target.session,
          ...result,
        }
      },
    })

    tools.push({
      name: 'ssh_delete_path',
      description: 'Delete a remote file, empty directory, or a directory tree over SFTP. This is irreversible. '
        + 'A non-empty directory requires recursive: true; only use recursive deletion when the user explicitly asked to delete that target.',
      parameters: {
        sessionId: sessionIdParameter,
        profile: profileParameter,
        path: { type: 'string', required: true, description: 'Remote file or directory path to delete.' },
        recursive: { type: 'boolean', description: 'Allow recursively deleting a non-empty directory and all its contents (default false).' },
      },
      output: toolOutput({
        summary: { type: 'string' },
        session: { type: 'object', additionalProperties: true },
        path: { type: 'string' },
        type: { type: 'string' },
        removedFiles: { type: 'number' },
        removedDirectories: { type: 'number' },
      }),
      async execute(args) {
        const target = await sessionFor(args)
        const result = await manager.removePathDeep(target.sessionId, args?.path, { recursive: args?.recursive === true })
        const detail = result.type === 'directory'
          ? `目录 ${result.path}（删除 ${result.removedFiles} 个文件、${result.removedDirectories} 个目录）`
          : `文件 ${result.path}`
        return { summary: `已删除 ${target.session.name} 上的${detail}。`, session: target.session, ...result }
      },
    })
  }

  tools.push({
    name: 'ssh_disconnect',
    description: 'Close one active SSH session, all active sessions of a saved profile, or the sole active session. '
      + 'Use this to clean up a session opened by ssh_connect when it is no longer needed.',
    parameters: {
      sessionId: { type: 'string', description: 'Specific active session id to close.' },
      profile: { type: 'string', description: 'Saved host profile id or name; closes all active sessions of this profile.' },
    },
    output: toolOutput({
      summary: { type: 'string' },
      disconnected: { type: 'number' },
      sessionIds: { type: 'array', items: { type: 'string' } },
    }),
    async execute(args) {
      const sessions = manager.listSessions()
      let targets = []
      const sid = typeof args?.sessionId === 'string' ? args.sessionId.trim() : ''
      const profileKey = typeof args?.profile === 'string' ? args.profile.trim() : ''
      if (sid) {
        const id = activeSessionId(manager, sid)
        targets = sessions.filter((row) => row.id === id)
      } else if (profileKey) {
        const raw = await savedProfile(profileKey)
        targets = sessions.filter((row) => row.profileId === raw.id)
      } else if (sessions.length === 1) {
        targets = sessions
      } else if (sessions.length === 0) {
        return { summary: '当前没有活动的 SSH 会话。', disconnected: 0, sessionIds: [] }
      } else {
        throw new Error(`有多个活动 SSH 会话，请用 sessionId 或 profile 指定：${sessions.map((row) => `${row.id} (${row.name})`).join(', ')}`)
      }
      const sessionIds = []
      for (const row of targets) {
        if (await manager.disconnect(row.id)) sessionIds.push(row.id)
      }
      return {
        summary: sessionIds.length > 0 ? `已断开 ${sessionIds.length} 个 SSH 会话：${sessionIds.join(', ')}` : '没有匹配的活动 SSH 会话。',
        disconnected: sessionIds.length,
        sessionIds,
      }
    },
  })

  return tools
}

export default {
  name: 'dsh-ssh',
  Config,
  inject: [],
  apply(ctx, rawConfig = null) {
    const cfg = rawConfig ?? {}
    const store = new ProfileStore({ file: cfg.profilesFile })
    const manager = new SshSessionManager({
      logger: console,
      scrollbackBytes: 256 * 1024,
    })
    ctx.effect(() => () => {
      void manager.dispose()
    }, 'dsh-ssh: sessions')

    const toolOptions = {
      store,
      exec: cfg.agentExec !== false,
      fileWrite: cfg.agentFileWrite !== false,
      autoConnect: cfg.agentAutoConnect !== false,
    }

    if (cfg.agentTools !== false && cfg.agentRequireApproval === true) {
      ctx.effect(function* () {
        yield ctx.on('tools/pre-execute', (exec, next) => {
          if (!exec || !MUTATING_SSH_TOOLS.has(exec.name)) return next()
          const args = exec.arguments && typeof exec.arguments === 'object' ? exec.arguments : {}
          const rawDetail = exec.name === 'ssh_exec'
            ? args.command
            : (args.path || args.remotePath || args.localPath || '')
          const detail = typeof rawDetail === 'string' ? rawDetail.replace(/\s+/g, ' ').slice(0, 240) : ''
          return {
            kind: 'ask',
            reason: `dsh-ssh ${exec.name} requires user approval${detail ? `: ${detail}` : ''}`,
          }
        })
      }, 'dsh-ssh: agent approval gate')
    }

    if (cfg.agentTools !== false) {
      ctx.inject(['tools'], (toolChild) => {
        const tools = toolChild.get('tools') ?? toolChild.tools
        if (!tools || typeof tools.register !== 'function') return
        optionalHostImport('@deepseek-ai/dsh-tools').then((mod) => {
          if (!mod?.defineTool) {
            console.warn('dsh-ssh: @deepseek-ai/dsh-tools not reachable; agent tools are disabled')
            return
          }
          try {
            toolChild.effect(() => {
              const definitions = buildSshTools(manager, toolOptions)
              const toolDisposers = definitions.map((definition) => tools.register(mod.defineTool(definition)))
              console.info('dsh-ssh: registered ' + definitions.length + ' agent tools (' + definitions.map((definition) => definition.name).join(', ') + ')')
              return () => { for (const dispose of toolDisposers) dispose?.() }
            }, 'dsh-ssh: agent tools')
          } catch (error) {
            console.warn('dsh-ssh: agent tools not registered —', error?.message ?? error)
          }
        }).catch((error) => {
          console.warn('dsh-ssh: agent tools not registered —', error?.message ?? error)
        })
      })
    }

    ctx.inject(['webServer'], (child) => {
      const webServer = child.get('webServer')
      if (!webServer || typeof webServer.register !== 'function') return
      const disposers = []
      ctx.effect(() => () => {
        for (const dispose of disposers.splice(0)) {
          try { dispose() } catch { /* best effort */ }
        }
      }, 'dsh-ssh: routes')

      const vendorCache = new Map()
      for (const [routePath, entry] of Object.entries(VENDOR_FILES)) {
        try {
          const filePath = fileURLToPath(new URL(entry.file, import.meta.url))
          vendorCache.set(routePath, { body: fs.readFileSync(filePath), type: entry.type })
        } catch (error) {
          console.warn(`dsh-ssh: vendor asset missing ${entry.file} —`, error?.message ?? error)
        }
      }

      async function handleAction(body) {
        const action = typeof body?.action === 'string' ? body.action : ''
        await store.load()
        switch (action) {
          case 'save-profile': {
            const candidate = body.profile && typeof body.profile === 'object' ? body.profile : body
            if (candidate.id) {
              if (!store.get(candidate.id)) throw new Error('SSH 主机不存在 / SSH profile not found')
              return { ok: true, profile: await store.update(candidate.id, candidate) }
            }
            return { ok: true, profile: await store.add(candidate) }
          }
          case 'delete-profile': {
            const id = String(body.id ?? '')
            await manager.disconnectProfile(id)
            await store.remove(id)
            return { ok: true }
          }
          case 'connect': {
            const id = String(body.id ?? '')
            const profile = store.get(id)
            if (!profile) throw new Error('SSH 主机不存在 / SSH profile not found')
            const session = await manager.connect(profile, { cols: body.cols, rows: body.rows })
            return { ok: true, session }
          }
          case 'disconnect': {
            const disconnected = await manager.disconnect(String(body.sessionId ?? ''))
            return { ok: true, disconnected }
          }
          case 'list-files': {
            const result = await manager.listFiles(String(body.sessionId ?? ''), body.path)
            return { ok: true, ...result }
          }
          case 'mkdir': {
            const result = await manager.makeDirectory(String(body.sessionId ?? ''), String(body.path ?? ''))
            return { ok: true, ...result }
          }
          case 'delete': {
            const result = await manager.removePath(String(body.sessionId ?? ''), String(body.path ?? ''), body.isDirectory === true)
            return { ok: true, ...result }
          }
          case 'rename': {
            const result = await manager.renamePath(String(body.sessionId ?? ''), String(body.from ?? ''), String(body.to ?? ''))
            return { ok: true, ...result }
          }
          case 'profiles': {
            return { ok: true, profiles: store.list() }
          }
          default:
            throw new Error(`未知操作 / unknown action: ${action}`)
        }
      }

      disposers.push(webServer.register({
        kind: 'prefix',
        path: API_PATH,
        handler: (req, res) => {
          try {
            if (!sameOrigin(req)) return sendJson(res, 403, { ok: false, error: 'cross-origin request refused' })
            if (req.method === 'GET') {
              store.load().then(
                () => sendJson(res, 200, { ok: true, profiles: store.list() }),
                (error) => sendJson(res, 200, { ok: false, error: error?.message ?? String(error) }),
              )
              return
            }
            if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
            void readJson(req)
              .then((body) => handleAction(body))
              .then(
                (payload) => sendJson(res, 200, payload),
                (error) => sendJson(res, 200, { ok: false, error: error?.message ?? String(error) }),
              )
          } catch (error) {
            sendJson(res, 200, { ok: false, error: error?.message ?? String(error) })
          }
        },
      }))

      disposers.push(webServer.register({
        kind: 'exact',
        path: UPLOAD_PATH,
        handler: (req, res) => {
          try {
            if (!sameOrigin(req)) return sendJson(res, 403, { ok: false, error: 'cross-origin request refused' })
            if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
            const url = new URL(req.url ?? '/', 'http://local')
            const sessionId = url.searchParams.get('session') ?? ''
            const dir = url.searchParams.get('dir') ?? ''
            const name = url.searchParams.get('name') ?? ''
            void manager.upload(sessionId, dir, name, req).then(
              (result) => sendJson(res, 200, { ok: true, ...result }),
              (error) => sendJson(res, 200, { ok: false, error: error?.message ?? String(error) }),
            )
          } catch (error) {
            sendJson(res, 200, { ok: false, error: error?.message ?? String(error) })
          }
        },
      }))

      disposers.push(webServer.register({
        kind: 'exact',
        path: DOWNLOAD_PATH,
        handler: (req, res) => {
          try {
            if (!sameOrigin(req)) return sendJson(res, 403, { ok: false, error: 'cross-origin request refused' })
            if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
            const url = new URL(req.url ?? '/', 'http://local')
            const sessionId = url.searchParams.get('session') ?? ''
            const remotePath = url.searchParams.get('path') ?? ''
            void manager.openDownload(sessionId, remotePath).then(
              ({ stream, size, name }) => {
                const headers = {
                  'Content-Type': 'application/octet-stream',
                  'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name || 'download')}`,
                  'Cache-Control': 'no-store',
                }
                if (typeof size === 'number') headers['Content-Length'] = String(size)
                res.writeHead(200, headers)
                req.on('close', () => { try { stream.destroy() } catch { /* gone */ } })
                stream.on('error', () => { try { res.destroy() } catch { /* gone */ } })
                stream.pipe(res)
              },
              (error) => sendJson(res, 404, { ok: false, error: error?.message ?? String(error) }),
            )
          } catch (error) {
            sendJson(res, 200, { ok: false, error: error?.message ?? String(error) })
          }
        },
      }))

      for (const [routePath] of Object.entries(VENDOR_FILES)) {
        disposers.push(webServer.register({
          kind: 'exact',
          path: routePath,
          handler: (req, res) => {
            try {
              const cached = vendorCache.get(routePath)
              if (!cached) {
                res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
                res.end('dsh-ssh vendor asset missing')
                return
              }
              res.writeHead(200, {
                'Content-Type': cached.type,
                'Cache-Control': 'no-cache',
                'Content-Length': cached.body.length,
              })
              res.end(req.method === 'HEAD' ? undefined : cached.body)
            } catch {
              try { res.destroy() } catch { /* gone */ }
            }
          },
        }))
      }

      const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false })
      disposers.push(webServer.registerUpgrade({
        path: WS_PATH,
        handler: (req, socket, head) => {
          try {
            if (!sameOrigin(req)) {
              socket.destroy()
              return
            }
            wss.handleUpgrade(req, socket, head, (ws) => {
              try {
                ws.on('error', () => {
                  try { manager.detach(ws) } catch { /* gone */ }
                  try { ws.terminate() } catch { /* gone */ }
                })
                ws.on('close', () => { try { manager.detach(ws) } catch { /* gone */ } })
                ws.on('message', (data) => {
                  try {
                    let frame
                    try { frame = JSON.parse(bodyBytes(data).toString('utf8')) } catch { return }
                    if (!frame || typeof frame !== 'object') return
                    if (frame.t === 'attach') {
                      manager.detach(ws)
                      if (!manager.attach(typeof frame.session === 'string' ? frame.session : '', ws)) {
                        if (ws.readyState === 1) ws.send(JSON.stringify({ t: 'error', error: 'SSH 会话不存在或已断开 / SSH session not found or disconnected' }))
                        ws.close(1008, 'session not found')
                      }
                    } else if (frame.t === 'input' && typeof frame.data === 'string' && ws.attachedSsh) {
                      manager.write(ws.attachedSsh, frame.data)
                    } else if (frame.t === 'resize' && ws.attachedSsh) {
                      manager.resize(ws.attachedSsh, frame.cols, frame.rows)
                    } else if (frame.t === 'ping') {
                      if (ws.readyState === 1) ws.send(JSON.stringify({ t: 'pong' }))
                    }
                  } catch { /* malformed frame */ }
                })
              } catch (error) {
                try { ws.close(1011, 'init failed') } catch { /* gone */ }
                console.warn('dsh-ssh: websocket init failed —', error?.message ?? error)
              }
            })
          } catch {
            try { socket.destroy() } catch { /* gone */ }
          }
        },
      }))
    })
  },
}
