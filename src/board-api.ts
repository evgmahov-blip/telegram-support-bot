import { rateLimit } from 'express-rate-limit';
import cache from './cache';
import * as db from './db';
import * as team from './team';
import * as visibility from './ticket-visibility';
import { withStaffAccess } from './staff-access-gate';
import { staffDisplayName } from './staff-names';
import { memberTeams, serviceTeams } from './service-teams';
import { takeTicket, transferTicket } from './ticket-ownership';
import { transitionTicketStateFrom } from './ticket-state';
import { routingCommand, flushRoutingAudit } from './ticket-routing';
import { isManualTicket } from './manual-ticket-guard';
import { refreshStaffCard } from './ticket-ui';
import { clientChoices } from './ticket-client-binding';
import { WorkError, finishWork, notifyOwner, quickWork, requireWork } from './engineer-work';
import { boardOrigin, principal, redeem, staffRef } from './board-access';
import { boardPage, boardScript, boardStyle } from './board-view';

type Ticket = db.ISupportee;
const stamp = (t: Ticket) => ticketVersion(t);
export const ticketVersion = (t: Ticket) =>
  [+new Date(t.updated_at), t.routing?.version ?? '-', t.status, staffRef(t.assigned_to || '')].join('.');
const staff = () => [...cache.staffMembers.keys()].filter((id) => team.canPerformAction(id, 'take'));
function manages(actor: string, t: Ticket) {
  return t.status !== 'closed' && !!t.assigned_to && team.canManageTicket(actor, t.assigned_to, t.routing?.team_id);
}
export function colleagues(actor: string, t?: Ticket) {
  return staff()
    .filter(
      (id) => id !== (t?.assigned_to || actor) && (!t?.routing?.team_id || memberTeams(id).includes(t.routing.team_id)),
    )
    .map((id) => ({ ref: staffRef(id), name: staffDisplayName(id) }));
}
async function fresh(actor: string, t: Ticket) {
  const now = await visibility.freshTicket(t);
  return now && stamp(now) === stamp(t) && visibility.canViewTicket(actor, now);
}
const read = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const lanes = ['new', 'work', 'wait', 'done'];
const size = 40;

async function board(actor: string, page: number) {
  const scope = visibility.listScope(actor, false);
  const filters = [
    { status: 'open', assigned_to: null },
    { status: 'open', assigned_to: { $ne: null } },
    { status: 'waiting_user' },
    { status: 'closed' },
  ];
  const columns = await Promise.all(
    filters.map(async (filter, i) => {
      const match = db.staffTicketFilter(i === 3 ? 'closed' : 'active', actor, scope);
      const latest = (from: string, as: string): import('mongoose').PipelineStage.Lookup => ({
        $lookup: {
          from,
          as,
          localField: 'ticketId',
          foreignField: 'ticketId',
          pipeline: [{ $sort: { timestamp: -1, _id: -1 } }, { $limit: 1 }, { $project: { text: 1 } }],
        },
      });
      type Row = Ticket & {
        messages: { text: string }[];
        notes: { text: string }[];
        solution: { current_version: number }[];
      };
      const list = await db.Supportee.aggregate<Row>([
        { $match: { $and: [match, filter] } },
        { $sort: { updated_at: -1, ticketId: -1 } },
        { $skip: page * size },
        { $limit: size + 1 },
        latest(db.TicketMessage.collection.name, 'messages'),
        latest(db.InternalNote.collection.name, 'notes'),
        {
          $lookup: {
            from: db.TicketResolution.collection.name,
            as: 'solution',
            localField: 'ticketId',
            foreignField: 'ticketId',
            pipeline: [{ $project: { current_version: 1 } }],
          },
        },
      ]);
      const allowed = list.slice(0, size).filter((t) => visibility.canViewTicket(actor, t));
      const cards = allowed.map((t) => {
        const msg = t.messages[0],
          note = t.notes[0];
        const owner = t.assigned_to || t.routing?.offered_to;
        return {
          id: t.ticketId,
          version: stamp(t),
          base: t.solution[0]?.current_version ?? 0,
          lane: lanes[i],
          manual: isManualTicket(t),
          title: msg?.text?.slice(0, 320) || t.category || 'Обращение',
          client: t.external_client || t.declared_organization || t.name || '',
          note: note?.text.slice(0, 240),
          priority: t.priority,
          team: serviceTeams().find((s) => s.id === t.routing?.team_id)?.name,
          owner: owner ? staffDisplayName(owner) : '',
          ownerRef: owner ? staffRef(owner) : '',
          mine: owner === actor,
          offered: t.routing?.state === 'offered',
          manage: manages(actor, t),
          take:
            i !== 3 && !t.assigned_to && (!t.routing || t.routing.state === 'common' || t.routing.offered_to === actor),
        };
      });
      return { cards, more: list.length > size };
    }),
  );
  const cards = columns.flatMap((c) => c.cards);
  const latest = await db.Supportee.find({ ticketId: { $in: cards.map((c) => c.id) } })
    .select('ticketId updated_at status assigned_to common_visible routing')
    .lean<Ticket[]>();
  const visible = new Map(latest.filter((t) => visibility.canViewTicket(actor, t)).map((t) => [t.ticketId, stamp(t)]));
  return {
    actor: staffRef(actor),
    name: staffDisplayName(actor),
    people: colleagues(actor),
    tickets: cards.filter((c) => visible.get(c.id) === c.version),
    more: columns.some((c) => c.more),
  };
}

