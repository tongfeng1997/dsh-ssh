/**
 * Saved SSH host profiles for dsh-ssh.
 *
 * Secrets (password, pasted private key, passphrase) live only in
 * `~/.dsh/dsh-ssh/profiles.json` (0700 directory, 0600 file) and are stripped
 * from every value returned to the browser.
 *
 * @module dsh-ssh/profiles
 */
import { randomUUID } from 'node:crypto'
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const FILE_MODE = 0o600
const DIR_MODE = 0o700
const AUTH_METHODS = ['password', 'privateKey']

export function sshHome(options = {}) {
  return options.home || (process.env.DSH_HOME && process.env.DSH_HOME.trim()) || path.join(os.homedir(), '.dsh')
}

export function profilesFile(options = {}) {
  if (typeof options.file === 'string' && options.file.trim()) return path.resolve(options.file.trim())
  return path.join(sshHome(options), 'dsh-ssh', 'profiles.json')
}

/** Parse SHA256:base64 / bare base64 / 64 hex (optional colons) into lowercase hex. */
export function parseHostFingerprint(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text) return null
  const body = text.replace(/^sha256:/i, '')
  const hex = body.replace(/:/g, '')
  if (/^[0-9a-f]{64}$/i.test(hex)) return hex.toLowerCase()
  const compact = body.replace(/\s+/g, '')
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    const bytes = Buffer.from(compact, 'base64')
    if (bytes.length === 32) return bytes.toString('hex')
  }
  return null
}

function trimmed(value, field) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new Error(`ssh.${field} 必须是字符串 / ssh.${field} must be a string`)
  return value.trim()
}

function secret(value, previous, field, { trim = false } = {}) {
  if (value === undefined || value === null) return previous
  if (typeof value !== 'string') throw new Error(`ssh.${field} 必须是字符串 / ssh.${field} must be a string`)
  if (value === '') return previous
  return trim ? value.trim() : value
}

function looksLikePem(text) {
  return typeof text === 'string' && /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(text)
}

/** Validate and normalize one profile; blank secrets keep the saved value. */
export function normalizeProfile(input, existing = null) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('SSH 主机配置格式不正确 / invalid SSH profile')
  }
  const prior = existing && typeof existing === 'object' ? existing : null
  const out = {
    id: prior?.id ?? (typeof input.id === 'string' && input.id.trim() ? input.id.trim() : randomUUID()),
    name: trimmed(input.name !== undefined ? input.name : prior?.name, 'name') || prior?.name || '',
    host: trimmed(input.host !== undefined ? input.host : prior?.host, 'host'),
    port: 22,
    username: trimmed(input.username !== undefined ? input.username : prior?.username, 'username'),
    authMethod: 'password',
    createdAt: prior?.createdAt ?? new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  if (!out.name) throw new Error('请填写主机名称 / a host name is required')
  if (!out.host) throw new Error('请填写服务器地址 / an SSH host is required')
  if (!out.username) throw new Error('请填写用户名 / an SSH username is required')

  const rawPort = input.port !== undefined ? input.port : prior?.port
  if (rawPort !== undefined && rawPort !== null && rawPort !== '') {
    const n = typeof rawPort === 'number' ? rawPort : Number(String(rawPort).trim())
    if (!Number.isInteger(n) || n < 1 || n > 65535) {
      throw new Error('SSH 端口必须是 1-65535 的整数 / SSH port must be an integer between 1 and 65535')
    }
    out.port = n
  }

  const rawAuth = input.authMethod !== undefined ? input.authMethod : prior?.authMethod
  if (rawAuth !== undefined && rawAuth !== null && rawAuth !== '') {
    if (typeof rawAuth !== 'string' || !AUTH_METHODS.includes(rawAuth)) {
      throw new Error("authMethod 必须是 'password' 或 'privateKey' / authMethod must be 'password' or 'privateKey'")
    }
    out.authMethod = rawAuth
  }

  const fingerprint = trimmed(input.hostFingerprint !== undefined ? input.hostFingerprint : prior?.hostFingerprint, 'hostFingerprint')
  if (fingerprint) {
    if (!parseHostFingerprint(fingerprint)) {
      throw new Error('SSH 主机指纹格式不正确，需要 SHA256:base64 或 64 位十六进制 / SSH host fingerprint must be SHA256:base64 or 64 hex characters')
    }
    out.hostFingerprint = fingerprint
  }

  let keyPath = trimmed(input.privateKeyPath !== undefined ? input.privateKeyPath : prior?.privateKeyPath, 'privateKeyPath')
  if (input.clearPrivateKeyPath === true) keyPath = ''
  if (keyPath) out.privateKeyPath = keyPath

  let password = secret(input.password, prior?.password, 'password')
  if (input.clearPassword === true) password = undefined
  if (typeof password === 'string' && password !== '') out.password = password

  let privateKey = secret(input.privateKey, prior?.privateKey, 'privateKey', { trim: true })
  if (input.clearPrivateKey === true) privateKey = undefined
  if (typeof privateKey === 'string' && privateKey !== '') {
    if (!looksLikePem(privateKey)) {
      throw new Error('SSH 私钥格式不正确，请粘贴 PEM 或 OpenSSH 私钥 / invalid SSH private key format; paste a PEM or OpenSSH private key')
    }
    out.privateKey = privateKey
  }

  let passphrase = secret(input.passphrase, prior?.passphrase, 'passphrase')
  if (input.clearPassphrase === true) passphrase = undefined
  if (typeof passphrase === 'string' && passphrase !== '') out.passphrase = passphrase

  if (out.authMethod === 'password') {
    if (!out.password) throw new Error('密码认证需要填写密码 / a password is required for password authentication')
  } else if (!out.privateKey && !out.privateKeyPath) {
    throw new Error('私钥认证需要私钥内容或私钥文件路径 / a private key or key file path is required')
  }
  return out
}

