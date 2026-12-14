import { randomUUID } from 'crypto';
import cache from '../src/cache';
import { boardLink, principal, redeem, staffRef } from '../src/board-access';
import { mountBoard, boardRequest } from '../src/board-api';
import { validContact, summary, quickWork, finishWork, notifyOwner } from '../src/engineer-work';
import { boardScript } from '../src/board-view';
import * as db from '../src/db';
import { closeTicketLifecycle } from '../src/ticket-state';

jest.mock('../src/db', () => ({
  UserBan: { exists: jest.fn() },
  Supportee: { exists: jest.fn() },
  getTicketById: jest.fn(),
  createManualTicket: jest.fn(),
  saveClaimedResolution: jest.fn(),
  recordAnalyticsEventBestEffort: jest.fn(),
}));
jest.mock('../src/ticket-ui', () => ({ refreshStaffCard: jest.fn() }));
jest.mock('../src/ticket-state', () => ({ closeTicketLifecycle: jest.fn() }));
jest.mock('../src/ticket-routing', () => ({ flushRoutingAudit: jest.fn(), deliverOffer: jest.fn() }));
jest.mock('../src/ticket-client-binding', () => ({ accessibleClient: jest.fn().mockResolvedValue(null) }));
const env = process.env.SUPPORT_BOARD_ORIGIN;
const origin = 'https://support.example.test';
const t: any = {
  ticketId: 7,
  messenger: 'manual',
  updated_at: new Date(),
  status: 'open',
  assigned_to: '42',
  userid: 'MANUAL:synthetic',
};
beforeEach(() => {
  jest.clearAllMocks();
  process.env.SUPPORT_BOARD_ORIGIN = origin;
  cache.config.api_enabled = true;
  cache.staffMembers.set('42', { telegram_id: '42', role: 'agent', name: 'A' } as any);
  (db.getTicketById as jest.Mock).mockResolvedValue(t);
});
afterEach(() => {
  if (env === undefined) delete process.env.SUPPORT_BOARD_ORIGIN;
  else process.env.SUPPORT_BOARD_ORIGIN = env;
  jest.useRealTimers();
  cache.staffMembers.clear();
});

it('refuses non-HTTPS and non-origin URLs, invalidates the previous link and never replays grants', () => {
  for (const url of ['http://a', 'https://user@a', 'https://a/b', 'invalid']) {
    process.env.SUPPORT_BOARD_ORIGIN = url;
    expect(boardLink('42')).toBeNull();
  }
  process.env.SUPPORT_BOARD_ORIGIN = origin;
  const old = boardLink('42')!.split('#')[1],
    current = boardLink('42')!.split('#')[1];
  expect(redeem(old)).toBeNull();
  const session = redeem(current)!;
  expect(redeem(current)).toBeNull();
  expect(principal(session)).toBe('42');
  principal(session, true);
  expect(principal(session)).toBeUndefined();
});
it('expires unused grants and browser sessions', () => {
  jest.useFakeTimers();
  const grant = boardLink('42')!.split('#')[1];
  jest.advanceTimersByTime(120001);
  expect(redeem(grant)).toBeNull();
  const session = redeem(boardLink('42')!.split('#')[1])!;
  jest.advanceTimersByTime(28800001);
  expect(principal(session)).toBeUndefined();
});
it('uses a same-origin session and enforces revocation on the next HTTP request', async () => {
  const server = require('express')();
  mountBoard(server);
  const listener = server.listen(0, '127.0.0.1');
  await new Promise((resolve) => listener.once('listening', resolve));
  try {
    const url = 'http://127.0.0.1:' + listener.address().port + '/board/action';
    const send = (b: any, cookie = '', site = origin) =>
      fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Support-Board': '1', Origin: site, Cookie: cookie },
        body: JSON.stringify(b),
      });
    const login = { op: 'login', grant: boardLink('42')!.split('#')[1] };
    expect((await send(login, '', 'https://elsewhere.test')).status).toBe(403);
    expect((await send({ op: 'list' })).status).toBe(401);
    const ok = await send(login);
    expect(ok.status).toBe(200);
    const cookie = ok.headers.get('set-cookie')!;
    for (const s of ['HttpOnly', 'Secure', 'SameSite=Strict', '__Host-support=']) expect(cookie).toContain(s);
    expect((await send(login)).status).toBe(401);
    cache.staffMembers.clear();
    expect((await send({ op: 'list' }, cookie.split(';')[0])).status).toBe(401);
  } finally {
    listener.closeAllConnections();
    await new Promise<void>((r) => listener.close(() => r()));
  }
});
it('binds mutations to the current session actor, ticket version and visibility', async () => {
  await expect(
    boardRequest('42', { op: 'create', actor: staffRef('43'), key: randomUUID(), text: 'test', mode: 'mine' }),
  ).rejects.toThrow();
  await expect(boardRequest('42', { op: 'take', actor: staffRef('42'), id: 7, version: 'stale' })).rejects.toThrow();
  await expect(quickWork('42', 'a', { mode: 'give', text: 'test', target: 'unknown' })).rejects.toThrow();
  await expect(quickWork('42', 'a', { mode: 'mine', text: 'test', clientId: 'unknown' })).rejects.toThrow();
  expect(db.createManualTicket).not.toHaveBeenCalled();
});
it('never closes without a persisted matching resolution', async () => {
  (db.saveClaimedResolution as jest.Mock).mockResolvedValue(null);
  await expect(finishWork('42', t, 'key', 'проверил', 0)).rejects.toThrow();
  expect(closeTicketLifecycle).not.toHaveBeenCalled();
});
it('preserves both lines and closes a manual request without client delivery', async () => {
  const text = 'Лира — пропала сеть\nЗаменил кабель';
  (db.createManualTicket as jest.Mock).mockResolvedValue({ ticket: t, created: true });
  (db.saveClaimedResolution as jest.Mock).mockResolvedValue({
    current_version: 1,
    versions: [
      { version: 1, author_id: '42', intent_token: 'key', cause: 'Не указана', actions: 'Заменил кабель', check: '' },
    ],
  });
  (closeTicketLifecycle as jest.Mock).mockResolvedValue({ outcome: 'closed' });
  await quickWork('42', 'key', { mode: 'done', text });
  expect(db.createManualTicket).toHaveBeenCalledWith(
    'key',
    expect.objectContaining({ description: text, initialOwner: '42' }),
  );
  expect(closeTicketLifecycle).toHaveBeenCalledWith(
    t,
    '42',
    '42',
    expect.objectContaining({ resolutionVersion: 1, notifyUser: false }),
  );
});
it('reports when an offer falls back to the queue', async () => {
  (db.getTicketById as jest.Mock).mockResolvedValue({ ...t, routing: { state: 'common' } });
  expect(await notifyOwner({ ...t, routing: { state: 'offered', offered_to: '43' } })).toContain('возвращена');
});
it('validates contact syntax and never fabricates a diagnostic cause', () => {
  expect(validContact('12', 'phone')).toBe(false);
  expect(validContact('+7 (900) 555-22-33', 'phone')).toBe(true);
  expect(validContact('x@@a.test', 'email')).toBe(false);
  expect(validContact('x@a.test', 'email')).toBe(true);
  expect(validContact('', 'phone')).toBe(true);
  expect(summary('Клиент — вопрос\nитог')).toMatchObject({ client: 'Клиент', problem: 'вопрос', actions: 'итог' });
  expect(() => new Function(boardScript)).not.toThrow();
});
