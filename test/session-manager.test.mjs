import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { normalizeProfile } from '../lib/profiles.js'
import { SshSessionManager } from '../lib/session-manager.js'
import { createSshServer } from './helpers.mjs'

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await predicate()) return true
    if (Date.now() > deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

function fakeSocket() {
  const frames = []
  return {
    readyState: 1,
    frames,
    send(payload) { frames.push(JSON.parse(String(payload))) },
    close() { this.readyState = 3 },
  }
}

test('SSH session: password connect, interactive shell and clean disconnect', async () => {
  const server = await createSshServer()
  const manager = new SshSessionManager({ logger: { warn() {} }, readyTimeoutMs: 3000, keepaliveIntervalMs: 60_000 })
  try {
    const profile = normalizeProfile({
      name: 'test', host: '127.0.0.1', port: server.port, username: 'tester', authMethod: 'password', password: 'secret',
    })
    const info = await manager.connect(profile, { cols: 90, rows: 25 })
    assert.match(info.id, /^ssh-/)
    assert.equal(info.username, 'tester')
    assert.equal(info.cols, 90)
    assert.equal(info.rows, 25)
    const ws = fakeSocket()
    assert.equal(manager.attach(info.id, ws), true)
    assert.equal(ws.frames[0].t, 'hello')
    assert.equal(await waitFor(() => {
      const helloText = Buffer.from(ws.frames[0].buffer || '', 'base64').toString('utf8')
      return helloText.includes('welcome-to-dsh-ssh') || ws.frames.some((frame) => frame.t === 'out' && Buffer.from(frame.chunk, 'base64').toString('utf8').includes('welcome-to-dsh-ssh'))
    }), true)
    assert.equal(manager.write(info.id, 'echo hi\n'), true)
    assert.equal(await waitFor(() => ws.frames.some((frame) => frame.t === 'out' && Buffer.from(frame.chunk, 'base64').toString('utf8').includes('[echo] echo hi'))), true)
    assert.equal(manager.resize(info.id, 120, 40), true)
    assert.equal(manager.sessions.get(info.id).cols, 120)
    assert.equal(await manager.disconnect(info.id), true)
    assert.equal(ws.frames.some((frame) => frame.t === 'closed'), true)
    assert.equal(manager.attach(info.id, fakeSocket()), false)
  } finally {
    await manager.dispose()
    await server.close()
  }
})

test('SSH session: SFTP list, upload, download, mkdir, rename and delete', async () => {
  const server = await createSshServer()
  const manager = new SshSessionManager({ logger: { warn() {} }, readyTimeoutMs: 3000 })
  try {
    const profile = normalizeProfile({
      name: 'sftp', host: '127.0.0.1', port: server.port, username: 'tester', authMethod: 'password', password: 'secret',
    })
    const info = await manager.connect(profile)
    const listing = await manager.listFiles(info.id, '')
    assert.equal(listing.path, '/home/tester')
    assert.ok(listing.entries.some((entry) => entry.name === 'readme.txt' && entry.isDirectory === false))
    assert.ok(listing.entries.some((entry) => entry.name === 'sub' && entry.isDirectory === true))

    await manager.upload(info.id, '/home/tester', 'uploaded.txt', Readable.from([Buffer.from('uploaded-content')]))
    const afterUpload = await manager.listFiles(info.id, '/home/tester')
    const uploaded = afterUpload.entries.find((entry) => entry.name === 'uploaded.txt')
    assert.ok(uploaded)
    assert.equal(uploaded.size, 'uploaded-content'.length)

    const download = await manager.openDownload(info.id, '/home/tester/uploaded.txt')
    const chunks = []
    for await (const chunk of download.stream) chunks.push(Buffer.from(chunk))
    assert.equal(Buffer.concat(chunks).toString('utf8'), 'uploaded-content')
    assert.equal(download.name, 'uploaded.txt')

    await manager.makeDirectory(info.id, '/home/tester/newdir')
    const afterMkdir = await manager.listFiles(info.id, '/home/tester')
    assert.ok(afterMkdir.entries.some((entry) => entry.name === 'newdir' && entry.isDirectory))
    await manager.removePath(info.id, '/home/tester/newdir', true)
    await manager.renamePath(info.id, '/home/tester/uploaded.txt', '/home/tester/moved.txt')
    const afterRename = await manager.listFiles(info.id, '/home/tester')
    assert.ok(afterRename.entries.some((entry) => entry.name === 'moved.txt'))
    await manager.removePath(info.id, '/home/tester/moved.txt', false)
    const finalList = await manager.listFiles(info.id, '/home/tester')
    assert.equal(finalList.entries.some((entry) => entry.name === 'moved.txt'), false)
  } finally {
    await manager.dispose()
    await server.close()
  }
})

test('SSH session: wrong password reports a clear bilingual auth error', async () => {
  const server = await createSshServer()
  const manager = new SshSessionManager({ logger: { warn() {} }, readyTimeoutMs: 3000 })
  try {
    const profile = normalizeProfile({
      name: 'bad', host: '127.0.0.1', port: server.port, username: 'tester', authMethod: 'password', password: 'wrong',
    })
    await assert.rejects(() => manager.connect(profile), /SSH 认证失败|SSH authentication failed/)
  } finally {
    await manager.dispose()
    await server.close()
  }
})
