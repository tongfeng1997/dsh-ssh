/**
 * SSH/SFTP session manager for dsh-ssh.
 *
 * One ssh2 Client per saved connection profile. The interactive shell stream is
 * kept in memory with a bounded scrollback buffer and fanned out to attached
 * WebSocket clients; SFTP is opened lazily for file browsing, upload/download,
 * mkdir and delete. Passwords/private keys never leave this module except into
 * the ssh2 client itself.
 *
 * @module dsh-ssh/session-manager
 */
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createSshError, describeSshError } from './ssh-errors.js'
import { parseHostFingerprint } from './profiles.js'

const DEFAULT_SCROLLBACK_BYTES = 256 * 1024
const DEFAULT_READY_TIMEOUT_MS = 15_000
const DEFAULT_KEEPALIVE_INTERVAL_MS = 15_000
const DEFAULT_KEEPALIVE_COUNT_MAX = 3

function expandHome(value) {
  const text = String(value ?? '').trim()
  if (text === '~') return os.homedir()
  if (text.startsWith('~/') || text.startsWith('~\\')) return path.join(os.homedir(), text.slice(2))
  return text
}

function sftpCall(sftp, method, ...args) {
  return new Promise((resolve, reject) => {
    let called = false
    const done = (error, result) => {
      if (called) return
      called = true
      if (error) reject(error)
      else resolve(result)
    }
    try {
      if (args.length === 0) sftp[method](done)
      else sftp[method](...args, done)
    } catch (error) {
      reject(error)
    }
  })
}

function safeSend(ws, payload) {
  try {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(payload))
  } catch { /* subscriber gone */ }
}

function looksLikePem(text) {
  return typeof text === 'string' && /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(text)
}

function isDirectoryAttrs(attrs) {
  if (!attrs || typeof attrs !== 'object') return false
  if (typeof attrs.isDirectory === 'function') {
    try { return attrs.isDirectory() } catch { /* fall back to mode */ }
  }
  return ((Number(attrs.mode) || 0) & 0o170000) === 0o040000
}

function cleanTerminalText(text) {
  return String(text ?? '')
    // CSI / OSC / other common ANSI terminal control sequences.
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b[()][AB012]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
}

function safeUploadName(name) {
  const text = String(name ?? '').trim()
  if (!text || text === '.' || text === '..' || text.includes('/') || text.includes('\\') || text.includes('\0')) {
    throw createSshError('SSH_INVALID_FILENAME', '文件名不合法 / invalid file name', 'Invalid file name')
  }
  return text
}

export class SshSessionManager {
  constructor(options = {}) {
    this.options = options
    this.logger = options.logger ?? console
    this.sessions = new Map()
    this.nextSeq = 1
    this.ssh2 = null
  }

