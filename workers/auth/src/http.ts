// Small HTTP helpers shared by the routes.

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}

export const json = (
  value: unknown,
  status = 200,
  headers: HeadersInit = {}
): Response =>
  new Response(JSON.stringify(value, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });

export const errorResponse = (error: HttpError): Response =>
  json({ error: { code: error.code, message: error.message } }, error.status);

export async function readJson<T = Record<string, unknown>>(
  request: Request
): Promise<T> {
  try {
    const body = await request.json();
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new Error();
    return body as T;
  } catch {
    throw new HttpError(400, 'INVALID_JSON', 'send a JSON object');
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (value: string): boolean => UUID.test(value);

export function str(
  body: Record<string, unknown>,
  key: string,
  required: true
): string;
export function str(
  body: Record<string, unknown>,
  key: string,
  required?: false
): string | undefined;
export function str(
  body: Record<string, unknown>,
  key: string,
  required = false
) {
  const value = body[key];
  if (value === undefined || value === null || value === '') {
    if (required)
      throw new HttpError(400, 'FIELD_REQUIRED', `${key} is required`);
    return undefined;
  }
  if (typeof value !== 'string')
    throw new HttpError(400, 'INVALID_FIELD', `${key} must be a string`);
  return value.trim();
}
