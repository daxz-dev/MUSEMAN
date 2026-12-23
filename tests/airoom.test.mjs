// Multi-AI room logic test: store migration, refs/mentions, turn
// accounting, shared-history mapping, the four provider wire formats,
// response parsing, error classification, and the shell wiring
// (panel markup + bilingual strings + main.ts panel registration).
// Run: node tests/airoom.test.mjs
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");
const dir = mkdtempSync(join(tmpdir(), "airoom-"));
const transpile = (rel) =>
  ts.transpileModule(read(rel), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
writeFileSync(join(dir, "i18n.mjs"), transpile("src/i18n.ts"));
writeFileSync(
  join(dir, "airoom.mjs"),
  transpile("src/airoom.ts").replace('from "./i18n"', 'from "./i18n.mjs"'),
);
const ai = await import(`${pathToFileURL(join(dir, "airoom.mjs")).href}?s=${Date.now()}`);

let passed = 0;
const ok = (label) => console.log(`PASS ${++passed} ${label}`);

// ---- store migration ----
const empty = ai.migrateAiRoomStore(null);
assert.equal(empty.version, 1);
assert.deepEqual(empty.defaults, { maxTurns: 6, mode: "sequential" });
assert.equal(empty.providers.length, 0);
const migrated = ai.migrateAiRoomStore({
  providers: [
    { id: "p1", kind: "openrouter", label: "OR", baseUrl: "https://openrouter.ai/api/v1", apiKey: "k", enabled: true, models: ["a/b", "c"] },
    { kind: "weird" }, // unknown kind -> openai-compatible, generated id
    "junk",
  ],
  rooms: [{
    id: "r1", title: "T", memberRefs: ["p1::a/b"], maxTurns: 99, introduced: true,
    messages: Array.from({ length: 250 }, (_, i) => ({ role: "user", author: "You", text: `m${i}` })),
  }],
  activeRoomId: "r1",
  defaults: { maxTurns: 0, mode: "parallel" },
});
assert.equal(migrated.providers.length, 2);
assert.equal(migrated.providers[1].kind, "openai");
assert.equal(migrated.rooms[0].maxTurns, 20); // clamped to MAX_TURNS_CAP
assert.equal(migrated.rooms[0].messages.length, 200); // capped
assert.equal(migrated.rooms[0].messages[0].text, "m50");
assert.equal(migrated.activeRoomId, "r1");
assert.equal(migrated.defaults.maxTurns, 1); // clamped >= 1
assert.equal(migrated.defaults.mode, "parallel");
assert.equal(ai.migrateAiRoomStore({ activeRoomId: "gone" }).activeRoomId, null);
ok("store migration: defaults, clamps, caps, unknown kind");

// ---- refs & names ----
assert.equal(ai.refOf("p1", "gpt-4o"), "p1::gpt-4o");
assert.deepEqual(ai.parseRef("p1::gpt-4o"), { providerId: "p1", model: "gpt-4o" });
assert.equal(ai.modelDisplayName("openai/gpt-4o"), "gpt-4o");
assert.equal(ai.modelDisplayName("gpt-4o"), "gpt-4o");
const store = ai.migrateAiRoomStore({
  providers: [
    { id: "p1", kind: "openrouter", label: "OR", apiKey: "k", enabled: true, models: ["openai/gpt-4o", "anthropic/claude-sonnet-4"] },
    { id: "p2", kind: "gemini", label: "G", apiKey: "k", enabled: false, models: ["gemini-2.0-flash"] },
  ],
});
const models = ai.allModels(store);
assert.equal(models.length, 2); // disabled provider skipped
assert.equal(models[0].name, "gpt-4o");
assert.equal(ai.memberName(store, "p1::anthropic/claude-sonnet-4"), "claude-sonnet-4");
assert.equal(ai.memberName(store, "gone::x/y"), "y");
assert.equal(ai.candidateByRef(store, "p2::gemini-2.0-flash"), null); // disabled
ok("refs, display names, enabled-provider filtering");

// ---- mentions ----
const members = models.map((m) => ({ ref: m.ref, name: m.name, model: m.model }));
assert.deepEqual(ai.parseMentions("hi @gpt4o", members), { refs: ["p1::openai/gpt-4o"], unmatched: [] });
assert.deepEqual(ai.parseMentions("@CLAUDE-sonnet4 @gpt4o", members).refs, [
  "p1::openai/gpt-4o",
  "p1::anthropic/claude-sonnet-4",
]); // member order, not text order
assert.deepEqual(ai.parseMentions("@nobody hi", members), { refs: [], unmatched: ["@nobody"] });
assert.deepEqual(ai.parseMentions("no mentions", members), { refs: [], unmatched: [] });
ok("@mention parsing: prefix match, member order, honest unmatched");

// ---- turns & targets ----
const room = {
  id: "r", title: "R", createdAt: 0, mode: "sequential", maxTurns: 2, introduced: true,
  memberRefs: ["p1::openai/gpt-4o", "p1::anthropic/claude-sonnet-4"],
  messages: [
    { id: "1", at: 1, role: "user", author: "You", text: "q1" },
    { id: "2", at: 2, role: "model", author: "gpt-4o", ref: "p1::openai/gpt-4o", text: "a1" },
    { id: "3", at: 3, role: "model", author: "claude", ref: "p1::anthropic/claude-sonnet-4", text: "a2", intro: true },
    { id: "4", at: 4, role: "system", author: "system", text: "note" },
  ],
};
assert.equal(ai.turnsUsed(room), 1); // intro + system note never count
assert.deepEqual(ai.targetsFor(room, null), room.memberRefs); // capped at maxTurns=2 (both)
assert.deepEqual(ai.targetsFor({ ...room, maxTurns: 1 }, null), ["p1::openai/gpt-4o"]);
assert.deepEqual(ai.targetsFor(room, ["p1::anthropic/claude-sonnet-4"]), ["p1::anthropic/claude-sonnet-4"]);
ok("turn accounting + target picking with Max-replies cap");

// ---- shared history ----
const hist = ai.buildSharedHistory(room, "p1::anthropic/claude-sonnet-4", "claude");
assert.equal(hist[0].role, "system");
assert.match(hist[0].content, /claude/);
assert.deepEqual(
  hist.slice(1).map((m) => [m.role, m.content]),
  [
    ["user", "q1"],
    ["user", "[gpt-4o]: a1"], // the other model becomes quoted user context
    ["assistant", "a2"],       // own line stays assistant
  ],
);
ok("shared history: own=assistant, others=[Name] user, system out");

// ---- prompts & trim ----
assert.match(ai.introPrompt("GLM 5.3"), /GLM 5\.3/);
assert.match(ai.introPrompt("x"), /introduce yourself/i);
assert.match(ai.discussPrompt(), /shared room history/i);
assert.equal(ai.trimMessages(Array.from({ length: 210 }, (_, i) => ({ text: `${i}` }))).length, 200);
ok("intro/discuss prompts + history trim");

// ---- error classification ----
assert.equal(ai.classifyError(new ai.HttpError(429, "x")), "rate-limit");
assert.equal(ai.classifyError(new ai.HttpError(401, "x")), "auth");
assert.equal(ai.classifyError(new ai.HttpError(500, "x")), "other");
assert.equal(ai.classifyError(new DOMException("t", "TimeoutError")), "timeout");
assert.equal(ai.classifyError(new DOMException("a", "AbortError")), "timeout");
assert.equal(ai.classifyError(new TypeError("fetch")), "network");
assert.equal(ai.classifyError(new Error("x")), "other");
ok("error classes: 429/401/500/timeout/network/other");

// ---- provider wire formats ----
const msgs = [
  { role: "system", content: "rules" },
  { role: "user", content: "hi" },
  { role: "assistant", content: "yo" },
];
const pOpenai = { id: "p", kind: "openai", label: "", baseUrl: "https://api.openai.com/v1", apiKey: "sk-x", enabled: true, models: [] };
const reqOpenai = ai.buildChatRequest(pOpenai, "gpt-4o", msgs, 256);
assert.equal(reqOpenai.url, "https://api.openai.com/v1/chat/completions");
assert.equal(reqOpenai.init.headers.authorization, "Bearer sk-x");
let body = JSON.parse(reqOpenai.init.body);
assert.equal(body.model, "gpt-4o");
assert.equal(body.max_tokens, 256);
assert.equal(body.messages.length, 3); // system stays inline
const pOr = { ...pOpenai, kind: "openrouter", baseUrl: "https://openrouter.ai/api/v1/" };
assert.equal(ai.buildChatRequest(pOr, "m", msgs, 1).url, "https://openrouter.ai/api/v1/chat/completions");
const pAnt = { ...pOpenai, kind: "anthropic", baseUrl: "https://api.anthropic.com/v1", apiKey: "sk-ant" };
const reqAnt = ai.buildChatRequest(pAnt, "claude-sonnet-4", msgs, 512);
assert.equal(reqAnt.url, "https://api.anthropic.com/v1/messages");
assert.equal(reqAnt.init.headers["x-api-key"], "sk-ant");
assert.equal(reqAnt.init.headers["anthropic-version"], "2023-06-01");
assert.equal(reqAnt.init.headers["anthropic-dangerous-direct-browser-access"], "true");
body = JSON.parse(reqAnt.init.body);
assert.equal(body.system, "rules");
assert.deepEqual(body.messages.map((m) => m.role), ["user", "assistant"]);
const pGem = { ...pOpenai, kind: "gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta", apiKey: "AIza x" };
const reqGem = ai.buildChatRequest(pGem, "gemini-2.0-flash", msgs, 128);
assert.match(reqGem.url, /\/models\/gemini-2\.0-flash:generateContent\?key=AIza%20x$/);
body = JSON.parse(reqGem.init.body);
assert.deepEqual(body.contents.map((c) => c.role), ["user", "model"]); // assistant -> model
assert.equal(body.systemInstruction.parts[0].text, "rules");
assert.equal(body.generationConfig.maxOutputTokens, 128);
ok("wire formats: openai/openrouter/anthropic/gemini requests");

// ---- response parsing ----
assert.deepEqual(
  ai.parseChatResponse("openai", { choices: [{ message: { content: "hi" } }], usage: { prompt_tokens: 3, completion_tokens: 5 } }),
  { text: "hi", usage: { prompt: 3, completion: 5 } },
);
assert.deepEqual(
  ai.parseChatResponse("anthropic", { content: [{ type: "text", text: "a" }, { text: "b" }], usage: { input_tokens: 7 } }),
  { text: "a\nb", usage: { prompt: 7, completion: undefined } },
);
assert.deepEqual(
  ai.parseChatResponse("gemini", { candidates: [{ content: { parts: [{ text: "g" }] } }], usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 4 } }),
  { text: "g", usage: { prompt: 2, completion: 4 } },
);
assert.equal(ai.parseChatResponse("openai", {}).text, "");
assert.deepEqual(ai.parseChatResponse("openai", {}).usage, null);
assert.deepEqual(ai.parseModelsResponse("openai", { data: [{ id: "b" }, { id: "a" }, {}] }), ["a", "b"]);
assert.deepEqual(ai.parseModelsResponse("anthropic", { data: [{ id: "m" }] }), ["m"]);
assert.deepEqual(ai.parseModelsResponse("gemini", { models: [{ name: "models/g-1" }, { name: "g-2" }] }), ["g-1", "g-2"]);
ok("response + model-list parsing per provider kind");

