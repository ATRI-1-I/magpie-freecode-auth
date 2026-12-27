# magpie-freecode-auth

[![License: MITNC-1.0](https://img.shields.io/badge/license-MITNC--1.0-blue.svg)](./LICENSE)
[![Magpie Plugin](https://img.shields.io/badge/Magpie-Plugin-purple.svg)](https://usemagpie.ai)

把 freecode 的免费模型接进 [Magpie](https://usemagpie.ai) 和 [OpenCode](https://opencode.ai)。浏览器登录后即可使用，无需安装或运行 freecode 桌面端。

<sub>Unofficial provider plugin for freecode.sh — browser sign-in, no desktop app required.</sub>

## 功能

- 浏览器登录，登录过期自动续期
- 多账号独立登录、额度、并发和刷新
- 默认按剩余额度路由，也支持轮换账号
- 账号忙时自动排队并重试
- 自动读取可用模型和今日免费额度
- 同时显示 DeepSeek 日额度和 Gemini Helium 周额度
- 一个账号失效或 401 不影响其他账号
- 支持 Magpie 和 OpenCode

## 安装与登录

```sh
magpie plugin add github:<你的GitHub用户名>/magpie-freecode-auth
magpie plugin login freecode
magpie provider test freecode
```

浏览器会打开授权页，确认后无需返回终端粘贴内容。Windows 用户也可以导入已登录的桌面端会话。

插件已支持 GitHub 安装和 Magpie 插件发现；仓库中保留 `magpie-plugin` topic。

## 模型与额度

模型由账号实时读取，常见模型包括：

- `freecode/free`：DeepSeek 4.1 Flash
- `freecode/muse-ember`：Muse Ember，部分地区不可用
- `freecode/gemini-neon`：Gemini Helium，部分地区不可用

```sh
magpie quota freecode
```

用量包含工作区每日额度，以及 funded-model `promotion` 中的 Gemini Helium 周额度。推广额度查询失败时，日额度仍会正常显示。

每个账号走一次浏览器登录：

```sh
magpie plugin login freecode
```

切换路由方式：

```sh
magpie provider set freecode routing=usage
magpie provider set freecode routing=rotate
```

## 自定义服务地址

```sh
magpie plugin options magpie-freecode-auth '{"api":"https://api.example","auth":"https://auth.example"}'
```

## English

An unofficial freecode provider for [Magpie](https://usemagpie.ai) and [OpenCode](https://opencode.ai). Sign in with your browser—no freecode desktop app required.

### Features

- Browser sign-in with automatic session renewal
- Independent accounts, quotas, refreshes, and concurrency
- Quota-aware routing or round-robin routing
- Automatic request queuing and retry
- Live model and quota discovery
- Daily DeepSeek and weekly Gemini Helium quota views
- Account failures do not affect other accounts

### Install

```sh
magpie plugin add github:<your-github-username>/magpie-freecode-auth
magpie plugin login freecode
magpie provider test freecode
```

Use `magpie quota freecode` to view account quotas.

## License

[MIT + NO CLAUDE License (MITNC-1.0)](./LICENSE). SPDX identifier: `LicenseRef-MITNC-1.0`.

## Disclaimer

本项目为非官方社区插件，与 freecode、Magpie 或 OpenCode 无关联，也未获其认可或支持。使用者自行承担风险，并遵守适用的服务条款和法律。

This is an unofficial community plugin, not affiliated with or endorsed by freecode, Magpie, or OpenCode. Use at your own risk and comply with applicable terms and laws.
