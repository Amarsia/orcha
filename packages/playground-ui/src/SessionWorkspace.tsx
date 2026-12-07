import { Button, KIND, SIZE } from "baseui/button";
import { Modal, ModalBody } from "baseui/modal";
import { Spinner } from "baseui/spinner";
import { Textarea } from "baseui/textarea";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import { getSessionStorageEntry, listSessionStorage } from "./api";
import {
  collectSessionRefs,
  isOffloadedStorageEnvelope,
  JsonViewer,
  StorageRefChip,
  type StorageRefResolver,
} from "./JsonViewer";
import {
  formatBytes,
  formatDurationMs,
  formatFullLocalDateTime,
  formatLocalDateTime,
  formatLocalTime,
  parseUtcDate,
  spansMultipleLocalDays,
} from "./time";
import type {
  ClientToolCall,
  SessionDataEntryMeta,
  SessionDataEntryResponse,
  SessionDataListResponse,
  SessionEvent,
  TranscriptTab,
} from "./types";
import {
  CodeBlock,
  Disclosure,
  DisclosureButton,
  DisclosureChevron,
  DisclosureDetails,
  EmptyState,
  MarkdownHeading,
  MarkdownInlineCode,
  MarkdownLink,
  MarkdownList,
  MarkdownListItem,
  MarkdownOrderedList,
  MarkdownParagraph,
  MarkdownQuote,
  MarkdownRoot,
  Message,
  MetaRow,
  Muted,
  RoleLabel,
  Transcript,
  WorkspaceTab,
  WorkspaceTabs,
} from "./ui";

interface Props {
  tabs: TranscriptTab[];
  activeTabId?: string;
  events: Record<string, SessionEvent[]>;
  streamingOutput: Record<string, string>;
  busy: boolean;
  onSelectTab: (id: string) => void;
  onCloseTab: (id: string) => void;
  onClose: () => void;
  onOpenSubagent: (
    parentAgent: string,
    childSessionId: string,
    childAgent: string,
  ) => void;
  onOpenStorageRef: (
    agent: string,
    sessionId: string,
    refPath: string,
    sourceKind: "parent" | "subagent",
  ) => void;
  onSend: (tab: TranscriptTab, content: unknown) => Promise<void>;
  onResolve: (
    tab: TranscriptTab,
    results: Array<{ callId: string; output: unknown }>,
  ) => Promise<void>;
}

type SessionViewMode = "transcript" | "storage";

