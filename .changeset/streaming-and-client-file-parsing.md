---
"orchajs": minor
---

Add universal client-side document parsing, session-linked parsed file storage, and live tool-attached streaming across all providers:

- **Universal zero-dependency file parsing (`DOCX`, `XLSX`, `PPTX`, `CSV`, `TXT`, `MD`, `JSON`, `XML`, `YAML`, `HTML`)**: Runs directly in Node.js, browsers, Next.js, and React Native using `Uint8Array`/`DataView`, `node:zlib`, Web `DecompressionStream`, and a lightweight pure-JS RFC 1951 raw-deflate fallback with ZIP-bomb guards. Extracts embedded images from image-heavy `.pptx` decks for vision-capable models.
- **Session-linked storage & cleanup**: Node JSONL sessions store parsed artifacts under `.orcha/parsed/<sessionId>/` without polluting source directories; SQLite, IndexedDB, and React Native store parsed text and inline file blobs directly inside `SessionDataStore` with automatic cleanup via `cleanupSessionParsedFiles`.
- **Inline client file inputs**: Support `{ data: Uint8Array | ArrayBuffer | string, fileName, mimeType? }` in `AgentInput` for browser and mobile file uploads, plus exported `parseDocumentBytes`, `cleanupSessionParsedFiles`, and `assertSupportedLocalFile`.
- **Live streaming with tools across all providers**: Stream text tokens live even when tools/actions are attached across Anthropic, OpenAI, Google Gemini, Vertex AI, DeepSeek, Bedrock, and Amarsia inference, while upfront-validating unsupported file types and binary archives before any provider API call.
