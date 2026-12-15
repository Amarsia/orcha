import { OrchaError } from "./errors.js";
import {
  base64ToBytes,
  bytesToBase64,
  extractInlineBlobHash,
  getInlineFileBlob,
  inferMimeTypeFromFileName,
  isInlineBlobUri,
  readLocalFileContent,
} from "./file-content.js";
import type {
  ParsedFileStorageContext,
  ProviderMessage,
} from "./providers/types.js";
import type { LocalFileContent, MessageContent, ProviderName } from "./types.js";

const PARSER_VERSION = "v3";
const MAX_PARSED_CACHE_ENTRIES = 64;
const MAX_PARSED_CACHE_BYTES = 32 * 1024 * 1024;
const MAX_ZIP_ENTRY_BYTES = 32 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_EXTRACTED_IMAGES = 20;
const MAX_SINGLE_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 15 * 1024 * 1024;
const MIN_DECORATIVE_IMAGE_BYTES = 4 * 1024;

const utf8Decoder = new TextDecoder("utf-8");
const utf8Encoder = new TextEncoder();

export type LocalFileKind =
  | "image"
  | "pdf"
  | "text"
  | "docx"
  | "xlsx"
  | "pptx"
  | "audio"
  | "video";

export interface ExtractedDocumentImage {
  id: string;
  label: string;
  mimeType: string;
  filePath: string;
  bytes: Uint8Array;
  base64: string;
  dataUri: string;
}

export interface ParsedLocalDocument {
  kind: "text" | "docx" | "xlsx" | "pptx";
  fileName: string;
  mimeType: string;
  text: string;
  parsedFilePath: string;
  formattedText: string;
  images: ExtractedDocumentImage[];
}

export type PreparedProviderFile =
  | {
      mode: "missing";
      text: string;
    }
  | {
      mode: "parsed_text";
      document: ParsedLocalDocument;
    }
  | {
      mode: "binary";
      kind: "image" | "pdf" | "audio" | "video";
      fileName: string;
      mimeType: string;
      base64: string;
      dataUri: string;
      bytes: Uint8Array;
    };

interface ParsedCacheEntry {
  cacheKey: string;
  byteLength: number;
  value: ParsedLocalDocument;
}

interface RawExtractedImage {
  id: string;
  label: string;
  mimeType: string;
  ext: string;
  bytes: Uint8Array;
}

interface ParsedDocumentOutput {
  text: string;
  rawImages: RawExtractedImage[];
}

interface DiskImageManifest {
  images: Array<{
    id: string;
    label: string;
    mimeType: string;
    /** Relative image filename inside the session parsed directory. */
    fileName: string;
  }>;
}

interface SessionStoredParsedDocument {
  version: string;
  kind: "text" | "docx" | "xlsx" | "pptx";
  fileName: string;
  mimeType: string;
  text: string;
  images: Array<{
    id: string;
    label: string;
    mimeType: string;
    base64: string;
  }>;
}

interface SessionStoredBinaryBlob {
  fileName: string;
  mimeType: string;
  base64: string;
}

const parsedDocumentCache = new Map<string, ParsedCacheEntry>();
let totalParsedCacheBytes = 0;

const SUPPORTED_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/gif",
  "image/webp",
]);

const MEDIA_EXT_TO_IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

const DOCX_MIME =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX_MIME =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const PPTX_MIME =
  "application/vnd.openxmlformats-officedocument.presentationml.presentation";

const LEGACY_OFFICE_MIME_TYPES = new Map<string, string>([
  ["application/msword", ".doc"],
  ["application/vnd.ms-excel", ".xls"],
  ["application/vnd.ms-powerpoint", ".ppt"],
]);

const UNSUPPORTED_EXECUTABLE_EXTENSIONS = new Set([
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".bin",
  ".msi",
  ".dmg",
  ".pkg",
  ".app",
  ".com",
  ".bat",
  ".cmd",
  ".wasm",
  ".o",
  ".a",
  ".class",
  ".jar",
  ".apk",
  ".ipa",
  ".deb",
  ".rpm",
  ".elf",
  ".sys",
  ".drv",
]);

const UNSUPPORTED_ARCHIVE_EXTENSIONS = new Set([
  ".zip",
  ".tar",
  ".gz",
  ".tgz",
  ".bz2",
  ".xz",
  ".7z",
  ".rar",
  ".iso",
]);

const TEXT_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".markdown",
  ".csv",
  ".tsv",
  ".json",
  ".jsonl",
  ".ndjson",
  ".html",
  ".htm",
  ".xml",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".cfg",
  ".conf",
  ".log",
  ".sql",
  ".graphql",
  ".gql",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".mts",
  ".cts",
  ".jsx",
  ".tsx",
  ".py",
  ".rb",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".swift",
  ".c",
  ".h",
  ".cpp",
  ".hpp",
  ".cs",
  ".php",
  ".sh",
  ".bash",
  ".zsh",
  ".css",
  ".scss",
  ".less",
  ".svg",
  ".env",
]);

const TEXT_MIME_TYPES = new Set([
  "application/json",
  "application/x-ndjson",
  "application/xml",
  "application/xhtml+xml",
  "application/yaml",
  "application/x-yaml",
  "application/javascript",
  "application/typescript",
  "application/sql",
  "application/graphql",
  "application/toml",
  "image/svg+xml",
]);

const UNSUPPORTED_BINARY_MIME_TYPES = new Set([
  "application/octet-stream",
  "application/x-msdownload",
  "application/x-executable",
  "application/x-mach-binary",
  "application/x-dosexec",
  "application/x-elf",
  "application/x-sh",
  "application/zip",
  "application/x-zip-compressed",
  "application/gzip",
  "application/x-gzip",
  "application/x-tar",
  "application/x-7z-compressed",
  "application/vnd.rar",
  "application/java-archive",
  "application/wasm",
]);

const SUPPORTED_SUMMARY =
  "Supported formats: images (PNG, JPEG, GIF, WebP), PDF, Office documents (DOCX, XLSX, PPTX), and plain text/code files (TXT, MD, CSV, TSV, JSON, HTML, XML, YAML, etc.).";

export function classifyLocalFile(
  filePath: string,
  mimeType: string,
): LocalFileKind {
  const normalizedMime =
    mimeType.trim().toLowerCase().split(";")[0]?.trim() ?? "";
  const ext = fileExtension(filePath);

  if (UNSUPPORTED_EXECUTABLE_EXTENSIONS.has(ext)) {
    throw new OrchaError(
      "unsupported_content_type",
      `Unsupported file format "${ext}" for "${portableBasename(filePath)}". Executable and binary files cannot be sent to models. ${SUPPORTED_SUMMARY}`,
    );
  }
  if (UNSUPPORTED_ARCHIVE_EXTENSIONS.has(ext)) {
    throw new OrchaError(
      "unsupported_content_type",
      `Unsupported archive format "${ext}" for "${portableBasename(filePath)}". Extract the files inside the archive before attaching them. ${SUPPORTED_SUMMARY}`,
    );
  }

  const legacyExt = LEGACY_OFFICE_MIME_TYPES.get(normalizedMime);
  if (legacyExt || ext === ".doc" || ext === ".xls" || ext === ".ppt") {
    const label = legacyExt ?? ext;
    throw new OrchaError(
      "unsupported_content_type",
      `Legacy binary Office format "${label}" is not supported for "${portableBasename(filePath)}". Convert it to .docx, .xlsx, .pptx, or .pdf first.`,
    );
  }

  if (normalizedMime === DOCX_MIME || ext === ".docx") {
    return "docx";
  }
  if (normalizedMime === XLSX_MIME || ext === ".xlsx") {
    return "xlsx";
  }
  if (normalizedMime === PPTX_MIME || ext === ".pptx") {
    return "pptx";
  }
  if (normalizedMime === "application/pdf" || ext === ".pdf") {
    return "pdf";
  }
  if (
    SUPPORTED_IMAGE_MIME_TYPES.has(normalizedMime) ||
    ext === ".png" ||
    ext === ".jpg" ||
    ext === ".jpeg" ||
    ext === ".gif" ||
    ext === ".webp"
  ) {
    if (
      normalizedMime &&
      normalizedMime.startsWith("image/") &&
      !SUPPORTED_IMAGE_MIME_TYPES.has(normalizedMime) &&
      normalizedMime !== "image/svg+xml"
    ) {
      throw new OrchaError(
        "unsupported_content_type",
        `Unsupported image MIME type "${normalizedMime}" for "${portableBasename(filePath)}". Supported image types are PNG, JPEG, GIF, and WebP.`,
      );
    }
    return "image";
  }
  if (
    normalizedMime.startsWith("text/") ||
    TEXT_MIME_TYPES.has(normalizedMime) ||
    TEXT_EXTENSIONS.has(ext)
  ) {
    return "text";
  }
  if (normalizedMime.startsWith("audio/")) {
    return "audio";
  }
  if (normalizedMime.startsWith("video/")) {
    return "video";
  }
  if (UNSUPPORTED_BINARY_MIME_TYPES.has(normalizedMime)) {
    throw new OrchaError(
      "unsupported_content_type",
      `Unsupported binary file "${portableBasename(filePath)}" (${normalizedMime}). ${SUPPORTED_SUMMARY}`,
    );
  }

  throw new OrchaError(
    "unsupported_content_type",
    `Unsupported file "${portableBasename(filePath)}" with MIME type "${normalizedMime || "unknown"}". ${SUPPORTED_SUMMARY}`,
  );
}

export function assertSupportedLocalFile(
  filePath: string,
  mimeType: string,
): LocalFileKind {
  return classifyLocalFile(filePath, mimeType);
}

export function assertProviderSupportsFileKind(
  provider: ProviderName,
  kind: LocalFileKind,
  fileName: string,
  mimeType: string,
): void {
  if (
    kind === "text" ||
    kind === "docx" ||
    kind === "xlsx" ||
    kind === "pptx"
  ) {
    return;
  }

  if (provider === "deepseek") {
    throw new OrchaError(
      "unsupported_content_type",
      `Provider "${provider}" is text-only and cannot accept ${kind} attachment "${fileName}" (${mimeType}). Supported attachments for "${provider}" are text and Office files (TXT, MD, CSV, JSON, DOCX, XLSX, PPTX).`,
    );
  }

  if (kind === "audio" || kind === "video") {
    if (provider === "googlegenai" || provider === "vertexai") {
      return;
    }
    throw new OrchaError(
      "unsupported_content_type",
      `Provider "${provider}" does not support ${kind} attachments ("${fileName}", ${mimeType}).`,
    );
  }
}

