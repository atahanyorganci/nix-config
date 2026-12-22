# llm-gateway

Pi provider for `https://ai.yorganci.dev`, the keyless agent gateway on mars,
plus its per-model `/context` and `/fast` controls.

NetBird decides who can reach the gateway, so there is no login, OAuth flow or
API key to configure. The gateway ignores caller credentials and speaks OpenAI
chat completions (`stream`, tool calls, `reasoning_content`, images,
`stream_options.include_usage`).

## Model resolution

Nothing about the model catalogue is written in `models.json` or Nix:

- `GET https://ai.yorganci.dev/v1/models` supplies the available ids, display
  names and `service_tiers` (`default`, or `default` + `priority` for `/fast`).
- [models.dev](https://models.dev) supplies each model's context window, output
  limit, modalities, reasoning effort scale and prices, including context-size
  price breaks.

Since `/v1/models` only lists ids and models.dev is keyed by provider, the
gateway's account prefixes map to models.dev provider shards:

| Gateway prefix | models.dev shard(s)            |
| -------------- | ------------------------------ |
| `claude-code/` | `anthropic`                    |
| `anthropic/`   | `anthropic`                    |
| `opencode/`    | `opencode-go`, then `opencode` |

The extension uses the v2 per-provider shards
(`https://models.dev/experimental/v2.0/providers/<id>.json`), which are small,
and translates them into Pi model metadata: reasoning effort lists become
`thinkingLevelMap`, cost overrides become `cost.tiers`, and image modalities
become `input: ["text", "image"]`. Display names get the lab suffix from
models.dev's `canonical_id`, with the lab display name resolved from models.dev's
`search-index.json` (`lab` entries), e.g. `Claude Opus 5.6 (Anthropic)` or
`GLM-5.4 (Zhipu AI)`, so Pi's picker does not suppress them as restatements of
the model ID. A model missing from models.dev still appears with conservative
defaults so a newly added gateway model is not hidden.

Refreshed models are persisted in Pi's models store, so the last catalogue is
available offline. Pi refreshes it in the background at startup, when `/model`
opens, and on `pi update --models`.

## Two profile axes

|                         | `/context`            | `/fast`                                                |
| ----------------------- | --------------------- | ------------------------------------------------------ |
| Changes                 | `model.contextWindow` | `service_tier: "priority"` on each request, same model |
| Visible to the provider | no                    | yes                                                    |
| Scope                   | per model             | per session, applied to every model configured for it  |
| Persisted               | yes, per branch       | no                                                     |

`contextWindow` is local pi metadata: it drives footer reporting, overflow
handling, and the auto-compaction threshold (`contextTokens > contextWindow -
reserveTokens`), while requests still carry the unchanged model id. Lowering it
makes pi compact earlier, which is how you stay under a provider's long-context
pricing tier.

Fast mode asks the provider for its faster, pricier path on the same model.
The gateway maps `service_tier: "priority"` to Codex priority processing and
Claude `speed: "fast"`. Only models that offer the fast path get it, and only
over the `openai-completions` and `openai-responses` APIs, whose request body
has that field.

The axes are independent: neither changes the model, and each leaves the
other's setting alone.

Profiles come from the resolved model metadata when no explicit config entry
exists: each price break (`cost.tiers[].inputTokensAbove`) below the context
window becomes a context profile named by its size, plus `full`, starting on
the lowest; flat-priced models get none. Fast capability comes from the
`serviceTiers` that the provider copies from `/v1/models`'s `service_tiers`, so
priority-capable models need no local configuration.

## Commands

```text
/context              # picker
/context 272k         # select a profile
/context status       # active profile and effective window
/fast                 # toggle
/fast on | off
/fast status
```

`alt+shift+c` cycles context profiles, `alt+shift+f` toggles fast mode, and
`--fast` starts a session in fast mode. Both keys are configurable.

The footer shows `ctx:272k` when a model has profiles to switch between, plus
`⚡` while fast mode applies, or `⚡ n/a` while it is on but the active model has
no fast path. A model with only fast mode shows nothing until fast mode is
enabled — pi's own footer already reports context usage, so repeating a fixed
window would imply a control that does not exist.

## Behaviour

**Context changes made while pi is streaming are deferred** to `agent_settled`
and shown as `pending`. Mutating `contextWindow` mid-turn would move the
compaction threshold under a request already in flight. Only the latest pending
selection is applied, and it is dropped if the model changed in the meantime.

**Fast mode takes effect from the next request**, even mid-turn: the tier is
added to each request as it is sent, so nothing in flight changes. On Claude,
switching speed invalidates the prompt cache, so toggling mid-session costs one
cache rebuild. Compaction and branch summaries are always sent at standard
speed: pi does not route them through the request hook.

**Fast responses are priced at the model's fast rate.** Pi prices responses
from the model's standard rates, so the extension scales the recorded cost of
every response sent fast by `fastCostMultiplier`, 2 unless the model says
otherwise. Anthropic and OpenAI both price fast mode at 2× the standard rate on
every model configured here, so none sets it. Codex subscriptions burn their
included limits at their own rates, which the `usage` widget shows.

**Fast-mode failures are read from the error message.** The gateway starts
each one with its code, the only part of a streamed error pi keeps:

- `fast_mode_unsupported` and `fast_mode_credits_required` turn fast mode off,
  since every later request would fail the same way.
- `fast_mode_rate_limited` leaves it on with a warning. Pi retries it by
  itself, and `/fast off` continues at standard speed.

**Shrinking past the threshold compacts automatically.** When a smaller budget
puts current usage above `contextWindow - reserveTokens`, compaction starts
without prompting; otherwise the session would sit overflowed until the next
turn, which the provider would then reject.

**Context profiles are branch-aware.** They are stored as custom session
entries, so they survive compaction, follow `/tree` navigation, and are excluded
from LLM context. Fast mode deliberately is not persisted: it costs a multiple
of the standard rate, and restoring it on resume would keep paying that long
after the reason for having enabled it had passed.

**Fast mode follows the session across model changes.** It can only be turned
on while the active model offers it, and it then applies to whichever active
model does.

## Configuration

Declared through Nix as `programs.pi.modelProfiles`, which writes
`llm-gateway.json` into pi's config directory. The file is optional: a model
with no entry derives its profile from its own metadata. An explicit `models`
entry still wins when present.

The file itself:

```json
{
	"shortcuts": { "context": "alt+shift+c", "fast": "alt+shift+f" },
	"models": {
		"llm-gateway/codex/gpt-6.1-sol": {
			"defaultContext": "272k",
			"context": { "272k": 272000, "full": 1050000 },
			"fast": true
		}
	}
}
```

Models are keyed `"provider/modelId"`. Each entry needs a `context` map,
`"fast": true`, or both; `fastCostMultiplier` (at least 1) is only allowed with
`"fast": true`; a `context` map needs at least two profiles, each an integer
above `reserveTokens`, named with lowercase letters, digits, dashes, or
underscores, and not one of `status`, `on`, `off`, or `toggle`.

`reserveTokens` is read from pi's own `compaction.reserveTokens` so the
compaction boundary matches the one pi uses, rather than duplicating the
default. It can be overridden per file.

A trusted project may layer `<project>/.pi/llm-gateway.json` over the global
file. Shortcuts are read from the global file only: pi registers shortcuts
before it resolves project trust, so honouring a project-local binding would let
an untrusted checkout claim a keybinding.