export function SessionWorkspace({
  tabs,
  activeTabId,
  events,
  streamingOutput,
  busy,
  onSelectTab,
  onCloseTab,
  onClose,
  onOpenSubagent,
  onOpenStorageRef,
  onSend,
  onResolve,
}: Props) {
  const active = tabs.find((tab) => tab.id === activeTabId) ?? tabs[0];
  const activeEvents = active ? events[active.id] ?? [] : [];
  const pendingCalls = useMemo(
    () => unresolvedClientCalls(activeEvents),
    [activeEvents],
  );
  const [viewModes, setViewModes] = useState<Record<string, SessionViewMode>>(
    {},
  );
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [draftModes, setDraftModes] = useState<
    Record<string, "text" | "json">
  >({});
  const [jsonExpanded, setJsonExpanded] = useState<Record<string, boolean>>({});
  const [toolOutputs, setToolOutputs] = useState<
    Record<string, Record<string, string>>
  >({});
  const [inputErrors, setInputErrors] = useState<Record<string, string>>({});
  const [storageByTab, setStorageByTab] = useState<
    Record<string, SessionDataListResponse>
  >({});
  const [storageLoading, setStorageLoading] = useState<Record<string, boolean>>(
    {},
  );
  const [storageError, setStorageError] = useState<
    Record<string, string | undefined>
  >({});
  const scrollRef = useRef<HTMLDivElement>(null);

  const activeTabKey = active?.id;
  const activeSessionId = active?.sessionId ?? "";
  const activeKind = active?.kind ?? "parent";
  const activeStorageSourceKind: "parent" | "subagent" =
    activeKind === "storage"
      ? active?.storageSourceKind ?? "parent"
      : activeKind;
  const activeAgentForApi = active
    ? active.kind === "subagent"
      ? active.parentAgent ?? active.agent
      : active.agent
    : "";
  const activeViewMode: SessionViewMode =
    (activeTabKey && viewModes[activeTabKey]) || "transcript";

  const refreshStorage = useCallback(async () => {
    if (
      !activeTabKey ||
      !activeSessionId ||
      !activeAgentForApi ||
      activeKind === "storage"
    ) {
      return;
    }
    setStorageLoading((current) => ({ ...current, [activeTabKey]: true }));
    setStorageError((current) => ({ ...current, [activeTabKey]: undefined }));
    try {
      const response = await listSessionStorage(
        activeAgentForApi,
        activeSessionId,
        activeStorageSourceKind,
      );
      setStorageByTab((current) => ({
        ...current,
        [activeTabKey]: response,
      }));
    } catch (error) {
      setStorageError((current) => ({
        ...current,
        [activeTabKey]:
          error instanceof Error ? error.message : String(error),
      }));
    } finally {
      setStorageLoading((current) => ({ ...current, [activeTabKey]: false }));
    }
  }, [
    activeTabKey,
    activeSessionId,
    activeAgentForApi,
    activeKind,
    activeStorageSourceKind,
  ]);

  useEffect(() => {
    if (!activeTabKey || !activeSessionId || activeKind === "storage") {
      return;
    }
    void refreshStorage();
  }, [
    activeTabKey,
    activeSessionId,
    activeKind,
    activeEvents.length,
    refreshStorage,
  ]);

  useEffect(() => {
    if (activeKind === "storage" || activeViewMode !== "transcript") {
      return;
    }
    const element = scrollRef.current;
    if (!element) {
      return;
    }
    const frame = requestAnimationFrame(() => {
      element.scrollTop = element.scrollHeight;
    });
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [
    active?.id,
    activeKind,
    activeViewMode,
    activeEvents.length,
    active ? streamingOutput[active.id] : undefined,
  ]);

  const storageResolver = useMemo<StorageRefResolver | undefined>(() => {
    if (!activeSessionId || !activeAgentForApi) {
      return undefined;
    }
    return {
      resolveRef: (refPath: string) =>
        getSessionStorageEntry(
          activeAgentForApi,
          activeSessionId,
          refPath,
          activeStorageSourceKind,
        ),
      openInTab: (refPath: string) =>
        onOpenStorageRef(
          activeAgentForApi,
          activeSessionId,
          refPath,
          activeStorageSourceKind,
        ),
    };
  }, [
    activeAgentForApi,
    activeSessionId,
    activeStorageSourceKind,
    onOpenStorageRef,
  ]);

  if (!active) {
    return null;
  }

  const message = drafts[active.id] ?? "";
  const draftMode = draftModes[active.id] ?? "text";
  const activeToolOutputs = toolOutputs[active.id] ?? {};
  const inputError = inputErrors[active.id];
  const summary = sessionSummary(activeEvents);
  const storageData = storageByTab[active.id];
  const storageEntries = storageData?.entries ?? [];
  const storageKeySet = new Set(storageEntries.map((entry) => entry.key));
  const includeDateOnItems = spansMultipleLocalDays(
    activeEvents[0]?.timestamp,
    activeEvents[activeEvents.length - 1]?.timestamp,
  );
  const showComposer =
    active.kind === "parent" && activeViewMode === "transcript";

  return (
    <Modal
      isOpen
      onClose={onClose}
      closeable={false}
      animate
      overrides={{
        Dialog: {
          style: ({ $theme }) => ({
            width: "min(1280px, calc(100vw - 32px))",
            height: "min(92vh, calc(100vh - 32px))",
            maxWidth: "none",
            margin: 0,
            borderRadius: "10px",
            overflow: "hidden",
            display: "flex",
            flexDirection: "column",
            fontFamily: $theme.typography.font100.fontFamily,
          }),
        },
        DialogContainer: {
          style: { alignItems: "center", justifyContent: "center" },
        },
      }}
    >
      <WorkspaceTabs>
        {tabs.map((tab) => (
          <WorkspaceTab
            key={tab.id}
            $active={tab.id === active.id}
            onClick={() => onSelectTab(tab.id)}
            title={tab.storageRef ?? tab.label}
          >
            <span
              style={{
                overflow: "hidden",
                textOverflow: "ellipsis",
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
              }}
            >
              {tab.kind === "storage" ? (
                <span
                  style={{
                    fontSize: 9,
                    fontWeight: 600,
                    textTransform: "uppercase",
                    color: "#1d4ed8",
                    backgroundColor: "#dbeafe",
                    padding: "0 4px",
                    borderRadius: 3,
                    flexShrink: 0,
                  }}
                >
                  ref
                </span>
              ) : null}
              <span
                style={{
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                }}
              >
                {tab.label}
              </span>
            </span>
            <span
              role="button"
              tabIndex={0}
              aria-label={`Close ${tab.label}`}
              onClick={(event) => {
                event.stopPropagation();
                onCloseTab(tab.id);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.stopPropagation();
                  onCloseTab(tab.id);
                }
              }}
            >
              ×
            </span>
          </WorkspaceTab>
        ))}
        <button
          type="button"
          aria-label="Close session workspace"
          onClick={onClose}
          style={{
            marginLeft: "auto",
            alignSelf: "center",
            border: 0,
            background: "transparent",
            cursor: "pointer",
            fontSize: 16,
            padding: "4px 12px",
          }}
        >
          ×
        </button>
      </WorkspaceTabs>

      {active.kind === "storage" && active.storageRef ? (
        <StorageTabView
          agent={activeAgentForApi}
          sessionId={active.sessionId}
          refPath={active.storageRef}
          sourceKind={activeStorageSourceKind}
          storage={storageResolver}
        />
      ) : (
        <>
          <div
            style={{
              padding: "6px 14px",
              borderBottom: "1px solid #e7e7e7",
              backgroundColor: "#fafafa",
              display: "flex",
              alignItems: "center",
              flexWrap: "wrap",
              justifyContent: "space-between",
              gap: "6px 12px",
              flexShrink: 0,
            }}
          >
            <MetaRow style={{ gap: 8, minWidth: 0 }}>
              <Muted
                title={active.sessionId || "New session"}
                style={{ fontWeight: 600, color: "#111827" }}
              >
                {active.kind === "subagent" ? "Subagent" : "Session"} ·{" "}
                {compactSessionId(active.sessionId) || "New"}
              </Muted>
              {summary.status ? <StatusBadge status={summary.status} /> : null}
              {summary.startedAt ? (
                <Muted
                  title={`Started: ${formatFullLocalDateTime(summary.startedAt)}${
                    summary.endedAt
                      ? `\n${summary.endLabel}: ${formatFullLocalDateTime(summary.endedAt)}`
                      : ""
                  }`}
                  style={{ fontVariantNumeric: "tabular-nums" }}
                >
                  {formatLocalDateTime(summary.startedAt)}
                  {summary.endedAt
                    ? ` → ${formatLocalTime(summary.endedAt, includeDateOnItems)}`
                    : ""}
                  {summary.duration ? ` (${summary.duration})` : ""}
                </Muted>
              ) : null}
              {summary.tokens !== undefined ? (
                <Muted>{summary.tokens.toLocaleString()} tok</Muted>
              ) : null}
            </MetaRow>

            <MetaRow style={{ gap: 4 }}>
              <SegmentedButton
                active={activeViewMode === "transcript"}
                onClick={() =>
                  setViewModes((current) => ({
                    ...current,
                    [active.id]: "transcript",
                  }))
                }
              >
                Transcript ({activeEvents.length})
              </SegmentedButton>
              <SegmentedButton
                active={activeViewMode === "storage"}
                disabled={!active.sessionId}
                onClick={() => {
                  setViewModes((current) => ({
                    ...current,
                    [active.id]: "storage",
                  }));
                  void refreshStorage();
                }}
              >
                Storage ({storageEntries.length})
              </SegmentedButton>
            </MetaRow>
          </div>

          <ModalBody
            ref={scrollRef}
            $style={{
              margin: 0,
              minHeight: 0,
              flex: 1,
              overflowY: "auto",
            }}
          >
            {activeViewMode === "storage" ? (
              <SessionStoragePanel
                rootSessionId={storageData?.rootSessionId ?? active.sessionId}
                isSubagent={active.kind === "subagent"}
                entries={storageEntries}
                loading={Boolean(storageLoading[active.id])}
                error={storageError[active.id]}
                storage={storageResolver}
                onRefresh={() => void refreshStorage()}
              />
            ) : (
              <Transcript>
                {activeEvents.length === 0 && !streamingOutput[active.id] ? (
                  <EmptyState>
                    {active.sessionId
                      ? "Loading session transcript…"
                      : "Send a message to start this agent."}
                  </EmptyState>
                ) : (
                  <>
                    <EventTimeline
                      events={activeEvents}
                      parentAgent={
                        active.kind === "subagent"
                          ? active.parentAgent ?? active.agent
                          : active.agent
                      }
                      includeDateOnItems={includeDateOnItems}
                      storage={storageResolver}
                      storageKeySet={storageKeySet}
                      onOpenSubagent={onOpenSubagent}
                    />
                    {streamingOutput[active.id] ? (
                      <Message $role="assistant">
                        <MarkdownContent>
                          {streamingOutput[active.id]}
                        </MarkdownContent>
                      </Message>
                    ) : null}
                  </>
                )}
              </Transcript>
            )}
          </ModalBody>

          {showComposer ? (
            <div
              style={{
                borderTop: "1px solid #e7e7e7",
                padding: "8px 12px",
                background: "#fff",
                flexShrink: 0,
              }}
            >
              {pendingCalls.length > 0 ? (
                <>
                  <Muted style={{ marginBottom: 6 }}>
                    {pendingCalls.map((call) => call.name).join(", ")} requires
                    a result. Enter JSON output.
                  </Muted>
                  {inputError ? (
                    <Muted style={{ color: "#b42318", marginBottom: 6 }}>
                      {inputError}
                    </Muted>
                  ) : null}
                  {pendingCalls.map((call) => (
                    <div key={call.callId} style={{ marginBottom: 8 }}>
                      <Muted style={{ marginBottom: 4 }}>{call.name}</Muted>
                      <Textarea
                        value={activeToolOutputs[call.callId] ?? "{}"}
                        rows={2}
                        onChange={(event) => {
                          const nextValue = event.currentTarget.value;
                          setToolOutputs((current) => ({
                            ...current,
                            [active.id]: {
                              ...(current[active.id] ?? {}),
                              [call.callId]: nextValue,
                            },
                          }));
                        }}
                        size={SIZE.compact}
                      />
                    </div>
                  ))}
                  <MetaRow style={{ justifyContent: "flex-end" }}>
                    <Button
                      size={SIZE.compact}
                      disabled={busy}
                      onClick={() => {
                        try {
                          const results = pendingCalls.map((call) => ({
                            callId: call.callId,
                            output: JSON.parse(
                              activeToolOutputs[call.callId] ?? "{}",
                            ) as unknown,
                          }));
                          setInputErrors((current) => {
                            const next = { ...current };
                            delete next[active.id];
                            return next;
                          });
                          void onResolve(active, results);
                        } catch {
                          setInputErrors((current) => ({
                            ...current,
                            [active.id]: "Enter valid JSON output.",
                          }));
                        }
                      }}
                    >
                      Continue
                    </Button>
                  </MetaRow>
                </>
              ) : (
                <Composer
                  mode={draftMode}
                  value={message}
                  busy={busy}
                  expanded={Boolean(jsonExpanded[active.id])}
                  error={inputError}
                  onChangeMode={(nextMode) =>
                    setDraftModes((current) => ({
                      ...current,
                      [active.id]: nextMode,
                    }))
                  }
                  onToggleExpanded={() =>
                    setJsonExpanded((current) => ({
                      ...current,
                      [active.id]: !current[active.id],
                    }))
                  }
                  onChangeValue={(nextValue) => {
                    setDrafts((current) => ({
                      ...current,
                      [active.id]: nextValue,
                    }));
                    if (inputError) {
                      setInputErrors((current) => {
                        const next = { ...current };
                        delete next[active.id];
                        return next;
                      });
                    }
                  }}
                  onSubmit={() => {
                    if (busy || !message.trim()) {
                      return;
                    }
                    try {
                      const content =
                        draftMode === "json"
                          ? (JSON.parse(message) as unknown)
                          : message.trim();
                      setInputErrors((current) => {
                        const next = { ...current };
                        delete next[active.id];
                        return next;
                      });
                      setDrafts((current) => ({
                        ...current,
                        [active.id]: "",
                      }));
                      void onSend(active, content);
                    } catch (err) {
                      setInputErrors((current) => ({
                        ...current,
                        [active.id]:
                          err instanceof Error
                            ? `Invalid JSON: ${err.message}`
                            : "Enter valid JSON content.",
                      }));
                    }
                  }}
                />
              )}
            </div>
          ) : null}
        </>
      )}
    </Modal>
  );
}

