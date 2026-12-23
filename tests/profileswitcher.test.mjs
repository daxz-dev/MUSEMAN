// Multi-profile session switcher logic test: store migration, agent
// status normalization, the six honest profile states, the
// next-Active-profile fallback pick (429/timeout), transcript caps,
// and the topbar/wiring contract. Run: node tests/profileswitcher.test.mjs
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");
const dir = mkdtempSync(join(tmpdir(), "switcher-"));
const transpile = (rel) =>
  ts.transpileModule(read(rel), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
writeFileSync(join(dir, "tauri-stub.mjs"), "export const invoke = async () => null;\nexport const listen = async () => () => {};\n");
writeFileSync(join(dir, "i18n.mjs"), transpile("src/i18n.ts"));
writeFileSync(
  join(dir, "profileswitcher.mjs"),
  transpile("src/profileswitcher.ts")
    .replace('from "@tauri-apps/api/core"', 'from "./tauri-stub.mjs"')
    .replace('from "@tauri-apps/api/event"', 'from "./tauri-stub.mjs"')
    .replace('from "./i18n"', 'from "./i18n.mjs"'),
);
const sw = await import(`${pathToFileURL(join(dir, "profileswitcher.mjs")).href}?s=${Date.now()}`);

let passed = 0;
const ok = (label) => console.log(`PASS ${++passed} ${label}`);
const NOW = 1_800_000_000_000;
const acct = (over) => ({ id: "a", name: "A", sleeping: false, sessionStatus: "active", ...over });

// ---- store migration ----
const empty = sw.migrateSwitcherStore(null);
assert.deepEqual(empty, { version: 1, autoSwitch: false, limits: {}, contexts: {} });
const mig = sw.migrateSwitcherStore({
  autoSwitch: true,
  limits: { a: 5, bad: "x" },
  contexts: {
    a: {
      url: "https://muse.ai/thread/1", note: "n", updatedAt: 9,
      transcript: Array.from({ length: 60 }, (_, i) => ({ role: "snapshot", text: `t${i}`, at: i })),
    },
    broken: "junk",
  },
});
assert.equal(mig.autoSwitch, true);
assert.deepEqual(mig.limits, { a: 5 });
assert.equal(mig.contexts.a.transcript.length, 50); // capped
assert.equal(mig.contexts.a.transcript[0].text, "t10");
assert.equal(mig.contexts.broken, undefined);
ok("store migration: defaults, limit/context filtering, transcript cap");

// ---- agent status normalization ----
assert.equal(sw.agentKindOf(acct({ agentStatus: "working" })), "working");
assert.equal(sw.agentKindOf(acct({ agentStatus: "Waiting Approval" })), "waiting-approval");
assert.equal(sw.agentKindOf(acct({ agentStatus: { status: "running" } })), "working");
assert.equal(sw.agentKindOf(acct({ agent_status: { kind: "done" } })), "done");
assert.equal(sw.agentKindOf(acct({})), null);
assert.equal(sw.agentKindOf(acct({ agentStatus: "mystery" })), null);
ok("agentKindOf: string/object forms, snake_case field, honesty on unknowns");

// ---- the six states ----
assert.equal(sw.profileStatus(acct({ sleeping: true }), {}, NOW), "sleep");
assert.equal(sw.profileStatus(acct(), { a: NOW - 1000 }, NOW), "limit"); // fresh report
assert.equal(sw.profileStatus(acct(), { a: NOW - sw.LIMIT_COOLDOWN_MS - 1 }, NOW), "active"); // expired
assert.equal(sw.profileStatus(acct({ weeklyUsedPct: 100 }), {}, NOW), "limit");
assert.equal(sw.profileStatus(acct({ agentStatus: "working" }), {}, NOW), "busy");
assert.equal(sw.profileStatus(acct({ sessionStatus: "may-need-sign-in" }), {}, NOW), "signin");
assert.equal(sw.profileStatus(acct({ sessionStatus: "never-opened" }), {}, NOW), "idle");
// limit beats busy; sleep beats everything
assert.equal(sw.profileStatus(acct({ agentStatus: "working" }), { a: NOW }, NOW), "limit");
assert.equal(sw.profileStatus(acct({ sleeping: true, agentStatus: "working" }), { a: NOW }, NOW), "sleep");
ok("profileStatus: sleep > limit > busy > active > signin > idle");

// ---- fallback target ----
const A = acct({ id: "A", active: true });
const B = acct({ id: "B" });
const C = acct({ id: "C" });
// current A, B limited -> C; wrap-around from C -> A-side next
assert.equal(sw.nextActiveProfile([A, B, C], "A", { B: NOW }, NOW)?.id, "C");
assert.equal(sw.nextActiveProfile([A, B, C], "C", {}, NOW)?.id, "A");
// busy still counts as Active-capable? No: busy is its own state, so
// only truly active profiles qualify; sleeping ones only as last resort.
const busy = acct({ id: "B", agentStatus: "working" });
assert.equal(sw.nextActiveProfile([A, busy], "A", {}, NOW), null);
const sleeper = acct({ id: "B", sleeping: true });
assert.equal(sw.nextActiveProfile([A, sleeper], "A", {}, NOW)?.id, "B"); // wake-on-switch fallback
// every other profile limited -> honest null
assert.equal(sw.nextActiveProfile([A, B, C], "A", { B: NOW, C: NOW }, NOW), null);
// no current (first run): first active in list
assert.equal(sw.nextActiveProfile([A, B], null, {}, NOW)?.id, "A");
ok("nextActiveProfile: order, wrap, sleep fallback, honest null");

// ---- transcript + cooldown helpers ----
const ctx = { url: null, note: "", transcript: [], updatedAt: 0 };
for (let i = 0; i < 55; i++) sw.appendTranscript(ctx, "snapshot", `m${i}`, i);
assert.equal(ctx.transcript.length, 50);
assert.equal(ctx.transcript[0].text, "m5");
assert.equal(ctx.updatedAt, 54);
assert.equal(sw.limitRemainingMs({ a: NOW - 1000 }, "a", NOW), sw.LIMIT_COOLDOWN_MS - 1000);
assert.equal(sw.limitRemainingMs({}, "a", NOW), 0);
ok("appendTranscript cap + limit countdown");

// ---- status marks/labels ----
for (const s of ["active", "busy", "limit", "sleep", "signin", "idle"]) {
  assert.ok(sw.statusMark(s).length > 0);
  assert.match(sw.statusI18nKey(s), /^sw/);
}
ok("status marks + i18n keys for all six states");

// ---- wiring contract: topbar slot, init call, strings, styles ----
const html = read("index.html");
const main = read("src/main.ts");
const i18n = read("src/i18n.ts");
const css = read("src/styles.css");
const src = read("src/profileswitcher.ts");
assert.ok(html.includes('id="profile-switcher"'), "topbar slot missing");
assert.ok(
  html.indexOf('id="profile-switcher"') > html.indexOf('id="topbar"') &&
    html.indexOf('id="profile-switcher"') < html.indexOf('id="ip-chip"'),
  "switcher lives inside the topbar, before the IP chip",
);
assert.match(main, /initProfileSwitcher\(\(\) => \(snapshot\?\.accounts/);
assert.match(css, /\.switcher-btn \{/);
assert.match(css, /\.switcher-menu \{/);
assert.match(css, /\.switcher-fallback \{/);
ok("topbar slot + init + styles wired");

// Every switcher string the module asks for exists in EN and ID.
const used = new Set();
for (const m of src.matchAll(/\bt\("([A-Za-z]+)"/g)) used.add(m[1]);
used.add("switcherLabel"); // topbar aria in index.html
for (const key of used) {
  assert.match(i18n, new RegExp(`${key}: \\{ en: ".+", id: ".+" \\}`), `i18n ${key}`);
}
ok(`${used.size} switcher strings present in EN + ID`);

// Feature invariants worth pinning.
assert.match(src, /invoke\("switch_account", \{ accountId: id \}\)/);
assert.match(src, /museman:session-error/); // decoupled error reporting
assert.match(src, /LIMIT_COOLDOWN_MS = 30 \* 60_000/);
assert.match(src, /localStorage\.setItem\(LS_SWITCHER/);
assert.match(src, /e\.stopImmediatePropagation\(\)/); // menu eats Escape first
ok("switch/capture/fallback invariants pinned");

console.log(`\nALL ${passed} CHECKS PASSED`);
