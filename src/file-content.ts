import { OrchaError } from "./errors.js";
import { assertSupportedLocalFile } from "./file-parser.js";
import { requireNodeFileAccess } from "./runtime/file-access.js";
import type { LocalFileContent } from "./types.js";

export const INLINE_BLOB_URI_PREFIX = "orcha-blob://";

const MIME_TYPES: Record<string, string> = {
  ".csv": "text/csv",
  ".doc": "application/msword",
  ".docx":
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".gif": "image/gif",
  ".htm": "text/html",
  ".html": "text/html",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".json": "application/json",
  ".jsonl": "application/x-ndjson",
  ".log": "text/plain",
  ".markdown": "text/markdown",
  ".md": "text/markdown",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx":
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".sql": "application/sql",
  ".svg": "image/svg+xml",
  ".toml": "application/toml",
  ".tsv": "text/tab-separated-values",
  ".txt": "text/plain",
  ".wav": "audio/wav",
  ".webp": "image/webp",
  ".xls": "application/vnd.ms-excel",
  ".xlsx":
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".xml": "application/xml",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
};

export interface LoadedLocalFileContent {
  bytes: Uint8Array;
  base64: string;
  dataUri: string;
  fileName: string;
}

interface CachedFileEntry {
  mtimeMs: number;
  size: number;
  mimeType: string;
  byteLength: number;
  value: LoadedLocalFileContent;
}

interface InlineBlobEntry {
  uri: string;
  fileName: string;
  mimeType: string;
  byteLength: number;
  value: LoadedLocalFileContent;
}

const MAX_CACHED_FILES = 32;
const MAX_CACHED_FILE_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_CACHE_BYTES = 64 * 1024 * 1024;

const localFileCache = new Map<string, CachedFileEntry>();
let totalCachedBytes = 0;

const inlineBlobCache = new Map<string, InlineBlobEntry>();
let totalInlineBlobBytes = 0;

export function isInlineBlobUri(filePath: string): boolean {
  return filePath.startsWith(INLINE_BLOB_URI_PREFIX);
}

export function extractInlineBlobHash(uri: string): string {
  const rest = uri.slice(INLINE_BLOB_URI_PREFIX.length);
  const slash = rest.indexOf("/");
  return slash >= 0 ? rest.slice(0, slash) : rest;
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(
      "base64",
    );
  }
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    let chunk = "";
    for (let j = 0; j < slice.length; j += 1) {
      chunk += String.fromCharCode(slice[j]);
    }
    binary += chunk;
  }
  if (typeof btoa === "function") {
    return btoa(binary);
  }
  return encodeBase64Pure(bytes);
}

