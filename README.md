# dsh-ssh

在 DeepSeek Harness（DSH）右侧栏使用的 SSH 客户端：保存主机和密码，点一下即可打开交互式 SSH 会话，内置 SFTP 文件管理；同时让 DSH 助手直接连接已保存主机，执行远程命令、上传下载项目文件并完成部署类操作。

## 功能

- **保存 SSH 主机**：名称、地址、端口、用户名、认证方式（密码 / 私钥）
- **保存密码 / 私钥口令**：密码、私钥内容、passphrase 保存在本机 `~/.dsh/dsh-ssh/profiles.json`（目录 0700、文件 0600），不会回显到浏览器或工具输出
- **右侧独立面板**：不依赖 `dsh-termbar`，通过 DSH 右侧栏 tab 使用；也出现在右侧栏引导页和会话头部按钮
- **交互式终端**：xterm.js 本地静态资源 + WebSocket I/O，多窗口/切 tab 保持会话
- **SFTP 文件管理**：列目录、进入子目录、上传多个文件、下载、新建文件夹、删除
- **主机指纹可选钉住**：填写 `SHA256:...` 或 64 位十六进制会校验服务器主机密钥；留空时放行并在宿主日志记录告警
- 断线后前端自动重连 WebSocket（宿主 SSH 会话仍存在时）；SSH 会话断开后自动返回主机列表
- **助手只读查看右侧会话**：`ssh_list_sessions`、`ssh_read_terminal`、`ssh_list_files`
- **助手操作 SSH / 部署**（v0.3.0 新增）：连接已保存主机、执行命令、发送交互输入、SFTP 递归上传下载、建目录、重命名、删除

## 安装

从 GitHub 安装：

```bash
dsh plugin --profile desktop add github:tongfeng1997/dsh-ssh
```

需要固定到某个提交时：

```bash
dsh plugin --profile desktop add github:tongfeng1997/dsh-ssh#<commit-sha>
```

> 注意：npm 上的 `dsh-ssh` 是另一位作者的另一个插件，**不是本仓库**。不要用 `dsh plugin add dsh-ssh` 安装 npm 同名包。

从本地源码安装（先安装依赖）：

```bash
cd dsh-ssh
npm install
dsh plugin --profile desktop add <dsh-ssh 的绝对路径>
```

安装后重启 DSH Desktop / 刷新页面。

## 使用

1. 打开任意会话，点击会话头部的 SSH 图标（或在右侧栏引导页/加号中选择「SSH」）
2. 点击「新建主机」，填写服务器地址、端口、用户名和认证信息，保存
3. 在主机列表中点击该主机即可连接，默认进入终端页；切换「文件」页可管理远端文件
4. 需要时点击「断开」关闭当前 SSH 会话

密码 / 私钥 / passphrase 留空表示沿用已保存的值；表单里提供显式的清除选项。`privateKeyPath` 支持 `~` 开头，直接粘贴的私钥优先于文件路径。

## 让助手操作 SSH 主机（部署项目）

你可以在对话里直接指定已保存主机的名称，例如：

> 先查看服务器上 `/rk-app/demo` 的目录和进程，再帮我把本地的 `dist` 目录上传到 `/rk-app/demo/dist`，然后重启 demo 服务。

> 用「恒瑞新增测试服务器」执行 `cd /path/to/project && git pull && pnpm build`，把输出发给我。

助手会先调用 `ssh_list_profiles` 找到主机，再通过 `ssh_exec` / `ssh_upload` 等工具操作。工具只在对话里明确要求时才应执行更改，删除、覆盖等操作前会确认目标。

### 工具列表

只读：

- `ssh_list_sessions`：列出当前活动的 SSH 会话（包括助手建立的会话）
- `ssh_read_terminal`：读取某个会话最近的终端输出（去掉 ANSI 控制码，默认保留最后 12000 字符）
- `ssh_list_files`：列出某个会话的 SFTP 目录内容

已保存主机与连接：

- `ssh_list_profiles`：列出已保存的 SSH 主机（不会返回密码、私钥、passphrase）
- `ssh_connect`：连接已保存主机并返回 `sessionId`；同一主机已有会话时复用
- `ssh_disconnect`：关闭指定会话、某个主机的所有会话，或唯一的活动会话

远端操作：

- `ssh_exec`：执行非交互式 shell 命令，返回退出码、stdout、stderr、耗时和是否超时；支持 `cwd`、`timeoutMs`、`maxChars`
- `ssh_send_input`：向交互式终端写入文本并等待后返回终端输出尾部，适合处理需要应答的交互场景
- `ssh_upload`：将本地文件或整个目录递归上传到远端；本地文件时 `remotePath` 是目标文件，本地目录时是目标目录；会自动创建缺失的远端父目录、覆盖同名文件、跳过符号链接（不会删除远端目录中多余的文件）
- `ssh_download`：将远端文件或目录递归下载到本地指定路径；覆盖同名本地文件
- `ssh_mkdir`：递归创建远端目录（类似 `mkdir -p`）
- `ssh_rename_path`：重命名或移动远端文件 / 目录
- `ssh_delete_path`：删除远端文件、空目录或目录树；删除非空目录必须显式传 `recursive: true`

`ssh_exec` 每次调用是独立的非交互命令会话，默认从远端用户主目录开始；工作目录和环境变量不会跨调用保留。需要连续 shell 状态时请使用右侧交互终端或 `ssh_send_input`。

### 配置项

可在 profile 的 `cordis.patch.yml` 中设置这些布尔开关：

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| `agentTools` | `true` | 是否注册全部助手工具；设为 `false` 完全关闭工具 |
| `agentExec` | `true` | 是否注册 `ssh_exec`、`ssh_send_input`（命令执行 / 终端输入） |
| `agentFileWrite` | `true` | 是否注册 `ssh_upload`、`ssh_download`、`ssh_mkdir`、`ssh_rename_path`、`ssh_delete_path` |
| `agentAutoConnect` | `true` | 是否允许助手直接连接已保存主机；设为 `false` 时只能操作右侧面板中已经连接的会话 |
| `agentRequireApproval` | `false` | 设为 `true` 时，上述写操作工具在 DSH 支持审批且审批策略允许的情况下会先请求用户确认；审批被关闭或没有审批通道时会被拒绝 |
| `profilesFile` | `~/.dsh/dsh-ssh/profiles.json` | 覆盖主机配置文件路径 |

在 profile 的 `cordis.patch.yml` 中为 `dsh-ssh` 行的 `config` 设置这些键即可，例如：

```yaml
agentExec: true
agentFileWrite: true
agentAutoConnect: true
agentRequireApproval: false
```

## 数据位置与安全

- 主机配置：`~/.dsh/dsh-ssh/profiles.json`
- 密码以本机文件形式保存（权限 0600），不是操作系统凭据保险箱；请仅在可信的本机使用
- 密码、私钥内容、passphrase 不会返回给浏览器或模型；工具列表只返回主机信息与是否存在凭据的布尔值
- `ssh_exec` / `ssh_send_input` / SFTP 工具拥有修改远端服务器的能力。不需要时请将对应开关设为 `false`，或使用 `agentRequireApproval: true` 配合 DSH 审批使用
- 终端输出和命令结果可能包含敏感信息，只在你明确要求时读取

## 测试

```bash
node --test test/*.test.mjs
```

测试使用进程内 SSH 服务端（支持 shell、exec 和内存 SFTP 文件系统），不需要真实服务器。
