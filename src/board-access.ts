import { randomBytes, createHash, createHmac } from 'crypto';
import cache from './cache';

const token = () => randomBytes(32).toString('base64url');
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const salt = randomBytes(32);
export const staffRef = (id: string) => createHmac('sha256', salt).update(id).digest('hex').slice(0, 24);
type Access = { actor: string; expires: number };
const links = new Map<string, Access>(),
  sessions = new Map<string, Access>();
function prune(map: Map<string, Access>, replace?: string) {
  for (const [k, v] of map) if (v.expires <= Date.now() || v.actor === replace) map.delete(k);
}
export function boardOrigin() {
  const value = process.env.SUPPORT_BOARD_ORIGIN;
  if (!cache.config.api_enabled || !value) return '';
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value ? value : '';
  } catch {
    return '';
  }
}
// Single bot process. Only hashes are kept, never include the grant in a query or a log.
export function boardLink(actor: string) {
  const origin = boardOrigin();
  if (!origin) return null;
  prune(links, actor);
  const grant = token();
  links.set(digest(grant), { actor, expires: Date.now() + 120000 });
  return origin + '/board/#' + grant;
}
export function redeem(grant: string) {
  prune(links);
  const key = digest(grant),
    access = links.get(key);
  if (!access || !links.delete(key)) return null;
  prune(sessions, access.actor);
  const session = token();
  sessions.set(digest(session), { actor: access.actor, expires: Date.now() + 8 * 3600000 });
  return session;
}
export function principal(session: string, logout = false) {
  prune(sessions);
  const key = digest(session),
    access = sessions.get(key);
  if (logout) sessions.delete(key);
  return access?.actor;
}