const JSON_PLACEHOLDER = `[
  { "type": "text", "text": "Review this" },
  { "filePath": "./document.pdf" }
]`;

function Composer({
  mode,
  value,
  busy,
  expanded,
  error,
  onChangeMode,
  onToggleExpanded,
  onChangeValue,
  onSubmit,
}: {
  mode: "text" | "json";
  value: string;
  busy: boolean;
  expanded: boolean;
  error?: string;
  onChangeMode: (mode: "text" | "json") => void;
  onToggleExpanded: () => void;
  onChangeValue: (value: string) => void;
  onSubmit: () => void;
}) {
  const jsonStatus = useMemo(() => {
    if (mode !== "json" || !value.trim()) {
      return undefined;
    }
    try {
      JSON.parse(value);
      return { valid: true as const };
    } catch (err) {
      return {
        valid: false as const,
        message: err instanceof Error ? err.message : "Invalid JSON",
      };
    }
  }, [mode, value]);

  const handleFormatJson = () => {
    try {
      const formatted = JSON.stringify(JSON.parse(value), null, 2);
      onChangeValue(formatted);
    } catch {
      // Leave invalid JSON untouched; status pill shows parse error.
    }
  };

  if (mode === "json") {
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 8,
          }}
        >
          <MetaRow style={{ gap: 6 }}>
            <SegmentedButton active={false} onClick={() => onChangeMode("text")}>
              Text
            </SegmentedButton>
            <SegmentedButton active onClick={() => onChangeMode("json")}>
              JSON
            </SegmentedButton>
            {jsonStatus ? (
              <span
                style={{
                  fontSize: 11,
                  fontWeight: 500,
                  color: jsonStatus.valid ? "#027a48" : "#b42318",
                }}
              >
                {jsonStatus.valid ? "Valid JSON" : jsonStatus.message}
              </span>
            ) : (
              <Muted>Cmd/Ctrl+Enter to send · Tab to indent</Muted>
            )}
          </MetaRow>

          <MetaRow style={{ gap: 6 }}>
            <button
              type="button"
              disabled={!jsonStatus?.valid}
              onClick={handleFormatJson}
              style={{
                ...smallLinkButtonStyle,
                opacity: jsonStatus?.valid ? 1 : 0.45,
                cursor: jsonStatus?.valid ? "pointer" : "not-allowed",
              }}
            >
              Format
            </button>
            <button
              type="button"
              onClick={onToggleExpanded}
              style={smallLinkButtonStyle}
            >
              {expanded ? "Compact" : "Expand"}
            </button>
            <Button
              size={SIZE.mini}
              disabled={busy || !value.trim() || jsonStatus?.valid === false}
              onClick={onSubmit}
            >
              Send JSON
            </Button>
          </MetaRow>
        </div>

        {error ? (
          <Muted style={{ color: "#b42318" }}>{error}</Muted>
        ) : null}

        <textarea
          value={value}
          spellCheck={false}
          placeholder={JSON_PLACEHOLDER}
          onChange={(event) => onChangeValue(event.currentTarget.value)}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
              event.preventDefault();
              onSubmit();
              return;
            }
            if (event.key === "Tab") {
              event.preventDefault();
              const target = event.currentTarget;
              const start = target.selectionStart;
              const end = target.selectionEnd;
              const next = `${value.slice(0, start)}  ${value.slice(end)}`;
              onChangeValue(next);
              requestAnimationFrame(() => {
                target.selectionStart = target.selectionEnd = start + 2;
              });
            }
          }}
          style={{
            width: "100%",
            boxSizing: "border-box",
            minHeight: expanded ? 320 : 168,
            maxHeight: 420,
            resize: "vertical",
            padding: "10px 12px",
            borderRadius: 6,
            border: `1px solid ${
              jsonStatus?.valid === false ? "#f04438" : "#d4d4d8"
            }`,
            backgroundColor: "#fafafa",
            color: "#111827",
            fontFamily:
              "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
            fontSize: 12,
            lineHeight: 1.55,
            outline: "none",
          }}
        />
      </div>
    );
  }

  return (
    <>
      {error ? (
        <Muted style={{ color: "#b42318", marginBottom: 4 }}>{error}</Muted>
      ) : null}
      <div
        style={{
          display: "flex",
          alignItems: "flex-end",
          gap: 8,
        }}
      >
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 4,
            flexShrink: 0,
          }}
        >
          <SegmentedButton active onClick={() => onChangeMode("text")}>
            Text
          </SegmentedButton>
          <SegmentedButton active={false} onClick={() => onChangeMode("json")}>
            JSON
          </SegmentedButton>
        </div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <Textarea
            value={value}
            rows={2}
            placeholder="Message this agent… (⌘/Ctrl+Enter to send)"
            onChange={(event) => onChangeValue(event.currentTarget.value)}
            onKeyDown={(event) => {
              if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                event.preventDefault();
                onSubmit();
              }
            }}
            size={SIZE.compact}
            overrides={{
              Input: {
                style: {
                  minHeight: "54px",
                  maxHeight: "180px",
                  resize: "vertical",
                },
              },
            }}
          />
        </div>
        <Button
          size={SIZE.compact}
          disabled={busy || !value.trim()}
          onClick={onSubmit}
        >
          Send
        </Button>
      </div>
    </>
  );
}

