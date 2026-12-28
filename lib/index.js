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
import { ProfileStore } from './profiles.js'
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
      if (input.agentTools !== undefined) {
        if (typeof input.agentTools !== 'boolean') issues.push(issue('expected a boolean', 'agentTools'))
        else value.agentTools = input.agentTools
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

/** Model-facing read-only tools for the active right-side SSH sessions. */
export function buildSshTools(manager) {
  const sessionIdParameter = {
    type: 'string',
    description: 'SSH session id from ssh_list_sessions. Optional when exactly one SSH session is active in the right-side panel.',
  }
  return [
    {
      name: 'ssh_list_sessions',
      description: 'List the currently connected SSH sessions in the right-side dsh-ssh panel, with their session ids, profile names and targets. '
        + 'Use the returned sessionId with ssh_read_terminal or ssh_list_files. This only reads active right-panel sessions; it does not open new connections.',
      parameters: {},
      output: {
        schema: {
          type: 'object',
          properties: {
            summary: { type: 'string' },
            sessions: { type: 'array', items: { type: 'object', additionalProperties: true } },
          },
          additionalProperties: true,
        },
        render: (_args, value) => [{ type: 'text', text: value?.summary ?? '' }],
      },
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
        sessionId: sessionIdParameter,
        maxChars: { type: 'number', description: 'Maximum characters to return from the end of the buffer (default 12000, max 100000).' },
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            summary: { type: 'string' },
            session: { type: 'object', additionalProperties: true },
            text: { type: 'string' },
            truncated: { type: 'boolean' },
            totalChars: { type: 'number' },
          },
          additionalProperties: true,
        },
        render: (_args, value) => [{ type: 'text', text: value?.summary ?? '' }],
      },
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
      description: 'List a directory in the SFTP file browser of an active right-side SSH session. Read-only; returns names, types and sizes.',
      parameters: {
        sessionId: sessionIdParameter,
        path: { type: 'string', description: 'Remote directory path. Omit to list the SSH home directory.' },
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            summary: { type: 'string' },
            path: { type: 'string' },
            entries: { type: 'array', items: { type: 'object', additionalProperties: true } },
            total: { type: 'number' },
          },
          additionalProperties: true,
        },
        render: (_args, value) => [{ type: 'text', text: value?.summary ?? '' }],
      },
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
              const definitions = buildSshTools(manager)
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
