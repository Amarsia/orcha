---
"orchajs": patch
---

Fix provider edge cases across Anthropic, AWS Bedrock, Google Gemini / Vertex AI, and OpenAI:

- **Anthropic & AWS Bedrock**: Use adaptive thinking only for Claude 4.6+ models and fall back to budget-token thinking (`type: "enabled"`, `budget_tokens`) for Claude 3.7 / 4 / 4.5 models.
- **Google GenAI & Vertex AI**: Omit `responseMimeType` and `responseJsonSchema` when combining JSON structured output with tool calling (guiding JSON format via system instructions instead) and surface `MALFORMED_FUNCTION_CALL` terminations as retryable `provider_error` failures.
- **OpenAI**: Avoid crashing when tool-call arguments are truncated due to `incomplete_details.reason === "max_output_tokens"`.
