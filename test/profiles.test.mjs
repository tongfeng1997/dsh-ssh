import assert from 'node:assert/strict'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { normalizeProfile, parseHostFingerprint, ProfileStore, publicProfile } from '../lib/profiles.js'

const BASE = {
  name: '测试服务器',
  host: '146.56.225.124',
  port: 22,
  username: 'root',
  authMethod: 'password',
  password: 'ssh-secret',
}
const FP = 'SHA256:' + Buffer.alloc(32, 1).toString('base64')

test('normalizeProfile validates and publicProfile redacts secrets', () => {
  const saved = normalizeProfile({ ...BASE, hostFingerprint: ` ${FP} ` })
  assert.equal(saved.port, 22)
  assert.equal(saved.authMethod, 'password')
  assert.equal(saved.hostFingerprint, FP)
  const shown = publicProfile(saved)
  assert.equal(shown.password, undefined)
  assert.equal(shown.privateKey, undefined)
  assert.equal(shown.passphrase, undefined)
  assert.equal(shown.hasPassword, true)
  assert.equal(shown.hasPrivateKey, false)
  assert.equal(shown.hasPassphrase, false)
  assert.equal(JSON.stringify(shown).includes('ssh-secret'), false)

  assert.throws(() => normalizeProfile({ ...BASE, port: 0 }), /SSH 端口|SSH port/)
  assert.throws(() => normalizeProfile({ ...BASE, port: 70000 }), /SSH 端口|SSH port/)
  assert.throws(() => normalizeProfile({ ...BASE, host: '  ' }), /服务器地址|SSH host/)
  assert.throws(() => normalizeProfile({ ...BASE, username: '' }), /用户名|SSH username/)
  assert.throws(() => normalizeProfile({ ...BASE, authMethod: 'agent' }), /authMethod/)
  assert.throws(() => normalizeProfile({ ...BASE, password: '' }), /密码|password/)
  assert.throws(() => normalizeProfile({ ...BASE, authMethod: 'privateKey' }), /私钥|private key/)
  assert.throws(() => normalizeProfile({ ...BASE, authMethod: 'privateKey', privateKey: 'bad' }), /私钥格式|private key format/)
  assert.throws(() => normalizeProfile({ ...BASE, hostFingerprint: 'MD5:aa' }), /指纹|fingerprint/)
  assert.equal(parseHostFingerprint(FP).length, 64)
  assert.equal(parseHostFingerprint(FP.toUpperCase().replace('SHA256:', 'sha256:')).length, 64)
})

test('normalizeProfile keeps blanks, supports clear flags and private keys', () => {
  const saved = normalizeProfile({ ...BASE, hostFingerprint: FP })
  const kept = normalizeProfile({ host: '10.0.0.2', password: '' }, saved)
  assert.equal(kept.host, '10.0.0.2')
  assert.equal(kept.password, 'ssh-secret')
  assert.equal(kept.hostFingerprint, FP)

  const cleared = normalizeProfile({ password: '', clearPassword: true, authMethod: 'privateKey', privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----', passphrase: 'pp' }, saved)
  assert.equal(cleared.password, undefined)
  assert.equal(cleared.hasPassword, undefined)
  assert.equal(cleared.privateKey.includes('OPENSSH'), true)
  assert.equal(cleared.passphrase, 'pp')
  const keptKey = normalizeProfile({ privateKey: '', passphrase: '' }, cleared)
  assert.equal(keptKey.privateKey, cleared.privateKey)
  assert.equal(keptKey.passphrase, 'pp')
  const clearedKey = normalizeProfile({ authMethod: 'password', password: 'new-pass', privateKey: '', clearPrivateKey: true, clearPassphrase: true }, cleared)
  assert.equal(clearedKey.privateKey, undefined)
  assert.equal(clearedKey.passphrase, undefined)
  assert.equal(clearedKey.password, 'new-pass')
})

test('ProfileStore persists profiles, keeps secrets on update and strips them from list()', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-ssh-profiles-'))
  const store = new ProfileStore({ file: path.join(dir, 'profiles.json') })
  try {
    await store.load()
    const added = await store.add({ ...BASE, hostFingerprint: FP })
    assert.equal(added.hasPassword, true)
    assert.equal(store.list()[0].password, undefined)
    const raw = JSON.parse(await import('node:fs/promises').then((fs) => fs.readFile(store.file, 'utf8')))
    assert.equal(raw.profiles[0].password, 'ssh-secret')

    await store.update(added.id, { host: '10.0.0.3', password: '' })
    assert.equal(store.get(added.id).password, 'ssh-secret')
    assert.equal(store.list()[0].host, '10.0.0.3')
    assert.equal(store.list()[0].hasPassword, true)

    await store.update(added.id, { clearPassword: true, authMethod: 'privateKey', privateKeyPath: '~/.ssh/id_ed25519' })
    assert.equal(store.get(added.id).password, undefined)
    assert.equal(store.list()[0].hasPassword, false)
    assert.equal(store.list()[0].privateKeyPath, '~/.ssh/id_ed25519')

    if (process.platform !== 'win32') {
      const info = await stat(store.file)
      assert.equal(info.mode & 0o777, 0o600)
    }
    await store.remove(added.id)
    assert.equal(store.list().length, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
