// freecode (freecode.sh) for magpie and OpenCode.
//
// The desktop app is not needed: this plugin signs in with freecode's own
// device-code flow (you approve once in the browser) and then talks to
// https://api.freecode.sh directly, the way the desktop app talks to it —
// DPoP-bound tokens and the machine identity header it sends.
//
// Hooks used:
//   config           the provider and the models every account gets
//   auth.methods     device-code sign-in, and importing an existing session
//   auth.loader      per-request base URL and fetch (token refresh + DPoP)
//   auth.refresh     magpie renews before the access token runs out
//   provider.models  the account's funded models

import { createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { arch, cpus, hostname, networkInterfaces, platform, release, totalmem } from "node:os"
import { join } from "node:path"

const PROVIDER = "freecode"
const API = "https://api.freecode.sh"
const AUTH = "https://auth.freecode.sh"
const CLIENT_ID = "freecode-cli"
const TOKEN_PATH = "/api/auth/oauth2/token"
const DEVICE_CODE_PATH = "/api/auth/device/code"
const FUNDED_MODELS_PATH = "/api/workspace/funded-models"
const INFERENCE_BASE = "/api/workspace/inference/v1"
const TURN_PATH = "/api/workspace/account-slots/turn"
const CLIENT_VERSION = "0.1.0-rc.2035"
const TURN_RENEW_MS = 45_000
const MAX_ATTEMPTS = 5
const MAX_BACKOFF_MS = 20_000
// freecode serves three runs per account at once and answers `429 All runs are
// busy` past that. Queueing here keeps its slot accounting and our request rate
// in step, instead of spending the 429s.
const RUN_SLOTS = 1

// What the provider shows before an account's own list arrives.
// `region` marks the models freecode funds but only serves in some regions:
// they stay listed here, with the reason on the model, because a 403 is the
// vendor's answer, not a missing model.
const SEED_MODELS = {
  free: { name: "DeepSeek 4.1 Flash", context: 200000, output: 32768 },
  "muse-ember": { name: "Muse Ember 1.1", context: 200000, output: 32768, tag: "需海外网络" },
  "gemini-neon": { name: "Gemini Helium", context: 200000, output: 32768, tag: "需海外网络" },
}

export const FreeCodePlugin = async (input = {}, options = {}) => {
  const { client } = input
  const api = originOf(option(options, "api")) ?? API
  const auth = originOf(option(options, "auth")) ?? AUTH
  // freecode groups a run by the conversation it belongs to; magpie gives each
  // chat a session id, so one conversation per session.
  const conversations = new Map()
  // Freecode serves three runs per account at once; hold requests here rather
  // than letting the fourth get a 429.
  const running = createSlots(RUN_SLOTS)

  const log = (level, message) => {
    try {
      client?.app?.log?.({ body: { service: "freecode", level, message } })
    } catch {
      /* no host log */
    }
  }

  const save = async (body) => {
    try {
      await client?.auth?.set?.({ path: { id: PROVIDER }, body })
    } catch (error) {
      log("warn", `could not save the sign-in: ${messageOf(error)}`)
    }
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: "freecode",
        npm: "@ai-sdk/anthropic",
        api: `${api}${INFERENCE_BASE}`,
        models: Object.fromEntries(
          Object.entries(SEED_MODELS).map(([id, m]) => [id, seedModelOf(id, m)]),
        ),
      }
    },

    auth: {
      provider: PROVIDER,
      methods: [
        {
          type: "oauth",
          label: "freecode 账号（浏览器登录，一次）",
          async authorize() {
            const startedAt = Date.now()
            const device = await requestDeviceCode(auth)
            return {
              url: device.verification_uri_complete ?? device.verification_uri,
              instructions: device.user_code
                ? `打开的页面里确认一下，验证码是 ${device.user_code}。确认完这里会自己完成。`
                : "在打开的页面里确认一下，确认完这里会自己完成。",
              method: "auto",
              async callback(_code, { signal } = {}) {
                const granted = await waitForGrant(auth, device, { signal, startedAt })
                if (!granted.ok) return { type: "failed", error: granted.error }
                return signInResult(granted.tokens)
              },
            }
          },
        },
        {
          // An API method whose authorize() does the import: magpie keeps the
          // access token as the key, and the rest of the pair beside it, so no
          // browser step is involved.
          type: "api",
          keyless: true,
          label: "导入 freecode 桌面端的登录",
          placeholder: "点一下就行",
          async authorize() {
            try {
              const session = readDesktopSession()
              if (!session) {
                return {
                  type: "failed",
                  error:
                    "没找到 freecode 桌面端的登录（只在 Windows 上能读，而且桌面端要登录过一次）。用上面那个浏览器登录就行。",
                }
              }
              const tokens = await exchangeRefresh(auth, session.refreshToken, session.dpopPrivateJwk)
              if (!tokens.ok) return { type: "failed", error: tokens.error }
              return {
                type: "success",
                key: tokens.tokens.access,
                metadata: {
                  refresh: tokens.tokens.refresh,
                  expires: tokens.tokens.expires,
                  dpop: session.dpopPrivateJwk,
                  ...(tokens.tokens.accountId ? { accountId: tokens.tokens.accountId } : {}),
                },
              }
            } catch (error) {
              return { type: "failed", error: messageOf(error) }
            }
          },
        },
      ],

      async refresh(account) {
        const tokens = await exchangeRefresh(auth, refreshOf(account), dpopOf(account))
        if (!tokens.ok) {
          if (tokens.expired) throw Object.assign(new Error("freecode 让重新登录"), { signIn: "expired" })
          throw new Error(tokens.error)
        }
        return {
          access: tokens.tokens.access,
          refresh: tokens.tokens.refresh,
          expires: tokens.tokens.expires,
        }
      },

      // What is left of the account's free allowance, as the desktop's Usage
      // page reads it.
      async usage(getAuth) {
        let account = await getAuth()
        if (!accessOf(account)) return { windows: [] }
        try {
          if (expiredSoon(account)) {
            const renewed = await exchangeRefresh(auth, refreshOf(account), dpopOf(account))
            if (renewed.ok) account = accountWith(account, renewed.tokens)
          }
          const body = await getJson(account, `${api}/api/workspace/usage`)
          const today = body?.usage?.today
          if (!today || typeof today.usedRatio !== "number") return { windows: [] }
          const used = Math.round(today.usedRatio * 1000) / 10
          return {
            windows: [
              {
                name: "今日免费额度",
                used,
                resetsAt: typeof today.resetsAt === "string" ? today.resetsAt : undefined,
                span: 24 * 3600,
              },
            ],
          }
        } catch (error) {
          log("warn", `usage: ${messageOf(error)}`)
          return { error: messageOf(error), windows: [] }
        }
      },

      async loader(getAuth) {
        return {
          baseURL: `${api}${INFERENCE_BASE}`,
          fetch: async (request, init) => {
            let account = await getAuth()
            const conversation = conversationOf(init?.headers)
            const attempt = async () => {
              const release = await running.acquire()
              let response
              try {
                response = await send({ account, api, auth, request, init, conversation, log, onDone: release })
              } catch (error) {
                release()
                throw error
              }
              if (response.status === 401) {
                const renewed = await exchangeRefresh(auth, refreshOf(account), dpopOf(account))
                if (renewed.ok) {
                  account = accountWith(account, renewed.tokens)
                  await save(account)
                  await discard(response)
                  try {
                    response = await send({ account, api, auth, request, init, conversation, log, onDone: release })
                  } catch (error) {
                    release()
                    throw error
                  }
                }
              }
              return response
            }
            return attempt()
          },
        }
      },
    },

    provider: {
      id: PROVIDER,
      async models(provider, { auth: account } = {}) {
        if (!accessOf(account)) return provider.models
        try {
          if (expiredSoon(account)) {
            const renewed = await exchangeRefresh(auth, refreshOf(account), dpopOf(account))
            if (renewed.ok) account = accountWith(account, renewed.tokens)
          }
          const body = await getJson(account, `${api}${FUNDED_MODELS_PATH}`)
          const listed = Array.isArray(body?.models) ? body.models : []
          if (listed.length === 0) return provider.models

          // The account's own funded list, then the models freecode funds
          // everywhere else: they are real models that only some regions may
          // call, so they stay listed with that said on the model.
          const models = {}
          for (const [id, seed] of Object.entries(SEED_MODELS)) models[id] = seedModelOf(id, seed)
          for (const entry of listed) {
            if (typeof entry?.id !== "string" || entry.id.trim() === "") continue
            const id = entry.id.trim()
            const seed = SEED_MODELS[id] ?? {}
            models[id] = {
              ...seedModelOf(id, seed),
              name: typeof entry.label === "string" && entry.label !== "" ? entry.label : (seed.name ?? id),
              ...(seed.region ? {} : {}),
            }
          }
          return models
        } catch (error) {
          log("warn", `funded models: ${messageOf(error)}`)
          return provider.models
        }
      },
    },

    // freecode reads the conversation off the request; magpie's session id is
    // the stable thing to key it by.
    "chat.headers": async (incoming, out) => {
      if (incoming?.model?.providerID !== PROVIDER) return
      const id = String(incoming.sessionID ?? "")
      if (id === "") return
      let conversation = conversations.get(id)
      if (!conversation) {
        conversation = { id: randomUUID(), createdAt: Date.now() }
        conversations.set(id, conversation)
        if (conversations.size > 256) conversations.delete(conversations.keys().next().value)
      }
      out.headers["x-freecode-conversation"] = conversation.id
      out.headers["x-freecode-conversation-created-at"] = String(conversation.createdAt)
    },
  }
}

