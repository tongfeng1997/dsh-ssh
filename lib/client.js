/**
 * dsh-ssh — Client half.
 *
 * Registers a keyed right-sidebar tab (kind `ssh`) with:
 *   - saved host profiles (CRUD; secrets never echoed back)
 *   - interactive SSH terminal (xterm.js, vendored locally)
 *   - SFTP file browser with upload/download/mkdir/delete
 *
 * Communication goes through the host half under dsh-ssh/* (same origin,
 * carrier-aware WebSocket when available).
 */
window.__ModuleLoader__.load({
  id: 'dsh-ssh',
  factory: (require) => {
    'use strict'
    var module = { exports: {} }
    var exports = module.exports
    var React = require('react')
    var h = React.createElement
    var NS = 'dsh-ssh'
    var API = 'dsh-ssh/api'
    var VENDOR = 'dsh-ssh/vendor/'
    var APP_CTX = null
    var OPEN_SSH = null

    var css = [
      '.dshssh-panel{height:100%;min-height:0;display:flex;flex-direction:column;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-family:var(--dsw-font-family);font-size:12px;box-sizing:border-box}',
      '.dshssh-panel *{box-sizing:border-box}',
      '.dshssh-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;border-bottom:1px solid var(--dsw-alias-border-l2);flex:0 0 auto;min-width:0}',
      '.dshssh-title{font-size:13px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.dshssh-sessionmeta{display:block;font-size:10.5px;color:var(--dsw-alias-label-tertiary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-family:var(--dsw-font-family-mono,var(--dsw-font-family))}',
      '.dshssh-headactions{display:flex;align-items:center;gap:5px;flex:0 0 auto}',
      '.dshssh-btn{appearance:none;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:1;padding:6px 9px;border-radius:7px;cursor:pointer;display:inline-flex;align-items:center;gap:5px}',
      '.dshssh-btn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.dshssh-btn:disabled{opacity:.5;cursor:default}',
      '.dshssh-btn.primary{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-primary-foreground,#fff)}',
      '.dshssh-btn.small{font-size:11px;padding:4px 7px}',
      '.dshssh-btn.danger{color:var(--dsw-alias-state-error-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 35%,var(--dsw-alias-border-l2))}',
      '.dshssh-headerbtn{appearance:none;border:0;background:transparent;color:var(--dsw-alias-label-secondary);width:28px;height:28px;border-radius:var(--dsw-radius-sm,7px);display:inline-flex;align-items:center;justify-content:center;cursor:pointer;padding:0}',
      '.dshssh-headerbtn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.dshssh-error{margin:8px 10px 0;padding:8px 9px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary) 40%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,transparent);color:var(--dsw-alias-state-error-primary);border-radius:7px;font-size:11.5px;line-height:1.5;white-space:pre-wrap;flex:0 0 auto}',
      '.dshssh-hint{padding:10px;color:var(--dsw-alias-label-tertiary);font-size:11.5px;line-height:1.6}',
      '.dshssh-list{flex:1 1 auto;min-height:0;overflow:auto;padding:6px}',
      '.dshssh-row{display:flex;align-items:center;gap:8px;padding:8px 7px;border-radius:8px;cursor:pointer}',
      '.dshssh-row:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.dshssh-rowmain{min-width:0;flex:1 1 auto;display:flex;flex-direction:column;gap:2px}',
      '.dshssh-rowname{font-size:12.5px;font-weight:550;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.dshssh-rowdetail{font-size:10.5px;color:var(--dsw-alias-label-tertiary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-family:var(--dsw-font-family-mono,var(--dsw-font-family))}',
      '.dshssh-rowactions{display:flex;align-items:center;gap:3px;flex:0 0 auto}',
      '.dshssh-form{flex:1 1 auto;min-height:0;overflow:auto;padding:8px 10px 12px;display:flex;flex-direction:column;gap:9px}',
      '.dshssh-field{display:flex;flex-direction:column;gap:4px}',
      '.dshssh-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px}',
      '.dshssh-label{font-size:11px;font-weight:550;color:var(--dsw-alias-label-secondary)}',
      '.dshssh-input,.dshssh-textarea{appearance:none;width:100%;border:1px solid var(--dsw-alias-border-l2);border-radius:7px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;padding:7px 8px;outline:none}',
      '.dshssh-input:focus,.dshssh-textarea:focus{border-color:var(--dsw-alias-brand-primary);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-brand-primary) 15%,transparent)}',
      '.dshssh-textarea{min-height:74px;resize:vertical;font-family:var(--dsw-font-family-mono,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:11px;line-height:1.5}',
      '.dshssh-check{display:flex;align-items:center;gap:6px;font-size:11px;color:var(--dsw-alias-label-secondary);cursor:pointer}',
      '.dshssh-check input{width:13px;height:13px;accent-color:var(--dsw-alias-brand-primary)}',
      '.dshssh-linehint{font-size:10.5px;color:var(--dsw-alias-label-tertiary);line-height:1.5}',
      '.dshssh-formfoot{display:flex;justify-content:flex-end;gap:6px;margin-top:4px}',
      '.dshssh-tabs{display:flex;align-items:center;gap:2px;padding:4px 8px 0;border-bottom:1px solid var(--dsw-alias-border-l2);flex:0 0 auto}',
      '.dshssh-tab{appearance:none;border:0;background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:12px;padding:6px 9px 7px;border-bottom:2px solid transparent;cursor:pointer}',
      '.dshssh-tab:hover{color:var(--dsw-alias-label-primary)}',
      '.dshssh-tab.active{color:var(--dsw-alias-label-primary);border-bottom-color:var(--dsw-alias-brand-primary);font-weight:550}',
      '.dshssh-body{flex:1 1 auto;min-height:0;display:flex;flex-direction:column}',
      '.dshssh-termwrap{flex:1 1 auto;min-height:0;display:flex;flex-direction:column;position:relative;padding:4px 6px 8px;overflow:hidden}',
      '.dshssh-term{flex:1 1 auto;min-height:0;width:100%;height:100%}',
      '.dshssh-termstatus{position:absolute;right:10px;bottom:6px;font-size:10px;color:var(--dsw-alias-label-tertiary);pointer-events:none}',
      '.dshssh-files{flex:1 1 auto;min-height:0;display:flex;flex-direction:column}',
      '.dshssh-pathtoolbar{display:flex;align-items:center;gap:5px;padding:7px 8px;border-bottom:1px solid var(--dsw-alias-border-l2);flex-wrap:wrap}',
      '.dshssh-path{flex:1 1 160px;min-width:0;font-family:var(--dsw-font-family-mono,var(--dsw-font-family));font-size:10.5px;color:var(--dsw-alias-label-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.dshssh-filelist{flex:1 1 auto;min-height:0;overflow:auto;padding:4px 6px 10px}',
      '.dshssh-file{display:flex;align-items:center;gap:7px;padding:6px 6px;border-radius:7px;min-width:0}',
      '.dshssh-file:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.dshssh-filename{flex:1 1 auto;min-width:0;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer}',
      '.dshssh-filemeta{flex:0 0 auto;font-size:10.5px;color:var(--dsw-alias-label-tertiary);font-family:var(--dsw-font-family-mono,var(--dsw-font-family))}',
      '.dshssh-newfolder{display:flex;align-items:center;gap:5px;padding:6px 8px;border-bottom:1px solid var(--dsw-alias-border-l2);flex-wrap:wrap}',
      '.dshssh-vendorerr{padding:12px;color:var(--dsw-alias-state-error-primary);font-size:11.5px;line-height:1.6}',
    ].join('')
    var styleEl = null
    try {
      styleEl = document.createElement('style')
      styleEl.dataset.plugin = 'dsh-ssh'
      styleEl.textContent = css
      document.head.appendChild(styleEl)
    } catch { /* non-browser import */ }

    function base64Bytes(b64) {
      var bin = atob(String(b64 || ''))
      var out = new Uint8Array(bin.length)
      for (var i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i)
      return out
    }

    function apiGet() {
      return fetch(API, { cache: 'no-store' }).then(function (res) { return res.json() }).then(function (payload) {
        if (!payload || payload.ok !== true) throw new Error(payload && payload.error ? payload.error : 'request failed')
        return payload
      })
    }

    function apiPost(body) {
      return fetch(API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }).then(function (res) { return res.json() }).then(function (payload) {
        if (!payload || payload.ok !== true) throw new Error(payload && payload.error ? payload.error : 'request failed')
        return payload
      })
    }

    function uploadFile(sessionId, dir, file) {
      var qs = new URLSearchParams()
      qs.set('session', sessionId)
      qs.set('dir', dir || '')
      qs.set('name', file.name)
      return fetch('dsh-ssh/upload?' + qs.toString(), { method: 'POST', body: file }).then(function (res) { return res.json() }).then(function (payload) {
        if (!payload || payload.ok !== true) throw new Error(payload && payload.error ? payload.error : 'upload failed')
        return payload
      })
    }

    function downloadUrl(sessionId, remotePath) {
      var qs = new URLSearchParams()
      qs.set('session', sessionId)
      qs.set('path', remotePath)
      return 'dsh-ssh/download?' + qs.toString()
    }

    function formatSize(bytes) {
      var n = Number(bytes)
      if (!Number.isFinite(n) || n < 0) return ''
      if (n < 1024) return n + ' B'
      if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB'
      if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB'
      return (n / (1024 * 1024 * 1024)).toFixed(1) + ' GB'
    }

    function themeColors() {
      var probe = document.createElement('span')
      probe.style.display = 'none'
      document.body.appendChild(probe)
      var read = function (name, fallback) {
        try {
          probe.style.color = 'var(' + name + ')'
          var value = getComputedStyle(probe).color
          return typeof value === 'string' && value ? value : fallback
        } catch { return fallback }
      }
      var colors = {
        background: read('--dsw-alias-bg-base', '#111318'),
        foreground: read('--dsw-alias-label-primary', '#e5e7eb'),
        cursor: read('--dsw-alias-brand-primary', '#4f8cff'),
        selectionBackground: read('--dsw-alias-interactive-bg-active', '#334155'),
      }
      probe.remove()
      return colors
    }

    var vendorPromise = null
    function ensureVendor() {
      if (vendorPromise) return vendorPromise
      vendorPromise = new Promise(function (resolve, reject) {
        var left = 3
        var failed = false
        var finish = function () {
          left -= 1
          if (left > 0) return
          if (window.Terminal) window.__dshSshTerminal = window.Terminal
          if (window.FitAddon && window.FitAddon.FitAddon) window.__dshSshFitAddon = window.FitAddon.FitAddon
          if (!window.__dshSshTerminal || !window.__dshSshFitAddon) {
            reject(new Error('xterm vendor unavailable'))
            return
          }
          resolve()
        }
        var fail = function () {
          if (failed) return
          failed = true
          reject(new Error('xterm vendor load failed'))
        }
        try {
          var link = document.createElement('link')
          link.rel = 'stylesheet'
          link.href = VENDOR + 'xterm.css'
          link.onload = finish
          link.onerror = fail
          document.head.appendChild(link)
          var core = document.createElement('script')
          core.src = VENDOR + 'xterm.js'
          core.onload = finish
          core.onerror = fail
          document.head.appendChild(core)
          var fit = document.createElement('script')
          fit.src = VENDOR + 'addon-fit.js'
          fit.onload = finish
          fit.onerror = fail
          document.head.appendChild(fit)
          setTimeout(fail, 15000)
        } catch (error) { fail() }
      })
      return vendorPromise
    }

    var dict = {
      zh: {
        title: 'SSH',
        description: '保存 SSH 主机，右侧直接打开终端与 SFTP 文件管理',
        open: '打开 SSH 面板',
        newHost: '新建主机',
        refresh: '刷新',
        loading: '加载中…',
        noProfiles: '还没有保存的 SSH 主机。点击「新建主机」添加服务器。',
        edit: '编辑',
        delete: '删除',
        connect: '连接',
        connecting: '连接中…',
        save: '保存',
        saving: '保存中…',
        cancel: '取消',
        disconnect: '断开',
        terminal: '终端',
        files: '文件',
        sessionClosed: 'SSH 会话已断开',
        hostName: '主机名称',
        serverHost: '服务器地址',
        port: '端口',
        username: '用户名',
        authMethod: '认证方式',
        authPassword: '密码',
        authPrivateKey: '私钥',
        password: '密码',
        passwordKeep: '已保存，留空表示不修改',
        privateKeyPath: '私钥文件路径',
        privateKeyPathHint: '支持 ~ 开头；与粘贴内容同时填写时优先使用粘贴内容',
        privateKey: '私钥内容（PEM / OpenSSH）',
        privateKeyKeep: '私钥已保存，留空表示不修改',
        passphrase: '私钥口令（passphrase）',
        passphraseKeep: '已保存，留空表示不修改',
        clearPassword: '清除已保存的密码',
        clearPrivateKey: '清除已保存的私钥',
        clearPassphrase: '清除已保存的口令',
        hostFingerprint: '主机指纹（可选，SHA256）',
        hostFingerprintHint: '留空会先放行并记录告警日志',
        needName: '请填写主机名称',
        needHost: '请填写服务器地址',
        needUsername: '请填写用户名',
        needPort: '端口必须是 1-65535 的整数',
        needPassword: '请填写密码',
        needPrivateKey: '请填写私钥内容或私钥文件路径',
        path: '路径',
        up: '上级',
        newFolder: '新建文件夹',
        folderName: '文件夹名称',
        create: '创建',
        upload: '上传文件',
        uploading: '上传中…',
        download: '下载',
        refreshFiles: '刷新',
        emptyDir: '空目录',
        deleteConfirm: '确认删除？',
        deleteProfileConfirm: '确认删除该主机配置？',
        filesHint: '双击或点击文件夹进入；选择文件后可下载或删除。',
        uploadFailed: '上传失败',
        terminalConnecting: '连接终端中…',
        terminalReconnecting: '终端重连中…',
        terminalClosed: '终端已断开',
        deleteFileConfirm: '确认删除该文件/文件夹？',
      },
      en: {
        title: 'SSH',
        description: 'Save SSH hosts and open a terminal plus SFTP file manager in the right sidebar',
        open: 'Open SSH panel',
        newHost: 'New host',
        refresh: 'Refresh',
        loading: 'Loading…',
        noProfiles: 'No saved SSH hosts yet. Click "New host" to add a server.',
        edit: 'Edit',
        delete: 'Delete',
        connect: 'Connect',
        connecting: 'Connecting…',
        save: 'Save',
        saving: 'Saving…',
        cancel: 'Cancel',
        disconnect: 'Disconnect',
        terminal: 'Terminal',
        files: 'Files',
        sessionClosed: 'SSH session closed',
        hostName: 'Name',
        serverHost: 'Host',
        port: 'Port',
        username: 'Username',
        authMethod: 'Authentication',
        authPassword: 'Password',
        authPrivateKey: 'Private key',
        password: 'Password',
        passwordKeep: 'Saved — leave blank to keep',
        privateKeyPath: 'Private key file path',
        privateKeyPathHint: 'Supports ~; pasted key wins when both are set',
        privateKey: 'Private key content (PEM / OpenSSH)',
        privateKeyKeep: 'Private key saved — leave blank to keep',
        passphrase: 'Private key passphrase',
        passphraseKeep: 'Saved — leave blank to keep',
        clearPassword: 'Clear saved password',
        clearPrivateKey: 'Clear saved private key',
        clearPassphrase: 'Clear saved passphrase',
        hostFingerprint: 'Host fingerprint (optional, SHA256)',
        hostFingerprintHint: 'Blank accepts the host key with a warning in the host log',
        needName: 'Enter a host name',
        needHost: 'Enter a server host',
        needUsername: 'Enter a username',
        needPort: 'Port must be an integer between 1 and 65535',
        needPassword: 'Enter a password',
        needPrivateKey: 'Enter a private key or key file path',
        path: 'Path',
        up: 'Up',
        newFolder: 'New folder',
        folderName: 'Folder name',
        create: 'Create',
        upload: 'Upload files',
        uploading: 'Uploading…',
        download: 'Download',
        refreshFiles: 'Refresh',
        emptyDir: 'Empty directory',
        deleteConfirm: 'Delete this item?',
        deleteProfileConfirm: 'Delete this saved host?',
        filesHint: 'Click a folder to enter; select a file to download or delete.',
        uploadFailed: 'Upload failed',
        terminalConnecting: 'Connecting terminal…',
        terminalReconnecting: 'Reconnecting terminal…',
        terminalClosed: 'Terminal closed',
        deleteFileConfirm: 'Delete this file/folder?',
      },
    }
    var T = function (key) { return dict.zh[key] !== undefined ? dict.zh[key] : key }

    function Spinner() {
      return h('span', { className: 'dshssh-hint', style: { padding: 0 } }, '…')
    }

    function TerminalView(props) {
      var t = props.t || T
      var session = props.session
      var visible = props.visible
      var onClosed = props.onClosed
      var wrapRef = React.useRef(null)
      var termRef = React.useRef(null)
      var fitRef = React.useRef(null)
      var wsRef = React.useRef(null)
      var aliveRef = React.useRef(false)
      var [status, setStatus] = React.useState('connecting')

      React.useEffect(function () {
        aliveRef.current = true
        var alive = true
        var term = null
        var fit = null
        var ws = null
        var retryTimer = null
        var ended = false
        var ro = null
        var resizeHandler = null

        function closeSocket() {
          if (retryTimer) { clearTimeout(retryTimer); retryTimer = null }
          if (ws) {
            var old = ws
            ws = null
            try { old.close() } catch { /* gone */ }
          }
        }

        function openSocket() {
          if (!alive || ended) return
          var path = '/dsh-ssh/ws'
          var socket = null
          try {
            var conn = APP_CTX && APP_CTX.get ? APP_CTX.get('connection') : null
            if (conn && typeof conn.openWebSocket === 'function') socket = conn.openWebSocket(path)
          } catch { socket = null }
          if (!socket) {
            try {
              var u = new URL('dsh-ssh/ws', document.baseURI || location.href)
              u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:'
              socket = new WebSocket(u.href)
            } catch (error) {
              setStatus('error')
              return
            }
          }
          ws = socket
          wsRef.current = socket
          try { socket.binaryType = 'arraybuffer' } catch { /* optional */ }
          socket.addEventListener('open', function () {
            if (!alive) return
            try { socket.send(JSON.stringify({ t: 'attach', session: session.id })) } catch { /* gone */ }
          })
          socket.addEventListener('message', function (event) {
            if (!alive) return
            var frame
            try {
              var text = typeof event.data === 'string' ? event.data : new TextDecoder().decode(event.data)
              frame = JSON.parse(text)
            } catch { return }
            if (!frame || typeof frame !== 'object') return
            if (frame.t === 'hello') {
              if (frame.buffer && term) {
                try { term.reset(); term.write(base64Bytes(frame.buffer)) } catch { /* term gone */ }
              }
              setStatus('connected')
              if (resizeHandler) setTimeout(resizeHandler, 20)
            } else if (frame.t === 'out' && frame.chunk && term) {
              try { term.write(base64Bytes(frame.chunk)) } catch { /* term gone */ }
            } else if (frame.t === 'closed' || frame.t === 'error') {
              ended = true
              closeSocket()
              setStatus('closed')
              if (onClosed) onClosed(frame.error || '')
            }
          })
          socket.addEventListener('close', function () {
            if (wsRef.current === socket) wsRef.current = null
            if (!alive || ended || ws !== socket) return
            setStatus('reconnecting')
            retryTimer = setTimeout(function () {
              retryTimer = null
              openSocket()
            }, 1500)
          })
          socket.addEventListener('error', function () { try { socket.close() } catch { /* gone */ } })
          ws = socket
        }

        ensureVendor().then(function () {
          if (!alive || !wrapRef.current) return
          var TerminalClass = window.__dshSshTerminal || window.Terminal
          var FitClass = window.__dshSshFitAddon || (window.FitAddon && window.FitAddon.FitAddon)
          try {
            term = new TerminalClass({
              fontFamily: "'SF Mono', Menlo, Consolas, 'Liberation Mono', monospace",
              fontSize: 12,
              scrollback: 5000,
              cursorBlink: true,
              theme: themeColors(),
            })
            fit = new FitClass()
            term.loadAddon(fit)
            term.open(wrapRef.current)
            termRef.current = term
            fitRef.current = fit
            try { fit.fit() } catch { /* not measured yet */ }
            term.onData(function (data) {
              var s = wsRef.current
              if (!s || s.readyState !== 1) return
              try { s.send(JSON.stringify({ t: 'input', data: data })) } catch { /* gone */ }
            })
            resizeHandler = function () {
              try {
                if (fit && term) fit.fit()
                var s = wsRef.current
                if (s && s.readyState === 1 && term) {
                  s.send(JSON.stringify({ t: 'resize', cols: term.cols, rows: term.rows }))
                }
              } catch { /* gone */ }
            }
            window.addEventListener('resize', resizeHandler)
            try {
              ro = new ResizeObserver(resizeHandler)
              ro.observe(wrapRef.current)
            } catch { /* optional */ }
            setTimeout(resizeHandler, 60)
            openSocket()
          } catch (error) {
            setStatus('error')
            console.error('[dsh-ssh] terminal init failed', error)
          }
        }).catch(function (error) {
          setStatus('error')
          console.error('[dsh-ssh] vendor load failed', error)
        })

        return function () {
          alive = false
          aliveRef.current = false
          closeSocket()
          if (resizeHandler) window.removeEventListener('resize', resizeHandler)
          if (ro) { try { ro.disconnect() } catch { /* gone */ } }
          if (term) { try { term.dispose() } catch { /* gone */ } }
          termRef.current = null
          fitRef.current = null
          wsRef.current = null
        }
      }, [session.id])

      React.useEffect(function () {
        if (!visible) return
        var timer = setTimeout(function () {
          try {
            if (fitRef.current) fitRef.current.fit()
            var s = wsRef.current
            var term = termRef.current
            if (s && s.readyState === 1 && term) s.send(JSON.stringify({ t: 'resize', cols: term.cols, rows: term.rows }))
          } catch { /* gone */ }
        }, 120)
        return function () { clearTimeout(timer) }
      }, [visible])

      var label = status === 'connected' ? '' : (status === 'reconnecting' ? t('terminalReconnecting') : (status === 'closed' ? t('terminalClosed') : t('terminalConnecting')))
      return h('div', { className: 'dshssh-termwrap', style: { display: visible ? 'flex' : 'none' } },
        h('div', { className: 'dshssh-term', ref: wrapRef }),
        label ? h('span', { className: 'dshssh-termstatus' }, label) : null)
    }

    function FilesView(props) {
      var t = props.t || T
      var session = props.session
      var [path, setPath] = React.useState('')
      var [entries, setEntries] = React.useState([])
      var [loading, setLoading] = React.useState(true)
      var [error, setError] = React.useState(null)
      var [busy, setBusy] = React.useState(false)
      var [showNewFolder, setShowNewFolder] = React.useState(false)
      var [folderName, setFolderName] = React.useState('')
      var fileInputRef = React.useRef(null)

      function load(dir) {
        setLoading(true)
        setError(null)
        apiPost({ action: 'list-files', sessionId: session.id, path: dir || '' }).then(function (data) {
          setPath(data.path || '')
          setEntries(Array.isArray(data.entries) ? data.entries : [])
        }).catch(function (failure) {
          setError(failure.message)
        }).finally(function () { setLoading(false) })
      }

      React.useEffect(function () { load('') }, [session.id])

      function goUp() {
        var p = path.replace(/\/+$/, '')
        var at = p.lastIndexOf('/')
        load(at <= 0 ? '/' : p.slice(0, at))
      }

      function createFolder() {
        var name = folderName.trim()
        if (!name) return
        setBusy(true)
        setError(null)
        var target = (path.replace(/\/+$/, '') || '') + '/' + name
        apiPost({ action: 'mkdir', sessionId: session.id, path: target }).then(function () {
          setFolderName('')
          setShowNewFolder(false)
          return load(path)
        }).catch(function (failure) { setError(failure.message) }).finally(function () { setBusy(false) })
      }

      function removeEntry(entry) {
        if (!window.confirm(t('deleteFileConfirm'))) return
        setBusy(true)
        setError(null)
        apiPost({ action: 'delete', sessionId: session.id, path: entry.path, isDirectory: entry.isDirectory }).then(function () {
          return load(path)
        }).catch(function (failure) { setError(failure.message) }).finally(function () { setBusy(false) })
      }

      function uploadFiles(fileList) {
        var files = Array.prototype.slice.call(fileList || [])
        if (!files.length) return
        setBusy(true)
        setError(null)
        var chain = Promise.resolve()
        files.forEach(function (file) {
          chain = chain.then(function () { return uploadFile(session.id, path, file) })
        })
        chain.then(function () { return load(path) }).catch(function (failure) {
          setError(failure.message || t('uploadFailed'))
        }).finally(function () {
          setBusy(false)
          if (fileInputRef.current) fileInputRef.current.value = ''
        })
      }

      function download(entry) {
        try {
          var a = document.createElement('a')
          a.href = downloadUrl(session.id, entry.path)
          a.download = entry.name
          document.body.appendChild(a)
          a.click()
          a.remove()
        } catch (error) {
          setError(String(error && error.message || error))
        }
      }

      return h('div', { className: 'dshssh-files' },
        h('div', { className: 'dshssh-pathtoolbar' },
          h('button', { type: 'button', className: 'dshssh-btn small', onClick: goUp, disabled: busy }, t('up')),
          h('span', { className: 'dshssh-path', title: path }, path || '/'),
          h('button', { type: 'button', className: 'dshssh-btn small', onClick: function () { load(path) }, disabled: busy }, t('refreshFiles')),
          h('button', { type: 'button', className: 'dshssh-btn small', onClick: function () { setShowNewFolder(function (v) { return !v }) }, disabled: busy }, t('newFolder')),
          h('button', { type: 'button', className: 'dshssh-btn small primary', onClick: function () { if (fileInputRef.current) fileInputRef.current.click() }, disabled: busy }, busy ? t('uploading') : t('upload')),
          h('input', { ref: fileInputRef, type: 'file', multiple: true, style: { display: 'none' }, onChange: function (event) { uploadFiles(event.target.files) } })
        ),
        showNewFolder ? h('div', { className: 'dshssh-newfolder' },
          h('input', { className: 'dshssh-input', style: { flex: '1 1 130px', width: 'auto' }, value: folderName, placeholder: t('folderName'), onChange: function (event) { setFolderName(event.target.value) }, onKeyDown: function (event) { if (event.key === 'Enter') createFolder() } }),
          h('button', { type: 'button', className: 'dshssh-btn small primary', onClick: createFolder, disabled: busy }, t('create'))
        ) : null,
        error ? h('div', { className: 'dshssh-error' }, error) : null,
        h('div', { className: 'dshssh-filelist' },
          loading ? h('div', { className: 'dshssh-hint' }, t('loading')) : null,
          !loading && entries.length === 0 ? h('div', { className: 'dshssh-hint' }, t('emptyDir')) : null,
          entries.map(function (entry) {
            return h('div', { key: entry.path, className: 'dshssh-file' },
              h('span', { className: 'dshssh-filename', title: entry.path, onClick: function () { if (entry.isDirectory) load(entry.path); else download(entry) } }, (entry.isDirectory ? '📁 ' : '📄 ') + entry.name),
              h('span', { className: 'dshssh-filemeta' }, entry.isDirectory ? '' : formatSize(entry.size)),
              entry.isDirectory
                ? h('button', { type: 'button', className: 'dshssh-btn small', onClick: function () { load(entry.path) }, disabled: busy }, t('connect'))
                : h('button', { type: 'button', className: 'dshssh-btn small', onClick: function () { download(entry) }, disabled: busy }, t('download')),
              h('button', { type: 'button', className: 'dshssh-btn small danger', onClick: function () { removeEntry(entry) }, disabled: busy }, t('delete'))
            )
          })
        )
      )
    }

    function ProfileForm(props) {
      var t = props.t || T
      var profile = props.profile
      var [form, setForm] = React.useState(function () {
        return {
          name: profile?.name || '',
          host: profile?.host || '',
          port: profile?.port ? String(profile.port) : '22',
          username: profile?.username || '',
          authMethod: profile?.authMethod === 'privateKey' ? 'privateKey' : 'password',
          password: '',
          privateKeyPath: profile?.privateKeyPath || '',
          privateKey: '',
          passphrase: '',
          hostFingerprint: profile?.hostFingerprint || '',
          clearPassword: false,
          clearPrivateKey: false,
          clearPassphrase: false,
        }
      })
      var [saving, setSaving] = React.useState(false)
      var [error, setError] = React.useState(null)

      function update(key, value) {
        setForm(function (previous) {
          var next = Object.assign({}, previous)
          next[key] = value
          return next
        })
        setError(null)
      }

      function validate() {
        if (!form.name.trim()) return t('needName')
        if (!form.host.trim()) return t('needHost')
        if (!form.username.trim()) return t('needUsername')
        var portText = String(form.port || '').trim()
        var port = Number(portText)
        if (!Number.isInteger(port) || port < 1 || port > 65535) return t('needPort')
        if (form.authMethod === 'password') {
          var hasSaved = Boolean(profile && profile.hasPassword && !form.clearPassword)
          if (!form.password && !hasSaved) return t('needPassword')
        } else {
          var hasSavedKey = Boolean(profile && profile.hasPrivateKey && !form.clearPrivateKey)
          if (!form.privateKey.trim() && !form.privateKeyPath.trim() && !hasSavedKey) return t('needPrivateKey')
        }
        return null
      }

      function save() {
        var problem = validate()
        if (problem) { setError(problem); return }
        var payload = {
          name: form.name.trim(),
          host: form.host.trim(),
          port: Number(form.port),
          username: form.username.trim(),
          authMethod: form.authMethod,
          privateKeyPath: form.privateKeyPath.trim(),
          hostFingerprint: form.hostFingerprint.trim(),
        }
        if (profile && profile.id) payload.id = profile.id
        if (form.password) payload.password = form.password
        if (form.privateKey.trim()) payload.privateKey = form.privateKey
        if (form.passphrase) payload.passphrase = form.passphrase
        if (form.clearPassword) payload.clearPassword = true
        if (form.clearPrivateKey) payload.clearPrivateKey = true
        if (form.clearPassphrase) payload.clearPassphrase = true
        setSaving(true)
        setError(null)
        Promise.resolve(props.onSave(payload)).catch(function (failure) {
          setError(String(failure && failure.message || failure))
        }).finally(function () { setSaving(false) })
      }

      function input(key, label, extra) {
        return h('label', { className: 'dshssh-field' },
          h('span', { className: 'dshssh-label' }, label),
          h('input', Object.assign({ className: 'dshssh-input', value: form[key], onChange: function (event) { update(key, event.target.value) } }, extra || {})))
      }

      return h('div', { className: 'dshssh-form' },
        h('div', { className: 'dshssh-grid' },
          input('name', t('hostName'), { placeholder: '我的服务器' }),
          input('host', t('serverHost'), { placeholder: '192.168.1.10' }),
          input('port', t('port'), { inputMode: 'numeric', placeholder: '22' }),
          input('username', t('username'), { placeholder: 'root' })
        ),
        h('label', { className: 'dshssh-field' },
          h('span', { className: 'dshssh-label' }, t('authMethod')),
          h('select', { className: 'dshssh-input', value: form.authMethod, onChange: function (event) { update('authMethod', event.target.value) } },
            h('option', { value: 'password' }, t('authPassword')),
            h('option', { value: 'privateKey' }, t('authPrivateKey'))
          )
        ),
        form.authMethod === 'password'
          ? h('div', { className: 'dshssh-field' },
              h('span', { className: 'dshssh-label' }, t('password')),
              h('input', { className: 'dshssh-input', type: 'password', value: form.password, placeholder: profile && profile.hasPassword ? t('passwordKeep') : '', onChange: function (event) { update('password', event.target.value) } }),
              profile && profile.hasPassword ? h('label', { className: 'dshssh-check' },
                h('input', { type: 'checkbox', checked: form.clearPassword, onChange: function (event) { update('clearPassword', event.target.checked) } }),
                t('clearPassword')) : null
            )
          : h('div', { className: 'dshssh-field' },
              h('span', { className: 'dshssh-label' }, t('privateKeyPath')),
              h('input', { className: 'dshssh-input', value: form.privateKeyPath, placeholder: '~/.ssh/id_ed25519', onChange: function (event) { update('privateKeyPath', event.target.value) } }),
              h('span', { className: 'dshssh-linehint' }, t('privateKeyPathHint')),
              h('span', { className: 'dshssh-label' }, t('privateKey')),
              h('textarea', { className: 'dshssh-textarea', value: form.privateKey, spellCheck: false, placeholder: profile && profile.hasPrivateKey ? t('privateKeyKeep') : '-----BEGIN OPENSSH PRIVATE KEY-----', onChange: function (event) { update('privateKey', event.target.value) } }),
              profile && profile.hasPrivateKey ? h('label', { className: 'dshssh-check' },
                h('input', { type: 'checkbox', checked: form.clearPrivateKey, onChange: function (event) { update('clearPrivateKey', event.target.checked) } }),
                t('clearPrivateKey')) : null,
              h('span', { className: 'dshssh-label' }, t('passphrase')),
              h('input', { className: 'dshssh-input', type: 'password', value: form.passphrase, placeholder: profile && profile.hasPassphrase ? t('passphraseKeep') : '', onChange: function (event) { update('passphrase', event.target.value) } }),
              profile && profile.hasPassphrase ? h('label', { className: 'dshssh-check' },
                h('input', { type: 'checkbox', checked: form.clearPassphrase, onChange: function (event) { update('clearPassphrase', event.target.checked) } }),
                t('clearPassphrase')) : null
            ),
        h('div', { className: 'dshssh-field' },
          h('span', { className: 'dshssh-label' }, t('hostFingerprint')),
          h('input', { className: 'dshssh-input', value: form.hostFingerprint, placeholder: 'SHA256:...', onChange: function (event) { update('hostFingerprint', event.target.value) } }),
          h('span', { className: 'dshssh-linehint' }, t('hostFingerprintHint'))
        ),
        error ? h('div', { className: 'dshssh-error', style: { margin: 0 } }, error) : null,
        h('div', { className: 'dshssh-formfoot' },
          h('button', { type: 'button', className: 'dshssh-btn', onClick: props.onCancel, disabled: saving }, t('cancel')),
          h('button', { type: 'button', className: 'dshssh-btn primary', onClick: save, disabled: saving }, saving ? t('saving') : t('save'))
        )
      )
    }

    function SshPanel(props) {
      var t = props.t || T
      var [profiles, setProfiles] = React.useState([])
      var [loading, setLoading] = React.useState(true)
      var [error, setError] = React.useState(null)
      var [form, setForm] = React.useState(null)
      var [session, setSession] = React.useState(null)
      var [tab, setTab] = React.useState('terminal')
      var [connectingId, setConnectingId] = React.useState(null)

      function loadProfiles() {
        setLoading(true)
        apiGet().then(function (data) {
          setProfiles(Array.isArray(data.profiles) ? data.profiles : [])
          setError(null)
        }).catch(function (failure) {
          setError(failure.message)
        }).finally(function () { setLoading(false) })
      }

      React.useEffect(function () { loadProfiles() }, [])

      function saveProfile(payload) {
        return apiPost({ action: 'save-profile', profile: payload }).then(function () {
          setForm(null)
          return loadProfiles()
        })
      }

      function removeProfile(profile) {
        if (!window.confirm(t('deleteProfileConfirm'))) return
        apiPost({ action: 'delete-profile', id: profile.id }).then(function () {
          return loadProfiles()
        }).catch(function (failure) { setError(failure.message) })
      }

      function connect(profile) {
        setConnectingId(profile.id)
        setError(null)
        apiPost({ action: 'connect', id: profile.id, cols: 100, rows: 30 }).then(function (data) {
          setSession(data.session)
          setTab('terminal')
        }).catch(function (failure) {
          setError(failure.message)
        }).finally(function () { setConnectingId(null) })
      }

      function disconnect() {
        if (!session) return
        var id = session.id
        setSession(null)
        setTab('terminal')
        apiPost({ action: 'disconnect', sessionId: id }).catch(function () { /* already gone */ })
      }

      if (form !== null) {
        return h('div', { className: 'dshssh-panel' },
          h('div', { className: 'dshssh-head' },
            h('div', { className: 'dshssh-title' }, form.profile ? t('edit') : t('newHost')),
            h('div', { className: 'dshssh-headactions' },
              h('button', { type: 'button', className: 'dshssh-btn small', onClick: function () { setForm(null) } }, t('cancel')))
          ),
          h(ProfileForm, { t: t, profile: form.profile, onSave: saveProfile, onCancel: function () { setForm(null) } })
        )
      }

      if (session) {
        return h('div', { className: 'dshssh-panel' },
          h('div', { className: 'dshssh-head' },
            h('div', { style: { minWidth: 0 } },
              h('div', { className: 'dshssh-title' }, session.name),
              h('span', { className: 'dshssh-sessionmeta' }, session.username + '@' + session.host + ':' + session.port)
            ),
            h('div', { className: 'dshssh-headactions' },
              h('button', { type: 'button', className: 'dshssh-btn small', onClick: disconnect }, t('disconnect')))
          ),
          h('div', { className: 'dshssh-tabs' },
            h('button', { type: 'button', className: 'dshssh-tab' + (tab === 'terminal' ? ' active' : ''), onClick: function () { setTab('terminal') } }, t('terminal')),
            h('button', { type: 'button', className: 'dshssh-tab' + (tab === 'files' ? ' active' : ''), onClick: function () { setTab('files') } }, t('files'))
          ),
          error ? h('div', { className: 'dshssh-error' }, error) : null,
          h('div', { className: 'dshssh-body' },
            h(TerminalView, { t: t, session: session, visible: tab === 'terminal', onClosed: function (message) {
              setSession(null)
              setTab('terminal')
              setError(message || t('sessionClosed'))
            } }),
            tab === 'files' ? h(FilesView, { t: t, session: session }) : null
          )
        )
      }

      return h('div', { className: 'dshssh-panel' },
        h('div', { className: 'dshssh-head' },
          h('div', { className: 'dshssh-title' }, t('title')),
          h('div', { className: 'dshssh-headactions' },
            h('button', { type: 'button', className: 'dshssh-btn small', onClick: loadProfiles, disabled: loading }, t('refresh')),
            h('button', { type: 'button', className: 'dshssh-btn small primary', onClick: function () { setForm({ profile: null }) } }, t('newHost'))
          )
        ),
        error ? h('div', { className: 'dshssh-error' }, error) : null,
        loading
          ? h('div', { className: 'dshssh-hint' }, t('loading'))
          : (profiles.length === 0
              ? h('div', { className: 'dshssh-hint' }, t('noProfiles'))
              : h('div', { className: 'dshssh-list' }, profiles.map(function (profile) {
                  return h('div', { key: profile.id, className: 'dshssh-row', onClick: function () { if (!connectingId) connect(profile) } },
                    h('div', { className: 'dshssh-rowmain' },
                      h('span', { className: 'dshssh-rowname' }, profile.name),
                      h('span', { className: 'dshssh-rowdetail' }, profile.username + '@' + profile.host + ':' + profile.port)
                    ),
                    h('div', { className: 'dshssh-rowactions' },
                      connectingId === profile.id ? h(Spinner) : null,
                      h('button', { type: 'button', className: 'dshssh-btn small primary', onClick: function (event) { event.stopPropagation(); if (!connectingId) connect(profile) }, disabled: Boolean(connectingId) }, connectingId === profile.id ? t('connecting') : t('connect')),
                      h('button', { type: 'button', className: 'dshssh-btn small', onClick: function (event) { event.stopPropagation(); setForm({ profile: profile }) } }, t('edit')),
                      h('button', { type: 'button', className: 'dshssh-btn small danger', onClick: function (event) { event.stopPropagation(); removeProfile(profile) } }, t('delete'))
                    )
                  )
                })))
      )
    }

    var ICON = h('svg', { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
      h('rect', { x: 2, y: 2.5, width: 12, height: 4, rx: 1.2, stroke: 'currentColor', strokeWidth: 1.2 }),
      h('rect', { x: 2, y: 9.5, width: 12, height: 4, rx: 1.2, stroke: 'currentColor', strokeWidth: 1.2 }),
      h('circle', { cx: 4.3, cy: 4.5, r: 0.65, fill: 'currentColor' }),
      h('circle', { cx: 4.3, cy: 11.5, r: 0.65, fill: 'currentColor' }))

    function HeaderButton() {
      return h('button', {
        type: 'button',
        className: 'dshssh-headerbtn',
        title: T('open'),
        'aria-label': T('open'),
        onClick: function () { if (typeof OPEN_SSH === 'function') OPEN_SSH() },
      }, ICON)
    }

    exports.name = 'dsh-ssh'
    exports.inject = ['slots', 'locale', 'sidebarRight', 'sidebarRightTabs']
    exports.apply = function (ctx) {
      APP_CTX = ctx
      T = ctx.locale.bind(NS)
      try {
        OPEN_SSH = function () {
          var sr = ctx.get ? ctx.get('sidebarRight') : null
          if (!sr) sr = ctx.sidebarRight
          if (sr && typeof sr.openTab === 'function') sr.openTab('ssh')
        }
      } catch { OPEN_SSH = null }
      ctx.effect(function () { return ctx.locale.register(NS, dict) }, 'dsh-ssh: dictionaries')
      ctx.effect(function () {
        return ctx.sidebarRightTabs.register({
          id: 'dsh-ssh',
          kind: 'ssh',
          priority: 'extension',
          title: function () { return T('title') },
          guide: [{
            id: 'new',
            order: 30,
            title: function () { return T('title') },
            description: function () { return T('description') },
          }],
        })
      }, 'dsh-ssh: tab type')
      ctx.effect(function () {
        return ctx.slots.inject('sidebar.right.pane.tab', function () {
          return ctx.slots.register({
            name: 'sidebar.right.pane.tab',
            key: 'dsh-ssh',
            locale: NS,
          }, SshPanel)
        })
      }, 'dsh-ssh: right panel')
      ctx.effect(function () {
        return ctx.slots.inject('conversation.session.header.utilities', function () {
          return ctx.slots.register({
            name: 'conversation.session.header.utilities',
            id: 'dsh-ssh-toggle',
            order: 998,
            label: dict.zh.open,
          }, HeaderButton)
        })
      }, 'dsh-ssh: header button')
      ctx.effect(function () {
        return function () {
          try { if (styleEl && styleEl.parentNode) styleEl.parentNode.removeChild(styleEl) } catch { /* gone */ }
          OPEN_SSH = null
          APP_CTX = null
        }
      }, 'dsh-ssh: client teardown')
    }

    return module.exports
  },
})
