// Multi-profile session switcher — a model-selector-style dropdown in
// the topbar.
//
// Every saved account endpoint appears with an honest live status
// derived from the snapshot stream: Active (session loaded), Busy
// (agent working), Limit (weekly usage maxed, or a 429/timeout was
// reported within LIMIT_COOLDOWN_MS), Sleep, Sign-in?, Idle. Nothing
// is estimated beyond what the snapshot already carries.
//
// Seamless context preservation: switching accounts on desktop only
// hides the native webview, so the on-screen chat is never reset by a
// switch. On top of that the switcher keeps a per-profile context
// journal in localStorage ("museman.switcher.v1") — the last page URL
// plus snapshot transcripts the user pastes — so working context also
// survives account sleep (webview destroyed) and app restarts. The
// journal is capped and never leaves the device.
//
// Fallback: reportSessionError(accountId, "rate-limit" | "timeout")
// marks the profile Limited and offers a one-click switch — or an
// automatic switch when the user enabled it — to the next profile
// that is still Active. Other features report through the
// "museman:session-error" DOM event, so nothing imports this module.
//
// Pure logic (migration, status derivation, fallback target picking)
// is exported for tests/profileswitcher.test.mjs.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { t } from "./i18n";

export interface SwitcherAccount {
  id: string;
  name: string;
  sleeping: boolean;
  active?: boolean;
  sessionStatus?: string;
  lastUrl?: string | null;
  agentStatus?: unknown;
  agent_status?: unknown;
  weeklyUsedPct?: number | null;
}

export type ProfileStatus = "active" | "busy" | "limit" | "sleep" | "signin" | "idle";

export interface ContextMessage {
  role: string;
  text: string;
  at: number;
}

export interface ProfileContext {
  url: string | null;
  note: string;
  transcript: ContextMessage[];
  updatedAt: number;
}

export interface SwitcherStore {
  version: 1;
  autoSwitch: boolean;
  /** accountId -> unix ms when a 429/timeout was last reported. */
  limits: Record<string, number>;
  contexts: Record<string, ProfileContext>;
}

export const LS_SWITCHER = "museman.switcher.v1";
export const LIMIT_COOLDOWN_MS = 30 * 60_000;
export const MAX_TRANSCRIPT = 50;

export function migrateSwitcherStore(raw: unknown): SwitcherStore {
  const out: SwitcherStore = { version: 1, autoSwitch: false, limits: {}, contexts: {} };
  if (!raw || typeof raw !== "object") return out;
  const o = raw as Record<string, unknown>;
  out.autoSwitch = o.autoSwitch === true;
  if (o.limits && typeof o.limits === "object") {
    for (const [k, v] of Object.entries(o.limits as Record<string, unknown>)) {
      if (typeof v === "number" && Number.isFinite(v)) out.limits[k] = v;
    }
  }
  if (o.contexts && typeof o.contexts === "object") {
    for (const [k, v] of Object.entries(o.contexts as Record<string, unknown>)) {
      if (!v || typeof v !== "object") continue;
      const c = v as Record<string, unknown>;
      out.contexts[k] = {
        url: typeof c.url === "string" ? c.url : null,
        note: typeof c.note === "string" ? c.note : "",
        transcript: Array.isArray(c.transcript)
          ? c.transcript
              .flatMap((m): ContextMessage[] => {
                if (!m || typeof m !== "object") return [];
                const x = m as Record<string, unknown>;
                if (typeof x.text !== "string" || !x.text) return [];
                return [{
                  role: typeof x.role === "string" ? x.role : "snapshot",
                  text: x.text,
                  at: typeof x.at === "number" ? x.at : 0,
                }];
              })
              .slice(-MAX_TRANSCRIPT)
          : [],
        updatedAt: typeof c.updatedAt === "number" ? c.updatedAt : 0,
      };
    }
  }
  return out;
}
/** Normalize the agent-radar field into the hub's status kinds. */
export function agentKindOf(a: SwitcherAccount): string | null {
  const raw = a.agentStatus ?? a.agent_status ?? null;
  let s: string | null = null;
  if (typeof raw === "string") s = raw;
  else if (raw && typeof raw === "object") {
    const o = raw as Record<string, unknown>;
    const v = o.status ?? o.kind ?? o.state;
    if (typeof v === "string") s = v;
  }
  if (!s) return null;
  const key = s.trim().toLowerCase().replaceAll("_", "-").replaceAll(" ", "-");
  if (key === "working" || key === "running" || key === "busy") return "working";
  if (key === "done" || key === "complete" || key === "completed" || key === "finished") return "done";
  if (key === "stuck") return "stuck";
  if (key === "waiting-approval" || key === "approval" || key === "waiting") return "waiting-approval";
  return null;
}