function StorageTabView({
  agent,
  sessionId,
  refPath,
  sourceKind,
  storage,
}: {
  agent: string;
  sessionId: string;
  refPath: string;
  sourceKind: "parent" | "subagent";
  storage?: StorageRefResolver;
}) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [entry, setEntry] = useState<SessionDataEntryResponse>();

  const load = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      const result = await getSessionStorageEntry(
        agent,
        sessionId,
        refPath,
        sourceKind,
      );
      setEntry(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [agent, sessionId, refPath, sourceKind]);

  useEffect(() => {
    void load();
  }, [load]);

  const normalizedUri = refPath.startsWith("session://")
    ? refPath
    : `session://${refPath}`;

  return (
    <>
      <div
        style={{
          padding: "6px 14px",
          borderBottom: "1px solid #e7e7e7",
          backgroundColor: "#fafafa",
          display: "flex",
          alignItems: "center",
          flexWrap: "wrap",
          justifyContent: "space-between",
          gap: 8,
          flexShrink: 0,
        }}
      >
        <MetaRow style={{ gap: 8, minWidth: 0 }}>
          <span
            style={{
              fontSize: 10,
              fontWeight: 600,
              textTransform: "uppercase",
              color: "#1d4ed8",
              backgroundColor: "#dbeafe",
              padding: "1px 6px",
              borderRadius: 4,
            }}
          >
            storage
          </span>
          <span
            style={{
              fontFamily:
                "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
              fontSize: 12,
              fontWeight: 600,
              color: "#111827",
              wordBreak: "break-all",
            }}
          >
            {normalizedUri}
          </span>
          {entry?.meta ? (
            <Muted>
              {entry.meta.kind} · {formatBytes(entry.meta.sizeBytes)}
              {entry.meta.itemCount !== undefined
                ? ` · ${entry.meta.itemCount.toLocaleString()} ${
                    entry.meta.kind === "array"
                      ? "items"
                      : entry.meta.kind === "object"
                        ? "keys"
                        : "chars"
                  }`
                : ""}
              {entry.meta.updatedAt
                ? ` · Updated ${formatLocalDateTime(entry.meta.updatedAt)}`
                : ""}
            </Muted>
          ) : null}
        </MetaRow>

        <MetaRow style={{ gap: 6 }}>
          <button
            type="button"
            onClick={() => void load()}
            style={smallLinkButtonStyle}
          >
            {loading ? "Loading…" : "Refresh"}
          </button>
        </MetaRow>
      </div>

      <ModalBody
        $style={{
          margin: 0,
          minHeight: 0,
          flex: 1,
          overflowY: "auto",
        }}
      >
        <Transcript>
          {loading && !entry ? (
            <EmptyState>
              <Spinner $size={18} />
            </EmptyState>
          ) : error ? (
            <Muted style={{ color: "#b42318" }}>{error}</Muted>
          ) : entry && !entry.found ? (
            <EmptyState>
              Storage entry not found: {entry.key}
              {entry.subPath ? ` (${entry.subPath})` : ""}
            </EmptyState>
          ) : entry ? (
            <JsonViewer
              value={entry.value}
              storage={storage}
              label={`${normalizedUri}${entry.meta ? ` · ${formatBytes(entry.meta.sizeBytes)}` : ""}`}
              defaultExpandDepth={3}
            />
          ) : null}
        </Transcript>
      </ModalBody>
    </>
  );
}

