import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// Copy the extension next to stub pi packages so its imports resolve without pi installed.
const dir = mkdtempSync(join(tmpdir(), "smart-compact-"));
const stub = (name, src) => {
    const d = join(dir, "node_modules", ...name.split("/"));
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "package.json"), '{"type":"module","main":"index.js"}');
    writeFileSync(join(d, "index.js"), src);
};
stub("@earendil-works/pi-coding-agent", "export const convertToLlm = (m) => m; export const serializeConversation = (m) => JSON.stringify(m);");
stub("@earendil-works/pi-tui", "export class Box { addChild() {} } export class Text {}");
writeFileSync(join(dir, "package.json"), '{"type":"module"}');
copyFileSync(new URL("../extensions/smart-compact.js", import.meta.url), join(dir, "ext.js"));

Object.assign(process.env, { SMART_COMPACT_QUIET_MS: "20", SMART_COMPACT_COOLDOWN_MS: "0", SMART_COMPACT_MIN_TURNS: "2", SMART_COMPACT_MIN_PERCENT: "50", SMART_COMPACT_MODEL: "p/m" });
const ext = (await import(pathToFileURL(join(dir, "ext.js")).href)).default;

function setup({ reply, percent = 60, idle = true }) {
    const handlers = {}, appended = [], branch = [];
    const calls = { compact: 0, model: 0 };
    const pi = { on: (n, h) => (handlers[n] = h), registerEntryRenderer() {}, appendEntry: (t, d) => appended.push(d.text) };
    const ctx = {
        mode: "tui", model: undefined,
        ui: { notify() {} },
        modelRegistry: {
            find: () => ({ id: "m" }),
            streamSimple: () => (calls.model++, { result: async () => ({ stopReason: "stop", content: [{ type: "text", text: reply }] }) }),
        },
        sessionManager: { getBranch: () => branch },
        getContextUsage: () => ({ percent }),
        isIdle: () => idle, hasPendingMessages: () => false,
        compact: () => calls.compact++,
    };
    ext(pi);
    const turn = async () => {
        handlers.before_agent_start({ messageType: "user" }, ctx);
        branch.push({ type: "message", message: { role: "user", content: "x" } }, { type: "message", message: { role: "assistant", content: "y" } });
        handlers.agent_settled({ aborted: false }, ctx);
        await new Promise((r) => setTimeout(r, 120));
    };
    return { turn, appended, calls };
}

test("yes at the turn limit: shows the chapter summary without the verdict, then compacts", async () => {
    const s = setup({ reply: "- a\n**END_OF_CHAPTER:** yes" });
    await s.turn();
    assert.equal(s.calls.model, 0, "turn 1 is below MIN_TURNS: no model call");
    await s.turn();
    assert.deepEqual(s.appended, ["- a"]);
    assert.equal(s.calls.compact, 1);
});

test("no verdict: nothing shown, nothing compacted", async () => {
    const s = setup({ reply: "- a\nEND_OF_CHAPTER: no" });
    await s.turn(); await s.turn();
    assert.deepEqual(s.appended, []);
    assert.equal(s.calls.compact, 0);
});

test("below the percent gate: no model call at all", async () => {
    const s = setup({ reply: "- a\nEND_OF_CHAPTER: yes", percent: 10 });
    await s.turn(); await s.turn();
    assert.equal(s.calls.model, 0);
    assert.equal(s.calls.compact, 0);
});

test("busy agent: yes is ignored and no summary is shown", async () => {
    const s = setup({ reply: "- a\nEND_OF_CHAPTER: yes", idle: false });
    await s.turn(); await s.turn();
    assert.deepEqual(s.appended, []);
    assert.equal(s.calls.compact, 0);
});

test("unparsed reply: nothing shown, nothing compacted", async () => {
    const s = setup({ reply: "- a" });
    await s.turn(); await s.turn();
    assert.deepEqual(s.appended, []);
    assert.equal(s.calls.compact, 0);
});