/** The dropdown's honest six states, most actionable first. A limit
 *  report older than the cooldown expires on its own. */
export function profileStatus(
  a: SwitcherAccount, limits: Record<string, number>, nowMs: number,
): ProfileStatus {
  if (a.sleeping) return "sleep";
  const lim = limits[a.id];
  if (typeof lim === "number" && nowMs - lim < LIMIT_COOLDOWN_MS) return "limit";
  if (typeof a.weeklyUsedPct === "number" && a.weeklyUsedPct >= 100) return "limit";
  if (agentKindOf(a) === "working") return "busy";
  if (a.sessionStatus === "active") return "active";
  if (a.sessionStatus === "may-need-sign-in") return "signin";
  return "idle";
}

export function statusI18nKey(s: ProfileStatus): string {
  return s === "active" ? "swActive"
    : s === "busy" ? "swBusy"
    : s === "limit" ? "swLimit"
    : s === "sleep" ? "swSleep"
    : s === "signin" ? "swSignin"
    : "swIdle";
}

export function statusMark(s: ProfileStatus): string {
  return s === "active" ? "●"
    : s === "busy" ? "◐"
    : s === "limit" ? "▲"
    : s === "sleep" ? "☾"
    : s === "signin" ? "?"
    : "○";
}

/** The fallback target: the profile right after `currentId` in list
 *  order (wrapping, like the Ctrl+Tab cycler) that is still Active —
 *  session loaded, awake, not limited. When no awake profile
 *  qualifies, a sleeping-but-active one may be woken by
 *  switch_account. Null when nothing is usable: the UI says so. */
export function nextActiveProfile(
  accounts: SwitcherAccount[], currentId: string | null,
  limits: Record<string, number>, nowMs: number,
): SwitcherAccount | null {
  const pick = (allowSleep: boolean): SwitcherAccount | null => {
    const idx = accounts.findIndex((a) => a.id === currentId);
    for (let i = 0; i < accounts.length; i++) {
      const a = accounts[(idx + 1 + i) % accounts.length];
      if (a.id === currentId) continue;
      if (!allowSleep && a.sleeping) continue;
      const probe = allowSleep ? { ...a, sleeping: false } : a;
      if (profileStatus(probe, limits, nowMs) === "active") return a;
    }
    return null;
  };
  return pick(false) ?? pick(true);
}

export function appendTranscript(
  ctx: ProfileContext, role: string, text: string, now: number,
): ProfileContext {
  ctx.transcript.push({ role, text, at: now });
  if (ctx.transcript.length > MAX_TRANSCRIPT) ctx.transcript = ctx.transcript.slice(-MAX_TRANSCRIPT);
  ctx.updatedAt = now;
  return ctx;
}

export function limitRemainingMs(limits: Record<string, number>, id: string, nowMs: number): number {
  const lim = limits[id];
  if (typeof lim !== "number") return 0;
  return Math.max(0, LIMIT_COOLDOWN_MS - (nowMs - lim));
}

// ---------- UI (dropdown in #topbar) ----------

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&#39;");
}