function SegmentedButton({
  active,
  disabled,
  onClick,
  children,
}: {
  active?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      style={{
        border: `1px solid ${active ? "#111827" : "#d4d4d8"}`,
        borderRadius: 5,
        backgroundColor: active ? "#111827" : "#ffffff",
        color: active ? "#ffffff" : disabled ? "#a1a1aa" : "#374151",
        cursor: disabled ? "not-allowed" : "pointer",
        fontSize: 11,
        fontWeight: 500,
        lineHeight: "18px",
        padding: "2px 9px",
        whiteSpace: "nowrap",
      }}
    >
      {children}
    </button>
  );
}

function StatusBadge({ status }: { status: string }) {
  const normalized = status.toLowerCase();
  const isRunning = normalized === "running";
  const isFailed = normalized === "failed";
  const isCompleted = normalized === "completed";
  const colors = isCompleted
    ? { bg: "#ecfdf3", fg: "#027a48", border: "#a6f4c5" }
    : isFailed
      ? { bg: "#fef3f2", fg: "#b42318", border: "#fecdca" }
      : isRunning
        ? { bg: "#eff6ff", fg: "#1d4ed8", border: "#bfdbfe" }
        : { bg: "#fffbeb", fg: "#b45309", border: "#fde68a" };

  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 5,
        padding: "0px 7px",
        borderRadius: 999,
        fontSize: 10.5,
        fontWeight: 500,
        lineHeight: "18px",
        backgroundColor: colors.bg,
        color: colors.fg,
        border: `1px solid ${colors.border}`,
      }}
    >
      <span>{status}</span>
      {isRunning ? (
        <Spinner $size={9} $borderWidth={1.25} $color="currentColor" />
      ) : null}
    </span>
  );
}

function TimestampLabel({
  timestamp,
  includeDate = false,
}: {
  timestamp?: string;
  includeDate?: boolean;
}) {
  if (!timestamp) {
    return null;
  }
  const formatted = formatLocalTime(timestamp, includeDate);
  if (!formatted) {
    return null;
  }
  return (
    <span
      title={formatFullLocalDateTime(timestamp)}
      style={{
        color: "#6b7280",
        fontSize: 11,
        fontVariantNumeric: "tabular-nums",
        whiteSpace: "nowrap",
        flexShrink: 0,
      }}
    >
      {formatted}
    </span>
  );
}

function SessionStoragePanel({
  rootSessionId,
  isSubagent,
  entries,
  loading,
  error,
  storage,
  onRefresh,
}: {
  rootSessionId: string;
  isSubagent: boolean;
  entries: SessionDataEntryMeta[];
  loading: boolean;
  error?: string;
  storage?: StorageRefResolver;
  onRefresh: () => void;
}) {
  const totalBytes = entries.reduce((sum, entry) => sum + entry.sizeBytes, 0);

  return (
    <Transcript>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          marginBottom: 10,
          paddingBottom: 8,
          borderBottom: "1px solid #e5e7eb",
        }}
      >
        <Muted>
          {isSubagent ? "Shared root workspace · " : "Workspace · "}
          {rootSessionId} · {entries.length}{" "}
          {entries.length === 1 ? "entry" : "entries"} ·{" "}
          {formatBytes(totalBytes)}
        </Muted>
        <Button size={SIZE.mini} kind={KIND.secondary} onClick={onRefresh}>
          {loading ? "Refreshing…" : "Refresh"}
        </Button>
      </div>

      {error ? (
        <Muted style={{ color: "#b42318", marginBottom: 10 }}>{error}</Muted>
      ) : null}

      {loading && entries.length === 0 ? (
        <EmptyState>Loading session storage…</EmptyState>
      ) : entries.length === 0 ? (
        <EmptyState>
          No entries stored in this session workspace yet. Large tool outputs
          (≥ 2 KB), offloaded inputs, and `session_write` values appear here.
        </EmptyState>
      ) : (
        <div
          style={{
            border: "1px solid #e5e7eb",
            borderRadius: 8,
            overflow: "hidden",
            backgroundColor: "#ffffff",
          }}
        >
          {entries.map((entry) => (
            <StorageEntryRow
              key={entry.key}
              entry={entry}
              storage={storage}
            />
          ))}
        </div>
      )}
    </Transcript>
  );
}