export function base64ToBytes(input: string): Uint8Array {
  const stripped = input.includes(",") && input.startsWith("data:")
    ? input.slice(input.indexOf(",") + 1)
    : input;
  const cleaned = stripped.replace(/\s+/g, "");
  if (typeof Buffer !== "undefined") {
    const buf = Buffer.from(cleaned, "base64");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  if (typeof atob === "function") {
    const binary = atob(cleaned);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  }
  return decodeBase64Pure(cleaned);
}

export function inferMimeTypeFromFileName(
  fileName: string,
  explicitMimeType?: string,
): string {
  const candidateMime =
    explicitMimeType?.trim().toLowerCase() ??
    MIME_TYPES[portableExtension(fileName).toLowerCase()] ??
    "";
  assertSupportedLocalFile(fileName, candidateMime);
  return normalizeMimeType(explicitMimeType, fileName);
}

export function normalizeLocalFile(
  filePath: string,
  mimeType?: string,
  projectRoot = ".",
): LocalFileContent {
  if (isInlineBlobUri(filePath)) {
    const fileName = portableBasename(filePath);
    const resolvedMime = inferMimeTypeFromFileName(fileName, mimeType);
    return {
      type: "file",
      filePath,
      mimeType: resolvedMime,
    };
  }
  const absolutePath = resolvePortablePath(projectRoot, filePath);
  const candidateMime =
    mimeType?.trim().toLowerCase() ??
    MIME_TYPES[portableExtension(absolutePath).toLowerCase()] ??
    "";
  assertSupportedLocalFile(absolutePath, candidateMime);
  const resolvedMime = normalizeMimeType(mimeType, absolutePath);
  return {
    type: "file",
    filePath: absolutePath,
    mimeType: resolvedMime,
  };
}

export function normalizeInlineFile(
  data: Uint8Array | ArrayBuffer | string,
  fileName: string,
  mimeType?: string,
): LocalFileContent {
  const safeFileName = portableBasename(fileName.trim());
  if (!safeFileName) {
    throw new OrchaError(
      "invalid_input",
      "Inline file attachments require a non-empty fileName.",
      { retryable: false },
    );
  }
  const resolvedMime = inferMimeTypeFromFileName(safeFileName, mimeType);
  const bytes = coerceInlineFileBytes(data);
  const base64 = bytesToBase64(bytes);
  const fingerprint = fingerprintBytesSync(bytes, safeFileName, resolvedMime);
  const uri = `${INLINE_BLOB_URI_PREFIX}${fingerprint}/${safeFileName}`;
  setInlineBlob(uri, {
    uri,
    fileName: safeFileName,
    mimeType: resolvedMime,
    byteLength: bytes.byteLength,
    value: {
      bytes,
      base64,
      dataUri: `data:${resolvedMime};base64,${base64}`,
      fileName: safeFileName,
    },
  });
  return {
    type: "file",
    filePath: uri,
    mimeType: resolvedMime,
  };
}

export function getInlineFileBlob(
  uri: string,
): LoadedLocalFileContent | undefined {
  const entry = inlineBlobCache.get(uri);
  if (!entry) {
    return undefined;
  }
  inlineBlobCache.delete(uri);
  inlineBlobCache.set(uri, entry);
  return entry.value;
}

export function normalizeUrlContent(
  url: string,
  mimeType?: string,
): {
  type: "url";
  fileUri: string;
  mimeType: string;
} {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid content URL "${url}".`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Content URLs must use http or https.");
  }
  return {
    type: "url",
    fileUri: parsed.href,
    mimeType: normalizeMimeType(mimeType, parsed.pathname),
  };
}

export async function readLocalFileContent(
  content: LocalFileContent,
  assertReadable?: () => void,
): Promise<LoadedLocalFileContent> {
  if (isInlineBlobUri(content.filePath)) {
    assertReadable?.();
    const inline = getInlineFileBlob(content.filePath);
    if (inline) {
      return inline;
    }
    throw new OrchaError(
      "invalid_input",
      `Inline file "${portableBasename(content.filePath)}" is not cached in memory. Re-attach the file or enable session storage.`,
      {
        retryable: false,
        details: { filePath: content.filePath },
      },
    );
  }

  const {
    fs: { readFile, stat },
  } = requireNodeFileAccess(content.filePath);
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
  // A missing path takes precedence, but reject unsupported files before loading bytes.
  assertReadable?.();

  const cached = localFileCache.get(content.filePath);
  if (
    cached &&
    cached.mtimeMs === fileStats.mtimeMs &&
    cached.size === fileStats.size &&
    cached.mimeType === content.mimeType
  ) {
    localFileCache.delete(content.filePath);
    localFileCache.set(content.filePath, cached);
    return cached.value;
  }

  let rawBytes: Uint8Array;
  try {
    rawBytes = await readFile(content.filePath);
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
  const bytes = new Uint8Array(
    rawBytes.buffer,
    rawBytes.byteOffset,
    rawBytes.byteLength,
  );
  const base64 = bytesToBase64(bytes);
  const value: LoadedLocalFileContent = {
    bytes,
    base64,
    dataUri: `data:${content.mimeType};base64,${base64}`,
    fileName: portableBasename(content.filePath),
  };

  if (bytes.byteLength <= MAX_CACHED_FILE_BYTES) {
    setCachedFile(content.filePath, {
      mtimeMs: fileStats.mtimeMs,
      size: fileStats.size,
      mimeType: content.mimeType,
      byteLength: bytes.byteLength,
      value,
    });
  }

  return value;
}

function coerceInlineFileBytes(
  data: Uint8Array | ArrayBuffer | string,
): Uint8Array {
  if (data instanceof Uint8Array) {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  if (typeof data === "string") {
    return base64ToBytes(data);
  }
  throw new OrchaError(
    "invalid_input",
    "Inline file data must be a Uint8Array, ArrayBuffer, or base64 string.",
    { retryable: false },
  );
}

function fingerprintBytesSync(
  bytes: Uint8Array,
  fileName: string,
  mimeType: string,
): string {
  // Fast deterministic 64-bit FNV-1a (two 32-bit lanes) for synchronous URI keys.
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  const meta = `${fileName}|${mimeType}|${bytes.byteLength}|`;
  for (let i = 0; i < meta.length; i += 1) {
    const c = meta.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ ((c + i) & 0xff), 0x85ebca6b);
  }
  const step = bytes.byteLength > 262_144 ? Math.floor(bytes.byteLength / 65_536) : 1;
  for (let i = 0; i < bytes.byteLength; i += step) {
    const b = bytes[i];
    h1 = Math.imul(h1 ^ b, 0x01000193);
    h2 = Math.imul(h2 ^ (b ^ (i & 0xff)), 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

function setInlineBlob(uri: string, entry: InlineBlobEntry): void {
  const existing = inlineBlobCache.get(uri);
  if (existing) {
    totalInlineBlobBytes -= existing.byteLength;
    inlineBlobCache.delete(uri);
  }
  while (
    inlineBlobCache.size >= MAX_CACHED_FILES ||
    totalInlineBlobBytes + entry.byteLength > MAX_TOTAL_CACHE_BYTES
  ) {
    const oldest = inlineBlobCache.keys().next().value;
    if (!oldest) {
      break;
    }
    const evicted = inlineBlobCache.get(oldest);
    if (evicted) {
      totalInlineBlobBytes -= evicted.byteLength;
    }
    inlineBlobCache.delete(oldest);
  }
  inlineBlobCache.set(uri, entry);
  totalInlineBlobBytes += entry.byteLength;
}

function setCachedFile(key: string, entry: CachedFileEntry): void {
  const existing = localFileCache.get(key);
  if (existing) {
    totalCachedBytes -= existing.byteLength;
    localFileCache.delete(key);
  }
  while (
    localFileCache.size >= MAX_CACHED_FILES ||
    totalCachedBytes + entry.byteLength > MAX_TOTAL_CACHE_BYTES
  ) {
    const oldest = localFileCache.keys().next().value;
    if (!oldest) {
      break;
    }
    const evicted = localFileCache.get(oldest);
    if (evicted) {
      totalCachedBytes -= evicted.byteLength;
    }
    localFileCache.delete(oldest);
  }
  localFileCache.set(key, entry);
  totalCachedBytes += entry.byteLength;
}

function normalizeMimeType(
  mimeType: string | undefined,
  source: string,
): string {
  if (mimeType?.trim()) {
    return mimeType.trim().toLowerCase();
  }
  const inferred = MIME_TYPES[portableExtension(source).toLowerCase()];
  if (!inferred) {
    throw new Error(
      `Could not infer a MIME type for "${source}". Provide mimeType explicitly.`,
    );
  }
  return inferred;
}

function resolvePortablePath(root: string, filePath: string): string {
  if (/^(?:\/|[a-zA-Z]:[\\/])/.test(filePath)) {
    return normalizePath(filePath);
  }
  return normalizePath(`${root.replace(/[\\/]+$/, "")}/${filePath}`);
}

function normalizePath(path: string): string {
  const separator = path.includes("\\") ? "\\" : "/";
  const prefix = path.match(/^(?:[a-zA-Z]:)?[\\/]/)?.[0] ?? "";
  const source = prefix ? path.slice(prefix.length) : path;
  const parts: string[] = [];
  for (const part of source.split(/[\\/]+/)) {
    if (!part || part === ".") {
      continue;
    }
    if (part === "..") {
      if (parts.length > 0 && parts.at(-1) !== "..") {
        parts.pop();
      } else if (!prefix) {
        parts.push(part);
      }
      continue;
    }
    parts.push(part);
  }
  return `${prefix}${parts.join(separator)}` || ".";
}

function portableBasename(path: string): string {
  return path.split(/[\\/]/).at(-1) ?? path;
}

function portableExtension(path: string): string {
  const name = portableBasename(path);
  const index = name.lastIndexOf(".");
  return index > 0 ? name.slice(index) : "";
}

const B64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function encodeBase64Pure(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const n = (a << 16) | (b << 8) | c;
    out += B64_ALPHABET[(n >>> 18) & 63];
    out += B64_ALPHABET[(n >>> 12) & 63];
    out += i + 1 < bytes.length ? B64_ALPHABET[(n >>> 6) & 63] : "=";
    out += i + 2 < bytes.length ? B64_ALPHABET[n & 63] : "=";
  }
  return out;
}

function decodeBase64Pure(input: string): Uint8Array {
  const len = input.length;
  const pad = input.endsWith("==") ? 2 : input.endsWith("=") ? 1 : 0;
  const out = new Uint8Array(Math.max(0, ((len * 3) >>> 2) - pad));
  let o = 0;
  for (let i = 0; i < len; i += 4) {
    const a = B64_ALPHABET.indexOf(input[i]);
    const b = B64_ALPHABET.indexOf(input[i + 1]);
    const c = input[i + 2] === "=" ? 0 : B64_ALPHABET.indexOf(input[i + 2]);
    const d = input[i + 3] === "=" ? 0 : B64_ALPHABET.indexOf(input[i + 3]);
    const n = (a << 18) | (b << 12) | (c << 6) | d;
    if (o < out.length) out[o++] = (n >>> 16) & 0xff;
    if (o < out.length) out[o++] = (n >>> 8) & 0xff;
    if (o < out.length) out[o++] = n & 0xff;
  }
  return out;
}
