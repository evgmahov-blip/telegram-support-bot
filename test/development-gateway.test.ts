import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fetchDevelopment, readView } from '../src/development-gateway';

const req = {operation:'dialogs' as const, actor_id:'42',thread_id:'2',request_id:'cb-10'};
const envelope = {schema_version:1,project_id:'support-bot',actor_id:'42',thread_id:'2',view:{title:'Диалоги',body:'',actions:[]}};
test.each([{actor_id:'7'}, {project_id:'ainoc'}, {thread_id:'0'}, {schema_version:2},
  {view:{...envelope.view,actions:[{label:'X',kind:'url',token:'abc123456789'}]}},
  {view:{...envelope.view,actions:[{label:'X',kind:'action',token:'x:y'}]}}])('rejects invalid response or binding %j', patch => {
  expect(() => readView({...envelope,...patch},req)).toThrow('invalid_development_view');
});
test('only calls fixed HTTPS endpoint; authenticates privately and rejects oversized and failed responses', async () => {
  const directory = await mkdtemp(join(tmpdir(),'development-gateway-'));
  const file = join(directory,'credential'); await writeFile(file,'test-credential-only');
  const originalOrigin = process.env.SUPPORT_DEV_AOR_ORIGIN, originalPath = process.env.SUPPORT_DEV_AOR_TOKEN_FILE;
  const transport = jest.spyOn(globalThis,'fetch');
  try {
    process.env.SUPPORT_DEV_AOR_TOKEN_FILE = file;
    for (const origin of ['http://internal', 'https://internal/path', 'https://user@internal']) {
      process.env.SUPPORT_DEV_AOR_ORIGIN = origin;
      await expect(fetchDevelopment(req)).rejects.toThrow('development_unconfigured');
    }
    expect(transport).not.toHaveBeenCalled();
    process.env.SUPPORT_DEV_AOR_ORIGIN = 'https://internal';
    transport.mockResolvedValueOnce(new Response(JSON.stringify(envelope)));
    await expect(fetchDevelopment(req)).resolves.toEqual(envelope.view);
    const [url,opts] = transport.mock.calls[0]; expect(String(url)).toBe('https://internal/v1/support-development');
    expect(opts).toMatchObject({method:'POST',redirect:'error',headers:{authorization:'Bearer test-credential-only'}});
    expect(JSON.parse(String(opts!.body))).toEqual({...req,project_id:'support-bot',schema_version:1});
    transport.mockResolvedValueOnce(new Response('x'.repeat(32769)));
    await expect(fetchDevelopment(req)).rejects.toThrow('development_response_too_large');
    transport.mockResolvedValueOnce(new Response('private error', {status:403}));
    await expect(fetchDevelopment(req)).rejects.toThrow('development_http_403');
  } finally {
    transport.mockRestore(); await rm(directory,{recursive:true});
    if (originalOrigin === undefined) delete process.env.SUPPORT_DEV_AOR_ORIGIN; else process.env.SUPPORT_DEV_AOR_ORIGIN = originalOrigin;
    if (originalPath === undefined) delete process.env.SUPPORT_DEV_AOR_TOKEN_FILE; else process.env.SUPPORT_DEV_AOR_TOKEN_FILE = originalPath;
  }
});
