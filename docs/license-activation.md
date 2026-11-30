# License 激活与签发

AI Shell Desktop 的激活是**离线、机器绑定**的：应用内嵌公钥，签发方持有私钥；用户把本机机器码发给签发方，签发方用独立工具生成激活码，用户在启动弹窗里粘贴后即可进入应用。整个过程不访问网络。

## 为什么这样设计

- **每台机器不同**：机器码来自操作系统安装标识（Windows `MachineGuid`、macOS `IOPlatformUUID`、Linux `/etc/machine-id`），不是应用目录里的随机文件。重置 Desktop 数据目录不会换机器码。
- **无法伪造**：激活码是 Ed25519 签名的声明，包含机器码、许可证编号和到期时间。应用只认内嵌公钥签名过的码。
- **离线可用**：不需要激活服务器，适合内网、离线或海外客户。
- **可续期**：到期后应用重新弹出激活窗口；客户重新把机器码发给你，你用工具签发新码即可。这是持续变现的入口。
- **码很短**：机器码 12 位、无横杠；激活码约 120 个字符，方便复制粘贴。

## 用户看到什么

打包后的应用在进入主界面前显示激活窗口：

1. 展示“本机机器码”（例如 `DJTKJGW1AAV2`），可一键复制。
2. 客户把机器码发给你。
3. 你用独立签发工具生成激活码（`ASL2.…`），可以指定有效天数、固定到期日或永久。
4. 客户粘贴激活码，点击“激活”。
5. 校验签名、机器码、有效期和时钟后进入主界面。

窗口关闭或点击“退出”会直接退出应用，不会在未授权状态下继续启动。

## 独立图形化签发工具（推荐）

签发工具是一个只在本机运行的本地管理台，包含签发、记录台账、校验和密钥信息四个页面。

### 首次准备

```bash
corepack yarn license:keygen
```

会生成：

- `license-keys/private-key.pem`：**私钥，只能留在你的签发电脑上，绝不能提交或随安装包分发。**
- `license-keys/public-key.pem`：公钥 PEM，便于人工检查。
- `license-keys/public-key.txt`：公钥 base64 SPKI，用于嵌入应用。

`license-keys/` 已加入 `.gitignore`。请把私钥备份到离线介质。私钥丢失后，已签发的激活码仍然有效（公钥没变），但无法再签发新码。

把 `public-key.txt` 的内容写入 `shell-desktop/src/desktop-license-public-key.ts` 的 `DESKTOP_LICENSE_PUBLIC_KEY_SPKI`（`shell-desktop-beta` 使用同一值），然后重新构建。本项目已经生成并写入了一对密钥。

### 启动管理台

```bash
corepack yarn license:admin
```

工具会：

- 读取 `license-keys/private-key.pem` 和 `license-keys/ledger.json`；
- 只监听 `127.0.0.1`；
- 打印一个带一次性会话令牌的地址，并自动打开浏览器；
- 在终端显示密钥指纹、公钥 SPKI 和台账路径。

管理台里可以：

- **签发激活码**：粘贴客户机器码，填写客户/订单、备注、有效期（按天数、固定日期或永久），点击“生成激活码”。生成前会先写入本地台账；台账写入失败不会把码交给你。
- **签发记录**：搜索客户/机器码/许可证 ID，查看有效/过期/永久状态，复制激活码，导出 JSON/CSV。
- **校验激活码**：输入机器码和激活码，离线确认归属和到期时间。
- **密钥与台账**：查看密钥指纹、公钥和台账路径，重新加载私钥。

管理台参数：

```bash
node tools/license-admin/admin-server.ts \
  --key license-keys/private-key.pem \
  --ledger license-keys/ledger.json \
  --port 0 \
  --no-open
```

| 参数 | 说明 |
| --- | --- |
| `--key <file>` | 私钥路径，默认 `license-keys/private-key.pem` |
| `--ledger <file>` | 台账路径，默认 `license-keys/ledger.json` |
| `--port <n>` | 监听端口，默认自动选择空闲端口 |
| `--no-open` | 不自动打开浏览器 |

管理台的测试：

```bash
corepack yarn license:admin:test
```

### 命令行签发（可选）

适合脚本化或批量签发：

```bash
corepack yarn license:issue -- \
  --machine "DJTKJGW1AAV2" \
  --customer "示例客户" \
  --days 365
```

也可以用 `--expires 2027-12-31` 指定固定到期日，或用 `--perpetual` 签发永久码。`--customer` 只写入你的台账/输出，不嵌入激活码；这样码才能保持简短。

核验：