function loadStore(): SwitcherStore {
  try {
    return migrateSwitcherStore(JSON.parse(localStorage.getItem(LS_SWITCHER) || "{}"));
  } catch {
    return migrateSwitcherStore(null);
  }
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Legacy path below.
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

export function initProfileSwitcher(
  getAccounts: () => SwitcherAccount[],
  toast: (m: string) => void,
) {
  const slot = $("profile-switcher");
  if (!slot) return;
  const store = loadStore();
  const persist = () => {
    try {
      localStorage.setItem(LS_SWITCHER, JSON.stringify(store));
    } catch {
      // Storage unavailable: state stays in memory.
    }
  };

  slot.innerHTML =
    `<button type="button" id="switcher-btn" class="switcher-btn" aria-haspopup="true" aria-expanded="false"` +
    ` data-i18n-aria="switcherLabel" aria-label="${esc(t("switcherLabel"))}">` +
    `<span class="switcher-dot sw-dot-idle" id="switcher-dot">○</span>` +
    `<span class="switcher-name" id="switcher-name">Museman</span>` +
    `<svg viewBox="0 0 24 24" class="switcher-chev" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>` +
    `</button>` +
    `<div id="switcher-menu" class="switcher-menu hidden" role="menu"></div>` +
    `<div id="switcher-fallback" class="switcher-fallback hidden" role="alert"></div>`;

  const btn = $<HTMLButtonElement>("switcher-btn");
  const menu = $("switcher-menu");
  const fallback = $("switcher-fallback");
  let menuOpen = false;

  function closeMenu() {
    menuOpen = false;
    menu.classList.add("hidden");
    btn.setAttribute("aria-expanded", "false");
  }

  function refresh() {
    const accounts = getAccounts();
    const current = accounts.find((a) => a.active) ?? null;
    const st: ProfileStatus = current ? profileStatus(current, store.limits, Date.now()) : "idle";
    const dot = $("switcher-dot");
    dot.className = `switcher-dot sw-dot-${st}`;
    dot.textContent = statusMark(st);
    dot.title = t(statusI18nKey(st));
    $("switcher-name").textContent = current ? current.name : "Museman";
    if (menuOpen) renderMenu();
  }

  function renderMenu() {
    const accounts = getAccounts();
    const now = Date.now();
    const rows = accounts
      .map((a) => {
        const st = profileStatus(a, store.limits, now);
        const ctx = store.contexts[a.id];
        const ctxCount = (ctx?.transcript.length ?? 0) + (ctx?.note ? 1 : 0);
        const limLeft = limitRemainingMs(store.limits, a.id, now);
        return (
          `<div class="switcher-row${a.active ? " switcher-row-active" : ""}" data-id="${esc(a.id)}" role="menuitem" tabindex="0">` +
          `<span class="switcher-dot sw-dot-${st}">${statusMark(st)}</span>` +
          `<span class="switcher-row-main">` +
          `<span class="switcher-row-name">${esc(a.name)}</span>` +
          `<span class="switcher-row-meta">` +
          `<span class="switcher-chip sw-chip-${st}">${esc(t(statusI18nKey(st)))}${st === "limit" && limLeft > 0 ? ` ${Math.ceil(limLeft / 60000)}m` : ""}</span>` +
          (ctxCount > 0 ? `<span class="switcher-chip switcher-chip-ctx">💾 ${esc(t("swContextCount", { n: ctxCount }))}</span>` : "") +
          `</span></span>` +
          `<span class="switcher-row-actions">` +
          `<button type="button" class="mini-btn" data-act="ctx" title="${esc(t("swContext"))}">📄</button>` +
          `<button type="button" class="mini-btn" data-act="snap" title="${esc(t("swSaveSnapshot"))}">💾</button>` +
          `<button type="button" class="mini-btn" data-act="limit" title="${esc(t("swReportLimit"))}">⚠</button>` +
          `</span></div>`
        );
      })
      .join("");
    menu.innerHTML =
      `<div class="switcher-menu-head">` +
      `<strong>${esc(t("switcherProfiles"))}</strong>` +
      `<label class="switcher-auto">` +
      `<input type="checkbox" id="switcher-auto"${store.autoSwitch ? " checked" : ""}>` +
      `<span>${esc(t("switcherAutoSwitch"))}</span></label>` +
      `</div>` +
      `<div class="switcher-list">${rows || `<p class="note switcher-empty">${esc(t("switcherEmpty"))}</p>`}</div>`;
    menu.querySelector<HTMLInputElement>("#switcher-auto")!.addEventListener("change", (e) => {
      store.autoSwitch = (e.target as HTMLInputElement).checked;
      persist();
    });
    menu.querySelectorAll<HTMLElement>(".switcher-row").forEach((row) => {
      const id = row.dataset.id ?? "";
      row.addEventListener("click", (e) => {
        const act = (e.target as HTMLElement).closest("[data-act]") as HTMLElement | null;
        if (act) {
          e.stopPropagation();
          const acc = getAccounts().find((x) => x.id === id);
          if (!acc) return;
          if (act.dataset.act === "limit") reportSessionError(id, "rate-limit");
          else if (act.dataset.act === "snap") openSnapshotModal(acc);
          else openContextModal(acc);
          return;
        }
        void switchTo(id);
      });
      row.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          void switchTo(id);
        }
      });
    });
  }

  /** Keep the outgoing profile's last page URL before leaving it, so
   *  its working context survives even if the webview is destroyed
   *  later (sleep / restart). On desktop the view itself is only
   *  hidden by a switch — the on-screen chat is untouched. */
  function captureContext(a: SwitcherAccount) {
    const ctx = store.contexts[a.id] ?? { url: null, note: "", transcript: [], updatedAt: 0 };
    if (a.lastUrl) ctx.url = a.lastUrl;
    ctx.updatedAt = Date.now();
    store.contexts[a.id] = ctx;
    persist();
  }

  async function switchTo(id: string) {
    const accounts = getAccounts();
    const current = accounts.find((a) => a.active);
    if (current && current.id !== id) captureContext(current);
    const next = accounts.find((a) => a.id === id);
    closeMenu();
    try {
      await invoke("switch_account", { accountId: id });
      if (next) toast(t("swSwitchedTo", { name: next.name }));
    } catch (e) {
      toast(t("swSwitchFail", { error: e instanceof Error ? e.message : String(e) }));
    }
    refresh();
  }

  /** 429/timeout fallback: mark Limited (30 min cooldown), then offer
   *  the next Active profile — one click, or automatically when the
   *  user enabled auto-switch. */
  function reportSessionError(accountId: string, kind: "rate-limit" | "timeout") {
    const now = Date.now();
    store.limits[accountId] = now;
    persist();
    refresh();
    const accounts = getAccounts();
    const acc = accounts.find((a) => a.id === accountId);
    if (!acc) return;
    const kindLabel = t(kind === "rate-limit" ? "swRateLimit" : "swTimeout");
    const next = nextActiveProfile(accounts, accountId, store.limits, now);
    if (next && store.autoSwitch) {
      toast(t("swReported", { name: acc.name }));
      void switchTo(next.id);
      return;
    }
    fallback.innerHTML =
      `<span class="switcher-fallback-text">⚠ ${esc(
        next
          ? t("swFallback", { name: acc.name, kind: kindLabel, next: next.name })
          : t("swFallbackNoActive", { name: acc.name, kind: kindLabel }),
      )}</span>` +
      (next ? `<button type="button" class="btn btn-primary" data-x="go">${esc(t("swSwitchNow"))}</button>` : "") +
      `<button type="button" class="btn btn-secondary" data-x="stay">${esc(t("swDismiss"))}</button>`;
    fallback.classList.remove("hidden");
    fallback.querySelector('[data-x="go"]')?.addEventListener("click", () => {
      fallback.classList.add("hidden");
      if (next) void switchTo(next.id);
    });
    fallback.querySelector('[data-x="stay"]')?.addEventListener("click", () => {
      fallback.classList.add("hidden");
    });
  }

  /** Shared modal shell, portaled to <body> (scrollable flex backdrop
   *  + margin:auto, the AGENTS.md dialog rule). */
  function modalShell(title: string) {
    const backdrop = document.createElement("div");
    backdrop.className = "room-modal-backdrop";
    backdrop.innerHTML =
      `<div class="room-modal switcher-modal" role="dialog" aria-modal="true">` +
      `<h3></h3><div class="switcher-modal-body"></div>` +
      `<div class="room-modal-actions"></div></div>`;
    backdrop.querySelector("h3")!.textContent = title;
    document.body.appendChild(backdrop);
    const close = () => backdrop.remove();
    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) close();
    });
    return {
      close,
      body: backdrop.querySelector(".switcher-modal-body") as HTMLElement,
      actions: backdrop.querySelector(".room-modal-actions") as HTMLElement,
    };
  }

  function modalButton(label: string, primary: boolean, onClick: () => void): HTMLButtonElement {
    const b = document.createElement("button");
    b.type = "button";
    b.className = primary ? "btn btn-primary" : "btn btn-secondary";
    b.textContent = label;
    b.addEventListener("click", onClick);
    return b;
  }

  function openSnapshotModal(a: SwitcherAccount) {
    const m = modalShell(`${t("swSaveSnapshot")} — ${a.name}`);
    m.body.innerHTML =
      `<p class="note">${esc(t("swSnapshotHint", { name: a.name }))}</p>` +
      `<textarea class="switcher-snapshot-input" rows="8" spellcheck="false"></textarea>`;
    m.actions.append(
      modalButton(t("cancel"), false, () => m.close()),
      modalButton(t("save"), true, () => {
        const text = (m.body.querySelector("textarea") as HTMLTextAreaElement).value.trim();
        if (text) {
          const ctx = store.contexts[a.id] ?? { url: a.lastUrl ?? null, note: "", transcript: [], updatedAt: 0 };
          if (a.lastUrl) ctx.url = a.lastUrl;
          appendTranscript(ctx, "snapshot", text, Date.now());
          store.contexts[a.id] = ctx;
          persist();
          toast(t("swSnapshotSaved", { name: a.name }));
        }
        m.close();
        refresh();
      }),
    );
    (m.body.querySelector("textarea") as HTMLTextAreaElement).focus();
  }

  function openContextModal(a: SwitcherAccount) {
    const ctx = store.contexts[a.id];
    const m = modalShell(`${t("swContext")} — ${a.name}`);
    if (!ctx || (ctx.transcript.length === 0 && !ctx.note && !ctx.url)) {
      m.body.innerHTML = `<p class="note">${esc(t("swContextEmpty"))}</p>`;
    } else {
      const items = ctx.transcript
        .map((x) => {
          const d = x.at ? new Date(x.at) : null;
          const when = d
            ? `${d.toLocaleDateString()} ${d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`
            : "";
          return (
            `<div class="switcher-ctx-item">` +
            `<div class="switcher-ctx-meta">${esc(x.role)} · ${esc(when)}</div>` +
            `<div class="switcher-ctx-text">${esc(x.text)}</div></div>`
          );
        })
        .join("");
      m.body.innerHTML =
        (ctx.url ? `<p class="note">${esc(t("swLastUrl"))}: <code>${esc(ctx.url)}</code></p>` : "") +
        (ctx.note ? `<p class="note">${esc(ctx.note)}</p>` : "") +
        `<div class="switcher-ctx-list">${items}</div>`;
    }
    m.actions.append(
      modalButton(t("closeLabel"), false, () => m.close()),
      modalButton(t("swCopyAll"), true, () => {
        const text = !ctx
          ? ""
          : [
              ctx.url ? `${t("swLastUrl")}: ${ctx.url}` : "",
              ctx.note,
              ...ctx.transcript.map((x) => x.text),
            ]
              .filter(Boolean)
              .join("\n\n---\n\n");
        void copyText(text).then((ok) => {
          if (ok) toast(t("swCopied"));
        });
      }),
    );
  }

  btn.addEventListener("click", () => {
    menuOpen = !menuOpen;
    menu.classList.toggle("hidden", !menuOpen);
    btn.setAttribute("aria-expanded", String(menuOpen));
    if (menuOpen) renderMenu();
  });
  document.addEventListener("click", (e) => {
    if (menuOpen && !slot.contains(e.target as Node)) closeMenu();
  });
  // Capture phase, so an open menu eats Escape before the shell's
  // panel-level Escape handler can also fire.
  document.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Escape" && menuOpen) {
        e.stopImmediatePropagation();
        closeMenu();
      }
    },
    true,
  );

  // Other features (and future backend signals) report session
  // failures through one DOM event — no import coupling.
  document.addEventListener("museman:session-error", (e) => {
    const d = (e as CustomEvent).detail as { accountId?: string; kind?: string } | undefined;
    if (d?.accountId && (d.kind === "rate-limit" || d.kind === "timeout")) {
      reportSessionError(d.accountId, d.kind);
    }
  });

  // The snapshot stream drives the live statuses; the interval only
  // advances the limit-cooldown countdown chips.
  void listen("state-changed", () => refresh());
  window.setInterval(refresh, 5000);
  refresh();

  return { reportSessionError };
}