// ---- shell wiring: panel markup, main.ts registration, strings ----
const html = read("index.html");
const main = read("src/main.ts");
const i18n = read("src/i18n.ts");
const css = read("src/styles.css");
const src = read("src/airoom.ts");
assert.ok(html.indexOf('id="panel-airoom"') > html.indexOf('id="panel-room"'), "airoom page after room page");
assert.ok(html.indexOf('id="panel-airoom"') < html.indexOf('id="view-host"'), "airoom page inside main");
assert.ok(html.indexOf('id="rail-airoom"') > -1, "rail button");
for (const id of [
  "airoom-back", "airoom-conn-pill", "airoom-status", "airoom-provider-list",
  "airoom-add-provider", "airoom-room-list", "airoom-new-title", "airoom-create",
  "airoom-current-empty", "airoom-current-body", "airoom-current-name",
  "airoom-members-all", "airoom-members-none", "airoom-member-list",
  "airoom-mode", "airoom-max-turns", "airoom-apply", "airoom-delete",
  "airoom-messages", "airoom-empty", "airoom-turn", "airoom-input",
  "airoom-send", "airoom-discuss", "airoom-stop", "airoom-clear",
]) {
  assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
}
ok("airoom panel markup complete");

for (const pat of [
  /"airoom" \| "room"|"room" \| "airoom"/, // PanelId union
  /initAiRoom\(toast\)/,
  /airoom-open/,
]) {
  assert.ok(pat.test(main) || pat.test(css), `main/css pattern ${pat}`);
}
assert.match(main, /panel === "room" \|\| panel === "airoom"/);
assert.match(css, /#app\.airoom-open #sidebar \{ display: none; \}/);
assert.match(css, /#app\.airoom-open #view-host \{ display: none; \}/);
ok("main.ts registers the airoom full page + open class");

// Every ai*/switcher string the UI asks for exists in EN and ID, in
// the single-line form the roomchat-invite i18n scan relies on.
const used = new Set();
for (const m of src.matchAll(/\bt\("([A-Za-z]+)"/g)) used.add(m[1]);
const panel = html.slice(html.indexOf('id="panel-airoom"'), html.indexOf('id="view-host"'));
for (const m of panel.matchAll(/data-i18n(?:-placeholder|-aria|-title)?="([A-Za-z]+)"/g)) used.add(m[1]);
for (const key of used) {
  assert.match(i18n, new RegExp(`${key}: \\{ en: ".+", id: ".+" \\}`), `i18n ${key}`);
}
ok(`${used.size} airoom strings present in EN + ID`);

// Feature invariants worth pinning.
assert.match(src, /buildSharedHistory\(room, ref, c\.name\)/); // per-call fresh history
assert.match(src, /Promise\.allSettled/); // parallel mode never throws away stragglers
assert.match(src, /m\.role === "model" && !m\.intro/); // intros free of the turn budget
assert.match(src, /anthropic-dangerous-direct-browser-access/);
assert.doesNotMatch(src, /@tauri-apps\/api/, "airoom must stay Tauri-free (browser CSP https only)");
ok("orchestrator invariants pinned");

console.log(`\nALL ${passed} CHECKS PASSED`);

