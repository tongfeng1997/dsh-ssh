# Changelog

## v0.3.0 — 2026-12-28

- Add operational agent tools for saved and active SSH sessions:
  - `ssh_list_profiles`, `ssh_connect`, `ssh_disconnect` (auto-connect/reuse saved hosts)
  - `ssh_exec` (non-interactive commands with exit code, stdout/stderr, cwd, timeout and output limits)
  - `ssh_send_input` (write to the interactive shell and read the resulting terminal tail)
  - `ssh_upload` / `ssh_download` (single file or recursive directory over SFTP)
  - `ssh_mkdir`, `ssh_rename_path`, `ssh_delete_path` (recursive delete requires explicit flag)
- Add capability switches: `agentExec`, `agentFileWrite`, `agentAutoConnect`, and optional `agentRequireApproval` approval gate
- Keep read-only tools `ssh_list_sessions`, `ssh_read_terminal`, `ssh_list_files`
- Update package metadata and README for the new capabilities and security notes

## v0.2.0 — 2026-12-28

- Add right-sidebar SSH client tab with saved host profiles (password / private key / passphrase, redacted from the browser)
- Interactive xterm.js SSH terminal over WebSocket + carrier-aware attach protocol
- SFTP file browser: list, upload, download, mkdir, delete
- Add model-facing read-only tools `ssh_list_sessions`, `ssh_read_terminal`, `ssh_list_files`

## v0.1.0 — 2026-12-28

- Initial dsh-ssh plugin: host profile store, SSH shell session manager, SFTP endpoints, right-sidebar UI and header opener
