# pi-smart-compact

A [pi](https://github.com/earendil-works/pi) extension that compacts your session **at the end of a chapter of work**, not only when the context window is full.

After a turn settles, a small model reads the work since the last chapter and answers one question: *is this a natural stopping point?* If yes, and the context is big enough, enough turns have passed and the cooldown is over, the extension shows a short **chapter summary** and runs pi's normal `/compact`. Compaction then happens between tasks instead of in the middle of one.

It does not summarise history itself. It calls `ctx.compact()`, so whatever handles `/compact` (pi's default, or an extension such as `pi-strata-compaction`) writes the real summary.

## Install

```bash
pi install git:github.com/jussirantala/pi-smart-compact
```

One session only: `pi -e git:github.com/jussirantala/pi-smart-compact`. From a local clone: `pi install ./pi-smart-compact`.

## How it decides

1. Every prompt you type counts as a turn (prompts sent by extensions, such as scheduled ones, do not). The chapter starts at the first prompt after the last compaction of any kind, including a manual `/compact`.
2. When a turn settles (10 s of quiet), the extension checks the gates **before any model call**: context usage, turns since the last compaction, and cooldown. If one fails, nothing runs and nothing is shown.
3. Otherwise the model gets the chapter transcript and ends its reply with `END_OF_CHAPTER: yes|no`.
4. `no` (or an unreadable reply): nothing is shown. The chapter keeps growing and the next check covers all of it.
5. `yes`: the agent must be idle with nothing queued. Then the chapter summary appears in the TUI and `ctx.compact()` runs.

The summary box therefore appears only right before a compaction.

## Configuration

All settings are environment variables.

| Variable | Default | Meaning |
|---|---|---|
| `SMART_COMPACT_MODEL` | the session model | `provider/id` of the model that judges chapter ends. See below. |
| `SMART_COMPACT_MIN_PERCENT` | `50` | Compact only at or above this % of the context window. |
| `SMART_COMPACT_MIN_TURNS` | `5` | At least this many user turns between compactions. |
| `SMART_COMPACT_COOLDOWN_MS` | `600000` | At least this long (ms) between compactions. |
| `SMART_COMPACT_QUIET_MS` | `10000` | Wait this long after a turn settles before checking. |
| `SMART_COMPACT_ENABLED` | on | `0` turns the extension off. |
| `SMART_COMPACT_DEBUG_LOG` | off | File path; decisions are appended there. |

### Choosing the model

With no `SMART_COMPACT_MODEL` the extension uses **the model your session runs on**. That works with any provider, but it is billed on every check. The request is small (at most about 24k characters in, 1,024 tokens out), so a cheap or local model is enough:

```bash
setx SMART_COMPACT_MODEL "lmstudio/my-small-model"      # Windows
export SMART_COMPACT_MODEL="lmstudio/my-small-model"    # macOS / Linux
```

If the named model is not found, the extension shows one warning and does nothing.

Small models judge "chapter end" loosely. The context, turn and cooldown gates exist to absorb the occasional wrong `yes`: the worst case is a slightly early compaction.

## Known limits

- Runs only in the interactive TUI, not in print or RPC mode. Needs Node 20.3 or newer.
- A chapter longer than 24,000 characters is clipped before it is summarised: the first 2,000 and last 22,000 characters are kept.
- `ctx.compact()` aborts a running agent, hence the idle check. A scheduled or subagent prompt that arrives *during* a compaction can be dropped by pi, because pi rejects prompts while compacting.
- A failed compaction still uses up the cooldown.

## Develop

```bash
npm test
```

## License

PolyForm Noncommercial 1.0.0: you may use, change and share this for any
noncommercial purpose - your own phone, research, teaching, a club or a charity.
You may not sell it, put it to commercial use, or sublicense it. Code taken
from elsewhere keeps its own license.

<https://polyformproject.org/licenses/noncommercial/1.0.0>
