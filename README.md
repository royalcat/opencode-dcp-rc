# @royalcat/opencode-dcp-rc

A fork of [Dynamic Context Pruning](https://github.com/Tarquinen/opencode-dynamic-context-pruning)

## Why this fork exists

Upstream DCP is solid engineering, but its developers have clearly focused on their
commercial product, [Sleev](https://sleev.ai), and the open plugin gets the
leftovers. The core idea — the model picks stale messages and the summaries are
generated locally through your existing provider — needs no account, device lease,
or telemetry pipeline. This fork ports that idea back into the plugin, keeps it
fully local and invisible, and stays open for anyone who wants better context
management in OpenCode.

**Design goal: the plugin stays invisible.** Injected system prompts, message-ID
tags, nudges, and summary replacement only ever exist in the outgoing model
request. The user's stored history is never rewritten, and the only
user-visible artifact is the `compress` tool call itself. If the model echoes
injected tags or reminders into its reply, the fork strips them from the
response before OpenCode stores or displays it. The `stealth` section (on by
default) controls this cleanup layer; injection itself stays fixed.

## How it differs from upstream DCP

- **The model selects; the plugin compresses.** `compress` takes only message IDs,
  block IDs, or inclusive ranges — for example
  `{ "ids": ["m0004-m0008", "m0011"] }` — never summary text. The plugin produces
  one summary per selection, each in its own dedicated request through your existing
  provider, so compression follows a fixed, repeatable format instead of depending on
  what the chat model would write inside the tool call.

- **OpenCode V2 only.** No V1 support and no upstream `range`/`message` modes.

- **Invisible by default.** Injected prompts, message IDs, and nudges exist only
  in the request copy sent to the model, stored history is never rewritten, and
  the only visible artifact is the `compress` tool call and its result. The
  `stealth` section (on by default) controls the cleanup layer; disabling it
  keeps echoed artifacts for debugging.

- **Fork names.** Package `@royalcat/opencode-dcp-rc`, config `dcp-rc.jsonc` /
  `dcp-rc.json`, and no self-update. Commands and prompt overrides keep upstream
  names: `/dcp`, `/dcp-compress`, and `dcp-prompts/overrides/`.

- **Echoes are filtered.** Models sometimes copy injected reminders or message-ID
  tags into their replies. The fork scrubs those copies from the model response
  before OpenCode stores or displays it. Controlled by `stealth.enabled` (master
  switch) and `stealth.scrubModelOutput` / `stealth.scrubMessageIds` (both on by
  default); it never touches tool-call arguments, so working with DCP files or
  quoting tags intentionally still works.

## Install

Requires OpenCode V2 (`@opencode/plugin` ^2.0.22; verified against 2.0.4).

```bash
opencode plugin add @royalcat/opencode-dcp-rc@latest
```

or reference the package in `opencode.json(c)`:

```jsonc
{
    "plugins": ["@royalcat/opencode-dcp-rc"],
}
```

> **Note:** installing directly from the Git URL
> (`opencode plugin add https://github.com/royalcat/opencode-dcp-rc`) currently
> fails because of an
> [OpenCode bug](https://github.com/anomalyco/opencode/issues/49704) when
> installing git dependencies. Install from npm as above.

### Local development

```bash
npm install --legacy-peer-deps
npm run build
opencode plugin add /path/to/opencode-dcp-rc
```

### OpenChamber extension

[openchamber-dcp-rc-stats](https://github.com/royalcat/openchamber-dcp-rc-stats)
shows the same statistics — session report, active compressions, and all-time
totals — in OpenChamber's side panel and Work Status panel. It is optional,
read-only, and reads the plugin's persisted state; install it from
Settings → Extensions.

## Configuration

`~/.config/opencode/dcp-rc.jsonc` (created on first run):

```jsonc
{
    // Off: DCP fully inactive. Free: compress tool + nudges.
    "enabled": true,
    // Passive: keep the compress tool, suppress every periodic nudge.
    "passiveMode": false,
    // Invisibility layer: keep echoed DCP artifacts out of replies.
    "stealth": {
        "enabled": true,
        "scrubModelOutput": true,
        "scrubMessageIds": true,
    },
    "compress": {
        "permission": "allow",
        "minContextLimit": "20%",
        "maxContextLimit": "80%",
    },
    "pruneNotification": "off",
}
```

Both context limits accept a token count or a percentage of the model's context
window; the defaults are `"20%"` and `"80%"`, and `compress.modelMinLimits` /
`compress.modelMaxLimits` override them per `providerID/modelID`. Subagent
sessions use separate cutoffs instead: `compress.subagentMaxContextLimit`
(default `"80%"`) and `compress.subagentMinContextLimit` (default `"40%"`), with
`compress.subagentModelMaxLimits` / `compress.subagentModelMinLimits` overriding
them per `providerID/modelID`. In subagent sessions the normal context limits and
model overrides are ignored.

The rest of the upstream configuration (strategies, protection lists, subagents)
still applies, except `compress.mode` and `autoUpdate`, which the fork no longer
uses. Subagent processing is enabled by default
(`experimental.allowSubAgents: true`); set it to `false` to leave subagent
sessions untouched. Compress prompt text can be overridden through
`dcp-prompts/overrides/` when `experimental.customPrompts` is enabled.

### Modes

| `enabled` | `passiveMode`     | Behavior                                                     |
| --------- | ----------------- | ------------------------------------------------------------ |
| `false`   | —                 | **Off**: no compress tool, no nudges, no strategies          |
| `true`    | `false` (default) | **Free**: compress tool always available, periodic nudges on |
| `true`    | `true`            | **Passive**: compress tool available, all nudges suppressed  |

Passive mode only silences nudges. Deduplication and error purging follow
`strategies.*.enabled`, and the model keeps its normal compression guidance.
`/dcp-compress` still asks the model to compress on demand in both Free and
Passive mode.

The mode can also be changed for a running session: `/dcp passive on|off|reset`
or the **Passive mode** row in the DCP panel overrides `passiveMode` for the
current session. The override is stored with the session's DCP state, survives
restarts, and never edits the conversation; only nudge injection into the next
outgoing request changes. `reset` returns to the `dcp-rc.jsonc` default, and new
sessions always start from config.

`stealth.enabled` is the master switch for the invisibility layer. When it is on
(default), `stealth.scrubModelOutput` removes DCP tags and reminder blocks the
model may echo into its reply — including reminder bodies that lost their tags —
and `stealth.scrubMessageIds` removes message-ID
refs that appear alone on a line. Setting `stealth.enabled` to `false` keeps
every echoed artifact and also disables the request-side echo cleanup — useful
for debugging raw model output. Injection and compression are unaffected.

The legacy `compress.scrubModelOutput` / `compress.scrubMessageIds` keys still
work as deprecated aliases; the `stealth` keys win when both are set in the same
config layer.

## Status and limitations

- The hidden summary call uses the session's provider/model and consumes a normal
  model request. Its system prompt is a prefix of the main request, so providers
  with prefix caching can reuse it.
- If the host rejects nested generation, the `compress` call fails visibly and the
  selection is left uncompressed so it can be retried.
- Output scrubbing covers HTTP provider responses (OpenAI Responses/Chat,
  Anthropic, Google), the AI SDK text/reasoning path, and the experimental
  WebSocket transport used by providers such as OpenCode Go. Copies already
  stored before upgrading are not rewritten.
- Forked from DCP v3.2.0. Upstream is AGPL-3.0-or-later; this fork keeps the
  same license and attribution (see `LICENSE`).

---

# Upstream README

# Dynamic Context Pruning Plugin

[![ko-fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/dansmolsky)
[![npm version](https://img.shields.io/npm/v/@tarquinen/opencode-dcp.svg)](https://www.npmjs.com/package/@tarquinen/opencode-dcp)

Automatically reduces token usage in OpenCode by managing conversation context.

![DCP in action](assets/images/dcp-demo9.png)

## Installation

Install from the OpenCode V2 CLI:

```bash
opencode plugin add @tarquinen/opencode-dcp@latest
```

This installs the package and adds it to your global OpenCode config.

## Project Status

Development on DCP has slowed because most new context-management work has moved to [Sleev](https://sleev.ai) and the `sleev` CLI.

Sleev builds on DCP's core ideas with more advanced context management and significantly better performance. It's a local proxy that already supports Claude Code, Codex, OpenCode, Pi, and Hermes, and can be extended to support any harness.

DCP remains available for OpenCode plugin users, but new features are landing in Sleev first. If you are starting fresh, we recommend trying Sleev:

```bash
npm i -g sleev
sleev
```

## How It Works

DCP reduces context size through a compress tool and automatic cleanup. Your session history is never modified — DCP replaces pruned content with placeholders before sending requests to your LLM.

### Compress

Compress is a tool exposed to your model that replaces closed, stale conversation content with high-fidelity technical summaries. You can think of this as a much smarter version of Opencode's compaction process. Instead of triggering statically when your session reaches its maximum context and on the entire coding session, Compress allows the model to pick when to activate based on task completion, and to only compress the specific messages that are no longer needed verbatim.

DCP supports two compression modes:

- `range` mode compresses contiguous spans of conversation into one or more summaries.
- `message` mode (experimental) compresses individual raw messages independently, letting the model manage context much more surgically.

In `range` mode, when a new compression overlaps an earlier one, the earlier summary is nested inside the new one so information is preserved through layers of compression rather than diluted away. In both modes, protected tool outputs (such as subagents and skills) and protected file patterns are kept in compression summaries, ensuring that the most important information is never lost. You can also enable `protectUserMessages` to preserve your messages verbatim during compression, though note that large prompts (e.g. copy-pasting log files in the prompt) will then never be compressed away.

### Deduplication

Identifies repeated tool calls (same tool, same arguments) and keeps only the most recent output. Recalculated when the compress tool runs, so prompt cache is only impacted alongside compression.

### Purge Errors

Prunes inputs from errored tool calls after a configurable number of turns. Error messages are preserved; only the potentially large input content is removed. Recalculated on compress tool use.

## Configuration

DCP uses its own config file, searched in order:

1. Global: `~/.config/opencode/dcp.jsonc` (or `dcp.json`), created automatically on first run
2. Custom config directory: `$OPENCODE_CONFIG_DIR/dcp.jsonc` (or `dcp.json`), if `OPENCODE_CONFIG_DIR` is set
3. Project: `.opencode/dcp.jsonc` (or `dcp.json`) in your project's `.opencode` directory

Each level overrides the previous, so project settings take priority over global. Restart OpenCode after making config changes.

> [!NOTE]
> If your model has a smaller context window, lower `compress.minContextLimit` and `compress.maxContextLimit` in your configuration to match the available context.

> [!IMPORTANT]
> Defaults are applied automatically. Expand this if you want to review or override settings.

<details>
<summary><strong>Default Configuration</strong> (click to expand)</summary>

```jsonc
{
    "$schema": "https://raw.githubusercontent.com/royalcat/opencode-dcp-rc/master/dcp.schema.json",
    // Off: DCP fully inactive. Free: compress tool + nudges.
    "enabled": true,
    // Passive: keep the compress tool but suppress every nudge.
    "passiveMode": false,
    // Enable debug logging to ~/.config/opencode/logs/dcp/
    "debug": false,
    // Notification display: "off", "minimal", or "detailed"
    "pruneNotification": "off",
    // Notification type: "chat" (in-conversation) or "toast" (system toast)
    "pruneNotificationType": "chat",
    // Slash commands configuration
    "commands": {
        "enabled": true,
        // Additional tools to protect from pruning via commands (e.g., /dcp sweep)
        "protectedTools": [],
    },
    // Protect from pruning for <turns> message turns past tool invocation
    "turnProtection": {
        "enabled": false,
        "turns": 4,
    },
    // Experimental settings
    "experimental": {
        // Allow DCP processing in subagent sessions
        "allowSubAgents": true,
        // Enable user-editable prompt overrides under dcp-prompts directories
        // When false (default), prompt override files/directories are ignored
        "customPrompts": false,
    },
    // Protect file operations from pruning via glob patterns
    // Patterns match tool parameters.filePath (e.g. read/write/edit)
    "protectedFilePatterns": [],
    // Invisibility layer: strip echoed DCP artifacts from replies and later requests
    "stealth": {
        "enabled": true,
        "scrubModelOutput": true,
        "scrubMessageIds": true,
    },
    // Unified context compression tool and behavior settings
    "compress": {
        // Permission mode: "allow" (no prompt), "ask" (prompt), "deny" (tool not registered)
        "permission": "allow",
        // Show compression content in a chat notification
        "showCompression": false,
        // Let active summary tokens extend the effective maxContextLimit
        "summaryBuffer": true,
        // Soft upper threshold: above this, DCP keeps injecting strong
        // compression nudges (based on nudgeFrequency), so compression is
        // much more likely. Accepts: number or "X%" of model context window.
        "maxContextLimit": "80%",
        // Soft lower threshold for reminder nudges: below this, turn/iteration
        // reminders are off (compression less likely). At/above this, reminders
        // are on. Accepts: number or "X%" of model context window.
        "minContextLimit": "20%",
        // Optional per-model override for maxContextLimit by providerID/modelID.
        // If present, this wins over the global maxContextLimit.
        // Accepts: number or "X%".
        // Example:
        // "modelMaxLimits": {
        //     "provider/model": "80%"
        // },
        // Optional per-model override for minContextLimit.
        // If present, this wins over the global minContextLimit.
        // "modelMinLimits": {
        //     "provider/model": "25%"
        // },
        // Separate context cutoffs for subagent sessions. These replace the
        // normal limits above (including modelMaxLimits/modelMinLimits) in
        // subagent sessions. Accepts: number or "X%" of model context window.
        "subagentMaxContextLimit": "80%",
        "subagentMinContextLimit": "40%",
        // Optional per-model overrides for the subagent cutoffs.
        // Example:
        // "subagentModelMaxLimits": {
        //     "provider/model": "85%"
        // },
        // "subagentModelMinLimits": {
        //     "provider/model": "50%"
        // },
        // How often the context-limit nudge fires (1 = every fetch, 5 = every 5th)
        "nudgeFrequency": 5,
        // Start adding compression reminders after this many
        // messages have happened since the last user message
        "iterationNudgeThreshold": 15,
        // Controls how likely compression is after user messages
        // ("strong" = more likely, "soft" = less likely)
        "nudgeForce": "soft",
        // Tool names whose completed outputs are appended to the compression
        "protectedTools": [],
        // Preserve text wrapped in <protect>...</protect> when compressed
        "protectTags": false,
        // Preserve your messages during compression.
        // Warning: large copy-pasted prompts will never be compressed away
        "protectUserMessages": false,
    },
    // Automatic pruning strategies
    "strategies": {
        // Remove duplicate tool calls (same tool with same arguments)
        "deduplication": {
            "enabled": true,
            // Additional tools to protect from pruning
            "protectedTools": [],
        },
        // Prune tool inputs for errored tools after X turns
        "purgeErrors": {
            "enabled": true,
            // Number of turns before errored tool inputs are pruned
            "turns": 4,
            // Additional tools to protect from pruning
            "protectedTools": [],
        },
    },
}
```

</details>

### Commands

DCP provides a TUI panel and these commands:

- `/dcp` — Opens the DCP panel with context and stats.
- `/dcp passive [on|off|reset]` — Overrides passive mode for the current session without adding a message to the conversation.
- `/dcp-compress [focus]` — Asks the model to compress the context now. Optional focus text directs what content to compress.

### Prompt Overrides

DCP exposes the following editable prompts:

- `system`
- `compress-range`
- `compress-message`
- `context-limit-nudge`
- `turn-nudge`
- `iteration-nudge`

This feature is disabled by default. Set `experimental.customPrompts` to `true` in your DCP config to activate it.

When enabled, managed defaults are written to `~/.config/opencode/dcp-prompts/defaults/` as plain-text prompt files. A single `README.md` in that directory explains each prompt and how to create overrides.

To customize behavior, add a file with the same name under an overrides directory and edit it as plain text.

To reset an override, delete the matching file from your overrides directory.

### Protected Tools

By default, these tools are always protected from pruning:
`task`, `skill`, `todowrite`, `todoread`, `compress`, `batch`, `plan_enter`, `plan_exit`, `write`, `edit`

The `protectedTools` arrays in `commands` and `strategies` add to this default list.

For the `compress` tool, `compress.protectedTools` ensures specific tool outputs are appended to the compressed summary. By default it includes `task`, `skill`, `todowrite`, and `todoread`.

## Impact on Prompt Caching

LLM providers cache prompts based on exact prefix matching. When DCP prunes content, it changes messages, which invalidates cached prefixes from that point forward.

**Trade-off:** Pruning reduces context size but can increase cache misses. The cost
balance depends on your conversation, compression frequency, and provider pricing.

**No impact for:**

- **Request-based billing** — Some providers charge per request, not tokens.
- **Uniform token pricing** — Providers that bill cached and uncached tokens at the same rate.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup, local installation,
and testing with the V1/V2 sandbox.

## License

AGPL-3.0-or-later