export default { id: "freecode", server: FreeCodePlugin }

export const _internal = {
  dpopProof,
  machineIdentity,
  signInResult,
  readDesktopSession,
}

/* ------------------------------------------------------------------ */
/* sign-in                                                             */
/* ------------------------------------------------------------------ */

async function requestDeviceCode(auth) {
  const res = await fetch(`${auth}${DEVICE_CODE_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ client_id: CLIENT_ID }),
    signal: AbortSignal.timeout(20_000),
  })
  const body = await res.json().catch(() => undefined)
  if (!res.ok || !body?.device_code) throw new Error(`freecode 的设备码没拿到（HTTP ${res.status}）`)
  return body
}

async function waitForGrant(auth, device, { signal, startedAt }) {
  const privateJwk = await newDpopKey()
  const deadline = Date.now() + Math.min(device.expires_in ?? 900, 900) * 1000
  let interval = Math.max(2, device.interval ?? 5) * 1000

  while (Date.now() < deadline) {
    await sleep(interval)
    if (signal?.aborted) return { ok: false, error: "登录被取消了" }
    const res = await fetch(`${auth}${TOKEN_PATH}`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        dpop: await dpopProof(privateJwk, "POST", `${auth}${TOKEN_PATH}`),
        ...clientHeaders(),
      },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: device.device_code,
        client_id: CLIENT_ID,
      }),
      signal,
    })
    const body = await res.json().catch(() => undefined)
    if (res.ok && body?.access_token) {
      return { ok: true, tokens: tokensOf(body, privateJwk) }
    }
    const code = typeof body?.error === "string" ? body.error : ""
    if (code === "authorization_pending") continue
    if (code === "slow_down") {
      interval += 5000
      continue
    }
    if (code === "access_denied") return { ok: false, error: "你在浏览器里拒绝了这次登录。" }
    if (code === "expired_token") return { ok: false, error: "登录码过期了，重新点一次登录。" }
    return { ok: false, error: `freecode 没给登录结果（HTTP ${res.status}${code ? `, ${code}` : ""}）` }
  }
  return { ok: false, error: "等浏览器确认超时了，重新点一次登录。" }
}

async function exchangeRefresh(auth, refreshToken, privateJwk) {
  if (typeof refreshToken !== "string" || refreshToken === "") {
    return { ok: false, expired: true, error: "没有 refresh token" }
  }
  if (!privateJwk?.d) return { ok: false, expired: true, error: "没有 DPoP 私钥" }
  try {
    const url = `${auth}${TOKEN_PATH}`
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        dpop: await dpopProof(privateJwk, "POST", url),
        ...clientHeaders(),
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: CLIENT_ID,
      }),
      signal: AbortSignal.timeout(30_000),
    })
    const body = await res.json().catch(() => undefined)
    if (!res.ok || !body?.access_token) {
      const expired = res.status === 400 || res.status === 401
      const code = typeof body?.error === "string" ? body.error : `HTTP ${res.status}`
      return { ok: false, expired, error: `freecode 登录过期了（${code}）` }
    }
    return { ok: true, tokens: tokensOf(body, privateJwk) }
  } catch (error) {
    return { ok: false, expired: false, error: messageOf(error) }
  }
}

function tokensOf(body, privateJwk) {
  const expires = body.expires_at
    ? body.expires_at * 1000
    : Date.now() + (Number(body.expires_in ?? 3600) || 3600) * 1000
  return {
    access: body.access_token,
    refresh: typeof body.refresh_token === "string" ? body.refresh_token : "",
    expires,
    dpop: privateJwk,
    accountId: accountOf(body.id_token) ?? undefined,
  }
}

function signInResult(tokens, privateJwk) {
  return {
    type: "success",
    access: tokens.access,
    refresh: tokens.refresh,
    expires: tokens.expires,
    dpop: privateJwk ?? tokens.dpop,
    ...(tokens.accountId ? { accountId: tokens.accountId } : {}),
  }
}

// The account's own name, from the ID token's claims (no verification needed:
// it only labels the account in magpie's list).
function accountOf(idToken) {
  if (typeof idToken !== "string") return undefined
  const [, payload] = idToken.split(".")
  if (!payload) return undefined
  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))
    return (
      (typeof claims.email === "string" && claims.email) ||
      (typeof claims.preferred_username === "string" && claims.preferred_username) ||
      (typeof claims.name === "string" && claims.name) ||
      undefined
    )
  } catch {
    return undefined
  }
}

/* ------------------------------------------------------------------ */
/* requests                                                            */
/* ------------------------------------------------------------------ */

// One request, the way the desktop app sends it: every header it sends, an
// account turn so the run holds one of the account's slots, and that turn
// released when the reply is over. A turn that is never released is what
// turns into `429 All runs are busy`.
async function send({ account, api, auth, request, init, conversation, log, onDone }) {
  let last
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    last = await sendOnce({ account, api, auth, request, init, conversation, onDone })
    if (!retryable(last)) return last
    if (attempt === MAX_ATTEMPTS) return last
    const waitMs = await retryDelay(last, attempt)
    log?.("info", `HTTP ${last.status}, retrying in ${Math.round(waitMs)}ms`)
    await discard(last)
    await sleep(waitMs)
  }
  return last
}

async function sendOnce({ account, api, auth, request, init, conversation, onDone }) {
  const url = typeof request === "string" ? request : (request?.url ?? String(request))
  const turn = randomUUID()
  const headers = new Headers(init?.headers)
  headers.delete("authorization")
  headers.delete("x-api-key")
  headers.delete("host")
  headers.delete("content-length")
  const access = accessOf(account)
  headers.set("authorization", `DPoP ${access}`)
  headers.set("dpop", await dpopProof(dpopOf(account), "POST", url, access))
  for (const [k, v] of Object.entries(clientHeaders())) headers.set(k, v)
  headers.set("x-freecode-machine-identity", machineIdentity())
  headers.set("x-freecode-surface", "desktop")
  headers.set("x-freecode-desktop-funded-catalog", "1")
  headers.set("x-freecode-conversation", conversation.id)
  headers.set("x-freecode-conversation-created-at", String(conversation.createdAt))
  // One turn per run, as the desktop's engine makes it.
  headers.set("x-freecode-account-turn", turn)

  let response
  try {
    response = await fetch(url, { ...init, headers })
  } catch (error) {
    await releaseTurn(account, api, auth, turn)
    throw error
  }
  if (!response.ok) {
    await releaseTurn(account, api, auth, turn)
    if (process.env.FREECODE_DEBUG === "1") {
      console.log(
        JSON.stringify({
          debug: "freecode request failed",
          status: response.status,
          requestId: response.headers.get("x-freecode-request-id"),
          accessLength: accessOf(account).length,
          hasDpop: Boolean(dpopOf(account)?.d),
          hasTurn: Boolean(headers.get("x-freecode-account-turn")),
          hasInstallation: Boolean(headers.get("x-freecode-installation")),
          hasIdentity: Boolean(headers.get("x-freecode-machine-identity")),
          conversation: headers.get("x-freecode-conversation"),
          sentDpopLength: (headers.get("dpop") ?? "").length,
          authorizationHead: (headers.get("authorization") ?? "").slice(0, 12),
          body: (await response.clone().text().catch(() => "")).slice(0, 200),
        }),
      )
    }
    onDone?.()
    return response
  }
  return holdTurn({ response, account, api, auth, turn, onDone })
}

// A live turn is renewed while the reply runs and released when it ends, so
// the slot goes back either way — a finished reply, a cancelled one, a stream
// that died.
function holdTurn({ response, account, api, auth, turn, onDone }) {
  if (!response.body) {
    void releaseTurn(account, api, auth, turn)
    onDone?.()
    return response
  }
  const timer = setInterval(() => void renewTurn(account, api, auth, turn), TURN_RENEW_MS)
  timer.unref?.()
  let done = false
  const finish = () => {
    if (done) return
    done = true
    clearInterval(timer)
    // The slot goes back only after freecode has been told this run ended:
    // freecode counts the run until then, so a request that starts on the
    // freed slot too early meets `429 All runs are busy`.
    void releaseTurn(account, api, auth, turn).finally(() => onDone?.())
  }
  const body = response.body.pipeThrough(
    new TransformStream({
      flush() {
        finish()
      },
      cancel() {
        finish()
      },
    }),
  )
  return new Response(body, { status: response.status, headers: response.headers })
}

async function renewTurn(account, api, auth, turn) {
  await turnCall(account, api, auth, turn, "renew")
}

async function releaseTurn(account, api, auth, turn) {
  await turnCall(account, api, auth, turn, "release")
}

async function turnCall(account, api, auth, turn, action) {
  try {
    const url = `${api}${TURN_PATH}`
    const access = accessOf(account)
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `DPoP ${access}`,
        dpop: await dpopProof(dpopOf(account), "POST", url, access),
        ...clientHeaders(),
        "x-freecode-surface": "desktop",
        "x-freecode-machine-identity": machineIdentity(),
      },
      body: JSON.stringify({ turn, action }),
      signal: AbortSignal.timeout(5_000),
    })
    await res.body?.cancel?.()
  } catch {
    /* a turn that cannot be released expires on its own */
  }
}

// 429 (the account is at its concurrency limit) and 5xx are the two the
// desktop retries itself; a 4xx that names the request is the vendor's answer.
function retryable(response) {
  return response.status === 429 || response.status >= 500
}

async function retryDelay(response, attempt) {
  const advised = Number(response.headers.get("retry-after"))
  if (Number.isFinite(advised) && advised > 0) return Math.min(advised * 1000, MAX_BACKOFF_MS)
  // freecode puts its own hint in the body: {"retry_after_seconds": n}.
  try {
    const body = await response.clone().json()
    const hinted = Number(body?.retry_after_seconds ?? body?.error?.retry_after_seconds)
    if (Number.isFinite(hinted) && hinted > 0) return Math.min(hinted * 1000, MAX_BACKOFF_MS)
  } catch {
    /* no body to read */
  }
  // The desktop's own pause between a failed turn renewal and the next try.
  return Math.min(2_500 + Math.random() * 3_500 + attempt * 1_500, MAX_BACKOFF_MS)
}

async function discard(response) {
  try {
    await response.body?.cancel?.()
  } catch {
    /* already consumed */
  }
}

function clientHeaders() {
  return {
    "user-agent": `FreeCode/${CLIENT_VERSION}`,
    "x-freecode-version": CLIENT_VERSION,
    "x-freecode-platform": platform(),
    "x-freecode-architecture": arch(),
    "x-freecode-device-label": deviceLabel(),
    "x-freecode-timezone": timeZone(),
    "x-freecode-installation": installationId(),
  }
}

// freecode reads the conversation off the request headers; magpie's
// chat.headers hook puts them there. Without one (a direct call), each request
// gets its own conversation, which is what the desktop does for a new chat.
function conversationOf(headers) {
  const get = (name) => {
    try {
      return headers instanceof Headers ? headers.get(name) : headers?.[name]
    } catch {
      return undefined
    }
  }
  const id = get("x-freecode-conversation") ?? ""
  const createdAt = Number(get("x-freecode-conversation-created-at"))
  if (typeof id === "string" && id !== "" && Number.isFinite(createdAt) && createdAt > 0) {
    return { id, createdAt }
  }
  return { id: randomUUID(), createdAt: Date.now() }
}

function seedModelOf(id, seed) {
  return {
    id,
    name: seed?.name ?? id,
    limit: { context: seed?.context ?? 200000, output: seed?.output ?? 32768 },
    tool_call: true,
    modalities: { input: ["text", "image"] },
    free: true,
    ...(seed?.tag ? { tag: seed.tag } : {}),
  }
}

// A small gate: at most `limit` of its callers run at once, the rest wait in
// arrival order. `acquire()` resolves with the release, which must be called
// exactly once — by a stream's end, or by an error on the way.
function createSlots(limit) {
  let active = 0
  const waiting = []
  const next = () => {
    if (active >= limit || waiting.length === 0) return
    active += 1
    const resolve = waiting.shift()
    resolve(() => {
      active -= 1
      next()
    })
  }
  return {
    acquire() {
      if (active < limit) {
        active += 1
        return Promise.resolve(() => {
          active -= 1
          next()
        })
      }
      return new Promise((resolve) => {
        waiting.push(resolve)
      })
    },
    get active() {
      return active
    },
    get queued() {
      return waiting.length
    },
  }
}

function deviceLabel() {
  if (platform() === "darwin") return "Free Code on macOS"
  if (platform() === "win32") return "Free Code on Windows"
  if (platform() === "linux") return "Free Code on Linux"
  return "Free Code"
}

function timeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC"
  } catch {
    return "UTC"
  }
}

// The app keeps its installation id in a file it writes on first run; without
// one, a stable id derived from the machine keeps the same value every run.
let cachedInstallation
function installationId() {
  if (cachedInstallation) return cachedInstallation
  try {
    const file = join(process.env.APPDATA ?? "", "freecode", "installation.json")
    const saved = JSON.parse(readFileSync(file, "utf8"))?.installationId
    if (typeof saved === "string" && /^h1_[a-f0-9]{64}$/.test(saved)) {
      cachedInstallation = saved
      return cachedInstallation
    }
  } catch {
    /* no app installed */
  }
  cachedInstallation = `h1_${createHash("sha256").update(`freecode:installation:${machineIdentity()}`).digest("hex")}`
  return cachedInstallation
}

async function getJson(account, url) {
  const access = accessOf(account)
  const res = await fetch(url, {
    headers: {
      authorization: `DPoP ${access}`,
      dpop: await dpopProof(dpopOf(account), "GET", url, access),
      accept: "application/json",
      ...clientHeaders(),
      "x-freecode-machine-identity": await machineIdentity(),
    },
    signal: AbortSignal.timeout(20_000),
  })
  const body = await res.json().catch(() => undefined)
  if (!res.ok) throw new Error(`freecode 回答 HTTP ${res.status}`)
  return body
}

/* ------------------------------------------------------------------ */
/* DPoP                                                                */
/* ------------------------------------------------------------------ */

async function newDpopKey() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey)
  return { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d }
}

async function dpopProof(privateJwk, htm, htu, accessToken) {
  if (!privateJwk?.d) throw new Error("DPoP key missing")
  const key = await crypto.subtle.importKey(
    "jwk",
    { kty: privateJwk.kty, crv: privateJwk.crv, x: privateJwk.x, y: privateJwk.y, d: privateJwk.d, ext: true },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  )
  const header = {
    typ: "dpop+jwt",
    alg: "ES256",
    jwk: { kty: privateJwk.kty, crv: privateJwk.crv, x: privateJwk.x, y: privateJwk.y },
  }
  const payload = {
    jti: base64url(randomBytes(16)),
    htm,
    htu,
    iat: Math.floor(Date.now() / 1000),
  }
  if (accessToken) payload.ath = base64url(createHash("sha256").update(accessToken).digest())
  const input = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    new TextEncoder().encode(input),
  )
  return `${input}.${base64url(signature)}`
}

/* ------------------------------------------------------------------ */
/* machine identity                                                    */
/* ------------------------------------------------------------------ */

const IDENTITY_VERSION = 1
const GENERIC_UUIDS = [
  "03000200040005000006000700080009",
  "00020003000400050006000700080009",
  "123456781234567890abcddeefaabbcc",
]

let cachedIdentity

function machineIdentity() {
  if (cachedIdentity) return cachedIdentity
  const snapshot = hardwareSnapshot()
  const strong = [snapshot.machineId, snapshot.system?.uuid].filter(Boolean)
  const quality = strong.length > 0 ? "strong" : snapshot.network.macAddresses.length > 0 ? "medium" : "weak"
  const components = compactObject({
    os_machine: componentHash("os_machine", snapshot.machineId),
    hardware_uuid: componentHash("hardware_uuid", snapshot.system.uuid),
    hardware_serial: componentHash("hardware_serial", snapshot.system.serial),
    hostname: componentHash("hostname", snapshot.os.hostname),
    system_shape: componentHash(
      "system_shape",
      stableJson({
        manufacturer: snapshot.system.manufacturer,
        model: snapshot.system.model,
        cpu: snapshot.cpu,
        platform: snapshot.os.platform,
        distro: snapshot.os.distro,
        arch: snapshot.os.arch,
        memoryBucketGiB: snapshot.runtime.memoryBucketGiB,
      }),
    ),
    mac: snapshot.network.macAddresses.slice(0, 8).map((value) => componentHash("mac", value)),
  })
  const fingerprint = sha256(`freecode:machine-fingerprint:v${IDENTITY_VERSION}\0${stableJson(snapshot)}`)
  cachedIdentity = Buffer.from(
    JSON.stringify({ v: IDENTITY_VERSION, f: fingerprint, q: quality, c: components }),
    "utf8",
  ).toString("base64url")
  return cachedIdentity
}

function hardwareSnapshot() {
  const info = platformHardware()
  const processors = cpus()
  const nics = networkInterfaces()
  const macs = Object.values(nics)
    .flat()
    .filter((entry) => entry && !entry.internal && validMac(entry.mac))
    .map((entry) => entry.mac.toLowerCase())
    .sort()
  return {
    machineId: info.machineId,
    system: info.system,
    cpu: {
      manufacturer: info.cpu.manufacturer || "",
      brand: info.cpu.brand || processors[0]?.model || "",
      cores: info.cpu.cores || processors.length,
      physicalCores: info.cpu.physicalCores || processors.length,
    },
    os: { platform: platform(), distro: info.os.distro, arch: arch(), hostname: hostname() },
    runtime: {
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      shell: shellName(),
      cpuCount: processors.length,
      memoryBucketGiB: memoryBucket(totalmem()),
    },
    network: { macAddresses: macs.slice(0, 8), interfaceCount: Object.keys(nics).length },
  }
}

function emptyHardware() {
  return {
    machineId: "",
    system: { manufacturer: "", model: "", serial: "", uuid: "" },
    cpu: { manufacturer: "", brand: "", cores: 0, physicalCores: 0 },
    os: { distro: "" },
  }
}

function platformHardware() {
  try {
    if (platform() === "win32") return windowsHardware(emptyHardware())
    if (platform() === "darwin") return macHardware(emptyHardware())
    return linuxHardware(emptyHardware())
  } catch {
    return emptyHardware()
  }
}

function windowsHardware(base) {
  const reg = (args) => {
    try {
      return execFileSync("reg", args, { encoding: "utf8", timeout: 6000, windowsHide: true })
    } catch {
      return ""
    }
  }
  const guid = (() => {
    const out = reg(["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"])
    const match = out.match(/MachineGuid\s+REG_\w+\s+([^\r\n]+)/)
    return match ? match[1].trim() : ""
  })()
  const script = [
    "$p=Get-CimInstance Win32_ComputerSystemProduct -ErrorAction SilentlyContinue",
    "$c=Get-CimInstance Win32_ComputerSystem -ErrorAction SilentlyContinue",
    "$b=Get-CimInstance Win32_BIOS -ErrorAction SilentlyContinue",
    "$x=Get-CimInstance Win32_Processor -ErrorAction SilentlyContinue|Select-Object -First 1",
    "[pscustomobject]@{Manufacturer=$c.Manufacturer;Model=$c.Model;Serial=$b.SerialNumber;Uuid=$p.UUID;CpuManufacturer=$x.Manufacturer;CpuBrand=$x.Name;Cores=$x.NumberOfLogicalProcessors;PhysicalCores=$x.NumberOfCores}|ConvertTo-Json -Compress",
  ].join(";")
  let cs = {}
  try {
    cs = JSON.parse(
      execFileSync("powershell", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
        encoding: "utf8",
        timeout: 12_000,
        windowsHide: true,
      }),
    )
  } catch {
    /* identity falls back to what reg gave */
  }
  return {
    machineId: guid,
    system: {
      manufacturer: cs.Manufacturer ?? "",
      model: cs.Model ?? "",
      serial: cs.Serial ?? "",
      uuid: cs.Uuid ?? "",
    },
    cpu: {
      manufacturer: cs.CpuManufacturer ?? "",
      brand: cs.CpuBrand ?? "",
      cores: nonNegative(cs.Cores),
      physicalCores: nonNegative(cs.PhysicalCores),
    },
    os: { distro: `win32 ${release()}` },
  }
}

function macHardware(base) {
  const run = (file, args) => {
    try {
      return execFileSync(file, args, { encoding: "utf8", timeout: 6000 }).trim()
    } catch {
      return ""
    }
  }
  const ioreg = run("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"])
  const pick = (key) => {
    const match = ioreg.match(new RegExp(`"${key}"\\s*=\\s*(?:<"([^"]+)">|"([^"]+)")`))
    return match ? (match[1] || match[2] || "") : ""
  }
  const uuid = pick("IOPlatformUUID")
  if (!uuid) return base
  const [brand = "", physical = "", logical = ""] = run("/usr/sbin/sysctl", [
    "-n",
    "machdep.cpu.brand_string",
    "hw.physicalcpu",
    "hw.logicalcpu",
  ]).split("\n")
  return {
    ...base,
    machineId: uuid,
    system: { manufacturer: "Apple Inc.", model: pick("model"), serial: pick("IOPlatformSerialNumber"), uuid },
    cpu: {
      manufacturer: "Apple Inc.",
      brand: brand.trim(),
      cores: nonNegative(logical) || nonNegative(physical),
      physicalCores: nonNegative(physical) || nonNegative(logical),
    },
    os: { distro: `macOS ${release()}` },
  }
}

function linuxHardware(base) {
  const machineId = readFirst(["/etc/machine-id", "/var/lib/dbus/machine-id"])
  const distro = readFirst(["/etc/os-release"])
    .split("\n")
    .find((line) => line.startsWith("PRETTY_NAME="))
    ?.slice("PRETTY_NAME=".length)
    .replace(/^['"]|['"]$/g, "") ?? `${platform()} ${release()}`
  return {
    ...base,
    machineId,
    system: { ...base.system },
    cpu: { ...base.cpu },
    os: { distro },
  }
}

function readFirst(paths) {
  for (const path of paths) {
    try {
      return readFileSync(path, "utf8").trim()
    } catch {
      /* next */
    }
  }
  return ""
}

function shellName() {
  const value = process.env.ComSpec || process.env.SHELL || ""
  return value.split(/[\\/]/).pop() ?? ""
}

function componentHash(type, value) {
  if (!value || value === "{}") return undefined
  return sha256(`freecode:machine-component:v${IDENTITY_VERSION}:${type}\0${value}`)
}

function sha256(value) {
  return createHash("sha256").update(value).digest("base64url")
}

function base64url(value) {
  return Buffer.from(value).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
      .join(",")}}`
  }
  return JSON.stringify(value)
}