export async function prepareLocalFileForProvider(
  content: LocalFileContent,
  provider: ProviderName,
  storageContext?: ParsedFileStorageContext,
): Promise<PreparedProviderFile> {
  const fileName = portableBasename(content.filePath);
  try {
    return await prepareAvailableFile(
      content,
      provider,
      fileName,
      storageContext,
    );
  } catch (error) {
    // Both the document parser and the binary reader wrap filesystem errors.
    const cause = error instanceof OrchaError ? error.cause : undefined;
    if (
      isInlineBlobUri(content.filePath) ||
      !(error instanceof OrchaError) ||
      error.details?.filePath !== content.filePath ||
      !cause ||
      typeof cause !== "object" ||
      !("code" in cause) ||
      (cause.code !== "ENOENT" && cause.code !== "ENOTDIR")
    ) {
      throw error;
    }
    return {
      mode: "missing",
      text: `[Attachment ${JSON.stringify(fileName)} is no longer available. Ask the user to reattach it if you still need it.]`,
    };
  }
}

// Converted messages must not outlive the local files they embed.
export function hasLocalFileAttachment(message: ProviderMessage): boolean {
  const isLocalFile = (content: MessageContent) =>
    content.type === "file" && !isInlineBlobUri(content.filePath);
  return message.role === "user"
    ? Array.isArray(message.content) && message.content.some(isLocalFile)
    : message.role === "tool" &&
        message.results.some((result) => result.contents?.some(isLocalFile));
}

async function prepareAvailableFile(
  content: LocalFileContent,
  provider: ProviderName,
  fileName: string,
  storageContext?: ParsedFileStorageContext,
): Promise<PreparedProviderFile> {
  const kind = classifyLocalFile(content.filePath, content.mimeType);

  if (
    kind === "text" ||
    kind === "docx" ||
    kind === "xlsx" ||
    kind === "pptx"
  ) {
    const document = await parseAndCacheLocalDocument(
      content,
      kind,
      storageContext,
    );
    return {
      mode: "parsed_text",
      document,
    };
  }

  // Binary attachment (image, pdf, audio, video).
  const inline = isInlineBlobUri(content.filePath);
  if (inline) {
    assertProviderSupportsFileKind(provider, kind, fileName, content.mimeType);
  }
  const loaded = inline
    ? await loadOrHydrateInlineBinary(content, storageContext)
    : await readLocalFileContent(content);
  if (!inline) {
    assertProviderSupportsFileKind(provider, kind, fileName, content.mimeType);
  }
  return {
    mode: "binary",
    kind,
    fileName: loaded.fileName,
    mimeType: content.mimeType,
    base64: loaded.base64,
    dataUri: loaded.dataUri,
    bytes: loaded.bytes,
  };
}

/**
 * Pure, zero-FS, client-side document parser that works identically in
 * Node.js, Next.js (client & server), React / browsers, and React Native.
 */
export async function parseDocumentBytes(
  input: Uint8Array | ArrayBuffer,
  options: {
    fileName: string;
    mimeType?: string;
  },
): Promise<ParsedLocalDocument> {
  const bytes =
    input instanceof Uint8Array ? input : new Uint8Array(input);
  const fileName = portableBasename(options.fileName.trim()) || "document";
  const mimeType = inferMimeTypeFromFileName(fileName, options.mimeType);
  const kind = classifyLocalFile(fileName, mimeType);
  if (
    kind !== "text" &&
    kind !== "docx" &&
    kind !== "xlsx" &&
    kind !== "pptx"
  ) {
    throw new OrchaError(
      "unsupported_content_type",
      `File "${fileName}" (${mimeType}) is a ${kind} attachment and does not require text parsing.`,
    );
  }

  const contentHash = (await sha256Hex(bytes)).slice(0, 16);
  const cacheKey = `${PARSER_VERSION}|bytes|${kind}|${fileName}|${bytes.byteLength}|${contentHash}`;
  const memoryCached = getParsedDocumentFromMemory(cacheKey);
  if (memoryCached) {
    return memoryCached;
  }

  const parsed = await parseRawDocumentBytes(bytes, kind, fileName);
  const ref = `orcha-parsed://${contentHash}/${fileName}`;
  const images: ExtractedDocumentImage[] = parsed.rawImages.map((raw, i) => {
    const base64 = bytesToBase64(raw.bytes);
    return {
      id: raw.id,
      label: raw.label,
      mimeType: raw.mimeType,
      filePath: `${ref}#img-${i + 1}`,
      bytes: raw.bytes,
      base64,
      dataUri: `data:${raw.mimeType};base64,${base64}`,
    };
  });

  const doc = buildParsedDocument(kind, fileName, mimeType, parsed.text, ref, images);
  setParsedDocumentCache(cacheKey, doc);
  return doc;
}

/**
 * Removes all session-linked parsed files (Node `.orcha/parsed/<sessionId>/`
 * and any `parsed_file:*` / `file_blob:*` entries in SessionDataStore).
 */