function StorageEntryRow({
  entry,
  storage,
}: {
  entry: SessionDataEntryMeta;
  storage?: StorageRefResolver;
}) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [resolved, setResolved] = useState<SessionDataEntryResponse>();

  const uri = `session://${entry.key}`;

  const toggle = async () => {
    if (open) {
      setOpen(false);
      return;
    }
    setOpen(true);
    if (resolved || !storage) {
      return;
    }
    setLoading(true);
    setError(undefined);
    try {
      const result = await storage.resolveRef(uri);
      setResolved(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div style={{ borderBottom: "1px solid #e5e7eb" }}>
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 8,
          padding: "8px 12px",
        }}
      >
        <button
          type="button"
          onClick={() => void toggle()}
          style={{
            border: 0,
            background: "transparent",
            padding: 0,
            display: "flex",
            alignItems: "center",
            gap: 8,
            cursor: "pointer",
            textAlign: "left",
            flex: 1,
            minWidth: 200,
          }}
        >
          <DisclosureChevron $open={open}>›</DisclosureChevron>
          <div style={{ minWidth: 0 }}>
            <div
              style={{
                fontFamily:
                  "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
                fontSize: 12,
                fontWeight: 600,
                color: "#111827",
                wordBreak: "break-all",
              }}
            >
              {entry.key}
            </div>
            <Muted>
              {entry.kind}
              {entry.itemCount !== undefined
                ? ` · ${entry.itemCount.toLocaleString()} ${
                    entry.kind === "array"
                      ? "items"
                      : entry.kind === "object"
                        ? "keys"
                        : "chars"
                  }`
                : ""}{" "}
              · {formatBytes(entry.sizeBytes)}
              {entry.updatedAt
                ? ` · Updated ${formatLocalDateTime(entry.updatedAt)}`
                : ""}
            </Muted>
          </div>
        </button>

        {storage ? (
          <button
            type="button"
            onClick={() => storage.openInTab(uri)}
            style={smallLinkButtonStyle}
          >
            Open tab →
          </button>
        ) : null}
      </div>

      {!open && entry.topLevelKeys && entry.topLevelKeys.length > 0 ? (
        <div
          style={{
            padding: "0 12px 8px 32px",
            display: "flex",
            flexWrap: "wrap",
            gap: 4,
          }}
        >
          {entry.topLevelKeys.slice(0, 12).map((key) => (
            <span
              key={key}
              style={{
                fontSize: 10.5,
                fontFamily:
                  "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
                padding: "1px 6px",
                borderRadius: 4,
                backgroundColor: "#f3f4f6",
                color: "#4b5563",
              }}
            >
              {key}
            </span>
          ))}
          {entry.topLevelKeys.length > 12 ? (
            <Muted>+{entry.topLevelKeys.length - 12} more</Muted>
          ) : null}
        </div>
      ) : null}

      {open ? (
        <div style={{ padding: "0 12px 10px 32px" }}>
          {loading ? (
            <MetaRow style={{ gap: 6 }}>
              <Spinner $size={12} $borderWidth={1.5} $color="#6b7280" />
              <Muted>Loading entry…</Muted>
            </MetaRow>
          ) : error ? (
            <Muted style={{ color: "#b42318" }}>{error}</Muted>
          ) : resolved ? (
            <JsonViewer
              value={resolved.value}
              storage={storage}
              label={`${uri} · ${formatBytes(entry.sizeBytes)}`}
              defaultExpandDepth={2}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function EventTimeline({
  events,
  parentAgent,
  includeDateOnItems,
  storage,
  storageKeySet,
  onOpenSubagent,
}: {
  events: SessionEvent[];
  parentAgent: string;
  includeDateOnItems: boolean;
  storage?: StorageRefResolver;
  storageKeySet: Set<string>;
  onOpenSubagent: Props["onOpenSubagent"];
}) {
  const terminalSubagents = new Map(
    events
      .filter((event) =>
        [
          "subagent.completed",
          "subagent.paused",
          "subagent.failed",
        ].includes(event.type),
      )
      .map((event) => [String(event.data.sessionId), event]),
  );
  const actionRequests = new Map(
    events
      .filter((event) => event.type === "action.requested")
      .map((event) => [String(event.data.callId), event]),
  );
  const terminalActionIds = new Set(
    events
      .filter(
        (event) =>
          event.type === "action.completed" ||
          event.type === "action.failed",
      )
      .map((event) => String(event.data.callId)),
  );
  const actionStorageKeys = buildActionStorageKeyMap(events, storageKeySet);

  return (
    <>
      {events.map((event) => {
        if (event.type === "message.created") {
          const eventRole = String(event.data.role ?? "assistant");
          const role = eventRole === "user" ? "user" : "assistant";
          const roleLabel =
            eventRole === "user"
              ? "User"
              : eventRole === "tool"
                ? "Tool response"
                : "Model";
          const content = Array.isArray(event.data.content)
            ? event.data.content
            : [];
          const textBlocks = content
            .filter(
              (item): item is { type: "text"; text: string } =>
                isRecord(item) &&
                item.type === "text" &&
                typeof item.text === "string" &&
                item.text.length > 0,
            )
            .map((item) => item.text);
          const reasoning = content
            .filter(
              (item): item is { type: "reasoning"; text: string } =>
                isRecord(item) &&
                item.type === "reasoning" &&
                typeof item.text === "string",
            )
            .map((item) => item.text)
            .join("");
          const attachments = content.filter(
            (item) =>
              isRecord(item) &&
              !["text", "reasoning", "tool_call"].includes(
                String(item.type),
              ),
          );
          const hydratedRefs = event.data.llmContent
            ? collectSessionRefs(event.data.llmContent)
            : [];

          return (
            <div key={event.sequence}>
              {reasoning ? (
                <Activity
                  title="Thought"
                  timestamp={event.timestamp}
                  includeDate={includeDateOnItems}
                >
                  <MarkdownContent>{reasoning}</MarkdownContent>
                </Activity>
              ) : null}
              {textBlocks.length > 0 && event.data.parsedOutput === undefined ? (
                <>
                  <RoleHeader
                    label={roleLabel}
                    timestamp={event.timestamp}
                    includeDate={includeDateOnItems}
                  />
                  <Message $role={role}>
                    <div
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        gap: 8,
                      }}
                    >
                      {textBlocks.map((block, index) => (
                        <MessageTextBlock
                          key={index}
                          text={block}
                          eventRole={eventRole}
                          storage={storage}
                        />
                      ))}
                    </div>
                  </Message>
                </>
              ) : null}
              {event.data.parsedOutput !== undefined ? (
                <>
                  <RoleHeader
                    label={roleLabel}
                    timestamp={event.timestamp}
                    includeDate={includeDateOnItems}
                  />
                  <Message $role={role}>
                    <JsonViewer
                      value={event.data.parsedOutput}
                      storage={storage}
                      label="Structured output"
                      defaultExpandDepth={2}
                    />
                    {hydratedRefs.length > 0 ? (
                      <div
                        style={{
                          marginTop: 8,
                          display: "flex",
                          flexDirection: "column",
                          gap: 4,
                        }}
                      >
                        <Muted>Hydrated from session storage:</Muted>
                        {hydratedRefs.map((refUri) => (
                          <StorageRefChip
                            key={refUri}
                            refUri={refUri}
                            storage={storage}
                          />
                        ))}
                      </div>
                    ) : null}
                  </Message>
                </>
              ) : null}
              {attachments.length > 0 ? (
                <Activity
                  title={`${roleLabel} · Attachments (${attachments.length})`}
                  timestamp={event.timestamp}
                  includeDate={includeDateOnItems}
                >
                  <JsonViewer
                    value={attachments}
                    storage={storage}
                    defaultExpandDepth={2}
                  />
                </Activity>
              ) : null}
            </div>
          );
        }

        if (
          event.type === "action.completed" ||
          event.type === "action.failed"
        ) {
          const callId = String(event.data.callId);
          const request = actionRequests.get(callId);
          const storedKey = actionStorageKeys.get(callId);
          const duration =
            typeof event.data.durationMs === "number"
              ? formatDurationMs(event.data.durationMs)
              : undefined;
          const statusLabel = [
            event.type === "action.completed" ? "completed" : "failed",
            duration,
            storedKey ? "stored" : undefined,
          ]
            .filter(Boolean)
            .join(" · ");

          return (
            <Activity
              key={event.sequence}
              title={`Tool · ${String(event.data.name ?? "unknown")}`}
              status={statusLabel}
              timestamp={event.timestamp}
              includeDate={includeDateOnItems}
            >
              {storedKey ? (
                <div style={{ marginBottom: 8 }}>
                  <StorageRefChip
                    refUri={`session://${storedKey}`}
                    storage={storage}
                  />
                </div>
              ) : null}
              <JsonViewer
                value={{
                  arguments: request?.data.arguments,
                  output: event.data.output,
                  ...(event.data.error !== undefined
                    ? { error: event.data.error }
                    : {}),
                  ...(event.data.durationMs !== undefined
                    ? { durationMs: event.data.durationMs }
                    : {}),
                }}
                storage={storage}
                label="Tool call payload"
                defaultExpandDepth={2}
              />
            </Activity>
          );
        }

        if (
          event.type === "action.requested" &&
          !terminalActionIds.has(String(event.data.callId))
        ) {
          return (
            <Activity
              key={event.sequence}
              title={`Tool · ${String(event.data.name ?? "unknown")}`}
              status="running"
              timestamp={event.timestamp}
              includeDate={includeDateOnItems}
            >
              <JsonViewer
                value={event.data.arguments}
                storage={storage}
                label="Arguments"
                defaultExpandDepth={2}
              />
            </Activity>
          );
        }

        if (event.type === "skill.loaded") {
          return (
            <Activity
              key={event.sequence}
              title={`Skill · ${String(event.data.name ?? "unknown")}`}
              status={event.data.alreadyLoaded ? "already loaded" : "loaded"}
              timestamp={event.timestamp}
              includeDate={includeDateOnItems}
            >
              <JsonViewer
                value={event.data}
                storage={storage}
                defaultExpandDepth={1}
              />
            </Activity>
          );
        }

        if (event.type === "subagent.initiated") {
          const childSessionId = String(event.data.sessionId);
          const childAgent = String(event.data.agent);
          const terminal = terminalSubagents.get(childSessionId);
          return (
            <Disclosure key={event.sequence}>
              <DisclosureButton
                onClick={() =>
                  onOpenSubagent(parentAgent, childSessionId, childAgent)
                }
              >
                <DisclosureChevron>›</DisclosureChevron>
                <span>Subagent · {childAgent}</span>
                <MetaRow style={{ marginLeft: "auto", gap: 10 }}>
                  <Muted>
                    {terminal?.data.status?.toString() ?? "running"} →
                  </Muted>
                  <TimestampLabel
                    timestamp={event.timestamp}
                    includeDate={includeDateOnItems}
                  />
                </MetaRow>
              </DisclosureButton>
            </Disclosure>
          );
        }

        if (
          event.type === "evaluation.completed" ||
          event.type === "evaluation.failed"
        ) {
          return (
            <Activity
              key={event.sequence}
              title={`Evaluation · ${String(event.data.name ?? "unknown")}`}
              status={
                event.type === "evaluation.failed"
                  ? "failed"
                  : event.data.status === "passed"
                    ? "passed"
                    : "failed"
              }
              timestamp={event.timestamp}
              includeDate={includeDateOnItems}
            >
              <JsonViewer
                value={event.data}
                storage={storage}
                defaultExpandDepth={2}
              />
            </Activity>
          );
        }

        if (event.type === "client_action.requested") {
          return (
            <Activity
              key={event.sequence}
              title="Client action"
              status="waiting"
              timestamp={event.timestamp}
              includeDate={includeDateOnItems}
            >
              <JsonViewer
                value={event.data.calls}
                storage={storage}
                label="Pending client calls"
                defaultExpandDepth={2}
              />
            </Activity>
          );
        }

        if (event.type === "test.warning") {
          return (
            <Activity
              key={event.sequence}
              title="Test warning"
              status="live actions"
              timestamp={event.timestamp}
              includeDate={includeDateOnItems}
            >
              <Muted>{String(event.data.message ?? "")}</Muted>
            </Activity>
          );
        }

        if (event.type === "run.started") {
          return (
            <div
              key={event.sequence}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
                marginTop: 6,
                marginBottom: 10,
                paddingBottom: 5,
                borderBottom: "1px dashed #e5e7eb",
              }}
            >
              <Muted>
                Run {event.run} started · {String(event.data.provider)} /{" "}
                {String(event.data.model)}
              </Muted>
              <TimestampLabel
                timestamp={event.timestamp}
                includeDate={includeDateOnItems}
              />
            </div>
          );
        }

        if (
          event.type === "run.completed" ||
          event.type === "run.failed" ||
          event.type === "run.paused"
        ) {
          const error = isRecord(event.data.error)
            ? event.data.error.message
            : undefined;
          return (
            <div
              key={event.sequence}
              style={{
                marginTop: 6,
                marginBottom: 12,
                paddingTop: 5,
                borderTop: "1px dashed #e5e7eb",
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 12,
                }}
              >
                <Muted>
                  {event.type.replace(".", " ")} ·{" "}
                  {String(event.data.status ?? "")}
                </Muted>
                <TimestampLabel
                  timestamp={event.timestamp}
                  includeDate={includeDateOnItems}
                />
              </div>
              {typeof error === "string" ? (
                <Muted style={{ marginTop: 4, color: "#b42318" }}>{error}</Muted>
              ) : null}
            </div>
          );
        }

        return null;
      })}
    </>
  );
}

function MessageTextBlock({
  text,
  eventRole,
  storage,
}: {
  text: string;
  eventRole: string;
  storage?: StorageRefResolver;
}) {
  const parsed = tryParseJson(text);
  if (parsed !== undefined) {
    if (isOffloadedStorageEnvelope(parsed)) {
      return (
        <StorageRefChip
          refUri={parsed._sessionRef.trim()}
          storage={storage}
          sizeBytes={parsed.sizeBytes}
          summary={parsed.summary}
        />
      );
    }
    return (
      <JsonViewer value={parsed} storage={storage} defaultExpandDepth={1} />
    );
  }
  return eventRole === "assistant" ? (
    <MarkdownContent>{text}</MarkdownContent>
  ) : (
    <div>{text}</div>
  );
}

function RoleHeader({
  label,
  timestamp,
  includeDate,
}: {
  label: string;
  timestamp?: string;
  includeDate: boolean;
}) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
        marginBottom: 4,
      }}
    >
      <RoleLabel style={{ marginBottom: 0 }}>{label}</RoleLabel>
      <TimestampLabel timestamp={timestamp} includeDate={includeDate} />
    </div>
  );
}

