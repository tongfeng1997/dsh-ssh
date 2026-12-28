import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { normalizeProfile, ProfileStore } from '../lib/profiles.js'
import { SshSessionManager } from '../lib/session-manager.js'
import { buildSshTools } from '../lib/index.js'
import { createSshServer } from './helpers.mjs'

function waitFor(predicate, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs
    const tick = () => {
      Promise.resolve().then(predicate).then((ok) => {
        if (ok) resolve(true)
        else if (Date.now() > deadline) reject(new Error('timeout'))
        else setTimeout(tick, 20)
      }, reject)
    }
    tick()
  })
}

function assertSchemaTypes(node, path = 'root') {
  if (!node || typeof node !== 'object') return
  if (node.properties || node.items || node.type) {
    assert.equal(typeof node.type, 'string', `schema node ${path} needs a type`)
  }
  if (node.properties) {
    for (const [key, value] of Object.entries(node.properties)) assertSchemaTypes(value, `${path}.${key}`)
  }
  if (node.items) assertSchemaTypes(node.items, `${path}[]`)
}

test('dsh-ssh agent tools list/read active right-panel sessions', async () => {
  const server = await createSshServer()
  const manager = new SshSessionManager({ logger: { warn() {} }, readyTimeoutMs: 3000 })
  try {
    const tools = buildSshTools(manager)
    assert.deepEqual(tools.map((tool) => tool.name), [
      'ssh_list_sessions', 'ssh_read_terminal', 'ssh_list_files',
      'ssh_exec', 'ssh_send_input', 'ssh_upload', 'ssh_download',
      'ssh_mkdir', 'ssh_rename_path', 'ssh_delete_path', 'ssh_disconnect',
    ])
    for (const tool of tools) assertSchemaTypes(tool.output.schema)

    const empty = await tools[0].execute({})
    assert.match(empty.summary, /没有活动|No active/)

    const profile = normalizeProfile({
      name: '工具测试', host: '127.0.0.1', port: server.port, username: 'tester', authMethod: 'password', password: 'secret',
    })
    const info = await manager.connect(profile, { cols: 90, rows: 25 })
    assert.equal(await waitFor(() => manager.readTerminal(info.id).text.includes('welcome-to-dsh-ssh')), true)
    manager.write(info.id, 'echo tool-check\n')
    assert.equal(await waitFor(() => manager.readTerminal(info.id).text.includes('[echo] echo tool-check')), true)

    const listed = await tools[0].execute({})
    assert.match(listed.summary, /工具测试/)
    assert.equal(listed.sessions.length, 1)
    assert.equal(listed.sessions[0].id, info.id)

    // 只有一个活动会话时可以省略 sessionId。
    const read = await tools[1].execute({ maxChars: 4000 })
    assert.equal(read.session.id, info.id)
    assert.match(read.text, /\[echo\] echo tool-check/)
    assert.equal(read.truncated, false)
    const limited = await tools[1].execute({ sessionId: info.id, maxChars: 20 })
    assert.equal(limited.truncated, true)
    assert.equal(limited.text.length, 20)

    const files = await tools[2].execute({ sessionId: info.id })
    assert.equal(files.path, '/home/tester')
    assert.ok(files.entries.some((entry) => entry.name === 'readme.txt'))
    assert.match(files.summary, /readme\.txt/)

    await assert.rejects(() => tools[1].execute({ sessionId: 'missing' }), /找不到 SSH 会话/)
  } finally {
    await manager.dispose()
    await server.close()
  }
})

