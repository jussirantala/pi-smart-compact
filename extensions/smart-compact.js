import { convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { appendFileSync } from "node:fs";

// Number from an env var; unset, empty or invalid falls back. 0 is allowed.
const num = (name, fallback) => {
    const raw = process.env[name];
    if (raw === undefined || raw.trim() === "") return fallback;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
};
const ENABLED = process.env.SMART_COMPACT_ENABLED !== "0";
const MODEL_SPEC = process.env.SMART_COMPACT_MODEL?.trim(); // "provider/id"; unset = the session model
const MIN_PERCENT = num("SMART_COMPACT_MIN_PERCENT", 50);
const COOLDOWN_MS = num("SMART_COMPACT_COOLDOWN_MS", 10 * 60_000);
const MIN_TURNS = num("SMART_COMPACT_MIN_TURNS", 5);
const QUIET_MS = num("SMART_COMPACT_QUIET_MS", 10_000);
const DEBUG_LOG = process.env.SMART_COMPACT_DEBUG_LOG?.trim();
const TIMEOUT_MS = 90_000;
const MAX_CHARS = 24_000;
const HEAD_CHARS = 2_000;

const SYSTEM_PROMPT = "Summarize what was done in this chapter of work in English as 2-6 concise bullet points. " +
    "Facts only: files changed, commands run, outcome. No preamble." +
    " Then add one final line, exactly END_OF_CHAPTER: yes or END_OF_CHAPTER: no. Answer yes only if the work ended at a natural stopping point: " +
    "the user's request is fully addressed or explicitly paused, with nothing left in flight (no half-finished edits, failed commands awaiting retry, or blocking unanswered question).";

const log = (msg) => {
    if (!DEBUG_LOG) return;
    try { appendFileSync(DEBUG_LOG, `${new Date().toISOString()} ${msg}\n`); } catch { }
};

export default function (pi) {
    if (!ENABLED) return;
    // In-process subagent sessions share this module, so keep per-session state in the factory closure.
    let timer;
    let controller;
    // Branch index where the current chapter began (the first user prompt since the last summary).
    let startIndex;
    let lastCompactAt = 0;
    let turnsSinceCompact = 0;
    let warnedNoModel = false;
    // Source of the prompt that is about to start a run; extension-sent prompts (scheduler, subagent notices) are not user turns.
    let promptSource;

    function cancel() {
        clearTimeout(timer);
        timer = undefined;
        controller?.abort();
        controller = undefined;
    }

    function pickModel(ctx) {
        if (!MODEL_SPEC) return ctx.model;
        const i = MODEL_SPEC.indexOf("/");
        return i > 0 ? ctx.modelRegistry.find(MODEL_SPEC.slice(0, i), MODEL_SPEC.slice(i + 1)) : undefined;
    }

    // Why a compaction cannot run now, or null when it can. busy is checked only right before compacting.
    function skipReason(ctx, busy) {
        if (typeof ctx.compact !== "function") return "ctx.compact unavailable";
        let pct = null;
        try { pct = ctx.getContextUsage()?.percent; } catch { }
        if (typeof pct !== "number") return "context usage unknown";
        if (pct < MIN_PERCENT) return `context ${pct}% below ${MIN_PERCENT}%`;
        if (turnsSinceCompact < MIN_TURNS) return `only ${turnsSinceCompact} turns since last compact, need ${MIN_TURNS}`;
        const cooldownLeft = COOLDOWN_MS - (Date.now() - lastCompactAt);
        if (cooldownLeft > 0) return `cooldown active (${cooldownLeft} ms left)`;
        if (busy) {
            try { if (!ctx.isIdle() || ctx.hasPendingMessages()) return "agent busy"; } catch { return "agent busy"; }
        }
        return null;
    }

    async function summarize(ctx) {
        if (startIndex === undefined) return;
        // The model call only serves a compaction, so skip it while a compaction is not possible anyway.
        const early = skipReason(ctx, false);
        if (early) { log(`skip before model call: ${early}`); return; }
        const model = pickModel(ctx);
        if (!model) {
            if (!warnedNoModel) {
                warnedNoModel = true;
                try { ctx.ui.notify(`smart-compact: no summary model (${MODEL_SPEC ? `${MODEL_SPEC} not found` : "no session model"}); set SMART_COMPACT_MODEL=provider/id`, "warning"); } catch { }
            }
            return;
        }
        const messages = ctx.sessionManager.getBranch().slice(startIndex).flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
        const transcript = serializeConversation(convertToLlm(messages));
        const clipped = transcript.length > MAX_CHARS
            ? `${transcript.slice(0, HEAD_CHARS)}\n...\n${transcript.slice(transcript.length - (MAX_CHARS - HEAD_CHARS))}`
            : transcript;
        if (!clipped.trim()) return;
        const own = (controller = new AbortController());
        try {
            const reply = await ctx.modelRegistry
                .streamSimple(model, { systemPrompt: SYSTEM_PROMPT, messages: [{ role: "user", content: clipped, timestamp: Date.now() }] }, { reasoning: "minimal", maxTokens: 1024, signal: AbortSignal.any([own.signal, AbortSignal.timeout(TIMEOUT_MS)]) })
                .result();
            if (own.signal.aborted) return;
            if (reply.stopReason !== "stop") throw new Error(reply.errorMessage ?? reply.stopReason);
            const text = reply.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("").trim();
            const matches = [...text.matchAll(/end_of_chapter[\s:*_`=]*(yes|no)\b/gi)];
            if (matches.length === 0) { log("verdict unparsed"); return; }
            const m = matches[matches.length - 1];
            const verdict = m[1].toLowerCase();
            log(`verdict=${verdict}`);
            // "no" keeps startIndex, so the next check summarizes the whole chapter so far.
            if (verdict !== "yes") return;
            const reason = skipReason(ctx, true);
            if (reason) { log(`skip compact: ${reason}`); return; }
            const summary = text.slice(0, Math.max(0, text.lastIndexOf("\n", m.index))).trimEnd();
            if (summary) pi.appendEntry("turn-summary", { text: summary });
            startIndex = undefined;
            lastCompactAt = Date.now();
            turnsSinceCompact = 0;
            ctx.compact({
                onComplete: () => { try { ctx.ui.notify("Chapter end: context compacted", "info"); } catch { } },
                onError: (error) => { try { ctx.ui.notify(`Auto-compact failed: ${error instanceof Error ? error.message : String(error)}`, "warning"); } catch { } },
            });
        }
        catch (error) {
            log(`error ${error}`);
            if (own.signal.aborted) return;
            // ctx can be stale after the wait (new session or reload), so even notify may throw.
            try { ctx.ui.notify(`smart-compact failed: ${error instanceof Error ? error.message : String(error)}`, "warning"); } catch { }
        }
        finally {
            if (controller === own) controller = undefined;
        }
    }

    pi.registerEntryRenderer("turn-summary", (entry, _options, theme) => {
        const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
        box.addChild(new Text(theme.fg("accent", "Chapter summary"), 0, 0));
        box.addChild(new Text(entry.data?.text ?? "", 0, 0));
        return box;
    });
    // Only the user's own new prompt cancels a pending check; subagent notices and scheduled prompts (source "extension") do not.
    pi.on("input", (event) => {
        promptSource = event.source;
        if (event.source !== "extension") cancel();
    });
    pi.on("before_agent_start", (event, ctx) => {
        const fromExtension = promptSource === "extension";
        promptSource = undefined;
        if (event.messageType !== "user" || fromExtension) return;
        turnsSinceCompact++;
        // The user message is appended after this handler runs, so its entry index is the current branch length.
        if (startIndex === undefined) startIndex = ctx.sessionManager.getBranch().length;
    });
    pi.on("agent_settled", (event, ctx) => {
        // A check already running finishes; restarting it on every wake-up could starve it.
        if (event.aborted || ctx.mode !== "tui" || startIndex === undefined || controller) return;
        clearTimeout(timer);
        timer = setTimeout(() => void summarize(ctx).catch(() => { }), QUIET_MS);
    });
    // Any compaction (manual, pi automatic, or ours) ends the chapter: history before it is already summarized.
    pi.on("session_compact", () => {
        startIndex = undefined;
        turnsSinceCompact = 0;
        lastCompactAt = Date.now();
    });
    for (const name of ["session_shutdown", "session_tree"]) {
        pi.on(name, () => {
            cancel();
            startIndex = undefined;
        });
    }
}
