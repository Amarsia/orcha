import type {
  ProviderRequest,
  ProviderResponse,
} from "../providers/types.js";

export type StructuredOutputFailureKind =
  | "missing_json"
  | "invalid_json"
  | "schema_mismatch";

const STRUCTURED_OUTPUT_ERROR_BRAND = Symbol.for(
  "orchajs.StructuredOutputError",
);

export class StructuredOutputError extends Error {
  readonly kind: StructuredOutputFailureKind;
  readonly rawText: string;
  readonly responsePreview?: string;
  readonly schemaErrors?: string[];
  response?: ProviderResponse;

  constructor(
    message: string,
    options: {
      kind: StructuredOutputFailureKind;
      rawText: string;
      responsePreview?: string;
      schemaErrors?: string[];
      cause?: unknown;
    },
  ) {
    super(message, { cause: options.cause });
    this.name = "StructuredOutputError";
    Object.defineProperty(this, STRUCTURED_OUTPUT_ERROR_BRAND, {
      value: true,
    });
    this.kind = options.kind;
    this.rawText = options.rawText;
    this.responsePreview = options.responsePreview;
    this.schemaErrors = options.schemaErrors;
  }
}

export function isStructuredOutputError(
  value: unknown,
): value is StructuredOutputError {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as Record<PropertyKey, unknown>)[
      STRUCTURED_OUTPUT_ERROR_BRAND
    ] === true
  );
}

export function resolveProviderStructuredOutput(
  request: ProviderRequest,
  baseResponse: ProviderResponse,
  textOutput: string,
): ProviderResponse {
  if (
    request.outputType !== "json" ||
    baseResponse.toolCalls.length > 0 ||
    baseResponse.stopReason === "max_tokens" ||
    baseResponse.stopReason === "content_filter"
  ) {
    return baseResponse;
  }

  try {
    return {
      ...baseResponse,
      output: parseStructuredOutput(
        textOutput,
        request.outputSchema ?? {},
      ),
    };
  } catch (error) {
    if (isStructuredOutputError(error)) {
      error.response = baseResponse;
    }
    throw error;
  }
}

export function parseStructuredOutput(
  text: string,
  schema: Record<string, unknown>,
  { allowEmbeddedJson = true }: { allowEmbeddedJson?: boolean } = {},
): unknown {
  const preview = previewText(text);
  const candidate = extractJsonCandidate(text, allowEmbeddedJson);
  if (!candidate) {
    const suffix = preview
      ? ` Model returned plain text: ${JSON.stringify(preview)}`
      : " Model returned an empty response.";
    throw new StructuredOutputError(
      `Model response did not contain a JSON object or array.${suffix}`,
      {
        kind: "missing_json",
        rawText: text,
        responsePreview: preview,
      },
    );
  }

  let value: unknown;
  try {
    value = JSON.parse(candidate);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "Invalid JSON";
    const suffix = preview
      ? ` Model returned: ${JSON.stringify(preview)}`
      : "";
    throw new StructuredOutputError(
      `Model response contained invalid JSON (${detail}).${suffix}`,
      {
        kind: "invalid_json",
        rawText: text,
        responsePreview: preview,
        cause: error,
      },
    );
  }

  const errors: string[] = [];
  validateSchemaValue(
    value,
    schema,
    "$",
    errors,
    schemaAllowsSessionRefs(schema),
  );
  if (errors.length > 0) {
    throw new StructuredOutputError(
      `Value failed outputSchema: ${errors.join("; ")}`,
      {
        kind: "schema_mismatch",
        rawText: text,
        responsePreview: preview,
        schemaErrors: errors,
      },
    );
  }

  return value;
}

const SESSION_REF_SCHEMA_SYMBOL = Symbol.for("orchajs.sessionRefSchema");

function isSessionRefPlaceholder(value: unknown): boolean {
  if (!isObject(value)) {
    return false;
  }
  const keys = Object.keys(value);
  return (
    keys.length === 1 &&
    keys[0] === "ref" &&
    typeof value.ref === "string" &&
    value.ref.trim().startsWith("session://")
  );
}

function schemaAllowsSessionRefs(schema: Record<string, unknown>): boolean {
  return (
    (schema as Record<PropertyKey, unknown>)[SESSION_REF_SCHEMA_SYMBOL] === true
  );
}

export function validateStructuredValue(
  value: unknown,
  schema: Record<string, unknown>,
  label = "outputSchema",
): void {
  const errors: string[] = [];
  validateSchemaValue(
    value,
    schema,
    "$",
    errors,
    schemaAllowsSessionRefs(schema),
  );
  if (errors.length > 0) {
    throw new Error(`Value failed ${label}: ${errors.join("; ")}`);
  }
}

function previewText(text: string, maxLength = 240): string | undefined {
  const compact = text.replace(/\s+/g, " ").trim();
  if (!compact) {
    return undefined;
  }
  return compact.length > maxLength
    ? `${compact.slice(0, maxLength)}...`
    : compact;
}

