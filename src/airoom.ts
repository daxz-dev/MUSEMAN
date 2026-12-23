// Multi-AI room — broadcast one message to several LLM models at once.
//
// Providers are user-supplied API keys (OpenAI-compatible endpoint,
// OpenRouter, Anthropic, Google Gemini) kept in this app's local
// storage on this device; every request goes straight from the shell
// to that provider's own HTTPS endpoint (the shell CSP already allows
// connect-src https:). Honest limit: api.openai.com does not send CORS
// headers to browser contexts, so a browser-direct call can be refused
// — the Test button surfaces that immediately; custom/proxy endpoints
// and OpenRouter/Gemini/Anthropic work.
//
// Shared context: every model answer is appended to one room history,
// and every model is prompted with that same history — its own lines
// as assistant, everyone else's lines prefixed [Name] as user-role
// context — so model A can read, comment on, or correct model B.
// Models never trigger each other spontaneously, so an infinite reply
// loop is structurally impossible; Max replies still caps how many
// model messages one broadcast or Discuss round may produce (quota
// guard), and @name narrows a broadcast to mentioned models only.
//
// Storage (localStorage "museman.airoom.v1"): providers, rooms with
// their local history (capped at MAX_MESSAGES), the open room id and
// composer defaults. Pure logic (migration, mentions, shared history,
// request building, error classification) is exported for
// tests/airoom.test.mjs; the UI lives in initAiRoom at the bottom.
import { t } from "./i18n";

export type AiProviderKind = "openai" | "openrouter" | "anthropic" | "gemini";

export interface AiProviderCfg {
  id: string;
  kind: AiProviderKind;
  label: string;
  baseUrl: string;
  apiKey: string;
  enabled: boolean;
  /** Known models: fetched from the provider or added by hand. */
  models: string[];
}

export interface AiMessage {
  id: string;
  at: number;
  role: "user" | "model" | "system";
  /** Display name: "You" for the user, the model name otherwise. */
  author: string;
  /** Model ref (`providerId::model`) when role === "model". */
  ref?: string;
  text: string;
  /** Auto-introduction line posted when the room starts. */
  intro?: boolean;
  /** @mention refs the user message targeted. */
  mentions?: string[];
  usage?: { prompt?: number; completion?: number } | null;
}

export interface AiRoom {
  id: string;
  title: string;
  createdAt: number;
  memberRefs: string[];
  mode: "sequential" | "parallel";
  maxTurns: number;
  /** False until the per-model intro round has run once. */
  introduced: boolean;
  messages: AiMessage[];
}

export interface AiRoomStore {
  version: 1;
  providers: AiProviderCfg[];
  rooms: AiRoom[];
  activeRoomId: string | null;
  defaults: { maxTurns: number; mode: "sequential" | "parallel" };
}

/** Provider-neutral chat message used by buildSharedHistory. */
export interface ChatMsg {
  role: "system" | "user" | "assistant";
  content: string;
}

export type AiErrorKind = "rate-limit" | "timeout" | "auth" | "network" | "other";

export const LS_AIROOM = "museman.airoom.v1";
/** Per-room history cap: localStorage is small, and the shared history
 *  sent to models only ever uses the last HISTORY_WINDOW messages. */
export const MAX_MESSAGES = 200;
export const HISTORY_WINDOW = 40;
export const REQUEST_TIMEOUT_MS = 60_000;
export const MAX_TURNS_CAP = 20;

export const DEFAULT_BASE_URLS: Record<AiProviderKind, string> = {
  openai: "https://api.openai.com/v1",
  openrouter: "https://openrouter.ai/api/v1",
  anthropic: "https://api.anthropic.com/v1",
  gemini: "https://generativelanguage.googleapis.com/v1beta",
};

export const KIND_LABELS: Record<AiProviderKind, string> = {
  openai: "OpenAI-compatible",
  openrouter: "OpenRouter",
  anthropic: "Anthropic",
  gemini: "Google Gemini",
};