export async function cleanupSessionParsedFiles(
  sessionId: string,
  storageContext?: ParsedFileStorageContext,
): Promise<void> {
  if (!sessionId?.trim()) {
    return;
  }
  const safeSession = sanitizeSegment(sessionId);

  if (storageContext?.parsedDir && isNodeRuntime()) {
    try {
      const fsModule = "node:fs/promises";
      const pathModule = "node:path";
      const { rm } = await import(fsModule);
      const path = await import(pathModule);
      const sessionDir = path.join(storageContext.parsedDir, safeSession);
      await rm(sessionDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup failures if directory does not exist.
    }
  }

  if (storageContext?.dataStore) {
    try {
      const entries = await storageContext.dataStore.list(sessionId);
      for (const entry of entries) {
        if (
          entry.key.startsWith("parsed_file:") ||
          entry.key.startsWith("file_blob:")
        ) {
          await storageContext.dataStore.delete(sessionId, entry.key);
        }
      }
    } catch {
      // Ignore storage cleanup failures.
    }
  }
}

export async function parseAndCacheLocalDocument(
  content: LocalFileContent,
  kind: "text" | "docx" | "xlsx" | "pptx",
  storageContext?: ParsedFileStorageContext,
): Promise<ParsedLocalDocument> {
  const fileName = portableBasename(content.filePath);
  const inline = isInlineBlobUri(content.filePath);
  const sessionId = storageContext?.sessionId;
  const useNodeDisk = Boolean(
    isNodeRuntime() &&
      (storageContext?.parsedDir || !storageContext?.dataStore),
  );

  let cacheKey: string;
  let storageHash: string;

  if (inline) {
    storageHash = extractInlineBlobHash(content.filePath);
    cacheKey = `${PARSER_VERSION}|inline|${sessionId ?? "shared"}|${kind}|${content.filePath}`;
  } else {
    const fsModule = "node:fs/promises";
    const { stat } = await import(fsModule);
    let fileStats: { mtimeMs: number; size: number };
    try {
      fileStats = await stat(content.filePath);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new OrchaError(
        "invalid_input",
        `Failed to read local file "${content.filePath}": ${reason}`,
        {
          retryable: false,
          cause: error,
          details: { filePath: content.filePath },
        },
      );
    }
    cacheKey = `${PARSER_VERSION}|${sessionId ?? "shared"}|${kind}|${content.filePath}|${fileStats.mtimeMs}|${fileStats.size}`;
    storageHash = (await sha256Hex(cacheKey)).slice(0, 12);
  }

  const memoryCached = getParsedDocumentFromMemory(cacheKey);
  if (memoryCached) {
    return memoryCached;
  }

  const parsedFileDataKey = buildParsedFileDataKey(fileName, storageHash);

  // 1. Check SessionDataStore (SQLite, IndexedDB, React Native, Cloud, Memory).
  if (sessionId && storageContext?.dataStore && !useNodeDisk) {
    const stored = await loadParsedDocumentFromSessionStore(
      storageContext.dataStore,
      sessionId,
      parsedFileDataKey,
    );
    if (stored) {
      setParsedDocumentCache(cacheKey, stored);
      return stored;
    }
  }

  // 2. Check Node `.orcha/parsed/<sessionId>/` disk cache.
  let diskTextPath: string | undefined;
  if (useNodeDisk) {
    diskTextPath = await resolveNodeParsedFilePath(
      fileName,
      storageHash,
      storageContext,
    );
    const cachedDisk = await loadParsedDocumentFromNodeDisk(
      diskTextPath,
      kind,
      fileName,
      content.mimeType,
    );
    if (cachedDisk) {
      setParsedDocumentCache(cacheKey, cachedDisk);
      return cachedDisk;
    }
  }

  // 3. Cache miss — read bytes and parse client-side.
  const loaded = await readLocalFileContent(content);
  const parsed = await parseRawDocumentBytes(loaded.bytes, kind, fileName);

  // 4. Persist session-linked artifact cleanly.
  if (sessionId && storageContext?.dataStore && !useNodeDisk) {
    const dataKey = parsedFileDataKey;
    const ref = `session://${sessionId}/${dataKey}`;
    const images: ExtractedDocumentImage[] = parsed.rawImages.map((raw, i) => {
      const base64 = bytesToBase64(raw.bytes);
      return {
        id: raw.id,
        label: raw.label,
        mimeType: raw.mimeType,
        filePath: `${ref}#img-${i + 1}`,
        bytes: raw.bytes,
        base64,
        dataUri: `data:${raw.mimeType};base64,${base64}`,
      };
    });
    const record: SessionStoredParsedDocument = {
      version: PARSER_VERSION,
      kind,
      fileName,
      mimeType: content.mimeType,
      text: parsed.text,
      images: images.map((img) => ({
        id: img.id,
        label: img.label,
        mimeType: img.mimeType,
        base64: img.base64,
      })),
    };
    try {
      await storageContext.dataStore.set(sessionId, dataKey, record);
    } catch {
      // Non-fatal: keep in-memory cache even if persistence fails.
    }
    const doc = buildParsedDocument(
      kind,
      fileName,
      content.mimeType,
      parsed.text,
      ref,
      images,
    );
    setParsedDocumentCache(cacheKey, doc);
    return doc;
  }

  if (useNodeDisk && diskTextPath) {
    const { persistedPath, images } = await persistParsedArtifactsToNodeDisk(
      diskTextPath,
      parsed.text,
      parsed.rawImages,
    );
    const doc = buildParsedDocument(
      kind,
      fileName,
      content.mimeType,
      parsed.text,
      persistedPath,
      images,
    );
    setParsedDocumentCache(cacheKey, doc);
    return doc;
  }

  // Pure in-memory fallback (no session storage & no Node FS).
  const ref = `orcha-parsed://${storageHash}/${fileName}`;
  const images: ExtractedDocumentImage[] = parsed.rawImages.map((raw, i) => {
    const base64 = bytesToBase64(raw.bytes);
    return {
      id: raw.id,
      label: raw.label,
      mimeType: raw.mimeType,
      filePath: `${ref}#img-${i + 1}`,
      bytes: raw.bytes,
      base64,
      dataUri: `data:${raw.mimeType};base64,${base64}`,
    };
  });
  const doc = buildParsedDocument(
    kind,
    fileName,
    content.mimeType,
    parsed.text,
    ref,
    images,
  );
  setParsedDocumentCache(cacheKey, doc);
  return doc;
}

async function parseRawDocumentBytes(
  bytes: Uint8Array,
  kind: "text" | "docx" | "xlsx" | "pptx",
  fileName: string,
): Promise<ParsedDocumentOutput> {
  if (kind === "text") {
    return {
      text: decodeUtf8Text(bytes, fileName),
      rawImages: [],
    };
  }
  if (kind === "docx") {
    return parseDocx(bytes, fileName);
  }
  if (kind === "xlsx") {
    return {
      text: await parseXlsx(bytes, fileName),
      rawImages: [],
    };
  }
  return parsePptx(bytes, fileName);
}

function buildParsedFileDataKey(fileName: string, storageHash: string): string {
  const slug = sanitizeStorageFileSlug(fileName);
  const shortHash = storageHash.slice(0, 12);
  return slug ? `parsed_file:${slug}_${shortHash}` : `parsed_file:${storageHash}`;
}

function buildFileBlobDataKey(
  fileName: string | undefined,
  hash: string,
): string {
  const slug = fileName ? sanitizeStorageFileSlug(fileName) : "";
  const shortHash = hash.slice(0, 12);
  return slug ? `file_blob:${slug}_${shortHash}` : `file_blob:${hash}`;
}

function sanitizeStorageFileSlug(fileName: string): string {
  return fileName
    .replace(/^.*[\\/]/, "")
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
}

async function loadOrHydrateInlineBinary(
  content: LocalFileContent,
  storageContext?: ParsedFileStorageContext,
): Promise<{
  bytes: Uint8Array;
  base64: string;
  dataUri: string;
  fileName: string;
}> {
  const hash = extractInlineBlobHash(content.filePath);
  const blobKey = buildFileBlobDataKey(portableBasename(content.filePath), hash);
  const inMem = getInlineFileBlob(content.filePath);
  if (inMem) {
    if (storageContext?.sessionId && storageContext.dataStore) {
      try {
        const existing = await storageContext.dataStore.get(
          storageContext.sessionId,
          blobKey,
        );
        if (!existing) {
          const payload: SessionStoredBinaryBlob = {
            fileName: inMem.fileName,
            mimeType: content.mimeType,
            base64: inMem.base64,
          };
          await storageContext.dataStore.set(
            storageContext.sessionId,
            blobKey,
            payload,
          );
        }
      } catch {
        // Non-fatal: binary is still available in memory.
      }
    }
    return inMem;
  }

  if (storageContext?.sessionId && storageContext.dataStore) {
    try {
      const stored = (await storageContext.dataStore.get(
        storageContext.sessionId,
        blobKey,
      )) as SessionStoredBinaryBlob | undefined;
      if (stored && typeof stored.base64 === "string") {
        const bytes = base64ToBytes(stored.base64);
        return {
          bytes,
          base64: stored.base64,
          dataUri: `data:${stored.mimeType || content.mimeType};base64,${stored.base64}`,
          fileName: stored.fileName || portableBasename(content.filePath),
        };
      }
    } catch {
      // Fall through to error below.
    }
  }

  throw new OrchaError(
    "invalid_input",
    `Inline file "${portableBasename(content.filePath)}" could not be hydrated from session storage. Please re-attach the file.`,
    { retryable: false, details: { filePath: content.filePath } },
  );
}

function getParsedDocumentFromMemory(
  cacheKey: string,
): ParsedLocalDocument | undefined {
  const memoryCached = parsedDocumentCache.get(cacheKey);
  if (!memoryCached) {
    return undefined;
  }
  parsedDocumentCache.delete(cacheKey);
  parsedDocumentCache.set(cacheKey, memoryCached);
  return memoryCached.value;
}

function buildParsedDocument(
  kind: "text" | "docx" | "xlsx" | "pptx",
  fileName: string,
  mimeType: string,
  text: string,
  parsedFilePath: string,
  images: ExtractedDocumentImage[],
): ParsedLocalDocument {
  const body = text.trim() || "(empty document)";
  const imageSummary =
    images.length > 0 ? ` | embedded_images: ${images.length}` : "";
  const header = `[Attached file: ${fileName} (${mimeType}) | parsed_file: ${parsedFilePath}${imageSummary}]`;
  return {
    kind,
    fileName,
    mimeType,
    text: body,
    parsedFilePath,
    formattedText: `${header}\n\n${body}`,
    images,
  };
}

function setParsedDocumentCache(
  cacheKey: string,
  doc: ParsedLocalDocument,
): void {
  const imageBytes = doc.images.reduce(
    (sum, img) => sum + img.bytes.byteLength,
    0,
  );
  const byteLength = utf8Encoder.encode(doc.formattedText).byteLength + imageBytes;
  if (byteLength > MAX_PARSED_CACHE_BYTES) {
    return;
  }
  const existing = parsedDocumentCache.get(cacheKey);
  if (existing) {
    totalParsedCacheBytes -= existing.byteLength;
    parsedDocumentCache.delete(cacheKey);
  }
  while (
    parsedDocumentCache.size >= MAX_PARSED_CACHE_ENTRIES ||
    totalParsedCacheBytes + byteLength > MAX_PARSED_CACHE_BYTES
  ) {
    const oldest = parsedDocumentCache.keys().next().value;
    if (!oldest) break;
    const evicted = parsedDocumentCache.get(oldest);
    if (evicted) {
      totalParsedCacheBytes -= evicted.byteLength;
    }
    parsedDocumentCache.delete(oldest);
  }
  parsedDocumentCache.set(cacheKey, { cacheKey, byteLength, value: doc });
  totalParsedCacheBytes += byteLength;
}

async function loadParsedDocumentFromSessionStore(
  dataStore: NonNullable<ParsedFileStorageContext["dataStore"]>,
  sessionId: string,
  dataKey: string,
): Promise<ParsedLocalDocument | undefined> {
  try {
    const raw = (await dataStore.get(
      sessionId,
      dataKey,
    )) as SessionStoredParsedDocument | undefined;
    if (
      !raw ||
      raw.version !== PARSER_VERSION ||
      typeof raw.text !== "string" ||
      !Array.isArray(raw.images)
    ) {
      return undefined;
    }
    const ref = `session://${sessionId}/${dataKey}`;
    const images: ExtractedDocumentImage[] = raw.images.map((img, i) => {
      const bytes = base64ToBytes(img.base64);
      return {
        id: img.id,
        label: img.label,
        mimeType: img.mimeType,
        filePath: `${ref}#img-${i + 1}`,
        bytes,
        base64: img.base64,
        dataUri: `data:${img.mimeType};base64,${img.base64}`,
      };
    });
    return buildParsedDocument(
      raw.kind,
      raw.fileName,
      raw.mimeType,
      raw.text,
      ref,
      images,
    );
  } catch {
    return undefined;
  }
}

async function resolveNodeParsedFilePath(
  fileName: string,
  hash: string,
  storageContext?: ParsedFileStorageContext,
): Promise<string> {
  const pathModule = "node:path";
  const path = await import(pathModule);
  const baseDir =
    storageContext?.parsedDir ?? path.resolve(process.cwd(), ".orcha", "parsed");
  const sessionFolder = storageContext?.sessionId
    ? sanitizeSegment(storageContext.sessionId)
    : "_shared";
  const safeBase = sanitizeSegment(fileName).slice(0, 64);
  return path.join(baseDir, sessionFolder, `${safeBase}.${hash}.txt`);
}

async function loadParsedDocumentFromNodeDisk(
  parsedFilePath: string,
  kind: "text" | "docx" | "xlsx" | "pptx",
  fileName: string,
  mimeType: string,
): Promise<ParsedLocalDocument | undefined> {
  const fsModule = "node:fs/promises";
  const pathModule = "node:path";
  const { readFile } = await import(fsModule);
  const path = await import(pathModule);
  try {
    const diskText = await readFile(parsedFilePath, "utf8");
    const rawManifest = await readFile(`${parsedFilePath}.meta.json`, "utf8");
    const parsed = JSON.parse(rawManifest) as DiskImageManifest;
    if (!parsed || !Array.isArray(parsed.images)) {
      return undefined;
    }
    const dir = path.dirname(parsedFilePath);
    const images: ExtractedDocumentImage[] = [];
    for (const entry of parsed.images) {
      // Strictly resolve relative filename inside the session parsed directory.
      const safeFileName = path.basename(entry.fileName);
      if (!safeFileName || safeFileName !== entry.fileName) {
        return undefined;
      }
      const imgPath = path.join(dir, safeFileName);
      const rawBytes = await readFile(imgPath);
      const bytes = new Uint8Array(
        rawBytes.buffer,
        rawBytes.byteOffset,
        rawBytes.byteLength,
      );
      const base64 = bytesToBase64(bytes);
      images.push({
        id: entry.id,
        label: entry.label,
        mimeType: entry.mimeType,
        filePath: imgPath,
        bytes,
        base64,
        dataUri: `data:${entry.mimeType};base64,${base64}`,
      });
    }
    return buildParsedDocument(
      kind,
      fileName,
      mimeType,
      diskText,
      parsedFilePath,
      images,
    );
  } catch {
    return undefined;
  }
}

async function persistParsedArtifactsToNodeDisk(
  baseTextPath: string,
  text: string,
  rawImages: RawExtractedImage[],
): Promise<{
  persistedPath: string;
  images: ExtractedDocumentImage[];
}> {
  const fsModule = "node:fs/promises";
  const pathModule = "node:path";
  const { mkdir, writeFile } = await import(fsModule);
  const path = await import(pathModule);

  try {
    const dir = path.dirname(baseTextPath);
    await mkdir(dir, { recursive: true });
    await writeFile(baseTextPath, text, "utf8");

    const stem = path.basename(baseTextPath).replace(/\.txt$/i, "");
    const images: ExtractedDocumentImage[] = [];
    const manifestEntries: DiskImageManifest["images"] = [];

    for (let i = 0; i < rawImages.length; i += 1) {
      const raw = rawImages[i];
      const imgFileName = `${stem}.img-${i + 1}${raw.ext}`;
      const imgPath = path.join(dir, imgFileName);
      await writeFile(imgPath, raw.bytes);
      const base64 = bytesToBase64(raw.bytes);
      images.push({
        id: raw.id,
        label: raw.label,
        mimeType: raw.mimeType,
        filePath: imgPath,
        bytes: raw.bytes,
        base64,
        dataUri: `data:${raw.mimeType};base64,${base64}`,
      });
      manifestEntries.push({
        id: raw.id,
        label: raw.label,
        mimeType: raw.mimeType,
        fileName: imgFileName,
      });
    }

    await writeFile(
      `${baseTextPath}.meta.json`,
      JSON.stringify({ images: manifestEntries }),
      "utf8",
    );
    return { persistedPath: baseTextPath, images };
  } catch {
    // Non-fatal: return in-memory parsed artifacts if directory is not writable.
    const images: ExtractedDocumentImage[] = rawImages.map((raw) => {
      const base64 = bytesToBase64(raw.bytes);
      return {
        id: raw.id,
        label: raw.label,
        mimeType: raw.mimeType,
        filePath: baseTextPath,
        bytes: raw.bytes,
        base64,
        dataUri: `data:${raw.mimeType};base64,${base64}`,
      };
    });
    return { persistedPath: baseTextPath, images };
  }
}

function isNodeRuntime(): boolean {
  return (
    typeof process !== "undefined" &&
    typeof process.versions === "object" &&
    Boolean(process.versions?.node)
  );
}

function sanitizeSegment(value: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^\.+/, "");
  return cleaned || "item";
}

