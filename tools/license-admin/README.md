# AI Shell Desktop License Admin

本目录是 AI Shell Desktop 的**独立签发工具**，与安装包分离，只在你的签发电脑上运行。

## 快速开始

```bash
# 1. 首次生成密钥（只做一次，私钥务必备份到离线介质）
corepack yarn license:keygen

# 2. 启动图形化管理台（只监听 127.0.0.1，自动打开浏览器）
corepack yarn license:admin
```

管理台支持：

- 粘贴客户机器码，按天数 / 固定日期 / 永久签发激活码；
- 自动写入 `license-keys/ledger.json` 台账，台账写入失败不会把码交给你；
- 搜索、复制、导出 JSON/CSV，查看有效/过期/永久状态；
- 离线校验激活码；
- 查看公钥 base64、密钥指纹和台账路径。

## 命令行

```bash
corepack yarn license:issue -- --machine "DJTKJGW1AAV2" --customer "客户名" --days 365
corepack yarn license:verify -- --key license-keys/public-key.pem --machine "DJTKJGW1AAV2" --code "ASL2...."
```

## 测试

```bash
corepack yarn license:admin:test
```

## 安全

- `license-keys/private-key.pem` 不进 Git、不随安装包分发、不发送到浏览器。
- 管理台只绑定 `127.0.0.1`，每次启动生成一次性会话令牌。
- 台账包含客户信息，请定期备份 `license-keys/ledger.json`。
- 完整说明见 [`docs/license-activation.md`](../../docs/license-activation.md)。
