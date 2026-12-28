import assert from 'node:assert/strict'
import { test } from 'node:test'
import { normalizeProfile } from '../lib/profiles.js'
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
    assert.deepEqual(tools.map((tool) => tool.name), ['ssh_list_sessions', 'ssh_read_terminal', 'ssh_list_files'])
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
