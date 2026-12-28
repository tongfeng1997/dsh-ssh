import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { WebSocket } from 'ws'
import plugin from '../lib/index.js'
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

test('dsh-ssh API: profile CRUD, WebSocket shell and SFTP upload/download', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-ssh-api-'))
  const sshServer = await createSshServer()
  const routes = new Map()
  const upgrades = new Map()
  const teardowns = []
  const webServer = {
    register({ kind, path: routePath, handler }) {
      const key = `${kind}:${routePath}`
      if (routes.has(key)) throw new Error('duplicate route ' + key)
      routes.set(key, handler)
      return () => routes.delete(key)
    },
    registerUpgrade({ path: routePath, handler }) {
      upgrades.set(routePath, handler)
      return () => upgrades.delete(routePath)
    },
  }
  const ctx = {
    effect(factory) {
      const dispose = factory()
      if (typeof dispose === 'function') teardowns.push(dispose)
    },
    inject(_deps, callback) {
      callback({
        get(name) {
          if (name === 'webServer') return webServer
          throw new Error('unexpected service ' + name)
        },
        effect(factory) {
          const dispose = factory()
          if (typeof dispose === 'function') teardowns.push(dispose)
        },
      })
    },
  }
  const httpServer = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname
    const exact = routes.get(`exact:${pathname}`)
    if (exact) return exact(req, res)
    for (const [key, handler] of routes) {
      if (!key.startsWith('prefix:')) continue
      const prefix = key.slice('prefix:'.length)
      if (pathname === prefix || pathname.startsWith(prefix + '/') || pathname.startsWith(prefix + '?')) return handler(req, res)
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' })
    res.end('no route')
  })
  httpServer.on('upgrade', (req, socket, head) => {
    const pathname = new URL(req.url, 'http://localhost').pathname
    const handler = upgrades.get(pathname)
    if (handler) handler(req, socket, head)
    else socket.destroy()
  })
  const baseUrl = await new Promise((resolve) => {
    httpServer.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${httpServer.address().port}`))
  })
  const api = async (action, body) => {
    const res = await fetch(`${baseUrl}/dsh-ssh/api`, {
      method: action === 'profiles' ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: action === 'profiles' ? undefined : JSON.stringify({ action, ...body }),
    })
    return { status: res.status, json: await res.json() }
  }

  try {
    plugin.apply(ctx, { profilesFile: path.join(dir, 'profiles.json'), agentTools: false })
    const saved = await api('save-profile', {
      profile: {
        name: '本地测试', host: '127.0.0.1', port: sshServer.port, username: 'tester', authMethod: 'password', password: 'secret',
      },
    })
    assert.equal(saved.json.ok, true)
    assert.equal(saved.json.profile.hasPassword, true)
    assert.equal('password' in saved.json.profile, false)
    const profileId = saved.json.profile.id
    const profiles = await api('profiles')
    assert.equal(profiles.json.profiles.length, 1)
    assert.equal('password' in profiles.json.profiles[0], false)

    const connected = await api('connect', { id: profileId, cols: 100, rows: 30 })
    assert.equal(connected.json.ok, true)
    const sessionId = connected.json.session.id

    const ws = new WebSocket(`${baseUrl.replace(/^http/, 'ws')}/dsh-ssh/ws`)
    const messages = []
    ws.on('message', (data) => {
      try { messages.push(JSON.parse(Buffer.from(data).toString('utf8'))) } catch { /* ignore */ }
    })
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
    ws.send(JSON.stringify({ t: 'attach', session: sessionId }))
    assert.equal(await waitFor(() => messages.some((frame) => frame.t === 'hello')), true)
    ws.send(JSON.stringify({ t: 'input', data: 'echo ws\n' }))
    assert.equal(await waitFor(() => messages.some((frame) => frame.t === 'out' && Buffer.from(frame.chunk, 'base64').toString('utf8').includes('[echo] echo ws'))), true)
    ws.close()

    const uploadBody = Buffer.from('http-upload-content')
    const uploadRes = await fetch(`${baseUrl}/dsh-ssh/upload?session=${encodeURIComponent(sessionId)}&dir=/home/tester&name=http.txt`, { method: 'POST', body: uploadBody })
    const uploadJson = await uploadRes.json()
    assert.equal(uploadJson.ok, true)
    assert.equal(uploadJson.path, '/home/tester/http.txt')

    const listing = await api('list-files', { sessionId, path: '/home/tester' })
    assert.equal(listing.json.ok, true)
    assert.ok(listing.json.entries.some((entry) => entry.name === 'http.txt'))

    const downloadRes = await fetch(`${baseUrl}/dsh-ssh/download?session=${encodeURIComponent(sessionId)}&path=${encodeURIComponent('/home/tester/http.txt')}`)
    assert.equal(downloadRes.status, 200)
    assert.equal(await downloadRes.text(), 'http-upload-content')

    const mkdir = await api('mkdir', { sessionId, path: '/home/tester/api-dir' })
    assert.equal(mkdir.json.ok, true)
    const remove = await api('delete', { sessionId, path: '/home/tester/api-dir', isDirectory: true })
    assert.equal(remove.json.ok, true)

    const disconnected = await api('disconnect', { sessionId })
    assert.equal(disconnected.json.ok, true)
    const removed = await api('delete-profile', { id: profileId })
    assert.equal(removed.json.ok, true)
    assert.equal((await api('profiles')).json.profiles.length, 0)
  } finally {
    for (const dispose of teardowns.splice(0)) {
      try { await dispose() } catch { /* ignore */ }
    }
    await new Promise((resolve) => httpServer.close(() => resolve()))
    await sshServer.close()
    await rm(dir, { recursive: true, force: true })
  }
})
