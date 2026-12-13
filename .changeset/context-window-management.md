---
"orchajs": minor
---

Add automatic context window management with zero-config defaults (`context?: { summary?: "auto" | "disabled"; maxTokens?: number }`):

- **Multi-stage cache-friendly compaction**: proactively offloads bulky past-run tool outputs into `SessionDataStore` (`Stage 0`), prunes oversized older tool outputs (`Stage 1`), and runs domain-agnostic structured delta summarization (`Stage 2`) with deterministic fallback (`Stage 3`) while preserving prompt cache prefixes.
- **Lossless history & readable storage keys**: adds `session_history_search` for compacted sessions, deduplicates archived tool storage by reusing existing `_sessionRef` entries, and generates human- and LLM-readable storage keys across actions (`action:<tool>:<argSlug>:<ordinal>`), parsed files (`parsed_file:<fileSlug>_<hash>`), and archived tool outputs.
- **Provider caching, streaming & token fixes**:
  - Fixes `WeakMap` message cache mutations in Anthropic and Google Gemini providers so cross-turn prompt caching stays intact.
  - Always streams Anthropic requests, raises default output `max_tokens` for modern Claude models (64k), handles `max_tokens` truncated tool inputs cleanly, and auto-enables adaptive thinking on Claude 4.6+ and future models.
  - Fixes AWS Bedrock Converse validation when summarizing history containing prior tool blocks without `toolConfig`.
  - Fixes provider-aware input token projection to avoid double-counting `cacheReadTokens` on OpenAI, Gemini/Vertex, and DeepSeek.
