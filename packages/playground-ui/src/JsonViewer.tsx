import { useCallback, useState } from "react";
import { Spinner } from "baseui/spinner";
import type { SessionDataEntryResponse } from "./types";
import { formatBytes, formatLocalDateTime } from "./time";

export interface StorageRefResolver {
  resolveRef: (refPath: string) => Promise<SessionDataEntryResponse>;
  openInTab: (refPath: string) => void;
}

interface JsonViewerProps {
  value: unknown;
  storage?: StorageRefResolver;
  defaultExpandDepth?: number;
  label?: string;
}

const SESSION_URI_PREFIX = "session://";

export function isSessionRefObject(
  value: unknown,
): value is { ref: string } {
  if (!isPlainObject(value)) {
    return false;
  }
  const keys = Object.keys(value);
  return (
    keys.length === 1 &&
    typeof value.ref === "string" &&
    value.ref.trim().startsWith(SESSION_URI_PREFIX)
  );
}

export function isOffloadedStorageEnvelope(
  value: unknown,
): value is {
  _sessionRef: string;
  _offloaded?: boolean;
  sizeBytes?: number;
  summary?: Record<string, unknown>;
} {
  return (
    isPlainObject(value) &&
    typeof value._sessionRef === "string" &&
    value._sessionRef.trim().startsWith(SESSION_URI_PREFIX)
  );
}

export function isSessionUriString(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().startsWith(SESSION_URI_PREFIX) &&
    value.trim().length > SESSION_URI_PREFIX.length
  );
}

export function collectSessionRefs(
  value: unknown,
  found = new Set<string>(),
): string[] {
  if (isSessionUriString(value)) {
    found.add(value.trim());
  } else if (isSessionRefObject(value)) {
    found.add(value.ref.trim());
  } else if (isOffloadedStorageEnvelope(value)) {
    found.add(value._sessionRef.trim());
  } else if (Array.isArray(value)) {
    for (const item of value) {
      collectSessionRefs(item, found);
    }
  } else if (isPlainObject(value)) {
    for (const item of Object.values(value)) {
      collectSessionRefs(item, found);
    }
  }
  return [...found];
}

export function JsonViewer({
  value,
  storage,
  defaultExpandDepth = 2,
  label,
}: JsonViewerProps) {
  const [expandMode, setExpandMode] = useState<"default" | "all" | "none">(
    "default",
  );
  const [treeVersion, setTreeVersion] = useState(0);
  const [copied, setCopied] = useState(false);

  const isExpandable =
    Array.isArray(value) ||
    isPlainObject(value) ||
    (typeof value === "string" && value.length > 260);

  const effectiveDepth =
    expandMode === "all" ? 32 : expandMode === "none" ? 0 : defaultExpandDepth;

  const handleCopy = useCallback(() => {
    const text =
      typeof value === "string" ? value : JSON.stringify(value, null, 2);
    if (text === undefined || typeof navigator === "undefined") {
      return;
    }
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    });
  }, [value]);

  return (
    <div
      style={{
        border: "1px solid #e6e6e6",
        borderRadius: 6,
        backgroundColor: "#fafafa",
        overflow: "hidden",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          padding: "4px 10px",
          borderBottom: "1px solid #ececec",
          backgroundColor: "#f3f4f6",
          fontSize: 11,
          color: "#525252",
        }}
      >
        <span style={{ fontWeight: 500 }}>{label ?? summarizeRoot(value)}</span>
        <div
          style={{
            marginLeft: "auto",
            display: "flex",
            alignItems: "center",
            gap: 6,
          }}
        >
          {isExpandable ? (
            <>
              <ToolbarButton
                onClick={() => {
                  setExpandMode("all");
                  setTreeVersion((v) => v + 1);
                }}
              >
                Expand all
              </ToolbarButton>
              <ToolbarButton
                onClick={() => {
                  setExpandMode("none");
                  setTreeVersion((v) => v + 1);
                }}
              >
                Collapse
              </ToolbarButton>
            </>
          ) : null}
          <ToolbarButton onClick={handleCopy}>
            {copied ? "Copied" : "Copy"}
          </ToolbarButton>
        </div>
      </div>
      <div
        style={{
          padding: "8px 10px",
          overflowX: "auto",
          fontFamily:
            "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
          fontSize: "11.5px",
          lineHeight: 1.55,
          color: "#1f2937",
        }}
      >
        <JsonNode
          key={treeVersion}
          value={value}
          depth={0}
          defaultExpandDepth={effectiveDepth}
          storage={storage}
        />
      </div>
    </div>
  );
}