  async #loadSsh2() {
    if (this.ssh2) return this.ssh2
    let mod
    try {
      mod = await (this.options.loadSsh2 ? this.options.loadSsh2() : import('ssh2'))
    } catch (error) {
      throw createSshError('SSH_DEPENDENCY_MISSING',
        '未安装 SSH 依赖 ssh2，请在插件目录运行 npm install ssh2',
        'SSH dependency ssh2 is not installed; run npm install ssh2 in the plugin directory', error)
    }
    const lib = mod?.default ?? mod
    const Client = lib?.Client ?? mod?.Client
    const utils = lib?.utils ?? mod?.utils
    if (typeof Client !== 'function' || typeof utils?.parseKey !== 'function') {
      throw createSshError('SSH_DEPENDENCY_INVALID', 'ssh2 依赖加载失败', 'failed to load the ssh2 dependency')
    }
    this.ssh2 = { Client, utils }
    return this.ssh2
  }

  async #prepareAuth(profile, utils) {
    if (profile.authMethod === 'privateKey') {
      let keyText = typeof profile.privateKey === 'string' && profile.privateKey.trim() ? profile.privateKey : ''
      if (!keyText) {
        if (!profile.privateKeyPath) {
          throw createSshError('SSH_PRIVATE_KEY_MISSING',
            '私钥认证需要私钥内容或私钥文件路径',
            'Private-key authentication needs a private key or key file path')
        }
        try {
          keyText = await readFile(expandHome(profile.privateKeyPath), 'utf8')
        } catch (error) {
          const reason = error?.code ?? 'read failed'
          throw createSshError('SSH_PRIVATE_KEY_READ_FAILED',
            `无法读取 SSH 私钥文件：${profile.privateKeyPath}（${reason}）`,
            `Cannot read SSH private key file: ${profile.privateKeyPath} (${reason})`, error instanceof Error ? error : undefined)
        }
      }
      if (!looksLikePem(keyText)) {
        throw createSshError('SSH_PRIVATE_KEY_FORMAT',
          'SSH 私钥格式不正确：需要 PEM 或 OpenSSH 格式的私钥',
          'Invalid SSH private key format: expected a PEM or OpenSSH private key')
      }
      let parsed
      try {
        parsed = utils.parseKey(keyText.trim(), profile.passphrase || undefined)
      } catch (error) {
        parsed = error
      }
      if (parsed instanceof Error) {
        if (/passphrase|decrypt|integrity check failed/i.test(parsed.message)) {
          throw createSshError('SSH_PRIVATE_KEY_PASSPHRASE',
            'SSH 私钥口令（passphrase）错误或缺失，无法解密私钥',
            'SSH private key passphrase is wrong or missing; the key could not be decrypted', parsed)
        }
        throw createSshError('SSH_PRIVATE_KEY_FORMAT',
          'SSH 私钥格式不正确或格式不受支持',
          'Invalid or unsupported SSH private key format', parsed)
      }
      return { privateKey: keyText.trim(), ...(profile.passphrase ? { passphrase: profile.passphrase } : {}) }
    }
    if (!profile.password) {
      throw createSshError('SSH_PASSWORD_MISSING', '密码认证需要填写密码', 'Password authentication needs a password')
    }
    return { password: profile.password }
  }

  #scrollbackBytes() {
    const n = Number(this.options.scrollbackBytes)
    if (!Number.isFinite(n) || n <= 0) return DEFAULT_SCROLLBACK_BYTES
    return Math.min(4 * 1024 * 1024, Math.max(32 * 1024, Math.floor(n)))
  }

  /** Open a new SSH session and interactive shell. */
  async connect(profile, options = {}) {
    const ssh2 = await this.#loadSsh2()
    const { Client, utils } = ssh2
    const cols = Math.max(20, Math.min(400, Math.floor(Number(options.cols) || 100)))
    const rows = Math.max(5, Math.min(200, Math.floor(Number(options.rows) || 30)))
    const expectedFingerprint = profile.hostFingerprint ? parseHostFingerprint(profile.hostFingerprint) : null
    if (profile.hostFingerprint && !expectedFingerprint) {
      throw createSshError('SSH_FINGERPRINT_INVALID',
        'SSH 主机指纹格式不正确，需要 SHA256:base64 或 64 位十六进制',
        'SSH host fingerprint is invalid; use SHA256:base64 or 64 hex characters')
    }
    const auth = await this.#prepareAuth(profile, utils)
    const client = new Client()
    let actualFingerprint = ''
    let phase = 'connecting'
    let session = null
    let shellReject = null
    let settleReady
    let failReady
    const ready = new Promise((resolve, reject) => {
      settleReady = resolve
      failReady = reject
    })
    const failConnecting = (error) => {
      if (phase !== 'connecting') return
      phase = 'failed'
      failReady(error)
    }
    client.on('error', (error) => {
      if (phase === 'connecting') {
        failConnecting(error)
        return
      }
      if (phase === 'ready' && shellReject) {
        const reject = shellReject
        shellReject = null
        reject(error)
        return
      }
      if (session) {
        try {
          this.logger.warn?.('dsh-ssh: SSH session error —', describeSshError(error, session.redactProfile, { phase: 'connect' }).message)
        } catch { /* logging is best effort */ }
        this.#closed(session, error)
      }
    })
    client.on('close', () => {
      if (phase === 'connecting') {
        failConnecting(new Error('SSH connection closed'))
        return
      }
      if (phase === 'ready' && shellReject) {
        const reject = shellReject
        shellReject = null
        reject(new Error('SSH connection closed'))
        return
      }
      if (session) this.#closed(session)
    })
    client.on('ready', () => {
      if (phase !== 'connecting') return
      phase = 'ready'
      settleReady()
    })

    const connectOptions = {
      host: profile.host,
      port: profile.port || 22,
      username: profile.username,
      readyTimeout: this.options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS,
      keepaliveInterval: this.options.keepaliveIntervalMs ?? DEFAULT_KEEPALIVE_INTERVAL_MS,
      keepaliveCountMax: this.options.keepaliveCountMax ?? DEFAULT_KEEPALIVE_COUNT_MAX,
      hostHash: 'sha256',
      hostVerifier: (hashedKey) => {
        actualFingerprint = String(hashedKey ?? '').toLowerCase()
        if (!expectedFingerprint) return true
        return actualFingerprint === expectedFingerprint
      },
      ...auth,
    }
    let timer = null
    try {
      timer = setTimeout(() => {
        if (phase !== 'connecting') return
        failConnecting(createSshError('SSH_CONNECT_TIMEOUT',
          `SSH 连接超时：${profile.host}:${profile.port || 22} 无响应`,
          `SSH connection timed out: ${profile.host}:${profile.port || 22} is not responding`))
        try { client.destroy() } catch { /* gone */ }
      }, (connectOptions.readyTimeout || DEFAULT_READY_TIMEOUT_MS) + 500)
      timer.unref?.()
      client.connect(connectOptions)
      await ready
    } catch (error) {
      if (timer) clearTimeout(timer)
      try { client.destroy() } catch { /* best effort */ }
      throw describeSshError(error, profile, { phase: 'connect' })
    } finally {
      if (timer) clearTimeout(timer)
    }
    if (!expectedFingerprint) {
      try {
        this.logger.warn?.(`dsh-ssh: SSH host fingerprint is not pinned for ${profile.username}@${profile.host}:${profile.port || 22}; accepting the host key without verification. Set hostFingerprint to pin it.`)
      } catch { /* best effort */ }
    }

    let stream
    try {
      stream = await new Promise((resolve, reject) => {
        shellReject = reject
        client.shell({ term: 'xterm-256color', cols, rows }, (error, result) => {
          if (shellReject === reject) shellReject = null
          if (error) reject(error)
          else resolve(result)
        })
      })
    } catch (error) {
      try { client.end() } catch { /* gone */ }
      try { client.destroy() } catch { /* gone */ }
      throw describeSshError(error, profile, { phase: 'connect' })
    }

    const id = `ssh-${Date.now().toString(36)}-${this.nextSeq++}-${randomUUID().slice(0, 8)}`
    session = {
      id,
      profileId: profile.id,
      name: profile.name,
      host: profile.host,
      port: profile.port || 22,
      username: profile.username,
      cols,
      rows,
      status: 'connected',
      client,
      stream,
      sftpPromise: null,
      homeDir: null,
      chunks: [],
      bytes: 0,
      dropped: 0,
      subscribers: new Set(),
      closed: false,
      redactProfile: {
        host: profile.host,
        port: profile.port || 22,
        password: profile.password,
        privateKey: profile.privateKey,
        passphrase: profile.passphrase,
      },
    }
    phase = 'active'
    this.sessions.set(id, session)
    const append = (chunk) => {
      try {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        session.chunks.push(buf)
        session.bytes += buf.length
        const cap = this.#scrollbackBytes()
        while (session.bytes > cap && session.chunks.length > 1) {
          const dropped = session.chunks.shift()
          session.bytes -= dropped.length
          session.dropped += dropped.length
        }
        if (session.subscribers.size > 0) {
          const frame = { t: 'out', chunk: buf.toString('base64') }
          for (const ws of session.subscribers) safeSend(ws, frame)
        }
      } catch { /* never let a pump crash the host */ }
    }
    stream.on('data', append)
    if (stream.stderr && typeof stream.stderr.on === 'function') stream.stderr.on('data', append)
    stream.on('error', () => { /* surfaced by client/stream close */ })
    stream.on('close', () => this.#closed(session))
    stream.on('exit', () => this.#closed(session))
    return this.info(session)
  }

  info(session) {
    return {
      id: session.id,
      profileId: session.profileId,
      name: session.name,
      host: session.host,
      port: session.port,
      username: session.username,
      cols: session.cols,
      rows: session.rows,
      status: session.status,
    }
  }

  /** All currently connected right-panel SSH sessions. */
  listSessions() {
    return [...this.sessions.values()].map((session) => this.info(session))
  }

  /** Read recent terminal output (tail-limited, ANSI stripped). */
  readTerminal(sessionId, options = {}) {
    const session = this.#session(sessionId)
    const full = cleanTerminalText(Buffer.concat(session.chunks, session.bytes).toString('utf8'))
    const requested = Number(options.maxChars)
    const maxChars = Number.isFinite(requested) && requested > 0
      ? Math.min(100000, Math.max(20, Math.floor(requested)))
      : 12000
    const truncated = full.length > maxChars
    const text = truncated ? full.slice(-maxChars) : full
    return {
      session: this.info(session),
      text,
      truncated,
      totalChars: full.length,
      bytes: session.bytes,
    }
  }

  #session(sessionId) {
    const session = this.sessions.get(String(sessionId ?? ''))
    if (!session || session.closed) {
      throw createSshError('SSH_SESSION_NOT_FOUND', 'SSH 会话不存在或已断开', 'SSH session not found or disconnected')
    }
    return session
  }

  #closed(session, error) {
    if (!session || session.closed) return
    session.closed = true
    session.status = 'closed'
    this.sessions.delete(session.id)
    let message
    if (error) {
      message = describeSshError(error, session.redactProfile, { phase: 'connect' }).message
    }
    for (const ws of session.subscribers) safeSend(ws, message ? { t: 'closed', error: message } : { t: 'closed' })
    session.subscribers.clear()
    try { session.stream?.close?.() } catch { /* gone */ }
    try { session.stream?.destroy?.() } catch { /* gone */ }
    try { session.client.end() } catch { /* gone */ }
    const client = session.client
    const killer = setTimeout(() => { try { client.destroy() } catch { /* gone */ } }, 400)
    killer.unref?.()
  }

  attach(sessionId, ws) {
    const session = this.sessions.get(String(sessionId ?? ''))
    if (!session || session.closed) return false
    session.subscribers.add(ws)
    ws.attachedSsh = session.id
    const buffer = Buffer.concat(session.chunks, session.bytes).toString('base64')
    safeSend(ws, { t: 'hello', session: this.info(session), buffer, total: session.bytes })
    return true
  }

  detach(ws) {
    const id = ws?.attachedSsh
    if (!id) return
    const session = this.sessions.get(id)
    if (session) session.subscribers.delete(ws)
    ws.attachedSsh = null
  }

  write(sessionId, data) {
    const session = this.sessions.get(String(sessionId ?? ''))
    if (!session || session.closed || typeof data !== 'string' || data.length === 0) return false
    try { session.stream.write(data); return true } catch { return false }
  }

  resize(sessionId, cols, rows) {
    const session = this.sessions.get(String(sessionId ?? ''))
    if (!session || session.closed) return false
    const c = Math.max(2, Math.min(1000, Math.floor(Number(cols) || session.cols)))
    const r = Math.max(2, Math.min(300, Math.floor(Number(rows) || session.rows)))
    if (c === session.cols && r === session.rows) return true
    session.cols = c
    session.rows = r
    try { session.stream.setWindow(r, c, 0, 0) } catch { /* stream gone */ }
    return true
  }

  async sftp(sessionId) {
    const session = this.#session(sessionId)
    if (session.sftpPromise) {
      try { return await session.sftpPromise } catch (error) { session.sftpPromise = null; throw error }
    }
    session.sftpPromise = new Promise((resolve, reject) => {
      try {
        session.client.sftp((error, sftp) => error ? reject(error) : resolve(sftp))
      } catch (error) {
        reject(error)
      }
    })
    try {
      return await session.sftpPromise
    } catch (error) {
      session.sftpPromise = null
      throw createSshError('SSH_SFTP_FAILED',
        `无法打开 SFTP 会话：${error?.message ?? error}`,
        `Could not open an SFTP session: ${error?.message ?? error}`, error instanceof Error ? error : undefined)
    }
  }

  async #resolvePath(session, input) {
    const sftp = await this.sftp(session.id)
    if (!session.homeDir) {
      try {
        const home = await sftpCall(sftp, 'realpath', '.')
        session.homeDir = typeof home === 'string' && home ? home : (home?.path || '/')
      } catch {
        session.homeDir = '/'
      }
    }
    let target = typeof input === 'string' ? input.trim() : ''
    if (!target) return session.homeDir
    if (target === '~') return session.homeDir
    if (target.startsWith('~/')) target = path.posix.join(session.homeDir, target.slice(2))
    if (!target.startsWith('/')) target = path.posix.join(session.homeDir, target)
    return path.posix.normalize(target)
  }

  #sftpFailure(error) {
    if (error && error.dshSsh === true) return error
    return createSshError('SSH_SFTP_FAILED',
      `SFTP 文件操作失败：${error?.message ?? error}`,
      `SFTP file operation failed: ${error?.message ?? error}`, error instanceof Error ? error : undefined)
  }

  async listFiles(sessionId, inputPath) {
    const session = this.#session(sessionId)
    try {
      const sftp = await this.sftp(sessionId)
      const target = await this.#resolvePath(session, inputPath)
      const list = await sftpCall(sftp, 'readdir', target)
      const entries = list
        .filter((entry) => entry && entry.filename !== '.' && entry.filename !== '..')
        .map((entry) => {
          const attrs = entry.attrs || {}
          const dir = isDirectoryAttrs(attrs)
          return {
            name: entry.filename,
            path: path.posix.join(target, entry.filename),
            isDirectory: dir,
            size: typeof attrs.size === 'number' ? attrs.size : 0,
            mtime: typeof attrs.mtime === 'number' ? attrs.mtime * 1000 : null,
          }
        })
        .sort((a, b) => (a.isDirectory === b.isDirectory ? a.name.localeCompare(b.name) : (a.isDirectory ? -1 : 1)))
      return { path: target, homeDir: session.homeDir || '/', entries }
    } catch (error) {
      throw this.#sftpFailure(error)
    }
  }

  async makeDirectory(sessionId, inputPath) {
    const session = this.#session(sessionId)
    try {
      const sftp = await this.sftp(sessionId)
      const target = await this.#resolvePath(session, inputPath)
      await sftpCall(sftp, 'mkdir', target)
      return { path: target }
    } catch (error) {
      throw this.#sftpFailure(error)
    }
  }

  async removePath(sessionId, inputPath, isDirectory) {
    const session = this.#session(sessionId)
    try {
      const sftp = await this.sftp(sessionId)
      const target = await this.#resolvePath(session, inputPath)
      if (isDirectory) await sftpCall(sftp, 'rmdir', target)
      else await sftpCall(sftp, 'unlink', target)
      return { path: target }
    } catch (error) {
      throw this.#sftpFailure(error)
    }
  }

  async renamePath(sessionId, fromPath, toPath) {
    const session = this.#session(sessionId)
    try {
      const sftp = await this.sftp(sessionId)
      const from = await this.#resolvePath(session, fromPath)
      const to = await this.#resolvePath(session, toPath)
      await sftpCall(sftp, 'rename', from, to)
      return { from, to }
    } catch (error) {
      throw this.#sftpFailure(error)
    }
  }

  async upload(sessionId, dirInput, nameInput, input) {
    const session = this.#session(sessionId)
    const name = safeUploadName(nameInput)
    try {
      const sftp = await this.sftp(sessionId)
      const dir = await this.#resolvePath(session, dirInput)
      const target = path.posix.join(dir, name)
      const writeStream = sftp.createWriteStream(target)
      await pipeline(input, writeStream)
      return { path: target, name }
    } catch (error) {
      throw this.#sftpFailure(error)
    }
  }

  async openDownload(sessionId, inputPath) {
    const session = this.#session(sessionId)
    try {
      const sftp = await this.sftp(sessionId)
      const target = await this.#resolvePath(session, inputPath)
      const stats = await sftpCall(sftp, 'stat', target)
      if (isDirectoryAttrs(stats)) {
        throw createSshError('SSH_DOWNLOAD_DIRECTORY', '无法下载目录 / cannot download a directory', 'Cannot download a directory')
      }
      return {
        path: target,
        name: path.posix.basename(target),
        size: typeof stats?.size === 'number' ? stats.size : undefined,
        stream: sftp.createReadStream(target),
      }
    } catch (error) {
      throw this.#sftpFailure(error)
    }
  }

  async disconnect(sessionId) {
    const session = this.sessions.get(String(sessionId ?? ''))
    if (!session) return false
    this.#closed(session)
    return true
  }

  async disconnectProfile(profileId) {
    for (const session of [...this.sessions.values()]) {
      if (session.profileId === profileId) this.#closed(session)
    }
  }

  async dispose() {
    for (const session of [...this.sessions.values()]) this.#closed(session)
    this.sessions.clear()
  }
}
