// All browser traffic uses relative /api URLs (works behind any proxy / preview host).
export class ApiError extends Error { constructor(message: string, readonly status: number, readonly body?: any) { super(message); } }

export async function api<T = any>(path: string, body?: unknown, method?: string): Promise<T> {
  const r = await fetch(`/api${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json: any = text;
  try { json = text ? JSON.parse(text) : null; } catch { /* plain text */ }
  if (!r.ok) throw new ApiError(typeof json === "object" && json?.error ? json.error : `HTTP ${r.status}`, r.status, json);
  return json as T;
}

export type Json = any;
