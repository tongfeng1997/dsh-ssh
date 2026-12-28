import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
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

test('SSH session: exec captures stdout, stderr, exit code, cwd and timeout', async () => {
  const server = await createSshServer()
  const manager = new SshSessionManager({ logger: { warn() {} }, readyTimeoutMs: 3000, keepaliveIntervalMs: 60_000 })
  try {
    const profile = normalizeProfile({
      name: 'exec', host: '127.0.0.1', port: server.port, username: 'tester', authMethod: 'password', password: 'secret',
    })
    const info = await manager.connect(profile)

    const ok = await manager.execCommand(info.id, 'echo-hello')
    assert.equal(ok.exitCode, 0)
    assert.equal(ok.timedOut, false)
    assert.match(ok.stdout, /exec-ok: echo-hello/)
    assert.equal(ok.stderr, '')
    assert.equal(typeof ok.durationMs, 'number')

    const failed = await manager.execCommand(info.id, '__dsh_test_fail__')
    assert.equal(failed.exitCode, 3)
    assert.match(failed.stdout, /partial-stdout/)
    assert.match(failed.stderr, /boom-error/)

    const cwd = await manager.execCommand(info.id, '__dsh_test_cwd__', { cwd: '/rk-app/panacea' })
    assert.equal(cwd.exitCode, 0)
    assert.equal(server.state.execCommands.at(-1), "cd -- '/rk-app/panacea' && __dsh_test_cwd__")
    assert.match(cwd.stdout, /cwd-command: cd -- '\/rk-app\/panacea' && __dsh_test_cwd__/)

    const homeCwd = await manager.execCommand(info.id, '__dsh_test_cwd__', { cwd: '~/demo dir' })
    assert.equal(homeCwd.exitCode, 0)
    assert.equal(server.state.execCommands.at(-1), "cd ~/'demo dir' && __dsh_test_cwd__")

    const timed = await manager.execCommand(info.id, '__dsh_test_hang__', { timeoutMs: 1_000 })
    assert.equal(timed.timedOut, true)
    assert.equal(timed.exitCode, null)
    assert.ok(timed.durationMs >= 900)

    const after = await manager.execCommand(info.id, 'still-alive')
    assert.equal(after.exitCode, 0)
    assert.match(after.stdout, /exec-ok: still-alive/)
  } finally {
    await manager.dispose()
    await server.close()
  }
})

test('SSH session: sendInput writes to the interactive shell and returns output', async () => {
  const server = await createSshServer()
  const manager = new SshSessionManager({ logger: { warn() {} }, readyTimeoutMs: 3000, keepaliveIntervalMs: 60_000 })
  try {
    const profile = normalizeProfile({
      name: 'input', host: '127.0.0.1', port: server.port, username: 'tester', authMethod: 'password', password: 'secret',
    })
    const info = await manager.connect(profile)
    assert.equal(await waitFor(() => manager.readTerminal(info.id).text.includes('welcome-to-dsh-ssh')), true)
    const result = await manager.sendInput(info.id, 'echo interactive', { enter: true, waitMs: 200 })
    assert.match(result.text, /\[echo\] echo interactive/)
    assert.equal(result.session.id, info.id)
    assert.equal(result.waitedMs, 200)
  } finally {
    await manager.dispose()
    await server.close()
  }
})

test('SSH session: recursive SFTP upload, download, mkdir and deep delete', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-ssh-files-'))
  const server = await createSshServer()
  const manager = new SshSessionManager({ logger: { warn() {} }, readyTimeoutMs: 3000, keepaliveIntervalMs: 60_000 })
  try {
    const profile = normalizeProfile({
      name: 'files', host: '127.0.0.1', port: server.port, username: 'tester', authMethod: 'password', password: 'secret',
    })
    const info = await manager.connect(profile)

    const source = path.join(dir, 'site')
    await mkdir(path.join(source, 'assets'), { recursive: true })
    await writeFile(path.join(source, 'index.html'), '<h1>hello</h1>')
    await writeFile(path.join(source, 'assets', 'app.js'), 'console.log(1)')

    const single = path.join(dir, 'single.txt')
    await writeFile(single, 'single-file-content')
    const singleUpload = await manager.uploadLocalPath(info.id, single, '/home/tester/deploy/single.txt')
    assert.equal(singleUpload.files, 1)
    assert.equal(singleUpload.remotePath, '/home/tester/deploy/single.txt')
    assert.equal(singleUpload.bytes, 'single-file-content'.length)

    const uploaded = await manager.uploadLocalPath(info.id, source, '/home/tester/deploy/site')
    assert.equal(uploaded.files, 2)
    assert.equal(uploaded.directories, 2)
    assert.equal(uploaded.bytes, '<h1>hello</h1>'.length + 'console.log(1)'.length)
    assert.equal(uploaded.skipped, 0)
    const remoteSite = await manager.listFiles(info.id, '/home/tester/deploy/site')
    assert.deepEqual(remoteSite.entries.map((entry) => entry.name).sort(), ['assets', 'index.html'])

    const target = path.join(dir, 'downloaded')
    const downloaded = await manager.downloadRemotePath(info.id, '/home/tester/deploy', target)
    assert.equal(downloaded.files, 3)
    assert.equal(downloaded.directories, 3)
    assert.equal(await readFile(path.join(target, 'site', 'index.html'), 'utf8'), '<h1>hello</h1>')
    assert.equal(await readFile(path.join(target, 'site', 'assets', 'app.js'), 'utf8'), 'console.log(1)')
    assert.equal(await readFile(path.join(target, 'single.txt'), 'utf8'), 'single-file-content')

    const fileTarget = path.join(dir, 'only-single.txt')
    const singleDownload = await manager.downloadRemotePath(info.id, '/home/tester/deploy/single.txt', fileTarget)
    assert.equal(singleDownload.files, 1)
    assert.equal(downloaded.bytes, singleUpload.bytes + uploaded.bytes)
    assert.equal(await readFile(fileTarget, 'utf8'), 'single-file-content')

    const made = await manager.ensureDirectory(info.id, '/home/tester/deep/a/b/c')
    assert.equal(made.path, '/home/tester/deep/a/b/c')
    assert.equal(made.created.length, 4)
    const already = await manager.ensureDirectory(info.id, '/home/tester/deep/a/b/c')
    assert.deepEqual(already.created, [])

    await assert.rejects(
      () => manager.removePathDeep(info.id, '/home/tester/deploy', { recursive: false }),
      /非空目录|non-empty/,
    )
    const removed = await manager.removePathDeep(info.id, '/home/tester/deploy', { recursive: true })
    assert.equal(removed.type, 'directory')
    assert.equal(removed.removedFiles, 3)
    assert.equal(removed.removedDirectories, 3)
    assert.equal(server.state.execCommands.length, 0)
    const residual = await manager.listFiles(info.id, '/home/tester')
    assert.equal(residual.entries.some((entry) => entry.name === 'deploy'), false)
  } finally {
    await manager.dispose()
    await server.close()
    await rm(dir, { recursive: true, force: true })
  }
})
