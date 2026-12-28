# Changelog

## v0.2.0 — 2026-12-28

- Add right-sidebar SSH client tab with saved host profiles (password / private key / passphrase, redacted from the browser)
- Interactive xterm.js SSH terminal over WebSocket + carrier-aware attach protocol
- SFTP file browser: list, upload, download, mkdir, delete
- Add model-facing read-only tools `ssh_list_sessions`, `ssh_read_terminal`, `ssh_list_files`

## v0.1.0 — 2026-12-28

- Initial dsh-ssh plugin: host profile store, SSH shell session manager, SFTP endpoints, right-sidebar UI and header opener