test('dsh-ssh agent tools connect saved profiles and operate the remote host', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-ssh-tools-'))
  const server = await createSshServer()
  const manager = new SshSessionManager({ logger: { warn() {} }, readyTimeoutMs: 3000, keepaliveIntervalMs: 60_000 })
  try {
    const store = new ProfileStore({ file: path.join(dir, 'profiles.json') })
    await store.add({
      name: '恒瑞新增测试服务器',
      host: '127.0.0.1',
      port: server.port,
      username: 'tester',
      authMethod: 'password',
      password: 'secret',
    })
    const tools = buildSshTools(manager, { store })
    assert.deepEqual(tools.map((tool) => tool.name), [
      'ssh_list_sessions', 'ssh_read_terminal', 'ssh_list_files',
      'ssh_list_profiles', 'ssh_connect',
      'ssh_exec', 'ssh_send_input', 'ssh_upload', 'ssh_download',
      'ssh_mkdir', 'ssh_rename_path', 'ssh_delete_path', 'ssh_disconnect',
    ])
    for (const tool of tools) {
      assertSchemaTypes(tool.output.schema)
      assertSchemaTypes(tool.parameters, `${tool.name}.parameters`)
    }
    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]))

    const profiles = await byName.ssh_list_profiles.execute({})
    assert.equal(profiles.profiles.length, 1)
    assert.equal(profiles.profiles[0].name, '恒瑞新增测试服务器')
    assert.equal(profiles.profiles[0].activeSessionId, null)
    assert.match(profiles.summary, /恒瑞新增测试服务器/)
    assert.equal(JSON.stringify(profiles).includes('secret'), false)
    assert.equal('password' in profiles.profiles[0], false)
    assert.equal(profiles.profiles[0].hasPassword, true)

    const first = await byName.ssh_connect.execute({ profile: '恒瑞新增测试服务器' })
    assert.equal(first.reused, false)
    assert.equal(first.session.name, '恒瑞新增测试服务器')
    assert.equal(first.session.username, 'tester')
    assert.match(first.session.id, /^ssh-/)
    assert.equal(JSON.stringify(first).includes('secret'), false)
    const again = await byName.ssh_connect.execute({ profile: '恒瑞新增测试服务器' })
    assert.equal(again.reused, true)
    assert.equal(again.session.id, first.session.id)
    assert.equal(manager.listSessions().length, 1)

    const listed = await byName.ssh_list_profiles.execute({})
    assert.equal(listed.profiles[0].activeSessionId, first.session.id)
    const sessions = await byName.ssh_list_sessions.execute({})
    assert.equal(sessions.sessions.length, 1)
    assert.equal(sessions.sessions[0].id, first.session.id)

    const ok = await byName.ssh_exec.execute({ sessionId: first.session.id, command: 'echo-hello' })
    assert.equal(ok.exitCode, 0)
    assert.match(ok.stdout, /exec-ok: echo-hello/)
    assert.match(ok.summary, /退出码 0/)
    const failed = await byName.ssh_exec.execute({ profile: '恒瑞新增测试服务器', command: '__dsh_test_fail__' })
    assert.equal(failed.exitCode, 3)
    assert.match(failed.stderr, /boom-error/)
    assert.match(failed.summary, /退出码 3（失败）/)
    assert.equal(manager.listSessions().length, 1)
    const cwd = await byName.ssh_exec.execute({
      sessionId: first.session.id,
      command: '__dsh_test_cwd__',
      cwd: '/rk-app/panacea',
      maxChars: 300,
    })
    assert.equal(cwd.command, "cd -- '/rk-app/panacea' && __dsh_test_cwd__")
    assert.match(cwd.stdout, /cwd-command: cd -- '\/rk-app\/panacea'/)

    const input = await byName.ssh_send_input.execute({
      sessionId: first.session.id,
      input: 'echo tool-input',
      waitMs: 200,
    })
    assert.match(input.text, /\[echo\] echo tool-input/)
    assert.match(input.summary, /已向 SSH 会话/)

    const localFile = path.join(dir, 'deploy.txt')
    await writeFile(localFile, 'deploy-content')
    const uploaded = await byName.ssh_upload.execute({
      profile: '恒瑞新增测试服务器',
      localPath: localFile,
      remotePath: '/home/tester/tool-upload.txt',
    })
    assert.equal(uploaded.files, 1)
    assert.equal(uploaded.bytes, 'deploy-content'.length)
    assert.equal(uploaded.remotePath, '/home/tester/tool-upload.txt')
    const afterUpload = await byName.ssh_list_files.execute({ sessionId: first.session.id, path: '/home/tester' })
    assert.ok(afterUpload.entries.some((entry) => entry.name === 'tool-upload.txt'))

    const localDownload = path.join(dir, 'downloaded.txt')
    const downloaded = await byName.ssh_download.execute({
      sessionId: first.session.id,
      remotePath: '/home/tester/tool-upload.txt',
      localPath: localDownload,
    })
    assert.equal(downloaded.files, 1)
    assert.equal(await readFile(localDownload, 'utf8'), 'deploy-content')

    const made = await byName.ssh_mkdir.execute({ sessionId: first.session.id, path: '/home/tester/tool/nested' })
    assert.deepEqual(made.created, ['/home/tester/tool', '/home/tester/tool/nested'])
    const renamed = await byName.ssh_rename_path.execute({
      sessionId: first.session.id,
      from: '/home/tester/tool-upload.txt',
      to: '/home/tester/tool/moved.txt',
    })
    assert.equal(renamed.to, '/home/tester/tool/moved.txt')

    await assert.rejects(
      () => byName.ssh_delete_path.execute({ sessionId: first.session.id, path: '/home/tester/tool' }),
      /非空目录|non-empty/,
    )
    const removed = await byName.ssh_delete_path.execute({
      sessionId: first.session.id,
      path: '/home/tester/tool',
      recursive: true,
    })
    assert.equal(removed.removedFiles, 1)
    assert.equal(removed.removedDirectories, 2)
    const finalList = await byName.ssh_list_files.execute({ sessionId: first.session.id, path: '/home/tester' })
    assert.equal(finalList.entries.some((entry) => entry.name === 'tool'), false)

    const closed = await byName.ssh_disconnect.execute({ sessionId: first.session.id })
    assert.equal(closed.disconnected, 1)
    assert.equal(manager.listSessions().length, 0)

    const readOnlyTools = buildSshTools(manager, { store, autoConnect: false })
    assert.deepEqual(readOnlyTools.map((tool) => tool.name), [
      'ssh_list_sessions', 'ssh_read_terminal', 'ssh_list_files', 'ssh_list_profiles',
      'ssh_exec', 'ssh_send_input', 'ssh_upload', 'ssh_download',
      'ssh_mkdir', 'ssh_rename_path', 'ssh_delete_path', 'ssh_disconnect',
    ])
    const noAutoExec = readOnlyTools.find((tool) => tool.name === 'ssh_exec')
    await assert.rejects(
      () => noAutoExec.execute({ profile: '恒瑞新增测试服务器', command: 'echo-hello' }),
      /自动连接|auto-connect/,
    )

    const minimalTools = buildSshTools(manager, { store, exec: false, fileWrite: false, autoConnect: false })
    assert.deepEqual(minimalTools.map((tool) => tool.name), [
      'ssh_list_sessions', 'ssh_read_terminal', 'ssh_list_files', 'ssh_list_profiles', 'ssh_disconnect',
    ])
  } finally {
    await manager.dispose()
    await server.close()
    await rm(dir, { recursive: true, force: true })
  }
})
