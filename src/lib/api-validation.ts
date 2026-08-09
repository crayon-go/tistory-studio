export interface ApiErrorBody {
  error: string;
  message: string;
  field?: string;
}

export type JsonObjectResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; response: Response };

export function apiError(
  status: number,
  error: string,
  message: string,
  field?: string
): Response {
  const body: ApiErrorBody = field ? { error, message, field } : { error, message };
  return Response.json(body, { status });
}

export async function readJsonObject(request: Request): Promise<JsonObjectResult> {
  let value: unknown;
  try {
    value = await request.json();
  } catch {
    return {
      ok: false,
      response: apiError(400, "invalid_json", "Request body must be valid JSON."),
    };
  }

  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return {
      ok: false,
      response: apiError(400, "invalid_body", "Request body must be a JSON object."),
    };
  }
  return { ok: true, value: value as Record<string, unknown> };
}

export function firstUnknownField(
  value: Record<string, unknown>,
  allowed: readonly string[]
): string | null {
  const allowedFields = new Set(allowed);
  return Object.keys(value).find((field) => !allowedFields.has(field)) ?? null;
}

export function positiveInteger(value: string): number | null {
  if (!/^[1-9]\d*$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function isIntegerInRange(value: unknown, min: number, max: number): value is number {
  return Number.isInteger(value) && (value as number) >= min && (value as number) <= max;
}

export function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}
