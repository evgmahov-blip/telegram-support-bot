/**
 * «Подключить кабинет АИНОК2» (src/workspace-onboarding.ts) against a scripted private binding client.
 * No database, network or Telegram: the Surface is a recorder; eligibility is toggled per test.
 */
import * as ob from '../src/workspace-onboarding';

const ORG = '3f0e7c9a-1b2c-4d3e-8f4a-5b6c7d8e9f01';
const URL = 'https://ainok.ru/workspace/';
const ORG_REF = { authority: 'support-bot', instance: 'support-1', id: ORG };
const ok = (body: Record<string, unknown>) => ({ status: 200, schema_version: 1, org_ref: ORG_REF, ...body });

type Call = [string, ...unknown[]];
function fakeClient(script: Record<string, (args: unknown[]) => unknown>) {
  const calls: Call[] = [];
  const op = (name: string) => async (...args: unknown[]) => {
    calls.push([name, ...args]);
    const r = script[name]?.(args);
    if (r instanceof Error) throw r;
    return r as any;
  };
  const client = { interface_version: ob.ONBOARDING_INTERFACE, org_id: ORG, workspace_url: URL,
    status: op('status'), request: op('request'), verify: op('verify'), revoke: op('revoke') };
  return { client, calls };
}

function fakeSurface(actor = '7001') {
  const shown: { text: string; rows: ob.Button[][] }[] = [];
  const acks: (string | undefined)[] = [];
  let forgotten = 0;
  const s = {
    actor, ok: true,
    eligible() { return s.ok; },
    async show(text: string, rows: ob.Button[][]) { shown.push({ text, rows }); },
    async ack(text?: string) { acks.push(text); },
    async forgetInput() { forgotten++; },
    home: { text: 'home', callback_data: 'tm:home:0' },
  };
  return { s, shown, acks, forgotten: () => forgotten, last: () => shown[shown.length - 1] };
}
const buttons = (rows: ob.Button[][]) => rows.flat();
const tokenOf = (rows: ob.Button[][], prefix: string) =>
  buttons(rows).find((b) => b.callback_data?.startsWith(prefix))!.callback_data!.split(':');