function compactObject(value) {
  return Object.fromEntries(
    Object.entries(value).filter(([, item]) => (Array.isArray(item) ? item.length > 0 : Boolean(item))),
  )
}

function validMac(value) {
  return typeof value === "string" && !/^00(?::00){5}$/.test(value) && /^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/i.test(value)
}

function memoryBucket(bytes) {
  return Math.max(1, 2 ** Math.round(Math.log2(Math.max(1, bytes / 2 ** 30))))
}

function nonNegative(value) {
  const number = Number(value)
  return Number.isSafeInteger(number) && number >= 0 ? number : 0
}

/* ------------------------------------------------------------------ */
/* the desktop app's saved session (Windows, one-time import)           */
/* ------------------------------------------------------------------ */

function readDesktopSession() {
  if (platform() !== "win32") return undefined
  const home = process.env.USERPROFILE ?? ""
  if (home === "") return undefined
  const localStatePath = join(home, "AppData", "Roaming", "freecode-desktop", "Local State")
  const sessionPath = join(home, ".freecode", "native", "desktop", "session.json")
  let localState
  let session
  try {
    localState = JSON.parse(readFileSync(localStatePath, "utf8"))
    session = JSON.parse(readFileSync(sessionPath, "utf8"))
  } catch {
    return undefined
  }
  const wrapped = localState?.os_crypt?.encrypted_key
  const blob = session?.protectedSessionToken
  if (typeof wrapped !== "string" || typeof blob !== "string") return undefined
  try {
    const key = dpapiUnwrap(Buffer.from(wrapped, "base64").subarray(5))
    const raw = Buffer.from(blob, "base64")
    const nonce = raw.subarray(3, 15)
    const body = raw.subarray(15)
    const decipher = createDecipheriv("aes-256-gcm", key, nonce)
    decipher.setAuthTag(body.subarray(body.length - 16))
    const plain = Buffer.concat([decipher.update(body.subarray(0, body.length - 16)), decipher.final()])
    const parsed = JSON.parse(plain.toString("utf8").replace(/^fcv3:/, ""))
    if (typeof parsed?.refreshToken !== "string") return undefined
    return { refreshToken: parsed.refreshToken, dpopPrivateJwk: parsed.dpopPrivateJwk }
  } catch {
    return undefined
  }
}

