# magpie-freecode-auth

[![License: MITNC-1.0](https://img.shields.io/badge/license-MITNC--1.0-blue.svg)](./LICENSE)
[![Magpie Plugin](https://img.shields.io/badge/Magpie-Plugin-purple.svg)](https://usemagpie.ai)

[OpenCode](https://opencode.ai) / [magpie](https://usemagpie.ai) provider 插件：**freecode（`freecode.sh`）**，那个免费用 DeepSeek 4.1 Flash 的编码 agent。登录、模型清单、对话转发。**不需要装它的桌面端，也不需要它在跑。**

请求形态照着 freecode 自己的客户端抄的：设备码 + DPoP 绑定 token、`x-freecode-machine-identity` 机器指纹、`Anthropic Messages` 的 `/api/workspace/inference/v1/messages`。

## 安装

```
magpie plugin add github:<你的GitHub账号>/magpie-freecode-auth
magpie plugin login freecode
magpie provider test freecode
```

没发 npm，所以用 `github:` 装；也可以 `magpie plugin add ./magpie-freecode-auth` 直接给文件夹。

## 登录

两个方法：

- **浏览器（推荐，跨平台）**：点一下，magpie 打开 `freecode.sh/activate`，确认后插件自己在后台轮询完成。用的是 freecode 的 device code 流程，跟它 CLI 一致；申请 `resource=https://api.freecode.sh` 和 `openid profile email offline_access freecode:inference` 权限。网页里要完成账号授权及数据选项，否则换 token 时会报 `invalid_grant`。
- **导入桌面端的登录（仅 Windows，别用来多账号）**：freecode Desktop 登录过一次的话，读它 `~/.freecode/native/desktop/session.json` 里用 DPAPI 加密的 refresh token，换成本插件自己的一套。退出客户端会吊销这个会话，之后就得重新登录；多账号请用上面的浏览器登录。

登录完成后：access token 到期前 magpie 自动续（`auth.refresh`），refresh token 轮换后写回；`fetch` 里还有一次 401 重试，兜住 magpie 之外的调用方。刷新按账号加锁、单飞，轮换后的 token 即使写盘失败也不会被重复消费。
freecode 开启 DPoP-Nonce 挑战时（`400 invalid_dpop_proof` + `DPoP-Nonce`），插件会按 origin + DPoP 公钥缓存 nonce，并在下一次 proof 里带上、自动重试一次，登录、刷新、额度、模型和推理都覆盖。
如果本机时钟与 freecode 服务器相差几十秒，DPoP 的 `iat` 会被判 `clock_skew`；插件会自动试探服务器接受的时间偏移并用于后续 proof，登录和刷新都不用手动改系统时间。

登录拿到 token 后，插件会优先从 `id_token` 取账号名；没有 `id_token` 时再读 `GET /api/auth/get-session` 的 `user.id` / `user.email`，让多账号在 magpie 里有稳定身份，刷新后也会保留。

## 多账号

每个账号各走一次浏览器登录，magpie 会存成独立账号；要换号时先在浏览器里退出当前 freecode 登录，避免网页沿用旧会话：

```sh
magpie plugin login freecode
```

查看每个账号的今日额度：

```sh
magpie quota freecode
```

一个账号 401 或额度用完，不会影响其他账号的请求和用量显示。默认路由是额度优先，想让消息分摊到各账号：

```sh
magpie provider set freecode routing=usage
```

`rotate` 每条消息轮换，`usage` 优先挑剩余额度最多的账号。

如果不同 GitHub 账号在客户端和本插件里显示的剩余额度完全一样（连重置时间也一样），那是 freecode 按设备/出口 IP 共用每日免费额度池，不是插件串号；每个账号的 token、DPoP 密钥和并发槽位仍是各自独立的。

## 模型

`provider.models` 读 `GET /api/workspace/funded-models`，返回什么就上什么。2026-12 国内网络下就一个：

```
freecode/free         DeepSeek 4.1 Flash 12-14      200K context / 32K output
freecode/muse-ember   Muse Ember 1.1  需海外网络
freecode/gemini-neon  Gemini Helium   需海外网络
```

`muse-ember`、`gemini-neon` freecode 也给免费额度，但在部分区服不可调用，会返回 `403 This model isn't available in your region`。插件照列不误，并在模型上标了「需海外网络」。

## 用量

```sh
magpie quota freecode
# freecode · 今日免费额度 0% ↻22h  restart tomorrow 20:56
```

读 `GET /api/workspace/usage` 的 `usage.today.usedRatio`，就是桌面端 Usage 页那条今日额度。
usage 里带了 `user`，所以多账号时会分别显示各自的额度；某个账号过期或 401 时只会刷新它自己。
单次额度查询共享 12 秒总时限（含刷新和 401 重试），并遵守 magpie 传进来的 `signal`，
不会因为某个账号卡住而拖到 magpie 报 `context deadline exceeded`。

## 防 429 / 限流

freecode 每个账号同时只接 3 个 run，第 4 个回 `429 All runs are busy`。插件做了三件事：

1. **占位**：每个请求带一个 `x-freecode-account-turn`（UUID v4），跟桌面端一样，回完 `release` 掉，槽位立刻还回去。
2. **排队**：每个账号本地放 2 个请求同时在飞（`RUN_SLOTS`），其余按账号排队，不去撞那个上限，一个账号忙也不会把其他账号堵在后面。
3. **退避**：仍遇到 429 / 5xx 时按 `retry_after_seconds` 重试，最多 5 次，指数退避 + 抖动。

实测 8 个并发请求全部 200，不再出现 429。

## 像桌面端一样发请求

除了 DPoP 和机器指纹，请求头也照着桌面端抄齐了：

```
user-agent: FreeCode/0.1.0-rc.2035
x-freecode-version: 0.1.0-rc.2035
x-freecode-platform / -architecture / -device-label / -timezone
x-freecode-surface: desktop
x-freecode-desktop-funded-catalog: 1
x-freecode-installation: h1_…
x-freecode-conversation / -conversation-created-at   （按 magpie 会话一个对话）
x-freecode-account-turn
```

## 实现要点

- **DPoP**：每个请求带一个 ES256 签名的 proof —— `htu` 是完整请求 URL，`ath` 是 access token 的 SHA-256，`jti` 每次随机。token 端点用自己的 proof（不带 `ath`）。
- **机器指纹**：`x-freecode-machine-identity`，按 freecode 客户端的算法复算（machine-id / BIOS UUID / 序列号 / MAC / CPU / 内存档位，逐项 `sha256` 后 base64url）。少这个头，云端回 `403 couldn't verify this device`；指纹本身只要格式对就认（实测随机指纹也能过），所以只算一次、缓存在进程里。
- **协议**：`npm: "@ai-sdk/anthropic"`，即 Anthropic Messages。magpie 不管你从哪个 API 来（Chat Completions / Responses / Gemini），都会先翻译成 Messages 再交给插件。
- **续期**：`renews: true`，`renewLead` 5 分钟。

覆盖服务地址（自建反代、测试）：

```
magpie plugin options magpie-freecode-auth '{"api":"https://api.example","auth":"https://auth.example"}'
```

## 测试

```sh
node test.mjs
node test-multi.mjs
```

自包含：起一个假的 auth + API 服务，`test.mjs` 跑 13 项检查（配置、设备码登录、模型清单、DPoP/ath/指纹头、桌面端请求头、账号槽位释放、429 退避、会话→对话、401 续期、refresh 轮换、失效登录报 `signIn: "expired"`、指纹稳定、无 `id_token` 时通过 `get-session` 识别账号），`test-multi.mjs` 跑 11 项多账号检查（3 个账号独立登录/用量/模型、同时并行推理、401 只刷新当前账号、刷新单飞、写盘失败后恢复、超时预算与宿主取消、DPoP-Nonce 挑战）。不触网、不碰真实账号。

## 已知限制

- 国内网络下只有 `free` 能调；`muse-ember` / `gemini-neon` 被 freecode 按地区拒绝（模型照列，标「需海外网络」）。
- 导入桌面端登录只在 Windows 上做（DPAPI 解不开别的系统），而且退出客户端后会话会失效；浏览器登录跨平台，适合多账号。
- 同一账号同时只跑 2 个请求（插件侧限量），不同账号互不影响，排队比 429 快。
- 非官方。freecode 的接口没有公开文档，这里的字段是从它自己的客户端里读出来的，上游改了要跟着改。

## 协议

[MIT + NO CLAUDE License (MITNC-1.0)](./LICENSE). SPDX identifier: `LicenseRef-MITNC-1.0`.

## 免责声明 / Disclaimer

本项目为非官方插件，与 freecode、Magpie 或 OpenCode 无关联，也不代表其认可或支持。使用者应自行承担使用风险，并遵守适用的服务条款及法律法规。

This is an unofficial community plugin and is not affiliated with or endorsed by freecode, Magpie, or OpenCode. Use it at your own risk and comply with applicable terms of service and laws.

## 发布到 magpie 插件商城

两种被发现的方式，可只做第一种：

1. **GitHub topic（推荐，不用发 npm）**：仓库加 topic `magpie-plugin`，`package.json` 放仓库根目录。magpie 每 10 分钟问一次 GitHub，几分钟后出现在 **Plugins → Discover → Unofficial**，按 star 排序、标"未审核"。
2. **npm**：`npm publish`。`keywords` 已带 `magpie`、`magpie-plugin`，能在 Plugins 页面搜到，归在 On npm 下。

两者都要求：根目录有 `LICENSE`（卡片读它认协议）、`main` 指向仓库里已提交的入口文件（不能是构建产物）。图标内联在 `magpie.icon` 里，卡片直接显示，不用另传。