describe('workspace onboarding', () => {
  afterEach(() => ob.setOnboardingClient(null));

  test('binding shape is exact and frozen; absent means off', () => {
    expect(ob.parseOnboardingClient(undefined)).toBeNull();
    const { client } = fakeClient({});
    const parsed = ob.parseOnboardingClient(client)!;
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(parsed.workspace_url).toBe(URL);
    for (const bad of [{ ...client, extra: 1 }, { ...client, interface_version: 'x' }, { ...client, org_id: 'x' },
      { ...client, workspace_url: 'http://ainok.ru/workspace/' }, { ...client, workspace_url: URL + '?a=1' },
      { ...client, verify: 'x' }]) {
      expect(() => ob.parseOnboardingClient(bad)).toThrow('invalid staff onboarding binding');
    }
  });

  test('button is offered only with a binding', () => {
    expect(ob.onboardingOffered()).toBe(false);
    ob.setOnboardingClient(ob.parseOnboardingClient(fakeClient({}).client));
    expect(ob.onboardingOffered()).toBe(true);
  });

  test('full flow: email, code, link to the cabinet', async () => {
    const { client, calls } = fakeClient({
      status: () => ok({ state: 'none' }),
      request: () => ok({ state: 'code_sent', challenge: '11111111-1111-4111-8111-111111111111', email_hint: 'i***@corp.example' }),
      verify: () => ok({ state: 'connected', email_hint: 'i***@corp.example', workspace_url: URL }),
    });
    ob.setOnboardingClient(ob.parseOnboardingClient(client));
    const f = fakeSurface();
    expect(await ob.handleCallback(f.s, ['wo', 'home'])).toBe(true);
    expect(f.last().text).toContain('Отправьте рабочую почту');
    expect(ob.awaitingInput('7001')).toBe(true);
    expect(ob.awaitingInput('7002')).toBe(false);
    expect(await ob.handleText(f.s, '  Ivan@Corp.Example ')).toBe(true);
    expect(f.forgotten()).toBe(1);
    const req = calls.find((c) => c[0] === 'request')!;
    expect(req[1]).toBe('7001');
    expect(req[2]).toBe('ivan@corp.example');
    expect(String(req[3])).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(f.last().text).toContain('i***@corp.example');
    expect(await ob.handleText(f.s, '12 34 56')).toBe(true);
    const ver = calls.find((c) => c[0] === 'verify')!;
    expect(ver.slice(1)).toEqual(['7001', '11111111-1111-4111-8111-111111111111', req[3], '123456']);
    expect(f.last().text).toContain('Кабинет АИНОК2 подключён');
    expect(buttons(f.last().rows)).toContainEqual({ text: 'Открыть кабинет АИНОК2', url: URL });
    // The intent is closed: later text is no longer consumed.
    expect(ob.awaitingInput('7001')).toBe(false);
    expect(await ob.handleText(f.s, '654321')).toBe(false);
    expect(JSON.stringify(f.shown)).not.toContain('123456');
  });

  test('every step re-checks staff eligibility', async () => {
    const { client, calls } = fakeClient({ status: () => ok({ state: 'none' }) });
    ob.setOnboardingClient(ob.parseOnboardingClient(client));
    const f = fakeSurface();
    await ob.handleCallback(f.s, ['wo', 'home']);
    f.s.ok = false;   // disabled in the bot between steps
    expect(await ob.handleText(f.s, 'ivan@corp.example')).toBe(false);
    expect(calls.map((c) => c[0])).toEqual(['status']);
    f.s.ok = true;
    expect(await ob.handleText(f.s, 'ivan@corp.example')).toBe(false); // intent was dropped
    f.s.ok = false;
    await ob.handleCallback(f.s, ['wo', 'home']);
    expect(f.acks[f.acks.length - 1]).toContain('действующему сотруднику');
  });

  test('foreign organization in an answer stops the flow', async () => {
    const { client } = fakeClient({ status: () => ({ ...ok({ state: 'none' }), org_ref: { ...ORG_REF, id: '8a1d2e3f-4b5c-4d6e-9f70-8192a3b4c5d6' } }) });
    ob.setOnboardingClient(ob.parseOnboardingClient(client));
    const f = fakeSurface();
    await ob.handleCallback(f.s, ['wo', 'home']);
    expect(f.last().text).toContain('недоступен');
    expect(await ob.handleText(f.s, 'ivan@corp.example')).toBe(false);
  });

  test('conflict and operator-only accounts change nothing', async () => {
    for (const [state, text] of [['conflict', 'другая привязка'], ['operator_required', 'администратор Workspace']]) {
      const { client, calls } = fakeClient({ status: () => ok({ state: 'none' }), request: () => ok({ state, email_hint: 'o***@corp.example' }) });
      ob.setOnboardingClient(ob.parseOnboardingClient(client));
      const f = fakeSurface();
      await ob.handleCallback(f.s, ['wo', 'home']);
      await ob.handleText(f.s, 'ivan@corp.example');
      expect(f.last().text).toContain(text);
      expect(await ob.handleText(f.s, '123456')).toBe(false);
      expect(calls.some((c) => c[0] === 'verify')).toBe(false);
    }
  });

  test('wrong code shows attempts; expired offers a new code; resend replaces the flow', async () => {
    let n = 0;
    const { client, calls } = fakeClient({
      status: () => ok({ state: 'none' }),
      request: () => ok({ state: 'code_sent', challenge: `11111111-1111-4111-8111-11111111111${++n}`, email_hint: 'i***@corp.example' }),
      verify: (a) => a[3] === '000000' ? ok({ state: 'invalid_code', attempts_left: 4 }) : ok({ state: 'expired' }),
    });
    ob.setOnboardingClient(ob.parseOnboardingClient(client));
    const f = fakeSurface();
    await ob.handleCallback(f.s, ['wo', 'home']);
    await ob.handleText(f.s, 'ivan@corp.example');
    await ob.handleText(f.s, '000000');
    expect(f.last().text).toContain('Осталось попыток: 4');
    await ob.handleText(f.s, '111111');
    expect(f.last().text).toContain('больше не действует');
    const resend = tokenOf(f.last().rows, 'wo:resend:');
    await ob.handleCallback(f.s, resend);
    const requests = calls.filter((c) => c[0] === 'request');
    expect(requests.length).toBe(2);
    expect(requests[0][2]).toBe(requests[1][2]);
    expect(requests[0][3]).not.toBe(requests[1][3]);  // new bot-side flow secret
    expect(f.last().text).toContain('Предыдущий код больше не действует');
    await ob.handleCallback(f.s, resend);              // old token: stale
    expect(f.acks[f.acks.length - 1]).toContain('устарела');
  });

  test('rate limit and delivery failure are reported without a code step', async () => {
    const { client } = fakeClient({ status: () => ok({ state: 'none' }), request: () => ok({ state: 'rate_limited', retry_after: 42 }) });
    ob.setOnboardingClient(ob.parseOnboardingClient(client));
    const f = fakeSurface();
    await ob.handleCallback(f.s, ['wo', 'home']);
    await ob.handleText(f.s, 'ivan@corp.example');
    expect(f.last().text).toContain('42 с');
    const { client: c2 } = fakeClient({ status: () => ok({ state: 'none' }), request: () => ok({ state: 'delivery_failed' }) });
    ob.setOnboardingClient(ob.parseOnboardingClient(c2));
    await ob.handleCallback(f.s, ['wo', 'home']);
    await ob.handleText(f.s, 'ivan@corp.example');
    expect(f.last().text).toContain('Письмо не отправлено');
  });

  test('invalid email is not sent; transport failure is a fixed message', async () => {
    const { client, calls } = fakeClient({ status: () => ok({ state: 'none' }), request: () => new Error('ivan@corp.example 535 secret') });
    ob.setOnboardingClient(ob.parseOnboardingClient(client));
    const f = fakeSurface();
    await ob.handleCallback(f.s, ['wo', 'home']);
    await ob.handleText(f.s, 'not an email');
    expect(calls.filter((c) => c[0] === 'request').length).toBe(0);
    await ob.handleText(f.s, 'ivan@corp.example');
    expect(f.last().text).toContain('недоступен');
    expect(JSON.stringify(f.shown)).not.toContain('535');
  });

  test('already connected shows the cabinet and self-revocation', async () => {
    const { client, calls } = fakeClient({
      status: () => ok({ state: 'connected', email_hint: 'i***@corp.example', workspace_url: URL }),
      revoke: () => ok({ state: 'revoked' }),
    });
    ob.setOnboardingClient(ob.parseOnboardingClient(client));
    const f = fakeSurface();
    await ob.handleCallback(f.s, ['wo', 'home']);
    expect(buttons(f.last().rows)).toContainEqual({ text: 'Открыть кабинет АИНОК2', url: URL });
    await ob.handleCallback(f.s, ['wo', 'off']);
    expect(await ob.handleText(f.s, 'ivan@corp.example')).toBe(false); // confirmation does not consume text
    await ob.handleCallback(f.s, tokenOf(f.last().rows, 'wo:offgo:'));
    expect(calls[calls.length - 1]).toEqual(['revoke', '7001', 'self']);
    expect(f.last().text).toContain('Кабинет отключён');
  });

  test('a mismatched cabinet URL is never shown as a link', async () => {
    const { client } = fakeClient({ status: () => ok({ state: 'connected', workspace_url: 'https://evil.example/' }) });
    ob.setOnboardingClient(ob.parseOnboardingClient(client));
    const f = fakeSurface();
    await ob.handleCallback(f.s, ['wo', 'home']);
    expect(buttons(f.last().rows).some((b) => b.url)).toBe(false);
  });

  test('staff disabled in the bot: revoke outcome is reported, never assumed', async () => {
    expect(await ob.revokeForStaff('7001')).toBe('off');
    const { client } = fakeClient({ revoke: () => ok({ state: 'revoked' }) });
    ob.setOnboardingClient(ob.parseOnboardingClient(client));
    expect(await ob.revokeForStaff('7001')).toBe('revoked');
    const { client: down } = fakeClient({ revoke: () => new Error('timeout') });
    ob.setOnboardingClient(ob.parseOnboardingClient(down));
    expect(await ob.revokeForStaff('7001')).toBe('unknown');
    const { client: denied } = fakeClient({ revoke: () => ({ status: 403, error: 'forbidden' }) });
    ob.setOnboardingClient(ob.parseOnboardingClient(denied));
    expect(await ob.revokeForStaff('7001')).toBe('unknown');
  });

  test('intents are per actor', async () => {
    const { client, calls } = fakeClient({ status: () => ok({ state: 'none' }), request: () => ok({ state: 'code_sent', challenge: '11111111-1111-4111-8111-111111111111' }) });
    ob.setOnboardingClient(ob.parseOnboardingClient(client));
    const a = fakeSurface('7001'), b = fakeSurface('7002');
    await ob.handleCallback(a.s, ['wo', 'home']);
    expect(await ob.handleText(b.s, 'ivan@corp.example')).toBe(false);
    expect(calls.filter((c) => c[0] === 'request').length).toBe(0);
  });
});