/** Browser-safe projection. */
export function publicProfile(profile) {
  if (!profile) return null
  const { password, privateKey, passphrase, ...rest } = profile
  return {
    ...rest,
    hasPassword: typeof password === 'string' && password.length > 0,
    hasPrivateKey: typeof privateKey === 'string' && privateKey.length > 0,
    hasPassphrase: typeof passphrase === 'string' && passphrase.length > 0,
  }
}

export class ProfileStore {
  constructor(options = {}) {
    this.file = profilesFile(options)
    this.profiles = []
    this.loaded = false
    this.loading = null
  }

  async load() {
    if (this.loaded) return this
    if (this.loading) return this.loading
    this.loading = (async () => {
      try {
        const raw = await readFile(this.file, 'utf8')
        const parsed = JSON.parse(raw)
        const rows = Array.isArray(parsed?.profiles) ? parsed.profiles : []
        this.profiles = rows.filter((row) => row && typeof row === 'object' && typeof row.id === 'string')
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          console.warn('dsh-ssh: ignoring unreadable profiles file —', error?.message ?? error)
        }
        this.profiles = []
      }
      this.loaded = true
      this.loading = null
      return this
    })()
    return this.loading
  }

  async save() {
    const dir = path.dirname(this.file)
    await mkdir(dir, { recursive: true, mode: DIR_MODE })
    const body = JSON.stringify({ version: 1, profiles: this.profiles }, null, 2) + '\n'
    const temp = `${this.file}.${process.pid}.${Date.now()}.tmp`
    await writeFile(temp, body, { mode: FILE_MODE })
    await rename(temp, this.file)
    await chmod(this.file, FILE_MODE).catch(() => {})
  }

  list() {
    return this.profiles.map(publicProfile)
  }

  get(id) {
    return this.profiles.find((row) => row.id === id) ?? null
  }

  async add(input) {
    await this.load()
    const profile = normalizeProfile(input)
    if (this.profiles.some((row) => row.id === profile.id)) profile.id = randomUUID()
    this.profiles.push(profile)
    await this.save()
    return publicProfile(profile)
  }

  async update(id, patch) {
    await this.load()
    const index = this.profiles.findIndex((row) => row.id === id)
    if (index === -1) throw new Error('SSH 主机不存在 / SSH profile not found')
    const existing = this.profiles[index]
    const merged = normalizeProfile({ ...existing, ...patch, id }, existing)
    merged.id = id
    this.profiles[index] = merged
    await this.save()
    return publicProfile(merged)
  }

  async remove(id) {
    await this.load()
    const before = this.profiles.length
    this.profiles = this.profiles.filter((row) => row.id !== id)
    if (this.profiles.length === before) throw new Error('SSH 主机不存在 / SSH profile not found')
    await this.save()
    return true
  }
}
