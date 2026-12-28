// In-process SSH server used by dsh-ssh tests: password auth, a small shell
// echo, and an in-memory SFTP filesystem (open/read/write/close, readdir,
// stat, mkdir, unlink/rmdir, realpath).
import fs from 'node:fs'
import path from 'node:path'

const mod = await import('ssh2')
const ssh2 = mod.default ?? mod
const { Server, utils } = ssh2
const { OPEN_MODE, STATUS_CODE } = utils.sftp

function attrsOf(entry) {
  const mode = (entry.type === 'dir' ? fs.constants.S_IFDIR | 0o755 : fs.constants.S_IFREG | 0o644)
  return {
    mode,
    uid: 0,
    gid: 0,
    size: entry.type === 'dir' ? 0 : entry.data.length,
    atime: Math.floor(Date.now() / 1000),
    mtime: Math.floor(Date.now() / 1000),
  }
}

function createFs() {
  const entries = new Map()
  entries.set('/home/tester', { type: 'dir' })
  entries.set('/home/tester/readme.txt', { type: 'file', data: Buffer.from('hello from sftp\n') })
  entries.set('/home/tester/sub', { type: 'dir' })
  entries.set('/home/tester/sub/nested.txt', { type: 'file', data: Buffer.from('nested\n') })
  const listDir = (dir) => {
    const prefix = dir.replace(/\/+$/, '') + '/'
    const rows = []
    for (const [full, entry] of entries) {
      if (!full.startsWith(prefix)) continue
      const rest = full.slice(prefix.length)
      if (!rest || rest.includes('/')) continue
      rows.push({ filename: rest, longname: rest, attrs: attrsOf(entry) })
    }
    return rows
  }
  return { entries, listDir }
}