function decodeUtf8Text(bytes: Uint8Array, fileName: string): string {
  const sampleLen = Math.min(bytes.length, 4096);
  for (let i = 0; i < sampleLen; i += 1) {
    if (bytes[i] === 0) {
      throw new OrchaError(
        "unsupported_content_type",
        `File "${fileName}" appears to be binary rather than UTF-8 text and cannot be parsed as text.`,
      );
    }
  }
  const decoded = utf8Decoder.decode(bytes);
  return decoded.replace(/^\uFEFF/, "");
}

function readZipUtf8(
  files: Map<string, Uint8Array>,
  key: string,
): string | undefined {
  const data = files.get(key);
  return data ? utf8Decoder.decode(data) : undefined;
}

async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string" ? utf8Encoder.encode(data) : data;
  if (isNodeRuntime()) {
    try {
      const cryptoModule = "node:crypto";
      const { createHash } = await import(cryptoModule);
      return createHash("sha256").update(bytes).digest("hex");
    } catch {
      // Fall through to Web Crypto / JS fallback.
    }
  }
  if (
    typeof globalThis.crypto !== "undefined" &&
    typeof globalThis.crypto.subtle?.digest === "function"
  ) {
    try {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const digest = await globalThis.crypto.subtle.digest("SHA-256", copy);
      const view = new Uint8Array(digest);
      let hex = "";
      for (let i = 0; i < view.length; i += 1) {
        hex += view[i].toString(16).padStart(2, "0");
      }
      return hex;
    } catch {
      // Fall through to pure-JS hash.
    }
  }
  // Lightweight deterministic 128-bit fallback for environments without WebCrypto (e.g. older Hermes).
  let a = 0x811c9dc5;
  let b = 0x9e3779b9;
  let c = 0x85ebca6b;
  let d = 0xc2b2ae35;
  for (let i = 0; i < bytes.length; i += 1) {
    const v = bytes[i];
    a = Math.imul(a ^ v, 0x01000193);
    b = Math.imul(b ^ ((v + i) & 0xff), 0x85ebca6b);
    c = Math.imul(c ^ ((v ^ 0xa5) & 0xff), 0xc2b2ae35);
    d = Math.imul(d ^ ((v + (i >>> 8)) & 0xff), 0x27d4eb2d);
  }
  return [a, b, c, d]
    .map((n) => (n >>> 0).toString(16).padStart(8, "0"))
    .join("");
}

// ---------------------------------------------------------------------------
// Minimal, spec-compliant ZIP reader (EOCD + Central Directory + Deflate)
// ---------------------------------------------------------------------------

interface ZipEntry {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

function shouldExtractZipEntry(normalizedName: string): boolean {
  if (normalizedName.endsWith(".xml") || normalizedName.endsWith(".rels")) {
    return true;
  }
  if (
    /^(?:ppt|word)\/media\//i.test(normalizedName) &&
    fileExtension(normalizedName) in MEDIA_EXT_TO_IMAGE_MIME
  ) {
    return true;
  }
  return false;
}

async function readZipEntries(
  bytes: Uint8Array,
  fileName: string,
): Promise<Map<string, Uint8Array>> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 22 || view.getUint32(0, true) !== 0x04034b50) {
    throw new OrchaError(
      "invalid_input",
      `File "${fileName}" is not a valid Office Open XML (ZIP) document.`,
    );
  }

  const minEocdOffset = Math.max(0, bytes.byteLength - 65557);
  let eocdOffset = -1;
  for (let offset = bytes.byteLength - 22; offset >= minEocdOffset; offset -= 1) {
    if (view.getUint32(offset, true) === 0x06054b50) {
      eocdOffset = offset;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new OrchaError(
      "invalid_input",
      `File "${fileName}" is corrupted (missing ZIP central directory).`,
    );
  }

  const centralDirSize = view.getUint32(eocdOffset + 12, true);
  const centralDirOffset = view.getUint32(eocdOffset + 16, true);
  const centralDirEnd = centralDirOffset + centralDirSize;
  if (centralDirOffset > bytes.byteLength || centralDirEnd > bytes.byteLength) {
    throw new OrchaError(
      "invalid_input",
      `File "${fileName}" has an invalid ZIP central directory offset.`,
    );
  }

  const entries: ZipEntry[] = [];
  let cursor = centralDirOffset;
  while (cursor + 46 <= centralDirEnd) {
    if (view.getUint32(cursor, true) !== 0x02014b50) {
      break;
    }
    const compressionMethod = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);
    const name = utf8Decoder.decode(
      bytes.subarray(cursor + 46, cursor + 46 + nameLen),
    );
    entries.push({
      name,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    cursor += 46 + nameLen + extraLen + commentLen;
  }

  const files = new Map<string, Uint8Array>();
  let totalDecompressed = 0;

  for (const entry of entries) {
    if (entry.name.endsWith("/")) {
      continue;
    }
    const normalizedName = normalizeZipPath(entry.name);
    if (!shouldExtractZipEntry(normalizedName)) {
      continue;
    }
    const isMedia = /^(?:ppt|word)\/media\//i.test(normalizedName);
    const entryLimit = isMedia ? MAX_SINGLE_IMAGE_BYTES : MAX_ZIP_ENTRY_BYTES;
    if (entry.uncompressedSize > entryLimit) {
      if (isMedia) {
        // Skip oversized embedded media rather than failing the whole document.
        continue;
      }
      throw new OrchaError(
        "invalid_input",
        `XML entry "${entry.name}" inside "${fileName}" exceeds maximum supported size.`,
      );
    }

    const lh = entry.localHeaderOffset;
    if (lh + 30 > bytes.byteLength || view.getUint32(lh, true) !== 0x04034b50) {
      continue;
    }
    const lhNameLen = view.getUint16(lh + 26, true);
    const lhExtraLen = view.getUint16(lh + 28, true);
    const dataStart = lh + 30 + lhNameLen + lhExtraLen;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > bytes.byteLength) {
      continue;
    }

    const slice = bytes.subarray(dataStart, dataEnd);
    let data: Uint8Array;
    if (entry.compressionMethod === 0) {
      data = slice.slice();
    } else if (entry.compressionMethod === 8) {
      try {
        data = await inflateRawBytes(slice, entryLimit);
      } catch {
        if (isMedia) continue;
        throw new OrchaError(
          "invalid_input",
          `Failed to decompress entry "${entry.name}" inside "${fileName}".`,
        );
      }
    } else {
      continue;
    }

    totalDecompressed += data.byteLength;
    if (totalDecompressed > MAX_ZIP_TOTAL_BYTES) {
      if (isMedia) {
        continue;
      }
      throw new OrchaError(
        "invalid_input",
        `Decompressed content in "${fileName}" exceeds maximum supported size.`,
      );
    }
    files.set(normalizedName, data);
  }

  return files;
}

let cachedNodeInflateRawSync:
  | ((input: Uint8Array, options: { maxOutputLength: number }) => Uint8Array)
  | null
  | undefined;

async function inflateRawBytes(
  slice: Uint8Array,
  maxOutputLength: number,
): Promise<Uint8Array> {
  // 1. Node.js native C++ fast path.
  if (isNodeRuntime() && cachedNodeInflateRawSync !== null) {
    if (cachedNodeInflateRawSync === undefined) {
      try {
        const zlibModule = "node:zlib";
        const mod = await import(zlibModule);
        cachedNodeInflateRawSync = mod.inflateRawSync;
      } catch {
        cachedNodeInflateRawSync = null;
      }
    }
    if (cachedNodeInflateRawSync) {
      const out = cachedNodeInflateRawSync(slice, { maxOutputLength });
      return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
    }
  }

  // 2. Web Standard native DecompressionStream("deflate-raw") (browsers, Edge, modern Expo).
  if (typeof DecompressionStream !== "undefined") {
    try {
      return await inflateRawWithDecompressionStream(slice, maxOutputLength);
    } catch (err) {
      if (err instanceof Error && err.message.includes("maxOutputLength")) {
        throw err;
      }
      // Fall through to pure-JS RFC 1951 inflate if runtime lacks deflate-raw support.
    }
  }

  // 3. Lightweight zero-dependency RFC 1951 raw-deflate fallback (older React Native Hermes).
  return inflateRawPureJs(slice, maxOutputLength);
}