function Activity({
  title,
  status,
  timestamp,
  includeDate = false,
  children,
}: {
  title: string;
  status?: string;
  timestamp?: string;
  includeDate?: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Disclosure>
      <DisclosureButton onClick={() => setOpen((value) => !value)}>
        <DisclosureChevron $open={open}>›</DisclosureChevron>
        <span>{title}</span>
        <MetaRow style={{ marginLeft: "auto", gap: 10 }}>
          {status ? <Muted>{status}</Muted> : null}
          <TimestampLabel timestamp={timestamp} includeDate={includeDate} />
        </MetaRow>
      </DisclosureButton>
      {open ? <DisclosureDetails>{children}</DisclosureDetails> : null}
    </Disclosure>
  );
}

const smallLinkButtonStyle: React.CSSProperties = {
  border: "1px solid #d4d4d8",
  borderRadius: 4,
  backgroundColor: "#ffffff",
  color: "#334155",
  cursor: "pointer",
  fontSize: "11px",
  lineHeight: "18px",
  padding: "2px 8px",
};

const markdownComponents: Components = {
  p: ({ children }) => <MarkdownParagraph>{children}</MarkdownParagraph>,
  h1: ({ children }) => <MarkdownHeading>{children}</MarkdownHeading>,
  h2: ({ children }) => <MarkdownHeading>{children}</MarkdownHeading>,
  h3: ({ children }) => <MarkdownHeading>{children}</MarkdownHeading>,
  h4: ({ children }) => <MarkdownHeading>{children}</MarkdownHeading>,
  ul: ({ children }) => <MarkdownList>{children}</MarkdownList>,
  ol: ({ children }) => <MarkdownOrderedList>{children}</MarkdownOrderedList>,
  li: ({ children }) => <MarkdownListItem>{children}</MarkdownListItem>,
  blockquote: ({ children }) => <MarkdownQuote>{children}</MarkdownQuote>,
  a: ({ children, href }) => (
    <MarkdownLink href={href} target="_blank" rel="noreferrer">
      {children}
    </MarkdownLink>
  ),
  pre: ({ children }) => <>{children}</>,
  code: ({ children, className }) => {
    const value = String(children).replace(/\n$/, "");
    return className || value.includes("\n") ? (
      <CodeBlock>{value}</CodeBlock>
    ) : (
      <MarkdownInlineCode>{children}</MarkdownInlineCode>
    );
  },
};