export async function boardRequest(actor: string, b: any) {
  requireWork(team.canPerformAction(actor, 'reply') && b && typeof b.op === 'string');
  const page = b.page ?? 0;
  requireWork(Number.isSafeInteger(page) && page >= 0 && page <= 10000);
  if (b.op === 'list') return board(actor, page);
  requireWork(b.actor === staffRef(actor), 'Пользователь изменился. Обновите страницу.');
  if (b.op === 'clients') {
    const list = await clientChoices(actor, page, read(b.query));
    return {
      clients: list
        .slice(0, 6)
        .map((p) => ({ id: String(p._id), name: (p.organization || 'Клиент') + ' · ' + p.messenger + ':' + p.userid })),
      more: list.length > 6,
    };
  }
  const target = () => staff().find((id) => staffRef(id) === b.target);
  const key = () => {
    requireWork(/^[\da-f-]{36}$/i.test(read(b.key)));
    return 'board:' + actor + ':' + read(b.key);
  };
  if (b.op === 'create') {
    requireWork(!b.clientId || /^[a-f\d]{24}$/i.test(read(b.clientId)));
    return quickWork(actor, key(), {
      mode: b.mode,
      text: read(b.text),
      contact: read(b.contact),
      target: b.mode === 'give' ? target() : undefined,
      clientId: read(b.clientId) || undefined,
    });
  }
  requireWork(Number.isSafeInteger(b.id) && b.id > 0);
  const t = await db.getTicketById(b.id, null);
  requireWork(t && visibility.canViewTicket(actor, t) && b.version === stamp(t));
  const id = t.ticketId;
  if (b.op === 'detail') {
    const [events, solution] = await Promise.all([
      db.getTicketTimelinePage(id, page, 31, true, 30),
      db.getTicketResolution(id),
    ]);
    requireWork(await fresh(actor, t));
    const last =
      t.status === 'closed' && t.closure_resolution_version
        ? solution?.versions.find((v) => v.version === t.closure_resolution_version)
        : solution?.versions.at(-1);
    return {
      contact: t.external_contact,
      people: manages(actor, t) ? colleagues(actor, t) : [],
      result: last ? { cause: last.cause, actions: last.actions, check: last.check } : null,
      history: events
        .slice(0, 30)
        .map((e) => ({
          at: e.at,
          kind: e.kind,
          text: e.text,
          by: e.kind === 'user' ? 'Клиент' : e.actor ? staffDisplayName(e.actor) : 'Система',
        })),
      more: events.length > 30,
    };
  }
  requireWork(t.status === 'open' || t.status === 'waiting_user');
  let message = '';
  if (b.op === 'take') {
    requireWork(!t.assigned_to && team.canPerformAction(actor, 'take'));
    const moved = t.routing ? await routingCommand(id, actor, t.routing.version, 'take') : await takeTicket(id, actor);
    requireWork(moved);
    db.recordAnalyticsEventBestEffort('ticket.taken', id, actor);
    message = 'В работе.';
    if (moved.routing)
      try {
        await flushRoutingAudit(moved);
      } catch {
        message += ' Аудит ожидает повтора.';
      }
  } else {
    requireWork(manages(actor, t));
    if (b.op === 'give') {
      const to = target();
      requireWork(to && to !== t.assigned_to && team.canPerformAction(actor, 'transfer'));
      const moved = t.routing
        ? await routingCommand(id, actor, t.routing.version, 'transfer', to)
        : await transferTicket(id, to, t.assigned_to!);
      requireWork(moved);
      if (!moved.routing || moved.routing.state === 'offered')
        db.recordAnalyticsEventBestEffort('ticket.transferred', id, actor, { owner: to });
      try {
        message = await notifyOwner(moved);
      } catch {
        message = 'Изменение сохранено. Проверьте доставку в Telegram.';
      }
    } else if (b.op === 'note') {
      const text = read(b.text);
      requireWork(text && text.length <= 2000 && (await fresh(actor, t)));
      const delivery = 'note:' + id + ':' + key();
      if (await db.addInternalNote(id, actor, text, delivery))
        db.recordAnalyticsEventBestEffort('ticket.note_added', id, actor);
      else requireWork(await db.InternalNote.exists({ ticketId: id, author_id: actor, delivery_key: delivery, text }));
      message = 'Заметка сохранена.';
    } else if (b.op === 'done') {
      requireWork(b.confirm === true && (isManualTicket(t) || b.notify === true));
      const base = b.base;
      requireWork(
        Number.isSafeInteger(base) && base >= 0 && ((await db.getTicketResolution(id))?.current_version ?? 0) === base,
      );
      message = await finishWork(actor, t, key(), read(b.text), base, read(b.cause), read(b.check));
    } else {
      const waiting = b.op === 'wait';
      requireWork(
        team.canPerformAction(actor, 'wait_user') &&
          (waiting ? t.status === 'open' : b.op === 'work' && t.status === 'waiting_user'),
      );
      requireWork(
        await transitionTicketStateFrom(
          id,
          t.status,
          waiting ? 'waiting_user' : 'open',
          t.assigned_to,
          undefined,
          t.routing?.version,
        ),
      );
      db.recordAnalyticsEventBestEffort(waiting ? 'ticket.waiting' : 'ticket.resumed', id, actor);
      message = waiting ? 'Ждём клиента.' : 'В работе.';
    }
  }
  await refreshStaffCard(id);
  return { id, message };
}