/** @internal Exported for cross-runtime verification in unit tests. */
export async function inflateRawWithDecompressionStream(
  slice: Uint8Array,
  maxOutputLength: number,
): Promise<Uint8Array> {
  const stream = new DecompressionStream("deflate-raw");
  const writer = stream.writable.getWriter();
  const copy = new Uint8Array(slice.byteLength);
  copy.set(slice);
  let writeError: unknown;
  const writePromise = writer
    .write(copy)
    .then(() => writer.close())
    .catch((error) => {
      writeError = error;
    });
  const reader = stream.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxOutputLength) {
          await reader.cancel().catch(() => {});
          await writer.abort().catch(() => {});
          await writePromise;
          throw new Error("Decompressed output exceeds maxOutputLength.");
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  await writePromise;
  if (writeError !== undefined) {
    throw writeError;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

// Minimal RFC 1951 raw-deflate decoder (~110 lines, zero dependencies).
const LEN_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67,
  83, 99, 115, 131, 163, 195, 227, 258,
];
const LEN_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5,
  5, 5, 0,
];
const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769,
  1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11,
  11, 12, 12, 13, 13,
];
const CL_ORDER = [
  16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
];

interface HuffTree {
  counts: Int32Array;
  symbols: Int32Array;
}

function buildHuffTree(lengths: Uint8Array): HuffTree {
  const counts = new Int32Array(16);
  for (let i = 0; i < lengths.length; i += 1) {
    if (lengths[i] > 0) counts[lengths[i]] += 1;
  }
  const offsets = new Int32Array(16);
  for (let i = 1; i < 15; i += 1) {
    offsets[i + 1] = offsets[i] + counts[i];
  }
  const symbols = new Int32Array(lengths.length);
  for (let i = 0; i < lengths.length; i += 1) {
    const len = lengths[i];
    if (len > 0) symbols[offsets[len]++] = i;
  }
  return { counts, symbols };
}

const FIXED_LIT_TREE = (() => {
  const lens = new Uint8Array(288);
  lens.fill(8, 0, 144);
  lens.fill(9, 144, 256);
  lens.fill(7, 256, 280);
  lens.fill(8, 280, 288);
  return buildHuffTree(lens);
})();
const FIXED_DIST_TREE = buildHuffTree(new Uint8Array(32).fill(5));

/** @internal Exported for cross-runtime verification in unit tests. */
export function inflateRawPureJs(
  input: Uint8Array,
  maxOutputLength: number,
): Uint8Array {
  let bitPos = 0;
  const totalBits = input.length * 8;
  const readBits = (n: number): number => {
    let v = 0;
    for (let i = 0; i < n; i += 1) {
      if (bitPos >= totalBits) throw new Error("Unexpected EOF in deflate stream.");
      v |= ((input[bitPos >>> 3] >>> (bitPos & 7)) & 1) << i;
      bitPos += 1;
    }
    return v;
  };
  const decodeSym = (tree: HuffTree): number => {
    let code = 0;
    let first = 0;
    let index = 0;
    for (let len = 1; len <= 15; len += 1) {
      code |= readBits(1);
      const count = tree.counts[len];
      if (code - count < first) return tree.symbols[index + (code - first)];
      index += count;
      first = (first + count) << 1;
      code <<= 1;
    }
    throw new Error("Invalid Huffman code.");
  };

  let cap = Math.min(Math.max(input.length * 4, 4096), maxOutputLength);
  let out = new Uint8Array(cap);
  let outPos = 0;
  const ensure = (extra: number): void => {
    const needed = outPos + extra;
    if (needed > maxOutputLength) {
      throw new Error("Decompressed output exceeds maxOutputLength.");
    }
    if (needed > cap) {
      while (cap < needed) cap = Math.min(cap * 2, maxOutputLength);
      const next = new Uint8Array(cap);
      next.set(out.subarray(0, outPos));
      out = next;
    }
  };

  let bfinal = 0;
  while (!bfinal) {
    bfinal = readBits(1);
    const btype = readBits(2);
    if (btype === 0) {
      bitPos = (bitPos + 7) & ~7;
      const bytePos = bitPos >>> 3;
      if (bytePos + 4 > input.length) throw new Error("Truncated stored block.");
      const len = input[bytePos] | (input[bytePos + 1] << 8);
      const nlen = input[bytePos + 2] | (input[bytePos + 3] << 8);
      if ((len ^ 0xffff) !== nlen) throw new Error("Corrupted stored block.");
      bitPos = (bytePos + 4 + len) * 8;
      if (bytePos + 4 + len > input.length) throw new Error("Truncated stored data.");
      ensure(len);
      out.set(input.subarray(bytePos + 4, bytePos + 4 + len), outPos);
      outPos += len;
    } else if (btype === 1 || btype === 2) {
      let litTree = FIXED_LIT_TREE;
      let distTree = FIXED_DIST_TREE;
      if (btype === 2) {
        const hlit = readBits(5) + 257;
        const hdist = readBits(5) + 1;
        const hclen = readBits(4) + 4;
        const clLens = new Uint8Array(19);
        for (let i = 0; i < hclen; i += 1) clLens[CL_ORDER[i]] = readBits(3);
        const clTree = buildHuffTree(clLens);
        const allLens = new Uint8Array(hlit + hdist);
        for (let i = 0; i < allLens.length; ) {
          const sym = decodeSym(clTree);
          if (sym < 16) {
            allLens[i++] = sym;
          } else {
            const rep =
              sym === 16 ? readBits(2) + 3 : sym === 17 ? readBits(3) + 3 : readBits(7) + 11;
            const val = sym === 16 ? allLens[i - 1] : 0;
            for (let r = 0; r < rep && i < allLens.length; r += 1) allLens[i++] = val;
          }
        }
        litTree = buildHuffTree(allLens.subarray(0, hlit));
        distTree = buildHuffTree(allLens.subarray(hlit));
      }
      while (true) {
        const sym = decodeSym(litTree);
        if (sym < 256) {
          ensure(1);
          out[outPos++] = sym;
        } else if (sym === 256) {
          break;
        } else {
          const li = sym - 257;
          const length = LEN_BASE[li] + readBits(LEN_EXTRA[li]);
          const di = decodeSym(distTree);
          const dist = DIST_BASE[di] + readBits(DIST_EXTRA[di]);
          if (dist > outPos) throw new Error("Invalid deflate back-reference.");
          ensure(length);
          for (let i = 0; i < length; i += 1) {
            out[outPos] = out[outPos - dist];
            outPos += 1;
          }
        }
      }
    } else {
      throw new Error("Invalid deflate block type.");
    }
  }
  return out.subarray(0, outPos);
}

function normalizeZipPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\/+/, "");
}

function resolveZipTarget(baseDir: string, target: string): string {
  const normalizedTarget = target.replace(/\\/g, "/");
  if (normalizedTarget.startsWith("/")) {
    return normalizedTarget.slice(1);
  }
  const parts = [
    ...baseDir.split("/").filter(Boolean),
    ...normalizedTarget.split("/").filter(Boolean),
  ];
  const resolved: string[] = [];
  for (const part of parts) {
    if (part === ".") continue;
    if (part === "..") {
      resolved.pop();
    } else {
      resolved.push(part);
    }
  }
  return resolved.join("/");
}

// ---------------------------------------------------------------------------
// Deduplicated embedded image collector (shared by PPTX & DOCX)
// ---------------------------------------------------------------------------

async function createImageCollector() {
  const seenHashes = new Set<string>();
  const images: RawExtractedImage[] = [];
  let totalBytes = 0;
  let omittedByCap = 0;

  return {
    async add(
      mediaPath: string,
      bytes: Uint8Array,
      label: string,
      allowSmall = false,
    ): Promise<{ included: boolean; imageNumber?: number; duplicate?: boolean }> {
      const ext = fileExtension(mediaPath);
      const mimeType = MEDIA_EXT_TO_IMAGE_MIME[ext];
      if (!mimeType) {
        return { included: false };
      }
      if (!allowSmall && bytes.byteLength < MIN_DECORATIVE_IMAGE_BYTES) {
        return { included: false };
      }
      if (bytes.byteLength > MAX_SINGLE_IMAGE_BYTES) {
        omittedByCap += 1;
        return { included: false };
      }
      const hash = await sha256Hex(bytes);
      if (seenHashes.has(hash)) {
        return { included: false, duplicate: true };
      }
      if (
        images.length >= MAX_EXTRACTED_IMAGES ||
        totalBytes + bytes.byteLength > MAX_TOTAL_IMAGE_BYTES
      ) {
        omittedByCap += 1;
        return { included: false };
      }
      seenHashes.add(hash);
      totalBytes += bytes.byteLength;
      const imageNumber = images.length + 1;
      images.push({
        id: `image-${imageNumber}-${portableBasename(mediaPath)}`,
        label,
        mimeType,
        ext: ext === ".jpeg" ? ".jpg" : ext,
        bytes,
      });
      return { included: true, imageNumber };
    },
    getImages(): RawExtractedImage[] {
      return images;
    },
    getOmittedCount(): number {
      return omittedByCap;
    },
  };
}

// ---------------------------------------------------------------------------
// XML helpers
// ---------------------------------------------------------------------------

function decodeXmlEntities(text: string): string {
  return text.replace(
    /&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g,
    (match, entity: string) => {
      switch (entity) {
        case "amp":
          return "&";
        case "lt":
          return "<";
        case "gt":
          return ">";
        case "quot":
          return '"';
        case "apos":
          return "'";
        default: {
          if (entity.startsWith("#x") || entity.startsWith("#X")) {
            const code = Number.parseInt(entity.slice(2), 16);
            return Number.isFinite(code) ? String.fromCodePoint(code) : match;
          }
          if (entity.startsWith("#")) {
            const code = Number.parseInt(entity.slice(1), 10);
            return Number.isFinite(code) ? String.fromCodePoint(code) : match;
          }
          return match;
        }
      }
    },
  );
}

