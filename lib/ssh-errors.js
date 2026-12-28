/**
 * Bilingual SSH error translation shared by dsh-ssh's host half.
 * Every message is redacted against the profile's secrets before it can reach
 * a log line, HTTP response or terminal panel.
 */
import { parseHostFingerprint } from './profiles.js'

export function createSshError(code, zh, en, cause) {
  const error = new Error(`${zh} / ${en}`)
  error.code = code
  error.dshSsh = true
  if (cause !== undefined) error.cause = cause
  return error
}

export function redactSecrets(message, profile) {
  let text = String(message ?? '')
  for (const secret of [profile?.password, profile?.privateKey, profile?.passphrase]) {
    if (typeof secret !== 'string' || secret.length === 0) continue
    text = text.split(secret).join('[redacted]')
  }
  return text
}

export function describeSshError(error, profile = {}, options = {}) {
  if (error && error.dshSsh === true) return error
  const phase = options.phase ?? 'connect'
  const raw = typeof error === 'object' && error !== null && error.message ? error.message : String(error ?? '')
  const message = redactSecrets(raw, profile).trim()
  const code = typeof error === 'object' && error !== null && error.code ? String(error.code) : ''
  const level = typeof error === 'object' && error !== null && error.level ? String(error.level) : ''
  const endpoint = `${profile.host ?? '?'}:${profile.port ?? 22}`
  const suffix = message ? ` [原始错误 / original error: ${message}]` : ''
  const cause = error instanceof Error ? error : undefined
  const make = (errCode, zh, en) => createSshError(errCode, zh, en, cause)

  if (error?.code === 'SSH_HOST_FINGERPRINT_MISMATCH' || /host denied|verification failed/i.test(message)) {
    return make('SSH_HOST_FINGERPRINT_MISMATCH',
      `SSH 主机指纹不匹配：${endpoint} 的服务器密钥与配置的 hostFingerprint 不一致`,
      `SSH host fingerprint mismatch: the server key of ${endpoint} does not match hostFingerprint`)
  }
  if (level === 'client-authentication' || /all configured authentication methods failed|authentication failed|permission denied \(publickey|no supported authentication/i.test(message)) {
    return make('SSH_AUTH_FAILED',
      'SSH 认证失败：用户名、密码或私钥不被服务器接受',
      'SSH authentication failed: the server rejected the username, password or private key')
  }
  if (/keepalive/i.test(message)) {
    return make('SSH_KEEPALIVE_TIMEOUT',
      `SSH 连接已断开（keepalive 超时）：${endpoint} 长时间无响应`,
      `SSH connection lost (keepalive timeout): ${endpoint} stopped responding`)
  }
  if (level === 'client-timeout' || code === 'ETIMEDOUT' || /timed out while waiting for handshake|connect etimedout|timeout expired/i.test(message)) {
    return make('SSH_CONNECT_TIMEOUT',
      `SSH 连接超时：${endpoint} 无响应，请确认地址、端口与网络（或 VPN）`,
      `SSH connection timed out: ${endpoint} is not responding; verify the address, port and network/VPN`)
  }
  if (code === 'ECONNREFUSED') {
    return make('SSH_CONNECTION_REFUSED',
      `SSH 连接被拒绝：${endpoint} 端口未监听或被防火墙拦截`,
      `SSH connection refused: ${endpoint} is not listening or is firewalled`)
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || level === 'client-dns') {
    return make('SSH_DNS_FAILED',
      `SSH 主机域名解析失败：无法解析 ${profile.host ?? ''}`,
      `SSH hostname lookup failed: cannot resolve ${profile.host ?? ''}`)
  }
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') {
    return make('SSH_HOST_UNREACHABLE',
      `SSH 主机不可达：${endpoint}，请确认网络与路由`,
      `SSH host unreachable: ${endpoint}; check the network and routing`)
  }
  if (code === 'ECONNRESET' || code === 'EPIPE') {
    return make('SSH_CONNECTION_RESET',
      `SSH 连接被重置：${endpoint} 中途断开`,
      `SSH connection reset: ${endpoint} dropped mid-session`)
  }
  if (phase === 'key') {
    return make('SSH_PRIVATE_KEY',
      `SSH 私钥读取或解析失败：${message || '未知错误'}`,
      `SSH private key could not be read or parsed: ${message || 'unknown error'}`)
  }
  if (phase === 'sftp') {
    return make('SSH_SFTP_FAILED',
      `SFTP 文件操作失败：${message || '未知错误'}`,
      `SFTP file operation failed: ${message || 'unknown error'}`)
  }
  return make('SSH_CONNECTION_FAILED',
    `SSH 连接失败：${endpoint}${suffix}`,
    `SSH connection failed: ${endpoint}${suffix}`)
}

/** Validate an optional host fingerprint string (used at save/connect time). */
export function validHostFingerprint(value) {
  return value === undefined || value === null || value === '' || parseHostFingerprint(value) !== null
}
