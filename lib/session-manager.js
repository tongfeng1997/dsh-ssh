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
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir as fsMkdir, readFile, readdir, stat as fsStat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createSshError, describeSshError, redactSecrets } from './ssh-errors.js'
import { parseHostFingerprint } from './profiles.js'

const DEFAULT_SCROLLBACK_BYTES = 256 * 1024
const DEFAULT_READY_TIMEOUT_MS = 15_000
const DEFAULT_KEEPALIVE_INTERVAL_MS = 15_000
const DEFAULT_KEEPALIVE_COUNT_MAX = 3
const DEFAULT_EXEC_TIMEOUT_MS = 120_000
const MAX_EXEC_TIMEOUT_MS = 30 * 60_000
const DEFAULT_EXEC_OUTPUT_BYTES = 512 * 1024
const MAX_EXEC_OUTPUT_BYTES = 2 * 1024 * 1024
const DEFAULT_INPUT_WAIT_MS = 1_000
const MAX_INPUT_WAIT_MS = 60_000

function expandHome(value) {
  const text = String(value ?? '').trim()
  if (text === '~') return os.homedir()
  if (text.startsWith('~/') || text.startsWith('~\\')) return path.join(os.homedir(), text.slice(2))
  return text
}

function resolveLocalPath(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) {
    throw createSshError('SSH_INVALID_LOCAL_PATH', '本地路径不能为空 / local path is required', 'A local path is required')
  }
  return path.resolve(expandHome(text))
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`
}

function remoteCd(target) {
  const text = String(target ?? '').trim()
  if (!text) return ''
  if (text === '~') return 'cd ~'
  if (text.startsWith('~/')) return `cd ~/${shellQuote(text.slice(2))}`
  return `cd -- ${shellQuote(text)}`
}

function clampNumber(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.floor(n)))
}

function isNoSuchFile(error) {
  return error?.code === 2 || error?.code === 'ENOENT' || /no such file/i.test(String(error?.message ?? ''))
}

/** A bounded tail buffer for command output. */
function outputCollector(limitBytes) {
  const chunks = []
  let kept = 0
  let total = 0
  return {
    push(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buf.length
      chunks.push(buf)
      kept += buf.length
      while (kept > limitBytes && chunks.length > 0) {
        const excess = kept - limitBytes
        if (chunks[0].length <= excess) {
          kept -= chunks[0].length
          chunks.shift()
        } else {
          chunks[0] = chunks[0].subarray(excess)
          kept -= excess
        }
      }
    },
    text() {
      return Buffer.concat(chunks, kept).toString('utf8')
    },
    get total() { return total },
    get truncated() { return total > kept },
  }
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

  /** Run one non-interactive command over an SSH exec channel and capture its output. */
  async execCommand(sessionId, command, options = {}) {
    const session = this.#session(sessionId)
    const text = typeof command === 'string' ? command : ''
    if (!text.trim()) {
      throw createSshError('SSH_COMMAND_EMPTY', '命令不能为空 / command is required', 'A command is required')
    }
    const timeoutMs = clampNumber(options.timeoutMs, DEFAULT_EXEC_TIMEOUT_MS, 1_000, MAX_EXEC_TIMEOUT_MS)
    const maxBytes = clampNumber(options.maxOutputBytes, DEFAULT_EXEC_OUTPUT_BYTES, 4 * 1024, MAX_EXEC_OUTPUT_BYTES)
    const cwd = typeof options.cwd === 'string' ? options.cwd.trim() : ''
    const fullCommand = cwd ? `${remoteCd(cwd)} && ${text}` : text
    const startedAt = Date.now()
    const stdout = outputCollector(maxBytes)
    const stderr = outputCollector(maxBytes)
    return await new Promise((resolve, reject) => {
      let done = false
      let stream = null
      let timedOut = false
      let timer = null
      let fallback = null
      let exitCode = null
      let exitSignal = ''
      const finish = (error) => {
        if (done) return
        done = true
        if (timer) clearTimeout(timer)
        if (fallback) clearTimeout(fallback)
        if (error) {
          reject(error)
          return
        }
        resolve({
          command: fullCommand,
          requestedCommand: text,
          cwd: cwd || null,
          exitCode: typeof exitCode === 'number' ? exitCode : null,
          signal: exitSignal || null,
          timedOut,
          durationMs: Date.now() - startedAt,
          stdout: redactSecrets(stdout.text(), session.redactProfile),
          stderr: redactSecrets(stderr.text(), session.redactProfile),
          stdoutTruncated: stdout.truncated,
          stderrTruncated: stderr.truncated,
          stdoutBytes: stdout.total,
          stderrBytes: stderr.total,
        })
      }
      const fail = (error) => {
        const message = redactSecrets(error?.message ?? error, session.redactProfile)
        finish(createSshError('SSH_EXEC_FAILED',
          `SSH 命令执行失败：${message}`,
          `SSH command execution failed: ${message}`, error instanceof Error ? error : undefined))
      }
      const onStream = (error, result) => {
        if (done) {
          try { result?.close?.() } catch { /* gone */ }
          return
        }
        if (error) {
          fail(error)
          return
        }
        stream = result
        stream.on('data', (chunk) => stdout.push(chunk))
        if (stream.stderr && typeof stream.stderr.on === 'function') {
          stream.stderr.on('data', (chunk) => stderr.push(chunk))
        }
        stream.on('exit', (code, signal) => {
          if (typeof code === 'number') exitCode = code
          if (signal) exitSignal = signal
        })
        stream.on('close', (code, signal) => {
          if (exitCode === null && typeof code === 'number') exitCode = code
          if (!exitSignal && signal) exitSignal = signal
          finish()
        })
        stream.on('error', (err) => fail(err))
      }
      try {
        session.client.exec(fullCommand, onStream)
      } catch (error) {
        fail(error)
        return
      }
      timer = setTimeout(() => {
        if (done) return
        timedOut = true
        try { stream?.signal?.('TERM') } catch { /* not supported by every server */ }
        try { stream?.close?.() } catch { /* gone */ }
        fallback = setTimeout(() => {
          try { stream?.signal?.('KILL') } catch { /* gone */ }
          try { stream?.destroy?.() } catch { /* gone */ }
          finish()
        }, 1500)
      }, timeoutMs)
    })
  }

  /** Write text to the interactive shell and return the terminal tail after a short wait. */
  async sendInput(sessionId, input, options = {}) {
    const session = this.#session(sessionId)
    const text = typeof input === 'string' ? input : ''
    const enter = options.enter !== false
    if (text.length === 0 && !enter) {
      throw createSshError('SSH_INPUT_EMPTY', '没有可发送的输入 / no input to send', 'No input to send')
    }
    const payload = enter ? `${text}\r` : text
    try {
      session.stream.write(payload)
    } catch (error) {
      throw createSshError('SSH_INPUT_FAILED', '无法向 SSH 终端发送输入 / failed to send input to the SSH terminal', 'Failed to send input to the SSH terminal', error instanceof Error ? error : undefined)
    }
    const waitMs = clampNumber(options.waitMs, DEFAULT_INPUT_WAIT_MS, 0, MAX_INPUT_WAIT_MS)
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs))
    const read = this.readTerminal(sessionId, { maxChars: options.maxChars })
    return {
      session: read.session,
      text: read.text,
      truncated: read.truncated,
      totalChars: read.totalChars,
      waitedMs: waitMs,
    }
  }

  /** Recursively create a remote directory (like mkdir -p). */
  async ensureDirectory(sessionId, inputPath) {
    const session = this.#session(sessionId)
    try {
      const sftp = await this.sftp(sessionId)
      const target = await this.#resolvePath(session, inputPath)
      const created = await this.#ensureRemoteDir(sftp, target)
      return { path: target, created }
    } catch (error) {
      throw this.#sftpFailure(error)
    }
  }

  async #ensureRemoteDir(sftp, target) {
    const created = []
    const visit = async (dir) => {
      if (!dir || dir === '/' || dir === '.') return
      let existing = null
      try {
        existing = await sftpCall(sftp, 'stat', dir)
      } catch (error) {
        if (!isNoSuchFile(error)) throw error
      }
      if (existing) {
        if (isDirectoryAttrs(existing)) return
        throw createSshError('SSH_NOT_A_DIRECTORY',
          `远端路径不是目录：${dir}`,
          `Remote path is not a directory: ${dir}`)
      }
      const parent = path.posix.dirname(dir)
      if (parent && parent !== dir) await visit(parent)
      try {
        await sftpCall(sftp, 'mkdir', dir)
        created.push(dir)
      } catch (error) {
        try {
          const stats = await sftpCall(sftp, 'stat', dir)
          if (isDirectoryAttrs(stats)) return
        } catch { /* report the original mkdir failure */ }
        throw error
      }
    }
    await visit(target)
    return created
  }

  async #uploadFile(sftp, localFile, remoteFile) {
    await pipeline(createReadStream(localFile), sftp.createWriteStream(remoteFile))
  }

  async #uploadDirectory(sftp, localDir, remoteDir, summary) {
    const entries = await readdir(localDir, { withFileTypes: true })
    for (const entry of entries) {
      const localChild = path.join(localDir, entry.name)
      const remoteChild = path.posix.join(remoteDir, entry.name)
      if (entry.isSymbolicLink()) {
        summary.skipped++
        continue
      }
      if (entry.isDirectory()) {
        await this.#ensureRemoteDir(sftp, remoteChild)
        summary.directories++
        await this.#uploadDirectory(sftp, localChild, remoteChild, summary)
      } else if (entry.isFile()) {
        const stats = await fsStat(localChild)
        await this.#uploadFile(sftp, localChild, remoteChild)
        summary.files++
        summary.bytes += Number(stats.size) || 0
      } else {
        summary.skipped++
      }
    }
  }

  /**
   * Upload a local file (remotePath is the target file) or directory tree
   * (remotePath is the target directory). Existing files are overwritten.
   */
  async uploadLocalPath(sessionId, localInput, remoteInput) {
    const session = this.#session(sessionId)
    const local = resolveLocalPath(localInput)
    const remoteText = typeof remoteInput === 'string' ? remoteInput.trim() : ''
    if (!remoteText) {
      throw createSshError('SSH_INVALID_REMOTE_PATH', '远端路径不能为空 / remote path is required', 'A remote path is required')
    }
    let stats
    try {
      stats = await fsStat(local)
    } catch (error) {
      throw createSshError('SSH_LOCAL_PATH_NOT_FOUND',
        `本地路径不存在或无法读取：${local}（${error?.code ?? error?.message}）`,
        `Local path does not exist or cannot be read: ${local} (${error?.code ?? error?.message})`, error instanceof Error ? error : undefined)
    }
    try {
      const sftp = await this.sftp(sessionId)
      const remote = await this.#resolvePath(session, remoteText)
      const summary = { files: 0, directories: 0, bytes: 0, skipped: 0 }
      if (stats.isDirectory()) {
        await this.#ensureRemoteDir(sftp, remote)
        summary.directories = 1
        await this.#uploadDirectory(sftp, local, remote, summary)
      } else if (stats.isFile()) {
        await this.#ensureRemoteDir(sftp, path.posix.dirname(remote))
        await this.#uploadFile(sftp, local, remote)
        summary.files = 1
        summary.bytes = Number(stats.size) || 0
      } else {
        throw createSshError('SSH_LOCAL_PATH_UNSUPPORTED',
          `本地路径不是普通文件或目录：${local}`,
          `Local path is not a regular file or directory: ${local}`)
      }
      return { localPath: local, remotePath: remote, ...summary }
    } catch (error) {
      throw this.#sftpFailure(error)
    }
  }

  async #downloadDirectory(sftp, remoteDir, localDir, summary) {
    const entries = await sftpCall(sftp, 'readdir', remoteDir)
    for (const entry of entries) {
      if (!entry || entry.filename === '.' || entry.filename === '..') continue
      const name = safeUploadName(entry.filename)
      const remoteChild = path.posix.join(remoteDir, name)
      const localChild = path.join(localDir, name)
      const attrs = entry.attrs || {}
      if (isDirectoryAttrs(attrs)) {
        await fsMkdir(localChild, { recursive: true })
        summary.directories++
        await this.#downloadDirectory(sftp, remoteChild, localChild, summary)
      } else {
        await pipeline(sftp.createReadStream(remoteChild), createWriteStream(localChild))
        summary.files++
        if (typeof attrs.size === 'number') summary.bytes += attrs.size
      }
    }
  }

  /** Download a remote file or directory tree to an exact local path. */
  async downloadRemotePath(sessionId, remoteInput, localInput) {
    const session = this.#session(sessionId)
    const remoteText = typeof remoteInput === 'string' ? remoteInput.trim() : ''
    if (!remoteText) {
      throw createSshError('SSH_INVALID_REMOTE_PATH', '远端路径不能为空 / remote path is required', 'A remote path is required')
    }
    const local = resolveLocalPath(localInput)
    try {
      const sftp = await this.sftp(sessionId)
      const remote = await this.#resolvePath(session, remoteText)
      const stats = await sftpCall(sftp, 'stat', remote)
      const summary = { files: 0, directories: 0, bytes: 0 }
      if (isDirectoryAttrs(stats)) {
        await fsMkdir(local, { recursive: true })
        summary.directories = 1
        await this.#downloadDirectory(sftp, remote, local, summary)
      } else {
        await fsMkdir(path.dirname(local), { recursive: true })
        await pipeline(sftp.createReadStream(remote), createWriteStream(local))
        summary.files = 1
        if (typeof stats.size === 'number') summary.bytes = stats.size
      }
      return { remotePath: remote, localPath: local, ...summary }
    } catch (error) {
      throw this.#sftpFailure(error)
    }
  }

  async #removeTree(sftp, target) {
    const stats = await sftpCall(sftp, 'stat', target)
    if (!isDirectoryAttrs(stats)) {
      await sftpCall(sftp, 'unlink', target)
      return { removedFiles: 1, removedDirectories: 0 }
    }
    const entries = await sftpCall(sftp, 'readdir', target)
    let removedFiles = 0
    let removedDirectories = 0
    for (const entry of entries) {
      if (!entry || entry.filename === '.' || entry.filename === '..') continue
      const name = safeUploadName(entry.filename)
      const child = path.posix.join(target, name)
      let attrs = entry.attrs
      if (!attrs || typeof attrs.mode !== 'number') attrs = await sftpCall(sftp, 'stat', child)
      if (isDirectoryAttrs(attrs)) {
        const sub = await this.#removeTree(sftp, child)
        removedFiles += sub.removedFiles
        removedDirectories += sub.removedDirectories
      } else {
        await sftpCall(sftp, 'unlink', child)
        removedFiles++
      }
    }
    await sftpCall(sftp, 'rmdir', target)
    removedDirectories++
    return { removedFiles, removedDirectories }
  }

  /**
   * Remove a file or directory. A non-empty directory needs recursive:true;
   * an empty directory can be removed without it.
   */
  async removePathDeep(sessionId, inputPath, options = {}) {
    const session = this.#session(sessionId)
    const text = typeof inputPath === 'string' ? inputPath.trim() : ''
    if (!text) {
      throw createSshError('SSH_INVALID_REMOTE_PATH', '远端路径不能为空 / remote path is required', 'A remote path is required')
    }
    try {
      const sftp = await this.sftp(sessionId)
      const target = await this.#resolvePath(session, text)
      const stats = await sftpCall(sftp, 'stat', target)
      if (isDirectoryAttrs(stats)) {
        if (options.recursive !== true) {
          const entries = (await sftpCall(sftp, 'readdir', target))
            .filter((entry) => entry && entry.filename !== '.' && entry.filename !== '..')
          if (entries.length > 0) {
            throw createSshError('SSH_DIRECTORY_NOT_EMPTY',
              `目标是非空目录：${target}。删除目录及其内容需要 recursive: true`,
              `Target is a non-empty directory: ${target}. Pass recursive: true to delete it and its contents`)
          }
          await sftpCall(sftp, 'rmdir', target)
          return { path: target, type: 'directory', removedFiles: 0, removedDirectories: 1 }
        }
        const counts = await this.#removeTree(sftp, target)
        return { path: target, type: 'directory', ...counts }
      }
      await sftpCall(sftp, 'unlink', target)
      return { path: target, type: 'file', removedFiles: 1, removedDirectories: 0 }
    } catch (error) {
      throw this.#sftpFailure(error)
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