function readXmlAttribute(tag: string, attrName: string): string | undefined {
  const escaped = attrName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = tag.match(
    new RegExp(`(?:^|\\s)${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`),
  );
  if (!match) return undefined;
  return decodeXmlEntities(match[1] ?? match[2] ?? "");
}

function parseRelationships(xml: string): Map<string, string> {
  const map = new Map<string, string>();
  const regex = /<Relationship\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(xml)) !== null) {
    const id = readXmlAttribute(match[0], "Id");
    const target = readXmlAttribute(match[0], "Target");
    if (id && target) {
      map.set(id, target);
    }
  }
  return map;
}

// ---------------------------------------------------------------------------
// DOCX Parser (paragraphs, headings, lists, tables, headers, notes, images)
// ---------------------------------------------------------------------------

async function parseDocx(
  bytes: Uint8Array,
  fileName: string,
): Promise<ParsedDocumentOutput> {
  const files = await readZipEntries(bytes, fileName);
  const documentXml = readZipUtf8(files, "word/document.xml");
  if (!documentXml) {
    throw new OrchaError(
      "invalid_input",
      `DOCX file "${fileName}" is missing word/document.xml.`,
    );
  }

  const sections: string[] = [];

  // Headers
  const headerKeys = [...files.keys()]
    .filter((key) => /^word\/header\d+\.xml$/i.test(key))
    .sort(naturalSort);
  const headerTexts = headerKeys
    .map((key) => extractWordBlocks(readZipUtf8(files, key) ?? "").trim())
    .filter(Boolean);
  if (headerTexts.length > 0) {
    sections.push(`<!-- Document Headers -->\n${headerTexts.join("\n")}`);
  }

  // Main document body
  const bodyMatch = documentXml.match(/<w:body\b[^>]*>([\s\S]*?)<\/w:body>/i);
  const bodyXml = bodyMatch ? bodyMatch[1] : documentXml;
  const bodyContent = extractWordBlocks(bodyXml);
  if (bodyContent.trim()) {
    sections.push(bodyContent.trim());
  }

  // Extract embedded raster images referenced in word/document.xml
  const collector = await createImageCollector();
  const docRelsXml = readZipUtf8(files, "word/_rels/document.xml.rels");
  const docRels = docRelsXml
    ? parseRelationships(docRelsXml)
    : new Map<string, string>();
  const docImageRefs = extractDocxImageReferences(bodyXml, docRels);
  const docIsTextSparse = bodyContent.trim().length < 40;
  const imageNotes: string[] = [];

  for (const ref of docImageRefs) {
    const mediaBytes = files.get(ref.mediaPath);
    if (!mediaBytes) continue;
    const label = ref.description
      ? `Document image (${portableBasename(ref.mediaPath)}): ${ref.description}`
      : `Document image (${portableBasename(ref.mediaPath)})`;
    const added = await collector.add(ref.mediaPath, mediaBytes, label, docIsTextSparse);
    if (added.included) {
      imageNotes.push(`[Image ${added.imageNumber}: ${label}]`);
    }
  }
  if (imageNotes.length > 0) {
    sections.push(`## Embedded Images\n\n${imageNotes.join("\n")}`);
  }

  // Footnotes & Endnotes
  const footnotesXml = readZipUtf8(files, "word/footnotes.xml");
  if (footnotesXml) {
    const notes = extractWordNotes(footnotesXml, "w:footnote");
    if (notes.length > 0) {
      sections.push(`## Footnotes\n\n${notes.join("\n")}`);
    }
  }
  const endnotesXml = readZipUtf8(files, "word/endnotes.xml");
  if (endnotesXml) {
    const notes = extractWordNotes(endnotesXml, "w:endnote");
    if (notes.length > 0) {
      sections.push(`## Endnotes\n\n${notes.join("\n")}`);
    }
  }

  // Comments
  const commentsXml = readZipUtf8(files, "word/comments.xml");
  if (commentsXml) {
    const comments = extractWordComments(commentsXml);
    if (comments.length > 0) {
      sections.push(`## Comments\n\n${comments.join("\n")}`);
    }
  }

  // Footers
  const footerKeys = [...files.keys()]
    .filter((key) => /^word\/footer\d+\.xml$/i.test(key))
    .sort(naturalSort);
  const footerTexts = footerKeys
    .map((key) => extractWordBlocks(readZipUtf8(files, key) ?? "").trim())
    .filter(Boolean);
  if (footerTexts.length > 0) {
    sections.push(`<!-- Document Footers -->\n${footerTexts.join("\n")}`);
  }

  const omitted = collector.getOmittedCount();
  if (omitted > 0) {
    sections.push(
      `[Note: ${omitted} additional embedded image${omitted === 1 ? "" : "s"} omitted due to attachment size/count limits.]`,
    );
  }

  return {
    text: sections.join("\n\n").trim(),
    rawImages: collector.getImages(),
  };
}

function extractDocxImageReferences(
  xml: string,
  rels: Map<string, string>,
): Array<{ mediaPath: string; description: string }> {
  const refs: Array<{ mediaPath: string; description: string }> = [];
  let cursor = 0;

  while (cursor < xml.length) {
    const drawingStart = findNextOpenTag(xml, "w:drawing", cursor);
    if (drawingStart < 0) break;
    const drawingEnd = findMatchingCloseTag(xml, "w:drawing", drawingStart);
    if (drawingEnd < 0) break;
    const block = xml.slice(drawingStart, drawingEnd);

    const docPrMatch = block.match(/<wp:docPr\b[^>]*>/i);
    const descr = docPrMatch
      ? (readXmlAttribute(docPrMatch[0], "descr") ??
          readXmlAttribute(docPrMatch[0], "title") ??
          readXmlAttribute(docPrMatch[0], "name") ??
          "")
      : "";
    const blipMatch = block.match(/<a:blip\b[^>]*>/i);
    const rId = blipMatch ? readXmlAttribute(blipMatch[0], "r:embed") : undefined;
    const target = rId ? rels.get(rId) : undefined;
    if (target) {
      refs.push({
        mediaPath: resolveZipTarget("word", target),
        description: descr.trim(),
      });
    }
    cursor = drawingEnd;
  }

  return refs;
}

function extractWordBlocks(xml: string): string {
  const blocks: string[] = [];
  let cursor = 0;

  while (cursor < xml.length) {
    const nextPara = findNextOpenTag(xml, "w:p", cursor);
    const nextTbl = findNextOpenTag(xml, "w:tbl", cursor);

    if (nextPara < 0 && nextTbl < 0) {
      break;
    }

    if (nextTbl >= 0 && (nextPara < 0 || nextTbl < nextPara)) {
      const endTbl = findMatchingCloseTag(xml, "w:tbl", nextTbl);
      if (endTbl < 0) break;
      const tableXml = xml.slice(nextTbl, endTbl);
      const rendered = renderWordTable(tableXml);
      if (rendered) {
        blocks.push(rendered);
      }
      cursor = endTbl;
    } else {
      const endPara = findMatchingCloseTag(xml, "w:p", nextPara);
      if (endPara < 0) break;
      const paraXml = xml.slice(nextPara, endPara);
      const rendered = renderWordParagraph(paraXml);
      if (rendered) {
        blocks.push(rendered);
      }
      cursor = endPara;
    }
  }

  return blocks.join("\n\n");
}

function renderWordParagraph(paraXml: string): string {
  const text = extractWordRunsText(paraXml).trim();
  if (!text) return "";

  const styleMatch = paraXml.match(/<w:pStyle\b[^>]*w:val="([^"]+)"/i);
  const style = styleMatch?.[1] ?? "";
  const headingMatch = style.match(/^Heading([1-6])$/i);
  if (headingMatch) {
    const level = Number.parseInt(headingMatch[1], 10);
    return `${"#".repeat(level)} ${text}`;
  }
  if (/^Title$/i.test(style)) {
    return `# ${text}`;
  }
  if (/<w:numPr\b/i.test(paraXml)) {
    return `- ${text}`;
  }
  return text;
}

function extractWordRunsText(xml: string): string {
  const parts: string[] = [];
  const tokenRegex =
    /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\b[^>]*\/>|<w:(?:br|cr)\b[^>]*\/>/gi;
  let match: RegExpExecArray | null;
  while ((match = tokenRegex.exec(xml)) !== null) {
    if (match[1] !== undefined) {
      parts.push(decodeXmlEntities(match[1]));
    } else if (/^<w:tab\b/i.test(match[0])) {
      parts.push("\t");
    } else {
      parts.push("\n");
    }
  }
  return parts.join("");
}

function renderWordTable(tableXml: string): string {
  const rows: string[][] = [];
  let rowCursor = 0;

  while (rowCursor < tableXml.length) {
    const rowStart = findNextOpenTag(tableXml, "w:tr", rowCursor);
    if (rowStart < 0) break;
    const rowEnd = findMatchingCloseTag(tableXml, "w:tr", rowStart);
    if (rowEnd < 0) break;
    const rowXml = tableXml.slice(rowStart, rowEnd);

    const cells: string[] = [];
    let cellCursor = 0;
    while (cellCursor < rowXml.length) {
      const cellStart = findNextOpenTag(rowXml, "w:tc", cellCursor);
      if (cellStart < 0) break;
      const cellEnd = findMatchingCloseTag(rowXml, "w:tc", cellStart);
      if (cellEnd < 0) break;
      const cellXml = rowXml.slice(cellStart, cellEnd);

      const cellParagraphs: string[] = [];
      let pCursor = 0;
      while (pCursor < cellXml.length) {
        const pStart = findNextOpenTag(cellXml, "w:p", pCursor);
        if (pStart < 0) break;
        const pEnd = findMatchingCloseTag(cellXml, "w:p", pStart);
        if (pEnd < 0) break;
        const pText = extractWordRunsText(cellXml.slice(pStart, pEnd)).trim();
        if (pText) cellParagraphs.push(pText);
        pCursor = pEnd;
      }
      cells.push(cellParagraphs.join(" "));
      cellCursor = cellEnd;
    }

    if (cells.length > 0) {
      rows.push(cells);
    }
    rowCursor = rowEnd;
  }

  return formatMarkdownTable(rows);
}

