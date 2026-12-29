# magpie-freecode-auth（历史留存）

> **已归档，不再提供可安装的插件代码。**
>
> 2026-12-28 至 2026-12-29 期间，这是一个非官方的 freecode 第三方接入插件，用于把 freecode 的模型接进 Magpie 和 OpenCode。2026-12-29，freecode 创始人 Andrew Schmitz 通过 [issue #4](../../issues/4) 客气地请求下架该项目，理由是第三方客户端增加了负担、影响其向付不起订阅费的用户维持免费额度。
>
> 我们尊重这个请求：停止维护与更新，移除仓库中的可安装代码，仅保留文档作历史记录。请使用 **freecode 官方客户端**或官方支持的接入方式。
>
> **Archived, no installable code.** At the request of freecode's founder in [issue #4](../../issues/4), this unofficial third-party integration has been discontinued. The installable code has been removed from this repository; only documentation remains for historical reference. Please use the official freecode client or an officially supported integration.

## 这个项目做过什么

- 用 freecode 自己的设备码授权在浏览器登录，无需安装桌面端；支持多账号独立登录、额度、并发与自动续期
- 按剩余额度路由，账号忙时自动排队与重试
- 实时读取账号可用模型与免费额度，展示在 Magpie 的额度卡片上
- 适配 DPoP 绑定令牌、机器指纹、以及 2026-12-28/29 期间服务端几次协议调整（resumable / inference-progress / 信封响应）
- 最后发布版本为 v0.2.11，适配 `0.1.0-rc.2045`

## 官方下载

- [freecode 官方下载页](https://freecode.sh/download) — 桌面端（macOS / Windows / Linux）与网页版入口
- [freecode 官网](https://freecode.sh)

## 为什么停在这里

freecode 明确不欢迎第三方客户端，并在 2026-12-28 一天内多次调整服务端校验；继续跟进既与上游意愿相悖，也难以长期维持。详见 [CHANGELOG.md](./CHANGELOG.md) 与 [issue #4](../../issues/4)。

## 许可

文档与历史记录保留 [MITNC-1.0](./LICENSE) 许可；仓库中不再包含可运行的插件代码。