export function StorageRefChip({
  refUri,
  storage,
  compact = false,
  sizeBytes,
  summary,
}: {
  refUri: string;
  storage?: StorageRefResolver;
  compact?: boolean;
  sizeBytes?: number;
  summary?: Record<string, unknown>;
}) {
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [entry, setEntry] = useState<SessionDataEntryResponse>();

  const toggleExpand = async () => {
    if (!storage) {
      return;
    }
    if (expanded) {
      setExpanded(false);
      return;
    }
    setExpanded(true);
    if (entry) {
      return;
    }
    setLoading(true);
    setError(undefined);
    try {
      const resolved = await storage.resolveRef(refUri);
      setEntry(resolved);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const topLevelKeys =
    summary && Array.isArray(summary.topLevelKeys)
      ? summary.topLevelKeys.filter((k): k is string => typeof k === "string")
      : undefined;

  return (
    <div
      style={{
        display: "inline-flex",
        flexDirection: "column",
        maxWidth: "100%",
        width: compact ? "auto" : "100%",
        verticalAlign: "top",
        margin: compact ? "2px 0" : "4px 0",
        border: "1px solid #cbd5e1",
        borderRadius: 6,
        backgroundColor: "#f8fafc",
        overflow: "hidden",
      }}
    >
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 6,
          padding: "4px 8px",
          fontFamily:
            "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
          fontSize: "11px",
        }}
      >
        <span
          style={{
            fontSize: 10,
            fontWeight: 600,
            textTransform: "uppercase",
            letterSpacing: "0.04em",
            color: "#1d4ed8",
            backgroundColor: "#dbeafe",
            padding: "1px 5px",
            borderRadius: 4,
          }}
        >
          storage
        </span>
        <span
          style={{
            color: "#0f172a",
            wordBreak: "break-all",
            fontWeight: 500,
          }}
        >
          {refUri}
        </span>
        {typeof sizeBytes === "number" ? (
          <span style={{ color: "#64748b", fontSize: 10.5 }}>
            {formatBytes(sizeBytes)}
          </span>
        ) : null}
        {storage ? (
          <div
            style={{
              marginLeft: "auto",
              display: "flex",
              alignItems: "center",
              gap: 5,
            }}
          >
            <button
              type="button"
              onClick={() => void toggleExpand()}
              style={chipActionStyle}
            >
              {expanded ? "Collapse" : "Expand"}
            </button>
            <button
              type="button"
              onClick={() => storage.openInTab(refUri)}
              style={chipActionStyle}
            >
              Open tab →
            </button>
          </div>
        ) : null}
      </div>

      {!expanded && topLevelKeys && topLevelKeys.length > 0 ? (
        <div
          style={{
            padding: "0 8px 6px",
            display: "flex",
            flexWrap: "wrap",
            gap: 4,
          }}
        >
          {topLevelKeys.slice(0, 10).map((key) => (
            <span
              key={key}
              style={{
                fontSize: 10,
                fontFamily:
                  "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
                padding: "1px 5px",
                borderRadius: 4,
                backgroundColor: "#eef2f6",
                color: "#475569",
              }}
            >
              {key}
            </span>
          ))}
        </div>
      ) : null}

      {expanded ? (
        <div
          style={{
            borderTop: "1px solid #e2e8f0",
            padding: "8px 10px",
            backgroundColor: "#ffffff",
            maxWidth: "100%",
          }}
        >
          {loading ? (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                color: "#64748b",
                fontSize: 11,
              }}
            >
              <Spinner $size={11} $borderWidth={1.5} $color="#64748b" />
              <span>Loading stored value…</span>
            </div>
          ) : error ? (
            <div style={{ color: "#b42318", fontSize: 11 }}>{error}</div>
          ) : entry && !entry.found ? (
            <div style={{ color: "#92400e", fontSize: 11 }}>
              Not found in session storage ({entry.key}
              {entry.subPath ? ` · ${entry.subPath}` : ""}).
            </div>
          ) : entry ? (
            <>
              {entry.meta ? (
                <div
                  style={{
                    marginBottom: 6,
                    fontSize: 10.5,
                    color: "#64748b",
                    display: "flex",
                    flexWrap: "wrap",
                    gap: 8,
                  }}
                >
                  <span>{entry.meta.kind}</span>
                  <span>{formatBytes(entry.meta.sizeBytes)}</span>
                  {entry.meta.itemCount !== undefined ? (
                    <span>
                      {entry.meta.itemCount.toLocaleString()}{" "}
                      {entry.meta.kind === "array"
                        ? "items"
                        : entry.meta.kind === "object"
                          ? "keys"
                          : "chars"}
                    </span>
                  ) : null}
                  {entry.meta.updatedAt ? (
                    <span>Updated {formatLocalDateTime(entry.meta.updatedAt)}</span>
                  ) : null}
                </div>
              ) : null}
              <JsonNode
                value={entry.value}
                depth={0}
                defaultExpandDepth={2}
                storage={storage}
              />
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function JsonNode({
  name,
  value,
  depth,
  defaultExpandDepth,
  storage,
}: {
  name?: string;
  value: unknown;
  depth: number;
  defaultExpandDepth: number;
  storage?: StorageRefResolver;
}) {
  if (isSessionRefObject(value)) {
    return (
      <div style={{ paddingLeft: depth > 0 ? 14 : 0 }}>
        {name !== undefined ? <KeyLabel name={name} /> : null}
        <StorageRefChip refUri={value.ref.trim()} storage={storage} compact />
      </div>
    );
  }

  if (isOffloadedStorageEnvelope(value)) {
    return (
      <div style={{ paddingLeft: depth > 0 ? 14 : 0 }}>
        {name !== undefined ? <KeyLabel name={name} /> : null}
        <StorageRefChip
          refUri={value._sessionRef.trim()}
          storage={storage}
          sizeBytes={value.sizeBytes}
          summary={value.summary}
          compact={depth > 0}
        />
      </div>
    );
  }

  if (isSessionUriString(value)) {
    return (
      <div style={{ paddingLeft: depth > 0 ? 14 : 0 }}>
        {name !== undefined ? <KeyLabel name={name} /> : null}
        <StorageRefChip refUri={value.trim()} storage={storage} compact />
      </div>
    );
  }

  if (Array.isArray(value)) {
    return (
      <CollapsibleCollection
        name={name}
        depth={depth}
        defaultExpandDepth={defaultExpandDepth}
        openBracket="["
        closeBracket="]"
        summary={`${value.length} ${value.length === 1 ? "item" : "items"}`}
        isEmpty={value.length === 0}
        entries={value.map((item, index) => [String(index), item])}
        storage={storage}
      />
    );
  }

  if (isPlainObject(value)) {
    const entries = Object.entries(value);
    return (
      <CollapsibleCollection
        name={name}
        depth={depth}
        defaultExpandDepth={defaultExpandDepth}
        openBracket="{"
        closeBracket="}"
        summary={`${entries.length} ${entries.length === 1 ? "key" : "keys"}`}
        isEmpty={entries.length === 0}
        entries={entries}
        storage={storage}
      />
    );
  }

  if (typeof value === "string" && value.length > 260) {
    return (
      <CollapsibleString
        name={name}
        value={value}
        depth={depth}
        defaultExpanded={depth < defaultExpandDepth && value.length <= 600}
      />
    );
  }

  return (
    <div style={{ paddingLeft: depth > 0 ? 14 : 0, wordBreak: "break-word" }}>
      {name !== undefined ? <KeyLabel name={name} /> : null}
      <PrimitiveValue value={value} />
    </div>
  );
}

function CollapsibleCollection({
  name,
  depth,
  defaultExpandDepth,
  openBracket,
  closeBracket,
  summary,
  isEmpty,
  entries,
  storage,
}: {
  name?: string;
  depth: number;
  defaultExpandDepth: number;
  openBracket: string;
  closeBracket: string;
  summary: string;
  isEmpty: boolean;
  entries: Array<[string, unknown]>;
  storage?: StorageRefResolver;
}) {
  const autoExpand =
    !isEmpty &&
    depth < defaultExpandDepth &&
    (entries.length <= 20 || defaultExpandDepth >= 32);
  const [open, setOpen] = useState(autoExpand);
  const [visibleCount, setVisibleCount] = useState(50);

  if (isEmpty) {
    return (
      <div style={{ paddingLeft: depth > 0 ? 14 : 0 }}>
        {name !== undefined ? <KeyLabel name={name} /> : null}
        <span style={{ color: "#64748b" }}>
          {openBracket}
          {closeBracket}
        </span>
      </div>
    );
  }

  const displayed = entries.slice(0, visibleCount);
  const remaining = entries.length - displayed.length;

  return (
    <div style={{ paddingLeft: depth > 0 ? 14 : 0 }}>
      <div style={{ display: "flex", alignItems: "baseline", gap: 4 }}>
        <button
          type="button"
          onClick={() => setOpen((current) => !current)}
          aria-label={open ? "Collapse" : "Expand"}
          style={{
            border: 0,
            background: "transparent",
            padding: 0,
            width: 14,
            cursor: "pointer",
            color: "#64748b",
            fontFamily: "inherit",
            fontSize: 11,
            flexShrink: 0,
            textAlign: "left",
          }}
        >
          {open ? "▾" : "▸"}
        </button>
        <div>
          {name !== undefined ? <KeyLabel name={name} /> : null}
          <span
            onClick={() => setOpen((current) => !current)}
            style={{ cursor: "pointer", color: "#475569" }}
          >
            {openBracket}
            {!open ? (
              <>
                {" "}
                <span style={{ color: "#64748b", fontSize: "10.5px" }}>
                  {summary}
                </span>{" "}
                {closeBracket}
              </>
            ) : (
              <span
                style={{
                  color: "#94a3b8",
                  fontSize: "10.5px",
                  marginLeft: 6,
                }}
              >
                {summary}
              </span>
            )}
          </span>
        </div>
      </div>
      {open ? (
        <div
          style={{
            borderLeft: "1px solid #e5e7eb",
            marginLeft: 5,
            paddingLeft: 4,
          }}
        >
          {displayed.map(([key, item]) => (
            <JsonNode
              key={key}
              name={key}
              value={item}
              depth={depth + 1}
              defaultExpandDepth={defaultExpandDepth}
              storage={storage}
            />
          ))}
          {remaining > 0 ? (
            <div style={{ paddingLeft: 14, paddingTop: 2, paddingBottom: 2 }}>
              <ToolbarButton onClick={() => setVisibleCount((c) => c + 100)}>
                Show {Math.min(remaining, 100)} more ({remaining} remaining)
              </ToolbarButton>
            </div>
          ) : null}
          <div style={{ color: "#475569", paddingLeft: 4 }}>{closeBracket}</div>
        </div>
      ) : null}
    </div>
  );
}

function CollapsibleString({
  name,
  value,
  depth,
  defaultExpanded,
}: {
  name?: string;
  value: string;
  depth: number;
  defaultExpanded: boolean;
}) {
  const [open, setOpen] = useState(defaultExpanded);
  return (
    <div style={{ paddingLeft: depth > 0 ? 14 : 0 }}>
      <div style={{ display: "flex", alignItems: "baseline", gap: 4 }}>
        <button
          type="button"
          onClick={() => setOpen((current) => !current)}
          style={{
            border: 0,
            background: "transparent",
            padding: 0,
            width: 14,
            cursor: "pointer",
            color: "#64748b",
            fontFamily: "inherit",
            fontSize: 11,
            flexShrink: 0,
            textAlign: "left",
          }}
        >
          {open ? "▾" : "▸"}
        </button>
        <div style={{ minWidth: 0, wordBreak: "break-word" }}>
          {name !== undefined ? <KeyLabel name={name} /> : null}
          {open ? (
            <span style={{ color: "#0f766e", whiteSpace: "pre-wrap" }}>
              {JSON.stringify(value)}
            </span>
          ) : (
            <span
              onClick={() => setOpen(true)}
              style={{ color: "#0f766e", cursor: "pointer" }}
            >
              {JSON.stringify(`${value.slice(0, 180)}…`)}{" "}
              <span style={{ color: "#64748b", fontSize: "10.5px" }}>
                ({value.length.toLocaleString()} chars)
              </span>
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

function KeyLabel({ name }: { name: string }) {
  return <span style={{ color: "#6d28d9", marginRight: 4 }}>{name}:</span>;
}

function PrimitiveValue({ value }: { value: unknown }) {
  if (typeof value === "string") {
    return (
      <span style={{ color: "#0f766e", whiteSpace: "pre-wrap" }}>
        {JSON.stringify(value)}
      </span>
    );
  }
  if (typeof value === "number") {
    return <span style={{ color: "#1d4ed8" }}>{String(value)}</span>;
  }
  if (typeof value === "boolean") {
    return <span style={{ color: "#b45309" }}>{String(value)}</span>;
  }
  if (value === null) {
    return <span style={{ color: "#94a3b8" }}>null</span>;
  }
  return <span style={{ color: "#94a3b8" }}>{String(value)}</span>;
}

function ToolbarButton({
  children,
  onClick,
}: {
  children: React.ReactNode;
  onClick: () => void;
}) {
  return (
    <button type="button" onClick={onClick} style={chipActionStyle}>
      {children}
    </button>
  );
}

const chipActionStyle: React.CSSProperties = {
  border: "1px solid #d4d4d8",
  borderRadius: 4,
  backgroundColor: "#ffffff",
  color: "#334155",
  cursor: "pointer",
  fontSize: "10.5px",
  lineHeight: "16px",
  padding: "1px 6px",
  fontFamily: "inherit",
};

function summarizeRoot(value: unknown): string {
  if (Array.isArray(value)) {
    return `Array · ${value.length} ${value.length === 1 ? "item" : "items"}`;
  }
  if (isPlainObject(value)) {
    const count = Object.keys(value).length;
    return `Object · ${count} ${count === 1 ? "key" : "keys"}`;
  }
  if (typeof value === "string") {
    return `String · ${value.length.toLocaleString()} chars`;
  }
  return "JSON";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