function dpapiUnwrap(blob) {
  const script = [
    "Add-Type -AssemblyName System.Security",
    `$bytes = [Convert]::FromBase64String('${blob.toString("base64")}')`,
    "$plain = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, 'CurrentUser')",
    "[Convert]::ToBase64String($plain)",
  ].join(";")
  const out = execFileSync("powershell", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    timeout: 15_000,
    windowsHide: true,
  })
  return Buffer.from(out.trim(), "base64")
}

/* ------------------------------------------------------------------ */
/* small helpers                                                       */
/* ------------------------------------------------------------------ */

// A browser sign-in is kept as {type:"oauth", access, refresh, expires, dpop};
// an imported one as {type:"api", key, metadata:{refresh, expires, dpop}}. Both
// shapes read the same way here.
function accessOf(account) {
  const value = account?.access ?? account?.key
  return typeof value === "string" ? value : ""
}

function refreshOf(account) {
  const value = account?.refresh ?? account?.metadata?.refresh
  return typeof value === "string" ? value : ""
}

function dpopOf(account) {
  return account?.dpop ?? account?.metadata?.dpop
}

function expiresOf(account) {
  const value = Number(account?.expires ?? account?.metadata?.expires ?? 0)
  return Number.isFinite(value) ? value : 0
}

function expiredSoon(account) {
  const expires = expiresOf(account)
  return expires > 0 && expires - Date.now() < 60_000
}

function accountWith(account, tokens) {
  if (account?.type === "api") {
    return {
      ...account,
      key: tokens.access,
      metadata: { ...(account.metadata ?? {}), refresh: tokens.refresh, expires: tokens.expires },
    }
  }
  return { ...account, access: tokens.access, refresh: tokens.refresh, expires: tokens.expires }
}

function option(options, key) {
  if (!options || typeof options !== "object") return undefined
  const value = options[key]
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

function originOf(value) {
  if (typeof value !== "string") return undefined
  try {
    const url = new URL(value)
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined
    return url.origin
  } catch {
    return undefined
  }
}

function messageOf(error) {
  if (!error) return "未知错误"
  if (typeof error === "string") return error
  return error.message ?? String(error)
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