```bash
corepack yarn license:verify -- \
  --key license-keys/public-key.pem \
  --machine "DJTKJGW1AAV2" \
  --code "ASL2...."
```

## 激活码格式

激活码形如：

```text
ASL2.<base64url(payload || signature)>
```

- `payload` 21 字节：版本 1 字节、机器码 8 字节、许可证 ID 8 字节、到期时间 4 字节（Unix 秒，0 表示永久）。
- `signature` 64 字节：Ed25519 签名，覆盖固定的 ASCII 前缀和 payload。
- 整个码约 120 个字符；客户资料和签发时间只保存在你的本地台账里，不进入签名载荷。
- 许可证 ID 是 16 位小写十六进制，用于和你的订单系统对齐。
- 激活码可以整段复制，粘贴时会自动忽略空格和换行。

## 应用侧行为

- 打包构建（`app.isPackaged === true`）**始终**要求有效激活码。
- 开发模式默认不弹窗，方便调试；需要验证弹窗时：

  ```bash
  DSH_DESKTOP_LICENSE_ENFORCE=1 corepack yarn dev
  ```

  Windows PowerShell：

  ```powershell
  $env:DSH_DESKTOP_LICENSE_ENFORCE = "1"; corepack yarn dev
  ```

- 激活码保存在 Electron 的 userData 目录：
  - Windows：`%APPDATA%\\AI Shell Desktop\\license\\activation.key`
  - macOS：`~/Library/Application Support/AI Shell Desktop/license/activation.key`
  - Linux：`~/.config/AI Shell Desktop/license/activation.key`
- 同时保存 `last-seen.json`，用于检测系统时间回拨。允许 24 小时以内的正常校时误差；更大幅度的回拨会被拒绝，直到时间校正。
- 每次启动都会重新校验，不会因为重装应用或清空数据而绕过（激活码还在，或需要重新粘贴）。
- 如果系统机器标识读取失败，应用会显示错误并退出，而不是显示一个可能变化的备用机器码，避免把授权绑到错误的值上。Windows 注册表读取带有重试。

## 安全边界

这是一套**离线防拷贝**方案，不是不可破解的 DRM：

- 能防止把激活码复制到另一台机器使用，也能防止手工篡改许可证内容。
- 无法阻止有人修改并重新编译 Electron 前端代码来跳过校验；桌面端离线授权都受这个限制。
- 无法在线吊销已经签发的永久码。需要更强控制时，应缩短有效期（例如 90/365 天）并在签发侧维护客户台账。
- 机器码依赖操作系统安装标识。重装系统、克隆系统或更换主板可能导致机器码变化，需要重新签发。这是机器绑定的正常代价。
- 时钟回拨检测是尽力而为：删除 `last-seen.json` 可以绕过回拨检测，但签名和到期时间仍然有效。

## 常见问题

**客户说激活码无效？**

- 确认发的是完整的 `ASL2.…` 一行，没有截断。
- 确认机器码与客户窗口里的一致（输入不区分大小写，但签名绑定的是规范化后的值）。
- 在管理台“校验激活码”页面或 `license:verify` 里核验一次；`machine-mismatch` 表示码发给了另一台机器，`expired` 表示已过期。

**客户换电脑了？**

让客户在新机器上打开应用，复制新的机器码，重新签发即可。旧码不会在新机器上生效。

**想改客户名或有效期？**

激活码是签名的，不能改；重新签发一个新码覆盖即可。客户资料只影响你的台账。

**如何轮换密钥？**

重新 `keygen --force`，更新 `desktop-license-public-key.ts`，构建并发布新版本；所有客户需要用新私钥重新签发。旧版本应用仍然只认旧公钥。

## 相关代码

| 路径 | 作用 |
| --- | --- |
| `shell-desktop/src/desktop-license-codec.ts` | ASL2 激活码格式、Ed25519 签名/验签、12 位机器码编码 |
| `shell-desktop/src/desktop-machine-code.ts` | 采集操作系统机器标识，失败时重试并拒绝静默降级 |
| `shell-desktop/src/desktop-license.ts` | 本地文件状态、到期与时钟回拨检查、强制策略 |
| `shell-desktop/src/license-window.ts` | 启动前激活窗口 |
| `shell-desktop/src/native-ui/license/` | 激活窗口的 React 界面 |
| `tools/license-admin/admin-server.ts` | 独立图形化签发工具的本地服务 |
| `tools/license-admin/admin-ui.html` | 独立图形化签发工具界面 |
| `tools/license-admin/cli.ts` | 命令行签发/核验客户端 |