export function uid(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function str(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}
export function migrateAiRoomStore(raw: unknown): AiRoomStore {
  const out: AiRoomStore = {
    version: 1, providers: [], rooms: [], activeRoomId: null,
    defaults: { maxTurns: 6, mode: "sequential" },
  };
  if (!raw || typeof raw !== "object") return out;
  const o = raw as Record<string, unknown>;
  if (Array.isArray(o.providers)) {
    for (const p of o.providers) {
      if (!p || typeof p !== "object") continue;
      const q = p as Record<string, unknown>;
      const kindRaw = str(q.kind);
      const kind: AiProviderKind =
        kindRaw === "openrouter" || kindRaw === "anthropic" || kindRaw === "gemini" ? kindRaw : "openai";
      out.providers.push({
        id: str(q.id) || uid("prov"),
        kind,
        label: str(q.label) || KIND_LABELS[kind],
        baseUrl: str(q.baseUrl) || DEFAULT_BASE_URLS[kind],
        apiKey: str(q.apiKey),
        enabled: q.enabled !== false,
        models: Array.isArray(q.models) ? q.models.filter((m): m is string => typeof m === "string") : [],
      });
    }
  }
  if (Array.isArray(o.rooms)) {
    for (const r of o.rooms) {
      if (!r || typeof r !== "object") continue;
      const q = r as Record<string, unknown>;
      const n = typeof q.maxTurns === "number" && Number.isFinite(q.maxTurns) ? q.maxTurns : 6;
      out.rooms.push({
        id: str(q.id) || uid("room"),
        title: str(q.title) || "AI room",
        createdAt: typeof q.createdAt === "number" ? q.createdAt : Date.now(),
        memberRefs: Array.isArray(q.memberRefs) ? q.memberRefs.filter((m): m is string => typeof m === "string") : [],
        mode: q.mode === "parallel" ? "parallel" : "sequential",
        maxTurns: Math.min(MAX_TURNS_CAP, Math.max(1, Math.round(n))),
        introduced: q.introduced === true,
        messages: Array.isArray(q.messages)
          ? q.messages.flatMap((m) => {
              if (!m || typeof m !== "object") return [];
              const x = m as Record<string, unknown>;
              const msg: AiMessage = {
                id: str(x.id) || uid("msg"),
                at: typeof x.at === "number" ? x.at : Date.now(),
                role: x.role === "model" || x.role === "system" ? x.role : "user",
                author: str(x.author) || "?",
                text: str(x.text),
              };
              if (typeof x.ref === "string") msg.ref = x.ref;
              if (x.intro === true) msg.intro = true;
              if (Array.isArray(x.mentions)) msg.mentions = x.mentions.filter((v): v is string => typeof v === "string");
              return [msg];
            }).slice(-MAX_MESSAGES)
          : [],
      });
    }
  }
  if (typeof o.activeRoomId === "string" && out.rooms.some((r) => r.id === o.activeRoomId)) {
    out.activeRoomId = o.activeRoomId;
  }
  if (o.defaults && typeof o.defaults === "object") {
    const d = o.defaults as Record<string, unknown>;
    if (typeof d.maxTurns === "number" && Number.isFinite(d.maxTurns)) {
      out.defaults.maxTurns = Math.min(MAX_TURNS_CAP, Math.max(1, Math.round(d.maxTurns)));
    }
    if (d.mode === "parallel") out.defaults.mode = "parallel";
  }
  return out;
}

// ---------- model refs & display names ----------

export function refOf(providerId: string, model: string): string {
  return `${providerId}::${model}`;
}

export function parseRef(ref: string): { providerId: string; model: string } {
  const i = ref.indexOf("::");
  return i < 0 ? { providerId: ref, model: "" } : { providerId: ref.slice(0, i), model: ref.slice(i + 2) };
}

/** Short display name: OpenRouter ids are vendor/model — show the
 *  model part only (the provider label stays next to it). */
export function modelDisplayName(model: string): string {
  const i = model.lastIndexOf("/");
  return i >= 0 && i < model.length - 1 ? model.slice(i + 1) : model;
}

export interface ModelCandidate {
  ref: string;
  /** Display name shown in the room. */
  name: string;
  /** Raw model id sent to the provider. */
  model: string;
  provider: AiProviderCfg;
}

/** Every model of every enabled provider, in stable provider order. */
export function allModels(store: AiRoomStore): ModelCandidate[] {
  const out: ModelCandidate[] = [];
  for (const p of store.providers) {
    if (!p.enabled) continue;
    for (const m of p.models) {
      out.push({ ref: refOf(p.id, m), name: modelDisplayName(m), model: m, provider: p });
    }
  }
  return out;
}

export function candidateByRef(store: AiRoomStore, ref: string): ModelCandidate | null {
  const { providerId, model } = parseRef(ref);
  const p = store.providers.find((x) => x.id === providerId);
  if (!p || !p.enabled || !p.models.includes(model)) return null;
  return { ref, name: modelDisplayName(model), model, provider: p };
}

export function memberName(store: AiRoomStore, ref: string): string {
  const c = candidateByRef(store, ref);
  if (c) return c.name;
  const { model } = parseRef(ref);
  return modelDisplayName(model || ref);
}
// ---------- @mentions ----------

function normalizeName(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/** Parse `@name` mentions in a broadcast. A mention matches a member
 *  when its normalized form is a prefix of the normalized display name
 *  or raw model id ("@gpt4o" hits "gpt-4o", "@claude" hits a
 *  claude-* member). Matched refs come back in member order (reply
 *  order stays deterministic); unmatched @words come back in text
 *  order so the UI can fail honestly instead of broadcasting to
 *  everyone by surprise. */
export function parseMentions(
  text: string,
  members: Array<{ ref: string; name: string; model: string }>,
): { refs: string[]; unmatched: string[] } {
  const words = [...text.matchAll(/@([\p{L}\p{N}][\p{L}\p{N}_.-]*)/gu)].map((m) => ({
    raw: m[0],
    needle: normalizeName(m[1]),
  }));
  const hits = (m: { name: string; model: string }) => {
    const dn = normalizeName(m.name);
    const mn = normalizeName(m.model);
    return words.some((w) => dn.startsWith(w.needle) || mn.startsWith(w.needle));
  };
  const refs = members.filter(hits).map((m) => m.ref);
  const unmatched = words
    .filter(
      (w) =>
        !members.some((m) => {
          const dn = normalizeName(m.name);
          const mn = normalizeName(m.model);
          return dn.startsWith(w.needle) || mn.startsWith(w.needle);
        }),
    )
    .map((w) => w.raw)
    .filter((raw, i, all) => all.indexOf(raw) === i);
  return { refs, unmatched };
}

// ---------- turn accounting ----------

/** Model messages since the last user message: the shared budget a
 *  broadcast or Discuss round spends from (Max replies). Intros are
 *  the room-start ritual and never count against the budget. */
export function turnsUsed(room: AiRoom): number {
  let n = 0;
  for (let i = room.messages.length - 1; i >= 0; i--) {
    const m = room.messages[i];
    if (m.role === "user") break;
    if (m.role === "model" && !m.intro) n++;
  }
  return n;
}

/** Who answers a broadcast: the mentioned members, or every member —
 *  capped at maxTurns so one turn can never spend more quota than the
 *  room allows. */
export function targetsFor(room: AiRoom, mentionedRefs: string[] | null): string[] {
  const base = mentionedRefs && mentionedRefs.length > 0
    ? room.memberRefs.filter((r) => mentionedRefs.includes(r))
    : [...room.memberRefs];
  return base.slice(0, Math.max(1, room.maxTurns));
}

// ---------- shared context ----------

function roomRules(name: string): string {
  return (
    `You are ${name}, one of several AI models in a shared discussion room with a human. ` +
    `Messages from the human arrive as user messages. Other models' answers are shown ` +
    `to you as user messages prefixed with [TheirName]; your own previous answers are ` +
    `your assistant messages. Answer the human; you may also agree with, correct or ` +
    `extend another model's answer when that helps. Be concise.`
  );
}

/** Build the provider-neutral history one member sees: the same
 *  shared room history for everyone, its own lines mapped to
 *  assistant, everyone else's lines prefixed [Name] as user-role
 *  context. Local system notes (errors, turn notices) never leave
 *  the device. */
export function buildSharedHistory(
  room: AiRoom, forRef: string, forName: string, window = HISTORY_WINDOW,
): ChatMsg[] {
  const out: ChatMsg[] = [{ role: "system", content: roomRules(forName) }];
  for (const m of room.messages.slice(-window)) {
    if (m.role === "user") out.push({ role: "user", content: m.text });
    else if (m.role === "model" && m.ref === forRef) out.push({ role: "assistant", content: m.text });
    else if (m.role === "model") out.push({ role: "user", content: `[${m.author}]: ${m.text}` });
  }
  return out;
}

/** First-message ritual: every member posts a one-line intro naming
 *  itself and its main expertise before the real answer round. */
export function introPrompt(name: string): string {
  return (
    `You are ${name}. In one short line, introduce yourself to the group: ` +
    `your model name and your main expertise ` +
    `(for example "GLM 5.3 — coding expert with a long context window"). ` +
    `Reply with the introduction line only.`
  );
}

export function discussPrompt(): string {
  return (
    `Discussion round: read the shared room history above and add your own take — ` +
    `agree, correct, or extend what the others said. One short message.`
  );
}

/** localStorage is small: keep the newest MAX_MESSAGES per room. */
export function trimMessages(messages: AiMessage[]): AiMessage[] {
  return messages.length > MAX_MESSAGES ? messages.slice(-MAX_MESSAGES) : messages;
}
// ---------- provider HTTP layer ----------

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Honest error classes for the UI: 429 -> rate-limit (fallback
 *  candidate), abort/timeout -> timeout, 401/403 -> auth, fetch
 *  TypeError -> network (incl. CORS refusals), everything else. */
export function classifyError(e: unknown): AiErrorKind {
  if (e instanceof HttpError) {
    if (e.status === 429) return "rate-limit";
    if (e.status === 401 || e.status === 403) return "auth";
    return "other";
  }
  if (e instanceof DOMException && (e.name === "TimeoutError" || e.name === "AbortError")) {
    return "timeout";
  }
  if (e instanceof TypeError) return "network";
  return "other";
}

function baseOf(p: AiProviderCfg): string {
  return (p.baseUrl || DEFAULT_BASE_URLS[p.kind]).replace(/\/+$/, "");
}

export interface BuiltRequest {
  url: string;
  init: RequestInit;
}

/** Build the chat-completion request for one provider kind without
 *  sending it (exported so tests can pin the four wire formats). */
export function buildChatRequest(
  provider: AiProviderCfg, model: string, msgs: ChatMsg[], maxTokens: number,
): BuiltRequest {
  const base = baseOf(provider);
  if (provider.kind === "anthropic") {
    const system = msgs.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
    const body: Record<string, unknown> = {
      model,
      max_tokens: Math.max(1, maxTokens),
      messages: msgs
        .filter((m) => m.role !== "system")
        .map((m) => ({ role: m.role, content: m.content })),
    };
    if (system) body.system = system;
    return {
      url: `${base}/messages`,
      init: {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": provider.apiKey,
          "anthropic-version": "2023-06-01",
          // Anthropic's official opt-in for direct browser calls.
          "anthropic-dangerous-direct-browser-access": "true",
        },
        body: JSON.stringify(body),
      },
    };
  }
  if (provider.kind === "gemini") {
    const system = msgs.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
    const body: Record<string, unknown> = {
      contents: msgs
        .filter((m) => m.role !== "system")
        .map((m) => ({
          role: m.role === "assistant" ? "model" : "user",
          parts: [{ text: m.content }],
        })),
      generationConfig: { maxOutputTokens: Math.max(1, maxTokens) },
    };
    if (system) body.systemInstruction = { parts: [{ text: system }] };
    return {
      url: `${base}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(provider.apiKey)}`,
      init: {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      },
    };
  }
  // openai + openrouter share the chat/completions wire format.
  return {
    url: `${base}/chat/completions`,
    init: {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${provider.apiKey}`,
      },
      body: JSON.stringify({ model, messages: msgs, max_tokens: Math.max(1, maxTokens) }),
    },
  };
}
function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function mkUsage(prompt: number | undefined, completion: number | undefined) {
  return prompt === undefined && completion === undefined ? null : { prompt, completion };
}

function textsOf(parts: unknown): string {
  if (!Array.isArray(parts)) return "";
  return parts
    .map((p) => (p && typeof p === "object" ? str((p as Record<string, unknown>).text) : ""))
    .filter(Boolean)
    .join("\n");
}

/** Parse a chat response into { text, usage } per provider kind. */
export function parseChatResponse(
  kind: AiProviderKind, json: unknown,
): { text: string; usage: { prompt?: number; completion?: number } | null } {
  const o = (json ?? {}) as Record<string, unknown>;
  if (kind === "anthropic") {
    const u = (o.usage ?? {}) as Record<string, unknown>;
    return {
      text: textsOf(o.content),
      usage: mkUsage(num(u.input_tokens), num(u.output_tokens)),
    };
  }
  if (kind === "gemini") {
    const cands = Array.isArray(o.candidates) ? o.candidates : [];
    const first = (cands[0] ?? {}) as Record<string, unknown>;
    const content = (first.content ?? {}) as Record<string, unknown>;
    const u = (o.usageMetadata ?? {}) as Record<string, unknown>;
    return {
      text: textsOf(content.parts),
      usage: mkUsage(num(u.promptTokenCount), num(u.candidatesTokenCount)),
    };
  }
  const choices = Array.isArray(o.choices) ? o.choices : [];
  const first = (choices[0] ?? {}) as Record<string, unknown>;
  const message = (first.message ?? {}) as Record<string, unknown>;
  const u = (o.usage ?? {}) as Record<string, unknown>;
  return {
    text: str(message.content),
    usage: mkUsage(num(u.prompt_tokens), num(u.completion_tokens)),
  };
}

/** Parse a model-list response per provider kind. */
export function parseModelsResponse(kind: AiProviderKind, json: unknown): string[] {
  const o = (json ?? {}) as Record<string, unknown>;
  if (kind === "gemini") {
    const arr = Array.isArray(o.models) ? o.models : [];
    return arr
      .map((m) => (m && typeof m === "object" ? str((m as Record<string, unknown>).name) : ""))
      .filter(Boolean)
      .map((n) => (n.startsWith("models/") ? n.slice(7) : n))
      .sort();
  }
  const arr = Array.isArray(o.data) ? o.data : [];
  return arr
    .map((m) => (m && typeof m === "object" ? str((m as Record<string, unknown>).id) : ""))
    .filter(Boolean)
    .sort();
}

function buildModelsRequest(provider: AiProviderCfg): BuiltRequest {
  const base = baseOf(provider);
  if (provider.kind === "anthropic") {
    return {
      url: `${base}/models`,
      init: {
        headers: {
          "x-api-key": provider.apiKey,
          "anthropic-version": "2023-06-01",
          "anthropic-dangerous-direct-browser-access": "true",
        },
      },
    };
  }
  if (provider.kind === "gemini") {
    return { url: `${base}/models?key=${encodeURIComponent(provider.apiKey)}`, init: {} };
  }
  return { url: `${base}/models`, init: { headers: { authorization: `Bearer ${provider.apiKey}` } } };
}

/** fetch + JSON + a real timeout and an externally stoppable signal
 *  (AbortSignal.any is newer than the ES2022 lib target, so the two
 *  signals are linked by hand). */
async function fetchJson(req: BuiltRequest, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
  const ctl = new AbortController();
  const timer = setTimeout(
    () => ctl.abort(new DOMException("Request timed out", "TimeoutError")),
    timeoutMs,
  );
  const onAbort = () => ctl.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) ctl.abort(signal.reason);
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    const res = await fetch(req.url, { ...req.init, signal: ctl.signal });
    const text = await res.text();
    if (!res.ok) {
      let snippet = "";
      try {
        const j = JSON.parse(text) as Record<string, unknown>;
        const err = (j.error ?? {}) as Record<string, unknown>;
        snippet = str(err.message) || str(j.message) || text.slice(0, 200);
      } catch {
        snippet = text.slice(0, 200);
      }
      throw new HttpError(res.status, `HTTP ${res.status}${snippet ? ` — ${snippet}` : ""}`);
    }
    return text ? (JSON.parse(text) as unknown) : {};
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onAbort);
  }
}

export async function listModels(provider: AiProviderCfg, timeoutMs = 20_000): Promise<string[]> {
  const json = await fetchJson(buildModelsRequest(provider), timeoutMs);
  return parseModelsResponse(provider.kind, json);
}

export async function callModel(
  provider: AiProviderCfg, model: string, msgs: ChatMsg[],
  opts: { maxTokens?: number; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<{ text: string; usage: { prompt?: number; completion?: number } | null }> {
  const req = buildChatRequest(provider, model, msgs, opts.maxTokens ?? 1024);
  const json = await fetchJson(req, opts.timeoutMs ?? REQUEST_TIMEOUT_MS, opts.signal);
  return parseChatResponse(provider.kind, json);
}
// ---------- UI (full page #panel-airoom) ----------

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&#39;");
}

/** Stable per-model accent color for author chips. */
function hashHue(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h % 360;
}

function timeHM(at: number): string {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function loadStore(): AiRoomStore {
  try {
    return migrateAiRoomStore(JSON.parse(localStorage.getItem(LS_AIROOM) || "{}"));
  } catch {
    return migrateAiRoomStore(null);
  }
}

async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch {
    // Fall through to the legacy path (insecure context / denied).
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  try {
    document.execCommand("copy");
  } catch {
    // Nothing more we can do; the toast stays honest by not firing.
  }
  ta.remove();
}

export function initAiRoom(toast: (m: string) => void) {
  const store = loadStore();
  const persist = () => {
    try {
      localStorage.setItem(LS_AIROOM, JSON.stringify(store));
    } catch {
      // Storage full/blocked: the session keeps working in memory.
    }
  };
  /** In-memory per-member runtime state, never persisted. */
  const memberState = new Map<string, "busy" | "limit">();
  let running = false;
  let stopCtl: AbortController | null = null;

  const active = (): AiRoom | null => store.rooms.find((r) => r.id === store.activeRoomId) ?? null;
  const status = (msg: string) => {
    $("airoom-status").textContent = msg;
  };

  /** One confirm modal for destructive actions, portaled to <body>
   *  (scrollable flex backdrop + margin:auto, see AGENTS.md). */
  function confirmModal(title: string, body: string, confirmLabel: string, onOk: () => void) {
    const backdrop = document.createElement("div");
    backdrop.className = "room-modal-backdrop";
    backdrop.innerHTML =
      `<div class="room-modal" role="dialog" aria-modal="true">` +
      `<h3>${esc(title)}</h3><p class="note">${esc(body)}</p>` +
      `<div class="room-modal-actions">` +
      `<button type="button" class="btn btn-secondary" data-x="cancel">${esc(t("cancel"))}</button>` +
      `<button type="button" class="btn btn-primary" data-x="ok">${esc(confirmLabel)}</button>` +
      `</div></div>`;
    document.body.appendChild(backdrop);
    const close = () => backdrop.remove();
    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) close();
    });
    backdrop.querySelector('[data-x="cancel"]')!.addEventListener("click", close);
    backdrop.querySelector('[data-x="ok"]')!.addEventListener("click", () => {
      close();
      onOk();
    });
  }

  function renderPill() {
    const provs = store.providers.filter((p) => p.enabled).length;
    $("airoom-conn-pill").textContent = t("airoomConnPill", { providers: provs, models: allModels(store).length });
  }

  function renderProviders() {
    const box = $("airoom-provider-list");
    box.innerHTML = "";
    if (store.providers.length === 0) {
      const p = document.createElement("p");
      p.className = "note room-empty-note";
      p.textContent = t("aiNoProviders");
      box.appendChild(p);
      return;
    }
    for (const p of store.providers) {
      const row = document.createElement("div");
      row.className = "airoom-provider";
      row.innerHTML =
        `<label class="airoom-provider-main">` +
        `<input type="checkbox" class="airoom-prov-toggle"${p.enabled ? " checked" : ""}>` +
        `<span class="airoom-provider-name">${esc(p.label)}</span>` +
        `<span class="airoom-kind">${esc(KIND_LABELS[p.kind])}</span>` +
        `<span class="note">${p.models.length} · ${p.apiKey ? "🔑" : "—"}</span>` +
        `</label>` +
        `<span class="airoom-provider-actions">` +
        `<button type="button" class="mini-btn" data-act="edit">${esc(t("aiEditProvider"))}</button>` +
        `<button type="button" class="mini-btn" data-act="del">${esc(t("delete"))}</button>` +
        `</span>`;
      row.querySelector<HTMLInputElement>(".airoom-prov-toggle")!.addEventListener("change", (e) => {
        p.enabled = (e.target as HTMLInputElement).checked;
        persist();
        renderAll();
      });
      row.querySelector('[data-act="edit"]')!.addEventListener("click", () => openProviderEditor(p));
      row.querySelector('[data-act="del"]')!.addEventListener("click", () => {
        confirmModal(p.label, t("aiConfirmDeleteProvider", { name: p.label }), t("delete"), () => {
          store.providers = store.providers.filter((x) => x.id !== p.id);
          // A deleted provider's models leave every room's checklist;
          // the room history itself is kept (it says who said what).
          for (const r of store.rooms) {
            r.memberRefs = r.memberRefs.filter((ref) => parseRef(ref).providerId !== p.id);
          }
          persist();
          renderAll();
          status(t("aiProviderDeleted", { name: p.label }));
        });
      });
      box.appendChild(row);
    }
  }

  function renderRooms() {
    const box = $("airoom-room-list");
    box.innerHTML = "";
    if (store.rooms.length === 0) {
      const p = document.createElement("p");
      p.className = "note room-empty-note";
      p.textContent = t("aiNoRooms");
      box.appendChild(p);
      return;
    }
    for (const r of store.rooms) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `room-item${r.id === store.activeRoomId ? " airoom-item-active" : ""}`;
      btn.innerHTML =
        `<strong>${esc(r.title)}</strong>` +
        `<span class="note">${r.memberRefs.length} ${esc(t("aiModels").toLowerCase())} · ${r.messages.length} msg</span>`;
      btn.addEventListener("click", () => {
        store.activeRoomId = r.id;
        persist();
        renderAll();
      });
      box.appendChild(btn);
    }
  }

  function renderCurrent() {
    const room = active();
    $("airoom-current-empty").classList.toggle("hidden", !!room);
    $("airoom-current-body").classList.toggle("hidden", !room);
    const list = $("airoom-member-list");
    list.innerHTML = "";
    if (!room) return;
    $("airoom-current-name").textContent = room.title;
    $<HTMLSelectElement>("airoom-mode").value = room.mode;
    $<HTMLInputElement>("airoom-max-turns").value = String(room.maxTurns);
    const models = allModels(store);
    if (models.length === 0) {
      const p = document.createElement("p");
      p.className = "note room-empty-note";
      p.textContent = t("aiNoModels");
      list.appendChild(p);
      return;
    }
    let lastProvider = "";
    for (const c of models) {
      if (c.provider.id !== lastProvider) {
        lastProvider = c.provider.id;
        const head = document.createElement("div");
        head.className = "airoom-member-group";
        head.textContent = c.provider.label;
        list.appendChild(head);
      }
      const row = document.createElement("label");
      row.className = "airoom-member";
      const st = memberState.get(c.ref);
      row.innerHTML =
        `<input type="checkbox" data-ref="${esc(c.ref)}"${room.memberRefs.includes(c.ref) ? " checked" : ""}>` +
        `<span class="ai-dot" style="--mc:hsl(${hashHue(c.ref)} 70% 45%)"></span>` +
        `<span class="airoom-member-name" title="${esc(c.model)}">${esc(c.name)}</span>` +
        (st === "busy" ? `<span class="airoom-member-st">${esc(t("aiStatusBusy"))}</span>` : "") +
        (st === "limit" ? `<span class="airoom-member-st airoom-member-limit">${esc(t("aiStatusLimit"))}</span>` : "");
      list.appendChild(row);
    }
  }

  function renderMessages() {
    const room = active();
    const box = $("airoom-messages");
    box.innerHTML = "";
    $("airoom-empty").classList.toggle("hidden", !room || room.messages.length > 0);
    if (!room) {
      renderTurn();
      return;
    }
    for (const m of room.messages) {
      const row = document.createElement("div");
      row.className =
        m.role === "user" ? "ai-msg ai-msg-user" : m.role === "system" ? "ai-msg ai-msg-system" : "ai-msg ai-msg-model";
      if (m.role === "model" && m.ref) row.style.setProperty("--mc", `hsl(${hashHue(m.ref)} 70% 45%)`);
      const badge = m.intro ? `<span class="ai-badge">${esc(t("aiIntroBadge"))}</span>` : "";
      const usage =
        m.usage && typeof m.usage.completion === "number"
          ? `<span class="ai-msg-usage">${m.usage.completion} tok</span>`
          : "";
      row.innerHTML =
        `<div class="ai-msg-head"><strong class="ai-msg-author">${esc(m.author)}</strong>${badge}${usage}` +
        `<span class="ai-msg-time">${esc(timeHM(m.at))}</span>` +
        (m.role === "model"
          ? `<button type="button" class="mini-btn ai-copy-btn">${esc(t("aiCopy"))}</button>`
          : "") +
        `</div><div class="ai-msg-body">${esc(m.text)}</div>`;
      row.querySelector(".ai-copy-btn")?.addEventListener("click", () => {
        void copyText(m.text).then(() => toast(t("aiCopied")));
      });
      box.appendChild(row);
    }
    box.scrollTop = box.scrollHeight;
    renderTurn();
  }

  function renderTurn() {
    const room = active();
    const el = $("airoom-turn");
    el.textContent = room ? t("aiTurnCounter", { used: turnsUsed(room), max: room.maxTurns }) : "";
  }

  function renderAll() {
    renderPill();
    renderProviders();
    renderRooms();
    renderCurrent();
    renderMessages();
  }

  // ---- provider editor modal (portaled to <body> like the room
  // modal: an inert #app can never trap it). Save is explicit; the
  // connection test only reports, "Fetch model list" replaces the
  // known models — never both silently, like the Supabase setup. ----
  function openProviderEditor(existing: AiProviderCfg | null) {
    const draft: AiProviderCfg = existing
      ? { ...existing, models: [...existing.models] }
      : {
          id: uid("prov"), kind: "openrouter", label: "",
          baseUrl: DEFAULT_BASE_URLS.openrouter, apiKey: "", enabled: true, models: [],
        };
    const backdrop = document.createElement("div");
    backdrop.className = "room-modal-backdrop";
    backdrop.innerHTML =
      `<div class="room-modal airoom-modal" role="dialog" aria-modal="true" aria-labelledby="aipe-title">` +
      `<h3 id="aipe-title">${esc(existing ? t("aiEditProvider") : t("aiAddProvider"))}</h3>` +
      `<label class="field-label" for="aipe-kind">${esc(t("aiProviderKind"))}</label>` +
      `<select id="aipe-kind">` +
      (["openrouter", "openai", "anthropic", "gemini"] as AiProviderKind[])
        .map((k) => `<option value="${k}"${k === draft.kind ? " selected" : ""}>${esc(KIND_LABELS[k])}</option>`)
        .join("") +
      `</select>` +
      `<label class="field-label" for="aipe-label">${esc(t("aiProviderName"))}</label>` +
      `<input id="aipe-label" type="text" autocomplete="off" placeholder="${esc(t("aiProviderNamePh"))}" value="${esc(draft.label)}">` +
      `<label class="field-label" for="aipe-base">${esc(t("aiProviderBaseUrl"))}</label>` +
      `<input id="aipe-base" type="text" autocomplete="off" spellcheck="false" value="${esc(draft.baseUrl)}">` +
      `<label class="field-label" for="aipe-key">${esc(t("aiProviderKey"))}</label>` +
      `<div class="room-key-row">` +
      `<input id="aipe-key" type="password" autocomplete="off" spellcheck="false" value="${esc(draft.apiKey)}">` +
      `<button id="aipe-show" type="button" class="btn btn-secondary">${esc(t("roomShow"))}</button>` +
      `</div>` +
      `<div class="row-gap">` +
      `<button id="aipe-test" type="button" class="btn btn-secondary">${esc(t("aiTestConn"))}</button>` +
      `<button id="aipe-fetch" type="button" class="btn btn-secondary">${esc(t("aiFetchModels"))}</button>` +
      `</div>` +
      `<p id="aipe-status" class="note" aria-live="polite"></p>` +
      `<label class="field-label">${esc(t("aiModels"))}</label>` +
      `<div id="aipe-models" class="aipe-models"></div>` +
      `<input id="aipe-manual" type="text" autocomplete="off" spellcheck="false" placeholder="${esc(t("aiManualModelPh"))}">` +
      `<div class="room-modal-actions">` +
      `<button type="button" class="btn btn-secondary" data-x="cancel">${esc(t("cancel"))}</button>` +
      `<button type="button" class="btn btn-primary" data-x="save">${esc(t("save"))}</button>` +
      `</div></div>`;
    document.body.appendChild(backdrop);

    const q = <T extends HTMLElement>(sel: string) => backdrop.querySelector(sel) as T;
    const close = () => backdrop.remove();
    const kindSel = q<HTMLSelectElement>("#aipe-kind");
    const baseInput = q<HTMLInputElement>("#aipe-base");
    let baseTouched = existing !== null;
    baseInput.addEventListener("input", () => {
      baseTouched = true;
    });
    kindSel.addEventListener("change", () => {
      // Follow the kind's default endpoint until the user types their
      // own; never clobber a typed URL on a kind flip.
      if (!baseTouched) baseInput.value = DEFAULT_BASE_URLS[kindSel.value as AiProviderKind];
    });
    q<HTMLButtonElement>("#aipe-show").addEventListener("click", () => {
      const k = q<HTMLInputElement>("#aipe-key");
      k.type = k.type === "password" ? "text" : "password";
      q<HTMLButtonElement>("#aipe-show").textContent = k.type === "password" ? t("roomShow") : t("roomHide");
    });
    const collect = (): AiProviderCfg => {
      const kind = kindSel.value as AiProviderKind;
      return {
        ...draft,
        kind,
        label: q<HTMLInputElement>("#aipe-label").value.trim() || KIND_LABELS[kind],
        baseUrl: baseInput.value.trim() || DEFAULT_BASE_URLS[kind],
        apiKey: q<HTMLInputElement>("#aipe-key").value.trim(),
      };
    };
    const renderEditorModels = () => {
      const box = q("#aipe-models");
      box.innerHTML = "";
      if (draft.models.length === 0) {
        const p = document.createElement("p");
        p.className = "note";
        p.textContent = t("aiNoModels");
        box.appendChild(p);
        return;
      }
      for (const m of draft.models) {
        const chip = document.createElement("span");
        chip.className = "ai-chip";
        chip.title = m;
        chip.innerHTML = `${esc(modelDisplayName(m))}<button type="button" aria-label="×">×</button>`;
        chip.querySelector("button")!.addEventListener("click", () => {
          draft.models = draft.models.filter((x) => x !== m);
          renderEditorModels();
        });
        box.appendChild(chip);
      }
    };
    renderEditorModels();
    q<HTMLInputElement>("#aipe-manual").addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      const input = q<HTMLInputElement>("#aipe-manual");
      const v = input.value.trim();
      if (v && !draft.models.includes(v)) {
        draft.models.push(v);
        draft.models.sort();
        renderEditorModels();
      }
      input.value = "";
    });
    const runFetch = async (replace: boolean) => {
      const st = q("#aipe-status");
      st.textContent = replace ? t("aiFetchingModels") : t("aiTesting");
      try {
        const models = await listModels(collect());
        if (replace) {
          draft.models = models;
          renderEditorModels();
          st.textContent = t("aiModelsFetched", { n: models.length });
        } else {
          st.textContent = t("aiTestOk", { n: models.length });
        }
      } catch (e) {
        st.textContent = t("aiTestFail", { error: e instanceof Error ? e.message : String(e) });
      }
    };
    q<HTMLButtonElement>("#aipe-test").addEventListener("click", () => void runFetch(false));
    q<HTMLButtonElement>("#aipe-fetch").addEventListener("click", () => void runFetch(true));
    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) close();
    });
    backdrop.querySelector('[data-x="cancel"]')!.addEventListener("click", close);
    backdrop.querySelector('[data-x="save"]')!.addEventListener("click", () => {
      const cfg = collect();
      const i = store.providers.findIndex((p) => p.id === cfg.id);
      if (i >= 0) store.providers[i] = cfg;
      else store.providers.push(cfg);
      persist();
      close();
      renderAll();
      status(t("aiProviderSaved", { name: cfg.label }));
    });
  }

  // ---- room actions ----
  function createRoom() {
    const input = $<HTMLInputElement>("airoom-new-title");
    const title = input.value.trim();
    if (!title) {
      status(t("aiNeedTitle"));
      return;
    }
    const room: AiRoom = {
      id: uid("room"), title, createdAt: Date.now(),
      // Sensible default: a new room inherits the open room's ticked
      // models so a follow-up room is one click away.
      memberRefs: [...(active()?.memberRefs ?? [])],
      mode: store.defaults.mode, maxTurns: store.defaults.maxTurns,
      introduced: false, messages: [],
    };
    store.rooms.push(room);
    store.activeRoomId = room.id;
    input.value = "";
    persist();
    renderAll();
    status(t("aiRoomCreated", { title }));
  }

  function applyRoomSettings() {
    const room = active();
    if (!room) return;
    room.memberRefs = Array.from(
      $("airoom-member-list").querySelectorAll<HTMLInputElement>("input[type=checkbox]:checked"),
    ).map((cb) => cb.dataset.ref ?? "").filter(Boolean);
    room.mode = $<HTMLSelectElement>("airoom-mode").value === "parallel" ? "parallel" : "sequential";
    const n = Number($<HTMLInputElement>("airoom-max-turns").value);
    if (Number.isFinite(n)) room.maxTurns = Math.min(MAX_TURNS_CAP, Math.max(1, Math.round(n)));
    store.defaults.mode = room.mode;
    store.defaults.maxTurns = room.maxTurns;
    persist();
    renderAll();
    status(t("aiRoomSaved"));
  }

  function addMsg(room: AiRoom, msg: AiMessage) {
    room.messages.push(msg);
    room.messages = trimMessages(room.messages);
    persist();
    renderMessages();
  }

  function errorText(name: string, e: unknown): string {
    const kind = classifyError(e);
    if (kind === "rate-limit") return t("aiErrRateLimit", { name });
    if (kind === "timeout") return t("aiErrTimeout", { name });
    if (kind === "auth") return t("aiErrAuth", { name, code: e instanceof HttpError ? e.status : 0 });
    return t("aiErrOther", { name, error: e instanceof Error ? e.message : String(e) });
  }

  /** One member answers (or fails honestly): the shared history is
   *  built at call time, so in sequential mode a later model really
   *  reads what the earlier models just said. A rate-limited model is
   *  chipped and skipped; the rest of the run continues. */
  async function callOne(room: AiRoom, ref: string, extraUser: string | null, intro: boolean) {
    const c = candidateByRef(store, ref);
    if (!c) return;
    memberState.set(ref, "busy");
    renderCurrent();
    status(t("aiSending", { name: c.name }));
    try {
      const history = buildSharedHistory(room, ref, c.name);
      if (extraUser) history.push({ role: "user", content: extraUser });
      const res = await callModel(c.provider, c.model, history, {
        maxTokens: intro ? 120 : 1024,
        signal: stopCtl?.signal,
      });
      memberState.delete(ref);
      addMsg(room, {
        id: uid("msg"), at: Date.now(), role: "model", author: c.name, ref,
        text: res.text.trim() || "(empty)",
        ...(intro ? { intro: true } : {}),
        usage: res.usage,
      });
    } catch (e) {
      if (stopCtl?.signal.aborted) {
        // A user stop is never an error row.
        memberState.delete(ref);
        return;
      }
      if (classifyError(e) === "rate-limit") memberState.set(ref, "limit");
      else memberState.delete(ref);
      addMsg(room, { id: uid("msg"), at: Date.now(), role: "system", author: "system", text: errorText(c.name, e) });
    }
  }

  async function runModels(room: AiRoom, refs: string[], extraUser: (ref: string) => string | null, intro = false) {
    if (room.mode === "parallel" && !intro) {
      // Parallel: everyone gets the same history snapshot, answers
      // arrive independently and append as they settle.
      await Promise.allSettled(refs.map((ref) => callOne(room, ref, extraUser(ref), false)));
      return;
    }
    // Sequential (and intros, always): each model hears the previous
    // answers, so names/expertise and arguments line up.
    for (const ref of refs) {
      if (stopCtl?.signal.aborted) break;
      await callOne(room, ref, extraUser(ref), intro);
    }
  }

  /** Intro completion is derived from the actual history (an intro
   *  message per member), so a stopped round and a member ticked
   *  later both get their intro on the next send. The `introduced`
   *  flag stays as the fast path for a fully-seated room. */
  async function runIntros(room: AiRoom, pending: string[]) {
    if (pending.length === 0) {
      room.introduced = true;
      persist();
      return;
    }
    status(t("aiIntroRunning"));
    await runModels(room, pending, (ref) => introPrompt(memberName(store, ref)), true);
    if (!stopCtl?.signal.aborted) {
      room.introduced = true;
      persist();
    }
  }

  async function send() {
    const room = active();
    if (!room) {
      status(t("aiNeedRoom"));
      return;
    }
    if (running) return;
    const input = $<HTMLTextAreaElement>("airoom-input");
    const text = input.value.trim();
    if (!text) {
      status(t("aiNeedText"));
      return;
    }
    if (room.memberRefs.length === 0) {
      status(t("aiNeedMembers"));
      return;
    }
    const members = room.memberRefs.map((ref) => ({
      ref,
      name: memberName(store, ref),
      model: parseRef(ref).model,
    }));
    const mentions = parseMentions(text, members);
    if (mentions.unmatched.length > 0) {
      status(t("aiMentionNoMatch", { name: mentions.unmatched.join(", ") }));
      return;
    }
    if (turnsUsed(room) >= room.maxTurns) {
      status(t("aiTurnLimit", { max: room.maxTurns }));
      return;
    }
    input.value = "";
    running = true;
    stopCtl = new AbortController();
    syncRunButtons();
    addMsg(room, {
      id: uid("msg"), at: Date.now(), role: "user", author: t("aiYou"), text,
      ...(mentions.refs.length > 0 ? { mentions: mentions.refs } : {}),
    });
    try {
      const pendingIntros = room.memberRefs.filter(
        (ref) => !room.messages.some((m) => m.intro && m.ref === ref),
      );
      if (!room.introduced || pendingIntros.length > 0) await runIntros(room, pendingIntros);
      const targets = targetsFor(room, mentions.refs.length > 0 ? mentions.refs : null);
      if (mentions.refs.length === 0 && targets.length < room.memberRefs.length) {
        status(t("aiTurnCapped", { n: targets.length }));
      }
      await runModels(room, targets, () => null);
      status(stopCtl.signal.aborted ? t("aiCancelled") : "");
    } finally {
      running = false;
      stopCtl = null;
      syncRunButtons();
      renderAll();
    }
  }

  async function discuss() {
    const room = active();
    if (!room) {
      status(t("aiNeedRoom"));
      return;
    }
    if (running) return;
    if (room.memberRefs.length === 0) {
      status(t("aiNeedMembers"));
      return;
    }
    if (turnsUsed(room) >= room.maxTurns) {
      status(t("aiTurnLimit", { max: room.maxTurns }));
      return;
    }
    running = true;
    stopCtl = new AbortController();
    syncRunButtons();
    try {
      // One round, bounded by the remaining Max-replies budget: the
      // models comment on the shared history, never on a timer.
      const budget = Math.max(1, room.maxTurns - turnsUsed(room));
      const refs = room.memberRefs.slice(0, budget);
      if (refs.length < room.memberRefs.length) status(t("aiTurnCapped", { n: refs.length }));
      await runModels(room, refs, () => discussPrompt());
      status(stopCtl.signal.aborted ? t("aiCancelled") : "");
    } finally {
      running = false;
      stopCtl = null;
      syncRunButtons();
      renderAll();
    }
  }

  function syncRunButtons() {
    $("airoom-stop").classList.toggle("hidden", !running);
    $<HTMLButtonElement>("airoom-send").disabled = running;
    $<HTMLButtonElement>("airoom-discuss").disabled = running;
  }

  // ---- wiring ----
  $("airoom-add-provider").addEventListener("click", () => openProviderEditor(null));
  $("airoom-create").addEventListener("click", createRoom);
  $("airoom-apply").addEventListener("click", applyRoomSettings);
  $("airoom-delete").addEventListener("click", () => {
    const room = active();
    if (!room) return;
    confirmModal(room.title, t("aiConfirmDeleteRoom", { title: room.title }), t("delete"), () => {
      store.rooms = store.rooms.filter((r) => r.id !== room.id);
      if (store.activeRoomId === room.id) store.activeRoomId = store.rooms[0]?.id ?? null;
      persist();
      renderAll();
      status(t("aiRoomDeleted", { title: room.title }));
    });
  });
  // Member ticks apply immediately (an explicit gesture, like the
  // Select-all links); mode/Max-replies apply on the Save button.
  $("airoom-member-list").addEventListener("change", applyRoomSettings);
  $("airoom-members-all").addEventListener("click", () => setAllMembers(true));
  $("airoom-members-none").addEventListener("click", () => setAllMembers(false));
  $("airoom-send").addEventListener("click", () => void send());
  $("airoom-discuss").addEventListener("click", () => void discuss());
  $("airoom-stop").addEventListener("click", () => stopCtl?.abort());
  $("airoom-clear").addEventListener("click", () => {
    const room = active();
    if (!room) return;
    confirmModal(room.title, t("aiConfirmClear"), t("aiClearChat"), () => {
      room.messages = [];
      room.introduced = false;
      persist();
      renderAll();
      status(t("aiCleared"));
    });
  });
  $("airoom-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void send();
    }
  });

  function setAllMembers(on: boolean) {
    $("airoom-member-list")
      .querySelectorAll<HTMLInputElement>("input[type=checkbox]")
      .forEach((cb) => {
        cb.checked = on;
      });
    applyRoomSettings();
  }

  renderAll();
}