function MarkdownContent({ children }: { children: string }) {
  return (
    <MarkdownRoot>
      <ReactMarkdown components={markdownComponents}>{children}</ReactMarkdown>
    </MarkdownRoot>
  );
}

function compactSessionId(sessionId: string): string {
  if (!sessionId || sessionId.length <= 28) {
    return sessionId;
  }
  return `${sessionId.slice(0, 14)}…${sessionId.slice(-8)}`;
}

function buildActionStorageKeyMap(
  events: SessionEvent[],
  storageKeySet: Set<string>,
): Map<string, string> {
  const result = new Map<string, string>();
  if (storageKeySet.size === 0) {
    return result;
  }
  const ordinals = new Map<string, number>();
  for (const event of events) {
    if (event.type !== "action.completed") {
      continue;
    }
    const name = String(event.data.name ?? "");
    const callId = String(event.data.callId ?? "");
    if (!name || !callId) {
      continue;
    }
    const nextOrdinal = (ordinals.get(name) ?? 0) + 1;
    ordinals.set(name, nextOrdinal);
    const sanitized =
      name.replace(/[^A-Za-z0-9:_-]+/g, "_").replace(/^_+|_+$/g, "") || "item";
    const candidate = `action:${sanitized}:${nextOrdinal}`;
    if (storageKeySet.has(candidate)) {
      result.set(callId, candidate);
    }
  }
  return result;
}

function tryParseJson(value: string): unknown | undefined {
  const trimmed = value.trim();
  if (
    !(trimmed.startsWith("{") && trimmed.endsWith("}")) &&
    !(trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    return undefined;
  }
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

function unresolvedClientCalls(events: SessionEvent[]): ClientToolCall[] {
  let calls: ClientToolCall[] = [];
  for (const event of events) {
    if (
      event.type === "client_action.requested" &&
      Array.isArray(event.data.calls)
    ) {
      calls = event.data.calls.filter(isClientToolCall);
    }
    if (event.type === "client_action.resolved") {
      calls = [];
    }
  }
  return calls;
}

function isClientToolCall(value: unknown): value is ClientToolCall {
  return (
    isRecord(value) &&
    typeof value.callId === "string" &&
    typeof value.name === "string" &&
    isRecord(value.arguments)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sessionSummary(events: SessionEvent[]): {
  status?: string;
  startedAt?: string;
  endedAt?: string;
  endLabel: string;
  duration?: string;
  tokens?: number;
} {
  const firstEvent = events[0];
  const lastEvent = events[events.length - 1];
  const lastRunStartedIndex = (() => {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      if (events[i]?.type === "run.started") {
        return i;
      }
    }
    return -1;
  })();
  const terminal = [...events]
    .reverse()
    .find((event) =>
      ["run.completed", "run.failed", "run.paused"].includes(event.type),
    );
  const terminalIndex = terminal ? events.lastIndexOf(terminal) : -1;
  const isActivelyRunning =
    lastRunStartedIndex !== -1 && lastRunStartedIndex > terminalIndex;

  const usage =
    terminal && isRecord(terminal.data.usage)
      ? terminal.data.usage
      : undefined;
  const tokens = usage
    ? ["inputTokens", "outputTokens", "reasoningTokens"]
        .map((key) => usage[key])
        .filter((value): value is number => typeof value === "number")
        .reduce((total, value) => total + value, 0)
    : undefined;

  const status = isActivelyRunning
    ? "Running"
    : terminal?.type === "run.completed"
      ? "Completed"
      : terminal?.type === "run.failed"
        ? "Failed"
        : terminal?.type === "run.paused"
          ? String(terminal.data.status ?? "Paused")
          : events.length > 0
            ? "Running"
            : undefined;

  const startedAt = firstEvent?.timestamp;
  const endedAt =
    status === "Completed" || status === "Failed"
      ? terminal?.timestamp ?? lastEvent?.timestamp
      : status === "Running"
        ? lastEvent?.timestamp
        : terminal?.timestamp ?? lastEvent?.timestamp;

  const endLabel =
    status === "Completed" || status === "Failed"
      ? "Ended"
      : status === "Running"
        ? "Last event"
        : "Paused";

  const startDate = parseUtcDate(startedAt);
  const endDate = parseUtcDate(endedAt);
  const duration =
    startDate && endDate
      ? formatDurationMs(endDate.getTime() - startDate.getTime())
      : undefined;

  return {
    status,
    startedAt,
    endedAt: endedAt && endedAt !== startedAt ? endedAt : undefined,
    endLabel,
    duration: duration && endedAt !== startedAt ? duration : undefined,
    tokens,
  };
}