function extractWordNotes(xml: string, tagName: string): string[] {
  const notes: string[] = [];
  let cursor = 0;
  while (cursor < xml.length) {
    const start = findNextOpenTag(xml, tagName, cursor);
    if (start < 0) break;
    const end = findMatchingCloseTag(xml, tagName, start);
    if (end < 0) break;
    const block = xml.slice(start, end);
    const openEnd = block.indexOf(">");
    const openTag = openEnd >= 0 ? block.slice(0, openEnd + 1) : "";
    const type = readXmlAttribute(openTag, "w:type");
    const id = readXmlAttribute(openTag, "w:id");
    if (type !== "separator" && type !== "continuationSeparator") {
      const text = extractWordRunsText(block).trim();
      if (text) {
        notes.push(`[${id ?? notes.length + 1}] ${text}`);
      }
    }
    cursor = end;
  }
  return notes;
}

function extractWordComments(xml: string): string[] {
  const comments: string[] = [];
  let cursor = 0;
  while (cursor < xml.length) {
    const start = findNextOpenTag(xml, "w:comment", cursor);
    if (start < 0) break;
    const end = findMatchingCloseTag(xml, "w:comment", start);
    if (end < 0) break;
    const block = xml.slice(start, end);
    const openEnd = block.indexOf(">");
    const openTag = openEnd >= 0 ? block.slice(0, openEnd + 1) : "";
    const author = readXmlAttribute(openTag, "w:author") ?? "Comment";
    const text = extractWordRunsText(block).trim();
    if (text) {
      comments.push(`- **${author}**: ${text}`);
    }
    cursor = end;
  }
  return comments;
}

// ---------------------------------------------------------------------------
// XLSX Parser (multi-tab workbook, shared strings, inline strings, sparse cols)
// ---------------------------------------------------------------------------

async function parseXlsx(bytes: Uint8Array, fileName: string): Promise<string> {
  const files = await readZipEntries(bytes, fileName);
  const sharedStrings = parseXlsxSharedStrings(
    readZipUtf8(files, "xl/sharedStrings.xml"),
  );

  const sheets = resolveXlsxSheets(files);
  if (sheets.length === 0) {
    throw new OrchaError(
      "invalid_input",
      `XLSX file "${fileName}" contains no readable worksheets.`,
    );
  }

  const sections: string[] = [];
  for (const sheet of sheets) {
    const sheetXml = readZipUtf8(files, sheet.path);
    if (!sheetXml) continue;
    const rows = parseXlsxWorksheetRows(sheetXml, sharedStrings);
    const table = formatMarkdownTable(rows);
    sections.push(`## Sheet: ${sheet.name}\n\n${table || "(empty sheet)"}`);
  }

  return sections.join("\n\n").trim();
}

function parseXlsxSharedStrings(xml: string | undefined): string[] {
  if (!xml) return [];
  const strings: string[] = [];
  let cursor = 0;
  while (cursor < xml.length) {
    const start = findNextOpenTag(xml, "si", cursor);
    if (start < 0) break;
    const end = findMatchingCloseTag(xml, "si", start);
    if (end < 0) break;
    const siXml = xml.slice(start, end);
    const parts: string[] = [];
    const tRegex = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/gi;
    let match: RegExpExecArray | null;
    while ((match = tRegex.exec(siXml)) !== null) {
      parts.push(decodeXmlEntities(match[1]));
    }
    strings.push(parts.join(""));
    cursor = end;
  }
  return strings;
}

function resolveXlsxSheets(
  files: Map<string, Uint8Array>,
): Array<{ name: string; path: string }> {
  const workbookXml = readZipUtf8(files, "xl/workbook.xml");
  const relsXml = readZipUtf8(files, "xl/_rels/workbook.xml.rels");
  const rels = relsXml ? parseRelationships(relsXml) : new Map<string, string>();

  const resolved: Array<{ name: string; path: string }> = [];
  if (workbookXml) {
    const sheetRegex = /<sheet\b[^>]*>/gi;
    let match: RegExpExecArray | null;
    let index = 1;
    while ((match = sheetRegex.exec(workbookXml)) !== null) {
      const tag = match[0];
      const name = readXmlAttribute(tag, "name") ?? `Sheet${index}`;
      const rId = readXmlAttribute(tag, "r:id");
      const target = rId ? rels.get(rId) : undefined;
      const sheetPath = target
        ? resolveZipTarget("xl", target)
        : `xl/worksheets/sheet${index}.xml`;
      if (files.has(sheetPath)) {
        resolved.push({ name, path: sheetPath });
      }
      index += 1;
    }
  }

  if (resolved.length > 0) {
    return resolved;
  }

  return [...files.keys()]
    .filter((key) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(key))
    .sort(naturalSort)
    .map((sheetPath, idx) => ({
      name: `Sheet${idx + 1}`,
      path: sheetPath,
    }));
}

function parseXlsxWorksheetRows(
  sheetXml: string,
  sharedStrings: string[],
): string[][] {
  const rows: string[][] = [];
  let cursor = 0;

  while (cursor < sheetXml.length) {
    const rowStart = findNextOpenTag(sheetXml, "row", cursor);
    if (rowStart < 0) break;
    const rowEnd = findMatchingCloseTag(sheetXml, "row", rowStart);
    if (rowEnd < 0) break;
    const rowXml = sheetXml.slice(rowStart, rowEnd);

    const rowCells: string[] = [];
    let cellCursor = 0;
    let fallbackCol = 0;

    while (cellCursor < rowXml.length) {
      const cellStart = findNextOpenTag(rowXml, "c", cellCursor);
      if (cellStart < 0) break;
      const cellEnd = findMatchingCloseTag(rowXml, "c", cellStart);
      if (cellEnd < 0) break;
      const cellXml = rowXml.slice(cellStart, cellEnd);
      const openEnd = cellXml.indexOf(">");
      const openTag = openEnd >= 0 ? cellXml.slice(0, openEnd + 1) : "";
      const ref = readXmlAttribute(openTag, "r");
      const type = readXmlAttribute(openTag, "t") ?? "";
      const colIndex = ref ? columnRefToIndex(ref) : fallbackCol;
      fallbackCol = colIndex + 1;

      const value = extractXlsxCellValue(cellXml, type, sharedStrings);
      while (rowCells.length <= colIndex) {
        rowCells.push("");
      }
      rowCells[colIndex] = value;
      cellCursor = cellEnd;
    }

    while (rowCells.length > 0 && rowCells[rowCells.length - 1] === "") {
      rowCells.pop();
    }
    if (rowCells.length > 0) {
      rows.push(rowCells);
    }
    cursor = rowEnd;
  }

  return rows;
}

function extractXlsxCellValue(
  cellXml: string,
  type: string,
  sharedStrings: string[],
): string {
  if (type === "inlineStr") {
    const parts: string[] = [];
    const tRegex = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/gi;
    let match: RegExpExecArray | null;
    while ((match = tRegex.exec(cellXml)) !== null) {
      parts.push(decodeXmlEntities(match[1]));
    }
    return parts.join("").trim();
  }

  const vMatch = cellXml.match(/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/i);
  if (!vMatch) return "";
  const raw = decodeXmlEntities(vMatch[1]).trim();

  if (type === "s") {
    const idx = Number.parseInt(raw, 10);
    return Number.isFinite(idx) && idx >= 0 && idx < sharedStrings.length
      ? sharedStrings[idx].trim()
      : raw;
  }
  if (type === "b") {
    return raw === "1" ? "TRUE" : "FALSE";
  }
  return raw;
}

function columnRefToIndex(ref: string): number {
  const letters = ref.match(/^[A-Za-z]+/)?.[0]?.toUpperCase() ?? "";
  let index = 0;
  for (let i = 0; i < letters.length; i += 1) {
    index = index * 26 + (letters.charCodeAt(i) - 64);
  }
  return Math.max(0, index - 1);
}

// ---------------------------------------------------------------------------
// PPTX Parser (all slides in order, tables, speaker notes, embedded images)
// ---------------------------------------------------------------------------

async function parsePptx(
  bytes: Uint8Array,
  fileName: string,
): Promise<ParsedDocumentOutput> {
  const files = await readZipEntries(bytes, fileName);
  const slidePaths = resolvePptxSlides(files);
  if (slidePaths.length === 0) {
    throw new OrchaError(
      "invalid_input",
      `PPTX file "${fileName}" contains no readable slides.`,
    );
  }

  const collector = await createImageCollector();
  const sections: string[] = [];

  for (let i = 0; i < slidePaths.length; i += 1) {
    const slideNumber = i + 1;
    const slidePath = slidePaths[i];
    const slideXml = readZipUtf8(files, slidePath);
    if (!slideXml) continue;

    const slideParts: string[] = [`## Slide ${slideNumber}`];
    const bodyText = extractDrawingMlBlocks(slideXml);
    if (bodyText) {
      slideParts.push(bodyText);
    }

    // Extract embedded images linked on this slide (with alt-text / names)
    const slideRels = readSlideRelationships(files, slidePath);
    const picRefs = extractSlideImageReferences(slideXml, slideRels);
    const slideIsTextSparse = bodyText.trim().length < 20;
    const slideImageNotes: string[] = [];

    for (const ref of picRefs) {
      const mediaBytes = files.get(ref.mediaPath);
      if (!mediaBytes) continue;
      const base = portableBasename(ref.mediaPath);
      const label = ref.description
        ? `Slide ${slideNumber} (${base}): ${ref.description}`
        : `Slide ${slideNumber} (${base})`;
      const added = await collector.add(
        ref.mediaPath,
        mediaBytes,
        label,
        slideIsTextSparse,
      );
      if (added.included) {
        slideImageNotes.push(`[Image ${added.imageNumber}: ${label}]`);
      } else if (added.duplicate && ref.description) {
        slideImageNotes.push(`[Repeated image: ${ref.description}]`);
      }
    }

    if (slideImageNotes.length > 0) {
      slideParts.push(slideImageNotes.join("\n"));
    }

    const notesPath = resolvePptxNotesPath(files, slidePath);
    if (notesPath) {
      const notesXml = readZipUtf8(files, notesPath);
      if (notesXml) {
        const notesText = extractDrawingMlParagraphs(notesXml);
        if (notesText) {
          slideParts.push(`### Speaker Notes\n${notesText}`);
        }
      }
    }

    sections.push(slideParts.join("\n\n"));
  }

  const omitted = collector.getOmittedCount();
  if (omitted > 0) {
    sections.push(
      `[Note: ${omitted} additional embedded slide image${omitted === 1 ? "" : "s"} omitted due to attachment size/count limits.]`,
    );
  }

  return {
    text: sections.join("\n\n").trim(),
    rawImages: collector.getImages(),
  };
}

