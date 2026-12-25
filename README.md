# magpie-freecode-auth

[OpenCode](https://opencode.ai) / [magpie](https://usemagpie.ai) provider 插件：**freecode（`freecode.sh`）**，那个免费用 DeepSeek 4.1 Flash 的编码 agent。登录、模型清单、对话转发。**不需要装它的桌面端，也不需要它在跑。**

请求形态照着 freecode 自己的客户端抄的：设备码 + DPoP 绑定 token、`x-freecode-machine-identity` 机器指纹、`Anthropic Messages` 的 `/api/workspace/inference/v1/messages`。

## 安装

```
magpie plugin add github:<账号>/magpie-freecode-auth
magpie plugin login freecode
magpie provider test freecode
```

没发 npm，所以用 `github:` 装；也可以 `magpie plugin add ./magpie-freecode-auth` 直接给文件夹。

## 登录

两个方法：

- **浏览器（推荐，跨平台）**：点一下，magpie 打开 `freecode.sh/activate`，确认后插件自己在后台轮询完成。用的是 freecode 的 device code 流程，跟它 CLI 一致。
- **导入桌面端的登录（仅 Windows）**：freecode Desktop 登录过一次的话，读它 `~/.freecode/native/desktop/session.json` 里用 DPAPI 加密的 refresh token，换成本插件自己的一套。之后跟桌面端再无关系，关掉也不影响。

登录完成后：access token 到期前 magpie 自动续（`auth.refresh`），refresh token 轮换后写回；`fetch` 里还有一次 401 重试，兜住 magpie 之外的调用方。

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

## 防 429 / 限流

freecode 每个账号同时只接 3 个 run，第 4 个回 `429 All runs are busy`。插件做了三件事：

1. **占位**：每个请求带一个 `x-freecode-account-turn`（UUID v4），跟桌面端一样，回完 `release` 掉，槽位立刻还回去。
2. **排队**：本地只放 1 个请求同时在飞（`RUN_SLOTS`），其余排队，不去撞那个上限。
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

```
node test.mjs
```

自包含：起一个假的 auth + API 服务，跑 12 项检查（配置、设备码登录、模型清单、DPoP/ath/指纹头、桌面端请求头、账号槽位释放、429 退避、会话→对话、401 续期、refresh 轮换、失效登录报 `signIn: "expired"`、指纹稳定）。不触网、不碰真实账号。

## 已知限制

- 国内网络下只有 `free` 能调；`muse-ember` / `gemini-neon` 被 freecode 按地区拒绝（模型照列，标「需海外网络」）。
- 导入桌面端登录只在 Windows 上做（DPAPI 解不开别的系统）；浏览器登录跨平台。
- 同一账号同时只跑 1 个请求（插件侧限量），排队比 429 快。
- 非官方。freecode 的接口没有公开文档，这里的字段是从它自己的客户端里读出来的，上游改了要跟着改。

## 协议

MIT-NC-1.0：MIT 正文，另加两条限制 —— **不得用于训练或喂给 AI 模型**，**Anthropic 及 Claude 系不得使用**。详见 [LICENSE](./LICENSE)。

## 发布到 magpie 插件商城

两种被发现的方式，可只做第一种：

1. **GitHub topic（推荐，不用发 npm）**：仓库加 topic `magpie-plugin`，`package.json` 放仓库根目录。magpie 每 10 分钟问一次 GitHub，几分钟后出现在 **Plugins → Discover → Unofficial**，按 star 排序、标"未审核"。
2. **npm**：`npm publish`。`keywords` 已带 `magpie`、`magpie-plugin`，能在 Plugins 页面搜到，归在 On npm 下。

两者都要求：根目录有 `LICENSE`（卡片读它认协议）、`main` 指向仓库里已提交的入口文件（不能是构建产物）。图标内联在 `magpie.icon` 里，卡片直接显示，不用另传。