export async function createSshServer(options = {}) {
  const username = options.username ?? 'tester'
  const password = options.password ?? 'secret'
  const hostKey = utils.generateKeyPairSync('ed25519')
  const state = { connections: new Set(), shells: [], sftpOps: [], execCommands: [] }
  const server = new Server({ hostKeys: [hostKey.private] }, (client) => {
    state.connections.add(client)
    client.on('error', () => { /* test client may drop */ })
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password' && ctx.username === username && ctx.password === password) ctx.accept()
      else ctx.reject()
    })
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept()
        session.on('pty', (acceptPty) => { acceptPty() })
        session.on('shell', (acceptShell) => {
          const stream = acceptShell()
          state.shells.push(stream)
          stream.write('welcome-to-dsh-ssh\r\n')
          stream.on('data', (chunk) => {
            stream.write(Buffer.concat([Buffer.from('[echo] '), Buffer.from(chunk)]))
          })
          stream.on('error', () => {})
        })
        session.on('exec', (acceptExec, rejectExec, info) => {
          const command = String(info?.command ?? '')
          state.execCommands.push(command)
          const stream = acceptExec()
          stream.on('error', () => {})
          const finish = (code, stdout, stderr) => {
            if (stdout) stream.write(stdout)
            if (stderr) stream.stderr.write(stderr)
            stream.exit(code)
            stream.end()
          }
          if (command.includes('__dsh_test_hang__')) {
            // Stay open until the client times out and closes the channel.
          } else if (command.includes('__dsh_test_fail__')) {
            finish(3, 'partial-stdout\n', 'boom-error\n')
          } else if (command.includes('__dsh_test_cwd__')) {
            finish(0, `cwd-command: ${command}\n`, '')
          } else {
            finish(0, `exec-ok: ${command}\n`, '')
          }
        })
        session.on('sftp', (acceptSftp) => {
          const sftp = acceptSftp()
          const vfs = createFs()
          const handles = new Map()
          let handleSeq = 1
          const newHandle = (value) => {
            const handle = Buffer.alloc(4)
            const id = handleSeq++
            handle.writeUInt32BE(id, 0, true)
            handles.set(id, value)
            return handle
          }
          const getHandle = (handle) => {
            if (!handle || handle.length !== 4) return undefined
            return handles.get(handle.readUInt32BE(0, true))
          }
          sftp.on('error', () => {})
          sftp.on('REALPATH', (reqid, reqPath) => {
            const resolved = reqPath === '.' ? '/home/tester' : reqPath
            sftp.name(reqid, [{ filename: resolved, longname: resolved, attrs: {} }])
          })
          const onStat = (reqid, reqPath) => {
            const entry = vfs.entries.get(reqPath)
            if (!entry) return sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE)
            sftp.attrs(reqid, attrsOf(entry))
          }
          sftp.on('STAT', onStat).on('LSTAT', onStat)
          sftp.on('OPENDIR', (reqid, reqPath) => {
            if (!vfs.entries.has(reqPath) || vfs.entries.get(reqPath).type !== 'dir') {
              return sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE)
            }
            sftp.handle(reqid, newHandle({ kind: 'dir', path: reqPath, sent: false }))
          })
          sftp.on('READDIR', (reqid, handle) => {
            const value = getHandle(handle)
            if (!value || value.kind !== 'dir') return sftp.status(reqid, STATUS_CODE.FAILURE)
            if (value.sent) return sftp.status(reqid, STATUS_CODE.EOF)
            value.sent = true
            sftp.name(reqid, vfs.listDir(value.path))
          })
          sftp.on('OPEN', (reqid, filename, flags, attrs) => {
            let entry = vfs.entries.get(filename)
            const writable = Boolean(flags & (OPEN_MODE.WRITE | OPEN_MODE.APPEND | OPEN_MODE.CREAT | OPEN_MODE.TRUNC))
            if (!entry && !writable) return sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE)
            if (entry && entry.type !== 'file') return sftp.status(reqid, STATUS_CODE.FAILURE)
            if (!entry) {
              entry = { type: 'file', data: Buffer.alloc(0) }
              vfs.entries.set(filename, entry)
            }
            if (flags & OPEN_MODE.TRUNC) entry.data = Buffer.alloc(0)
            sftp.handle(reqid, newHandle({ kind: 'file', path: filename }))
          })
          sftp.on('READ', (reqid, handle, offset, length) => {
            const value = getHandle(handle)
            const entry = value && vfs.entries.get(value.path)
            if (!entry || entry.type !== 'file') return sftp.status(reqid, STATUS_CODE.FAILURE)
            if (offset >= entry.data.length) return sftp.status(reqid, STATUS_CODE.EOF)
            const data = entry.data.subarray(offset, offset + length)
            sftp.data(reqid, data)
          })
          sftp.on('WRITE', (reqid, handle, offset, data) => {
            const value = getHandle(handle)
            const entry = value && vfs.entries.get(value.path)
            if (!entry || entry.type !== 'file') return sftp.status(reqid, STATUS_CODE.FAILURE)
            const end = offset + data.length
            if (entry.data.length < end) {
              const next = Buffer.alloc(end)
              entry.data.copy(next)
              entry.data = next
            }
            data.copy(entry.data, offset)
            sftp.status(reqid, STATUS_CODE.OK)
          })
          sftp.on('CLOSE', (reqid, handle) => {
            if (handle && handle.length === 4) handles.delete(handle.readUInt32BE(0, true))
            sftp.status(reqid, STATUS_CODE.OK)
          })
          sftp.on('MKDIR', (reqid, reqPath) => {
            if (vfs.entries.has(reqPath)) return sftp.status(reqid, STATUS_CODE.FAILURE)
            const parent = path.posix.dirname(reqPath)
            if (!vfs.entries.has(parent) || vfs.entries.get(parent).type !== 'dir') return sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE)
            vfs.entries.set(reqPath, { type: 'dir' })
            sftp.status(reqid, STATUS_CODE.OK)
          })
          sftp.on('REMOVE', (reqid, reqPath) => {
            const entry = vfs.entries.get(reqPath)
            if (!entry || entry.type !== 'file') return sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE)
            vfs.entries.delete(reqPath)
            sftp.status(reqid, STATUS_CODE.OK)
          })
          sftp.on('RMDIR', (reqid, reqPath) => {
            const entry = vfs.entries.get(reqPath)
            if (!entry || entry.type !== 'dir') return sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE)
            if (vfs.listDir(reqPath).length > 0) return sftp.status(reqid, STATUS_CODE.FAILURE)
            vfs.entries.delete(reqPath)
            sftp.status(reqid, STATUS_CODE.OK)
          })
          sftp.on('RENAME', (reqid, oldPath, newPath) => {
            const entry = vfs.entries.get(oldPath)
            if (!entry || vfs.entries.has(newPath)) return sftp.status(reqid, STATUS_CODE.FAILURE)
            vfs.entries.delete(oldPath)
            vfs.entries.set(newPath, entry)
            sftp.status(reqid, STATUS_CODE.OK)
          })
        })
      })
    })
    client.on('close', () => state.connections.delete(client))
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = server.address().port
  return {
    port,
    state,
    async close() {
      for (const client of [...state.connections]) {
        try { client.end() } catch { /* gone */ }
      }
      await new Promise((resolve) => { try { server.close(() => resolve()) } catch { resolve() } })
    },
  }
}