function readSlideRelationships(
  files: Map<string, Uint8Array>,
  slidePath: string,
): Map<string, string> {
  const baseName = slidePath.split("/").at(-1);
  if (!baseName) return new Map();
  const relsPath = `ppt/slides/_rels/${baseName}.rels`;
  const relsXml = readZipUtf8(files, relsPath);
  return relsXml ? parseRelationships(relsXml) : new Map();
}

function extractSlideImageReferences(
  slideXml: string,
  rels: Map<string, string>,
): Array<{ mediaPath: string; description: string }> {
  const refs: Array<{ mediaPath: string; description: string }> = [];
  const seenTargets = new Set<string>();
  let cursor = 0;

  while (cursor < slideXml.length) {
    const picStart = findNextOpenTag(slideXml, "p:pic", cursor);
    if (picStart < 0) break;
    const picEnd = findMatchingCloseTag(slideXml, "p:pic", picStart);
    if (picEnd < 0) break;
    const picXml = slideXml.slice(picStart, picEnd);

    const cNvPrMatch = picXml.match(/<p:cNvPr\b[^>]*>/i);
    const descr = cNvPrMatch
      ? (readXmlAttribute(cNvPrMatch[0], "descr") ??
          readXmlAttribute(cNvPrMatch[0], "title") ??
          readXmlAttribute(cNvPrMatch[0], "name") ??
          "")
      : "";
    const blipMatch = picXml.match(/<a:blip\b[^>]*>/i);
    const rId = blipMatch ? readXmlAttribute(blipMatch[0], "r:embed") : undefined;
    const target = rId ? rels.get(rId) : undefined;
    if (target) {
      const mediaPath = resolveZipTarget("ppt/slides", target);
      if (!seenTargets.has(mediaPath)) {
        seenTargets.add(mediaPath);
        refs.push({
          mediaPath,
          description: descr.trim(),
        });
      }
    }
    cursor = picEnd;
  }

  // Fallback for background/shape blip fills (<a:blip r:embed="...">) not inside <p:pic>
  const blipRegex = /<a:blip\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = blipRegex.exec(slideXml)) !== null) {
    const rId = readXmlAttribute(match[0], "r:embed");
    const target = rId ? rels.get(rId) : undefined;
    if (!target) continue;
    const mediaPath = resolveZipTarget("ppt/slides", target);
    if (!seenTargets.has(mediaPath)) {
      seenTargets.add(mediaPath);
      refs.push({ mediaPath, description: "" });
    }
  }

  return refs;
}

function resolvePptxSlides(files: Map<string, Uint8Array>): string[] {
  const presXml = readZipUtf8(files, "ppt/presentation.xml");
  const relsXml = readZipUtf8(files, "ppt/_rels/presentation.xml.rels");
  const rels = relsXml ? parseRelationships(relsXml) : new Map<string, string>();

  const ordered: string[] = [];
  if (presXml) {
    const sldIdRegex = /<p:sldId\b[^>]*>/gi;
    let match: RegExpExecArray | null;
    while ((match = sldIdRegex.exec(presXml)) !== null) {
      const rId = readXmlAttribute(match[0], "r:id");
      const target = rId ? rels.get(rId) : undefined;
      if (target) {
        const slidePath = resolveZipTarget("ppt", target);
        if (files.has(slidePath)) {
          ordered.push(slidePath);
        }
      }
    }
  }

  if (ordered.length > 0) {
    return ordered;
  }

  return [...files.keys()]
    .filter((key) => /^ppt\/slides\/slide\d+\.xml$/i.test(key))
    .sort(naturalSort);
}

function resolvePptxNotesPath(
  files: Map<string, Uint8Array>,
  slidePath: string,
): string | undefined {
  const rels = readSlideRelationships(files, slidePath);
  for (const target of rels.values()) {
    if (target.includes("notesSlide")) {
      const resolved = resolveZipTarget("ppt/slides", target);
      if (files.has(resolved)) {
        return resolved;
      }
    }
  }
  return undefined;
}

function extractDrawingMlBlocks(xml: string): string {
  const blocks: string[] = [];
  const tables: string[] = [];
  const withoutTables = replaceTagBlocks(xml, "a:tbl", (tableXml) => {
    const rendered = renderDrawingMlTable(tableXml);
    if (rendered) {
      tables.push(rendered);
    }
    return "";
  });

  const paragraphs = extractDrawingMlParagraphs(withoutTables);
  if (paragraphs) {
    blocks.push(paragraphs);
  }
  blocks.push(...tables);
  return blocks.join("\n\n").trim();
}

function extractDrawingMlParagraphs(xml: string): string {
  const lines: string[] = [];
  let cursor = 0;
  while (cursor < xml.length) {
    const start = findNextOpenTag(xml, "a:p", cursor);
    if (start < 0) break;
    const end = findMatchingCloseTag(xml, "a:p", start);
    if (end < 0) break;
    const pXml = xml.slice(start, end);
    const parts: string[] = [];
    const tokenRegex = /<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>|<a:br\b[^>]*\/>/gi;
    let match: RegExpExecArray | null;
    while ((match = tokenRegex.exec(pXml)) !== null) {
      if (match[1] !== undefined) {
        parts.push(decodeXmlEntities(match[1]));
      } else {
        parts.push("\n");
      }
    }
    const line = parts.join("").trim();
    if (line) {
      lines.push(line);
    }
    cursor = end;
  }
  return lines.join("\n");
}

function renderDrawingMlTable(tableXml: string): string {
  const rows: string[][] = [];
  let rowCursor = 0;
  while (rowCursor < tableXml.length) {
    const rowStart = findNextOpenTag(tableXml, "a:tr", rowCursor);
    if (rowStart < 0) break;
    const rowEnd = findMatchingCloseTag(tableXml, "a:tr", rowStart);
    if (rowEnd < 0) break;
    const rowXml = tableXml.slice(rowStart, rowEnd);
    const cells: string[] = [];
    let cellCursor = 0;
    while (cellCursor < rowXml.length) {
      const cellStart = findNextOpenTag(rowXml, "a:tc", cellCursor);
      if (cellStart < 0) break;
      const cellEnd = findMatchingCloseTag(rowXml, "a:tc", cellStart);
      if (cellEnd < 0) break;
      const cellText = extractDrawingMlParagraphs(
        rowXml.slice(cellStart, cellEnd),
      ).replace(/\n+/g, " ");
      cells.push(cellText);
      cellCursor = cellEnd;
    }
    if (cells.length > 0) {
      rows.push(cells);
    }
    rowCursor = rowEnd;
  }
  return formatMarkdownTable(rows);
}

// ---------------------------------------------------------------------------
// Tag scanning & Markdown table formatting helpers
// ---------------------------------------------------------------------------

function findNextOpenTag(xml: string, tagName: string, from: number): number {
  const needle = `<${tagName}`;
  let index = xml.indexOf(needle, from);
  while (index >= 0) {
    const nextChar = xml[index + needle.length];
    if (
      nextChar === ">" ||
      nextChar === " " ||
      nextChar === "\t" ||
      nextChar === "\r" ||
      nextChar === "\n" ||
      nextChar === "/"
    ) {
      return index;
    }
    index = xml.indexOf(needle, index + needle.length);
  }
  return -1;
}

function findMatchingCloseTag(
  xml: string,
  tagName: string,
  openIndex: number,
): number {
  const openEnd = xml.indexOf(">", openIndex);
  if (openEnd < 0) return -1;
  if (xml[openEnd - 1] === "/") {
    return openEnd + 1;
  }

  const closeTag = `</${tagName}>`;
  let depth = 1;
  let cursor = openEnd + 1;

  while (cursor < xml.length && depth > 0) {
    const nextOpen = findNextOpenTag(xml, tagName, cursor);
    const nextClose = xml.indexOf(closeTag, cursor);
    if (nextClose < 0) return -1;

    if (nextOpen >= 0 && nextOpen < nextClose) {
      const nestedOpenEnd = xml.indexOf(">", nextOpen);
      if (nestedOpenEnd < 0) return -1;
      if (xml[nestedOpenEnd - 1] !== "/") {
        depth += 1;
      }
      cursor = nestedOpenEnd + 1;
    } else {
      depth -= 1;
      cursor = nextClose + closeTag.length;
    }
  }

  return depth === 0 ? cursor : -1;
}

function replaceTagBlocks(
  xml: string,
  tagName: string,
  replacer: (block: string) => string,
): string {
  let result = "";
  let cursor = 0;
  while (cursor < xml.length) {
    const start = findNextOpenTag(xml, tagName, cursor);
    if (start < 0) {
      result += xml.slice(cursor);
      break;
    }
    const end = findMatchingCloseTag(xml, tagName, start);
    if (end < 0) {
      result += xml.slice(cursor);
      break;
    }
    result += xml.slice(cursor, start);
    result += replacer(xml.slice(start, end));
    cursor = end;
  }
  return result;
}

function formatMarkdownTable(rows: string[][]): string {
  if (rows.length === 0) return "";
  const colCount = rows.reduce((max, row) => Math.max(max, row.length), 0);
  if (colCount === 0) return "";

  const escapeCell = (cell: string): string =>
    cell.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();

  const normalized = rows.map((row) => {
    const padded = Array.from({ length: colCount }, (_, i) =>
      escapeCell(row[i] ?? ""),
    );
    return `| ${padded.join(" | ")} |`;
  });

  if (normalized.length === 1) {
    return normalized[0];
  }
  const separator = `| ${Array.from({ length: colCount }, () => "---").join(" | ")} |`;
  return [normalized[0], separator, ...normalized.slice(1)].join("\n");
}

function naturalSort(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

function portableBasename(filePath: string): string {
  return filePath.split(/[\\/]/).at(-1) ?? filePath;
}

function fileExtension(filePath: string): string {
  const name = portableBasename(filePath);
  const index = name.lastIndexOf(".");
  return index > 0 ? name.slice(index).toLowerCase() : "";
}