function extractJsonCandidate(
  text: string,
  allowEmbeddedJson: boolean,
): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) {
    return undefined;
  }

  try {
    JSON.parse(trimmed);
    return trimmed;
  } catch {
    // Continue with fenced/balanced extraction.
  }

  const boundaries = /```(?:(json)\b\s*|([^\r\n`]*)\r?\n)?([\s\S]*?)```|[{\[]/gi;
  for (const match of trimmed.matchAll(boundaries)) {
    const fenced = match[3]?.trim();
    if (fenced !== undefined) {
      if (fenced && (match[1] || (!match[2]?.trim() && /^[{\[]/.test(fenced)))) {
        return fenced;
      }
      continue;
    }

    const start = match.index;
    const rest = trimmed.slice(start);
    // Keep supporting prose labels such as [RESUMED] before a JSON payload.
    if (/^\[(?!(?:true|false|null)\s*\])[A-Za-z][\w .-]*\]/.test(rest)) {
      continue;
    }
    // Once a payload starts, report its syntax error instead of scanning its
    // children for a smaller value that happens to pass the output schema.
    return allowEmbeddedJson ? extractBalancedSlice(trimmed, start) ?? rest : undefined;
  }

  return undefined;
}

function extractBalancedSlice(text: string, start: number): string | undefined {
  const closings: string[] = [];
  let inString = false;
  let escaped = false;

  for (let index = start; index < text.length; index += 1) {
    const character = text[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === '"') {
        inString = false;
      }
      continue;
    }
    if (character === '"') {
      inString = true;
    } else if (character === "{" || character === "[") {
      closings.push(character === "{" ? "}" : "]");
    } else if (character === "}" || character === "]") {
      if (closings.pop() !== character) {
        return undefined;
      }
      if (closings.length === 0) {
        return text.slice(start, index + 1);
      }
    }
  }

  return undefined;
}

function validateSchemaValue(
  value: unknown,
  schema: Record<string, unknown>,
  path: string,
  errors: string[],
  allowSessionRefs = false,
): void {
  if (allowSessionRefs && isSessionRefPlaceholder(value)) {
    return;
  }

  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    const branchErrors: string[][] = [];
    for (const candidate of schema.anyOf) {
      if (!isObject(candidate)) continue;
      const candidateErrors: string[] = [];
      validateSchemaValue(value, candidate, path, candidateErrors, allowSessionRefs);
      if (candidateErrors.length === 0) {
        return;
      }
      branchErrors.push(candidateErrors);
    }
    if (branchErrors.length > 0) {
      errors.push(...branchErrors[0]);
      return;
    }
  }

  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    const branchErrors: string[][] = [];
    let matched = 0;
    for (const candidate of schema.oneOf) {
      if (!isObject(candidate)) continue;
      const candidateErrors: string[] = [];
      validateSchemaValue(value, candidate, path, candidateErrors, allowSessionRefs);
      if (candidateErrors.length === 0) {
        matched += 1;
      } else {
        branchErrors.push(candidateErrors);
      }
    }
    if (matched === 1) {
      return;
    }
    if (matched === 0 && branchErrors.length > 0) {
      errors.push(...branchErrors[0]);
      return;
    }
    errors.push(`${path} matched multiple oneOf schemas`);
    return;
  }

  if (Array.isArray(schema.enum) && !schema.enum.some((item) => item === value)) {
    errors.push(`${path} is not an allowed enum value`);
    return;
  }

  const type = schema.type;
  if (typeof type === "string" && !matchesType(value, type)) {
    errors.push(`${path} must be ${type}`);
    return;
  }

  if (type === "object" && isObject(value)) {
    const properties = isObject(schema.properties) ? schema.properties : {};
    const required = Array.isArray(schema.required)
      ? schema.required.filter((item): item is string => typeof item === "string")
      : [];

    for (const key of required) {
      if (!(key in value)) {
        errors.push(`${path}.${key} is required`);
      }
    }
    for (const [key, childValue] of Object.entries(value)) {
      const childSchema = properties[key];
      if (isObject(childSchema)) {
        validateSchemaValue(
          childValue,
          childSchema,
          `${path}.${key}`,
          errors,
          allowSessionRefs,
        );
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}.${key} is not allowed`);
      }
    }
  }

  if (type === "array" && Array.isArray(value) && isObject(schema.items)) {
    value.forEach((item, index) =>
      validateSchemaValue(
        item,
        schema.items as Record<string, unknown>,
        `${path}[${index}]`,
        errors,
        allowSessionRefs,
      ),
    );
  }
}

function matchesType(value: unknown, type: string): boolean {
  if (type === "null") return value === null;
  if (type === "array") return Array.isArray(value);
  if (type === "object") return isObject(value);
  if (type === "integer") return typeof value === "number" && Number.isInteger(value);
  return typeof value === type;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
