/**
 * Parses JSON from Express `/api/*` responses. Detects SPA/proxy HTML (`<!DOCTYPE`, `<html`)
 * so callers never surface opaque `Unexpected token '<'` errors.
 */
export async function parseApiJsonResponse<T>(
  response: Response,
  requestUrl: string
): Promise<T> {
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  const text = (await response.text()).trim();
  const looksHtml =
    text.startsWith('<!DOCTYPE') ||
    text.startsWith('<!doctype') ||
    text.startsWith('<html') ||
    (text.startsWith('<') && !contentType.includes('application/json'));

  if (looksHtml) {
    throw new Error(
      `HTTP ${response.status} at ${requestUrl} — HTML ပြန်ပို့ခဲ့သည် (JSON မဟုတ်)။ npm run dev (tsx server.ts) ဖြင့် port 3000 Express+API စတင်ထားပါ; vite preview တစ်ချည်းမသုံးပါနှင့်။`
    );
  }
  if (!text) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(
      `HTTP ${response.status} at ${requestUrl} — JSON ပြောင်းမရပါ: ${text.slice(0, 160)}`
    );
  }
}