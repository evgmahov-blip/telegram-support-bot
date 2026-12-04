import { readFile } from 'node:fs/promises';

export const developmentToken = /^[A-Za-z0-9_-]{12,48}$/;
export type Operation = 'home' | 'new' | 'dialogs' | 'waiting' | 'action' | 'reply';
export interface DevelopmentRequest {
  operation: Operation;
  actor_id: string;
  thread_id: string;
  request_id: string;
  token?: string;
  text?: string;
}
interface Choice { kind: 'action' | 'reply'; token: string; label: string }
interface View { title: string; body: string; actions: Choice[] }
const bounded = (x: unknown, max: number): x is string =>
  typeof x === 'string' && x.length <= max && !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(x);

export function readView(raw: unknown, req: DevelopmentRequest): View {
  const fail = () => { throw Error('invalid_development_view'); };
  if (!raw || typeof raw !== 'object') return fail();
  const result = raw as Record<string, unknown>;
  if (result.schema_version !== 1 || result.project_id !== 'support-bot' ||
      result.actor_id !== req.actor_id || result.thread_id !== req.thread_id) return fail();
  const view = result.view as Partial<View> | null;
  if (!view || !bounded(view.title, 100) || !view.title.trim() || !bounded(view.body, 3200) ||
      !Array.isArray(view.actions) || view.actions.length > 12) return fail();
  for (const item of view.actions) {
    if (!item || !['action', 'reply'].includes(item.kind) || !bounded(item.label, 64) ||
        !item.label.trim() || typeof item.token !== 'string' || !developmentToken.test(item.token)) return fail();
  }
  return { title: view.title, body: view.body, actions: view.actions };
}

export async function fetchDevelopment(req: DevelopmentRequest): Promise<View> {
  const origin = process.env.SUPPORT_DEV_AOR_ORIGIN;
  const path = process.env.SUPPORT_DEV_AOR_TOKEN_FILE;
  if (!origin || !path) throw Error('development_unconfigured');
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      url.pathname !== '/') throw Error('development_unconfigured');
  url.pathname = '/v1/support-development';
  const credential = (await readFile(path, 'utf8')).trim();
  if (!/^[\x21-\x7e]{16,512}$/.test(credential)) throw Error('development_unconfigured');
  const response = await fetch(url, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
    headers: { authorization: 'Bearer ' + credential, 'content-type': 'application/json' },
    body: JSON.stringify({ ...req, schema_version: 1, project_id: 'support-bot' }),
  });
  const reader = response.body?.getReader();
  if (!reader) throw Error('development_response_missing');
  const parts: Buffer[] = [];
  let size = 0;
  try {
    if (!response.ok) throw Error('development_http_' + response.status);
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 32768) throw Error('development_response_too_large');
      parts.push(Buffer.from(value));
    }
  } finally { await reader.cancel().catch(() => undefined); }
  return readView(JSON.parse(Buffer.concat(parts).toString('utf8')), req);
}