export function mountBoard(app: any) {
  const origin = boardOrigin();
  if (!origin) return;
  const express = require('express');
  const api = express.Router();
  app.use('/board', api);
  api.use((_req: any, res: any, next: any) => {
    res.set({
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy':
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    });
    next();
  });
  api.get('/', (_: any, res: any) => res.type('html').send(boardPage));
  api.get('/ui.js', (_: any, res: any) => res.type('js').send(boardScript));
  api.get('/ui.css', (_: any, res: any) => res.type('css').send(boardStyle));
  api.post(
    '/action',
    rateLimit({ windowMs: 60000, limit: 600 }),
    express.json({ limit: '20kb' }),
    async (req: any, res: any) => {
      if (req.headers.origin !== origin || !req.is('application/json') || req.headers['x-support-board'] !== '1')
        return res.status(403).end();
      const b = req.body;
      const session =
        b?.op === 'login'
          ? redeem(read(b.grant))
          : /(?:^|;\s*)__Host-support=([a-zA-Z0-9_-]{43})(?:;|$)/.exec(req.headers.cookie || '')?.[1];
      const actor = session && principal(session, b?.op === 'logout');
      if (!actor) return res.status(401).end();
      try {
        const mutating = ['create', 'take', 'give', 'note', 'done', 'wait', 'work'].includes(b?.op);
        return await withStaffAccess(mutating ? 'write' : 'read', async () => {
          if (principal(session) !== actor && b.op !== 'logout') return res.status(401).end();
          const identity = { userid: actor, messenger: 'telegram' };
          if (
            !team.canPerformAction(actor, 'reply') ||
            (await db.UserBan.exists(identity)) ||
            (await db.Supportee.exists({ ...identity, status: 'banned' }))
          ) {
            principal(session, true);
            return res.status(401).end();
          }
          if (b.op === 'login' || b.op === 'logout') {
            res.cookie('__Host-support', b.op === 'login' ? session : '', {
              httpOnly: true,
              secure: true,
              sameSite: 'strict',
              path: '/',
              maxAge: b.op === 'login' ? 28800000 : 0,
            });
            return res.json({ ok: true });
          }
          return res.json(await boardRequest(actor, b));
        });
      } catch (e) {
        if (e instanceof WorkError) return res.status(409).json({ error: e.message });
        return res.status(503).json({ error: 'Результат не подтверждён. Обновите доску перед повтором.' });
      }
    },
  );
  api.use((_err: unknown, _req: any, res: any, _next: any) => res.status(400).end());
}
