import * as fs from 'fs';
import * as path from 'path';
import * as YAML from 'yaml';
const rollout = require('../deploy/vm3902/app-rollout.cjs');
const {validateManifest, effectiveMounts, verifyModels, verifyImages, verifyContainer, verifyUnit, verifyEnvironment,
  renderDropIn, liveCommand, composeConfigArgs, LAYER, IMAGE_ENV, DROPIN} = rollout;

const root = path.resolve(__dirname, '..');
const read = (relative: string): string => fs.readFileSync(path.join(root, relative), 'utf8');
const example = (): any => JSON.parse(read('deploy/vm3902/app-rollout.manifest.example.json'));

/**
 * Synthetic stand-in for the live effective chain (base + runtime + development + gateway + board + workspace),
 * rendered as `docker compose config --format json` would. Built from the real repository overlays where they exist.
 */
function liveModel(m: any): any {
  const base = YAML.parse(read('deploy/vm3902/compose.yaml'));
  const dev = YAML.parse(read('deploy/vm3902/compose.development.yaml'));
  const board = YAML.parse(read('deploy/vm3902/compose.board.yaml'));
  const bot = base.services.supportbot;
  const [config, orgModule, workspace, nonce, , cert] = m.mounts;
  bot.image = m.current_image.ref;
  bot.volumes = [config, orgModule, workspace, nonce, cert].map((x: any) => ({
    type: 'bind', source: x.source, target: x.target, ...(x.read_only ? {read_only: true} : {}), bind: {create_host_path: false}}));
  bot.environment = {...bot.environment, MONGO_URI: 'mongodb://synthetic:never-printed@mongodb:27017/support',
    ...dev.services.supportbot.environment, ...board.services.supportbot.environment,
    SUPPORT_DEV_AOR_ORIGIN: m.environment.SUPPORT_DEV_AOR_ORIGIN, SUPPORT_BOARD_ORIGIN: m.environment.SUPPORT_BOARD_ORIGIN};
  bot.secrets = [{source: 'support_development'}];
  bot.ports = [{mode: 'ingress', host_ip: '127.0.0.1', target: 8080, published: '8080', protocol: 'tcp'},
    {mode: 'ingress', host_ip: '127.0.0.1', target: 8081, published: '8081', protocol: 'tcp'}];
  return {name: m.project, services: base.services, networks: base.networks, volumes: base.volumes,
    secrets: {support_development: {name: 'most-support-bot_support_development', file: m.mounts[4].source}}};
}

/** Fake docker: applies the REAL compose.app-image.yaml (with :? interpolation) when it is in the --file chain. */
function fakeDocker(m: any, opts: {mutate?: (model: any) => void; ids?: Record<string, string>; container?: any; ps?: string} = {}) {
  const calls: string[][] = [];
  const docker = (args: string[], env: Record<string, string>) => {
    calls.push(args);
    // Strict like the real Docker CLI: global Compose flags without the `compose` subcommand are an error
    // (the CI failure of 9cfc1904: `docker --project-name ... config`). Only these top-level commands are used.
    if (!['compose', 'image', 'ps', 'inspect'].includes(args[0])) throw new Error(`unknown docker command: ${args[0]}`);
    if (args[0] === 'image') return (opts.ids ?? {[m.current_image.ref]: m.current_image.id, [m.candidate_image.ref]: m.candidate_image.id})[args[args.length - 1]] ?? '';
    if (args[0] === 'ps') return opts.ps ?? 'abc123\n';
    if (args[0] === 'inspect') return JSON.stringify([opts.container]);
    expect(args[0]).toBe('compose');
    expect(args.slice(-3)).toEqual(['config', '--format', 'json']);
    const model = liveModel(m);
    const files = args.filter((_a, i) => args[i - 1] === '--file');
    if (files.includes(LAYER)) {
      const layer = YAML.parse(read(LAYER));
      for (const [name, svc] of Object.entries<any>(layer.services)) {
        const image = String(svc.image).replace(/\$\{(\w+):\?[^}]*\}/, (_x, k) => {
          if (!env[k]) throw new Error('required variable missing');
          return env[k];
        });
        model.services[name] = {...model.services[name], image};
      }
      opts.mutate?.(model);
    }
    return JSON.stringify(model);
  };
  return {docker, calls};
}

describe('VM3902 app-only rollout layer', () => {
  test('the layer changes only the supportbot image and fails closed without the drop-in variable', () => {
    const layer = YAML.parse(read(LAYER));
    expect(layer).toEqual({services: {supportbot: {image: expect.stringMatching(/^\$\{SUPPORTBOT_APP_IMAGE:\?/)}}});
    const m = validateManifest(example());
    expect(() => fakeDocker(m).docker(composeConfigArgs(m, true), {})).toThrow('required variable');
  });

  test('default mode is untouched: base unit and checker keep the one-mount contract', () => {
    const unit = read('deploy/vm3902/most-support-bot.service');
    expect(unit).toContain('--file deploy/vm3902/compose.yaml up --abort-on-container-failure');
    expect(unit).not.toContain('app-image');
    const {validate} = require('../deploy/vm3902/check-runtime.cjs');
    expect(validate.length).toBe(2);
  });

  test('proves that the full live chain differs only in the image; all six mounts preserved', () => {
    const m = validateManifest(example());
    const {docker, calls} = fakeDocker(m);
    expect(verifyModels(m, docker)).toEqual({diff: ['services.supportbot.image']});
    // Exactly the live chain, then the same chain plus one --file layer. No other argument changes.
    expect(calls[0]).toEqual(['compose', ...m.compose_global_args, 'config', '--format', 'json']);
    expect(calls[1]).toEqual(['compose', ...m.compose_global_args, '--file', LAYER, 'config', '--format', 'json']);
    expect(effectiveMounts(liveModel(m), 'supportbot')).toHaveLength(6);
  });

  test('regression 9cfc1904: every Compose call is `docker compose ...`; plain Docker calls stay plain', () => {
    const m = validateManifest(example());
    const container = {Image: m.current_image.id,
      Mounts: m.mounts.map((x: any) => ({Type: x.type, Source: x.source, Destination: x.target, RW: !x.read_only}))};
    const {docker, calls} = fakeDocker(m, {container});
    verifyModels(m, docker); verifyImages(m, docker); verifyContainer(m, docker, 'current');
    expect(calls.map(c => c[0])).toEqual(['compose', 'compose', 'image', 'image', 'ps', 'inspect']);
    expect(calls[2].slice(0, 2)).toEqual(['image', 'inspect']);
    // Old argv shape is refused by the strict fake, as by the real CLI.
    expect(() => docker([...m.compose_global_args, 'config', '--format', 'json'], {})).toThrow('unknown docker command: --project-name');
    // The render prefix is exactly the systemd ExecStart prefix (live and candidate); only the subcommand tail differs.
    for (const withLayer of [false, true]) {
      const start = liveCommand(m, withLayer).start;
      const render = composeConfigArgs(m, withLayer);
      expect(render.slice(0, -3)).toEqual(start.slice(0, -m.up_args.length));
      expect(render[0]).toBe('compose');
    }
  });

  test('systemd argv: live is `docker compose <chain> up ...`; candidate adds only `--file <layer>` before `up`', () => {
    const m = validateManifest(example());
    const live = ['/usr/bin/docker', ...liveCommand(m, false).start];
    const cand = ['/usr/bin/docker', ...liveCommand(m, true).start];
    expect(live).toEqual(['/usr/bin/docker', 'compose', ...m.compose_global_args, 'up', '--no-build', '--no-deps', '--abort-on-container-failure']);
    const at = live.indexOf('up');
    expect(cand).toEqual([...live.slice(0, at), '--file', LAYER, ...live.slice(at)]);
    const dropIn = renderDropIn(m, '/srv/example/app-rollout.json');
    expect(dropIn).toContain(`ExecStart=${cand.join(' ')}\n`);
    expect(dropIn).toContain(`ExecStop=${['/usr/bin/docker', 'compose', ...m.compose_global_args, '--file', LAYER, 'stop'].join(' ')}\n`);
  });

  test.each([
    ['new published port', (x: any) => x.services.supportbot.ports.push({host_ip: '0.0.0.0', target: 18444, published: '18444'})],
    ['new mount', (x: any) => x.services.supportbot.volumes.push({type: 'bind', source: '/srv/x', target: '/srv/x'})],
    ['dropped overlay mount', (x: any) => x.services.supportbot.volumes.splice(1, 1)],
    ['RO mount turned RW', (x: any) => { delete x.services.supportbot.volumes[1].read_only; }],
    ['changed environment', (x: any) => { x.services.supportbot.environment.SUPPORT_BOARD_ORIGIN = 'https://x.invalid'; }],
    ['new password-like env', (x: any) => { x.services.supportbot.environment.EXTRA_PASSWORD = 'p'; }],
    ['changed Mongo service', (x: any) => { x.services.mongodb.image = 'mongo:9'; }],
    ['new network', (x: any) => { x.services.supportbot.networks.public = {}; }],
    ['changed secret source', (x: any) => { x.secrets.support_development.file = '/srv/other'; }],
    ['changed command', (x: any) => { x.services.supportbot.command = ['node', 'other.js']; }],
    ['dropped dev secret', (x: any) => { delete x.services.supportbot.secrets; }],
  ])('rejects any difference besides the image: %s', (_name, mutate) => {
    const m = validateManifest(example());
    expect(() => verifyModels(m, fakeDocker(m, {mutate}).docker)).toThrow(/unexpected rendered differences/);
  });

  test('error text names key paths only, never rendered values', () => {
    const m = validateManifest(example());
    try {
      verifyModels(m, fakeDocker(m, {mutate: x => { x.services.supportbot.environment.MONGO_URI = 'mongodb://u:leak@h/db'; }}).docker);
      throw new Error('not reached');
    } catch (e: any) {
      expect(e.message).toBe('unexpected rendered differences: services.supportbot.image, services.supportbot.environment.MONGO_URI');
      expect(e.message).not.toContain('leak');
    }
  });

  test('rejects a manifest whose mounts or original image do not match the live chain', () => {
    const m = example();
    m.mounts[3].read_only = true;
    expect(() => verifyModels(validateManifest(m), fakeDocker(example()).docker)).toThrow('mounts differ');
    const n = validateManifest(example());
    const {docker} = fakeDocker({...n, current_image: {...n.current_image, ref: 'most-support-bot:other'}});
    expect(() => verifyModels(n, docker)).toThrow('original image');
  });

  test('pins both the candidate and the rollback image by id', () => {
    const m = validateManifest(example());
    expect(() => verifyImages(m, fakeDocker(m).docker)).not.toThrow();
    for (const ids of [
      {[m.current_image.ref]: m.current_image.id},                                          // rollback image present, candidate missing
      {[m.candidate_image.ref]: m.candidate_image.id},                                      // rollback image gone
      {[m.current_image.ref]: m.current_image.id, [m.candidate_image.ref]: 'sha256:' + '3'.repeat(64)}, // retagged
    ]) expect(() => verifyImages(m, fakeDocker(m, {ids}).docker)).toThrow('pinned image id');
  });

  test('manifest validation refuses unsafe or ambiguous input', () => {
    const cases: Array<(m: any) => void> = [
      m => { m.schema = 'v0'; },
      m => { m.compose_global_args.push('--file', LAYER); },
      m => { m.compose_global_args.push('-f', 'x.yaml'); },
      m => { m.compose_global_args.push('--file'); },
      m => { m.compose_global_args[1] = 'other'; },
      m => { m.compose_global_args.push('--file', 'a b.yaml'); },
      m => { m.compose_global_args.push('--file', '$HOME/x.yaml'); },
      m => { m.compose_global_args.push('--file', '%h/x.yaml'); },
      m => { m.compose_global_args.unshift('compose'); },
      m => { m.compose_global_args.unshift('/usr/bin/docker', 'compose'); },
      m => { m.up_args = ['up', '--abort-on-container-failure']; },
      m => { m.up_args = ['up', '--no-build', '--abort-on-container-failure']; },
      m => { m.stop_args = ['down']; },
      m => { m.candidate_image = {...m.current_image}; },
      m => { m.candidate_image.id = 'sha256:short'; },
      m => { m.candidate_image.ref = 'Bad Ref'; },
      m => { m.candidate_image.source_revision = 'abc'; },
      m => { m.mounts.push({...m.mounts[0]}); },
      m => { m.mounts[0].source = 'relative'; },
      m => { m.mounts[0].read_only = 'no'; },
      m => { m.environment.MONGO_URI = 'x'; },
      m => { m.environment.MONGO_ROOT_PASSWORD = 'x'; },
      m => { m.environment[IMAGE_ENV] = 'x'; },
      m => { m.environment.X = 'has space'; },
      m => { m.working_directory = 'relative'; },
      m => { m.docker_bin = 'docker'; },
    ];
    expect(() => validateManifest(example())).not.toThrow();
    for (const mutate of cases) {
      const m = example();
      mutate(m);
      expect(() => validateManifest(m)).toThrow('manifest:');
    }
  });

  test('renders an additive drop-in: live ExecStart plus exactly one --file layer; ExecStartPre only appended', () => {
    const m = validateManifest(example());
    const text = renderDropIn(m, '/srv/example/app-rollout.json');
    const exec = text.split('\n').filter((l: string) => /^(Exec|Environment)/.test(l));
    const chain = m.compose_global_args.join(' ');
    expect(exec).toEqual([
      `Environment=SUPPORTBOT_APP_IMAGE=${m.candidate_image.ref}`,
      'ExecStartPre=/usr/bin/node deploy/vm3902/app-rollout.cjs verify /srv/example/app-rollout.json',
      'ExecStart=',
      `ExecStart=/usr/bin/docker compose ${chain} --file ${LAYER} up --no-build --no-deps --abort-on-container-failure`,
      'ExecStop=',
      `ExecStop=/usr/bin/docker compose ${chain} --file ${LAYER} stop`,
    ]);
    expect(text).not.toMatch(/^ExecStartPre=$/m); // existing pre-start checks are never reset
    expect(() => renderDropIn(m, 'relative.json')).toThrow('absolute');
  });

  test('check-unit: exact current/candidate unit after daemon-reload; rollback leaves no candidate-only ExecStartPre', () => {
    const m = validateManifest(example());
    const exec = (argv: string) => `{ path=${argv.split(' ')[0]} ; argv[]=${argv} ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }`;
    const live = `/usr/bin/docker compose ${m.compose_global_args.join(' ')} ${m.up_args.join(' ')}`;
    const cand = `/usr/bin/docker compose ${m.compose_global_args.join(' ')} --file ${LAYER} ${m.up_args.join(' ')}`;
    const existingPre = ['/usr/bin/docker network inspect tg_support_bot_internal', '/usr/bin/node /opt/x/check-workspace.cjs'];
    const verifyPre = '/usr/bin/node deploy/vm3902/app-rollout.cjs verify /root/rollout/manifest.json';
    const liveEnv = Object.entries(m.environment).map(([k, v]) => `${k}=${v}`).join(' ');
    const dropIns = '/etc/systemd/system/most-support-bot.service.d/65-org.conf /etc/systemd/system/most-support-bot.service.d/66-tickets.conf /etc/systemd/system/most-support-bot.service.d/67-workspace.conf';
    const show = (o: {pre?: string[]; start?: string; env?: string; dropIns?: string} = {}) => [
      ...(o.pre ?? existingPre).map(p => `ExecStartPre=${exec(p)}`),
      `ExecStart=${exec(o.start ?? live)}`, `Environment=${o.env ?? liveEnv}`, `DropInPaths=${o.dropIns ?? dropIns}`, ''].join('\n');
    const candidate = {pre: [...existingPre, verifyPre], start: cand, env: `${liveEnv} ${IMAGE_ENV}=${m.candidate_image.ref}`,
      dropIns: `${dropIns} /etc/systemd/system/most-support-bot.service.d/${DROPIN}`};

    expect(() => verifyUnit(m, show(), 'current')).not.toThrow();
    expect(() => verifyUnit(m, show(candidate), 'candidate')).not.toThrow();
    // Rollback after daemon-reload: any remnant of the candidate drop-in fails `check-unit current`.
    for (const remnant of [{pre: candidate.pre}, {env: candidate.env}, {dropIns: candidate.dropIns}, {start: cand}]) {
      expect(() => verifyUnit(m, show(remnant), 'current')).toThrow(/candidate-only|ExecStart differs/);
    }
    // Candidate must be loaded exactly as rendered.
    for (const broken of [{...candidate, pre: existingPre}, {...candidate, pre: [verifyPre, ...existingPre]},
      {...candidate, pre: [...existingPre, verifyPre, verifyPre]}, {...candidate, env: liveEnv},
      {...candidate, env: `${liveEnv} ${IMAGE_ENV}=${m.current_image.ref}`}, {...candidate, dropIns}]) {
      expect(() => verifyUnit(m, show(broken), 'candidate')).toThrow('candidate drop-in');
    }
    expect(() => verifyUnit(m, show({start: live.replace(' --no-deps', '')}), 'current')).toThrow('ExecStart differs');
    expect(() => verifyUnit(m, show() + `ExecStart=${exec(live)}\n`, 'current')).toThrow('ExecStart differs');
    // A bare `--value` capture or a missing property cannot pass.
    expect(() => verifyUnit(m, exec(live), 'current')).toThrow('unit capture');
    expect(() => verifyUnit(m, show().replace(/^DropInPaths=.*$/m, ''), 'current')).toThrow('unit capture');
  });

  test('ExecStartPre verify requires the unit environment to equal the manifest', () => {
    const m = validateManifest(example());
    const env = {...m.environment, [IMAGE_ENV]: m.candidate_image.ref};
    expect(() => verifyEnvironment(m, env)).not.toThrow();
    expect(() => verifyEnvironment(m, {...env, [IMAGE_ENV]: m.current_image.ref})).toThrow('drop-in image');
    expect(() => verifyEnvironment(m, {...env, SUPPORT_BOARD_ORIGIN: 'https://other.invalid'})).toThrow('unit environment');
  });

  test('postcheck inspects one running container for image id and exact mounts (read-only)', () => {
    const m = validateManifest(example());
    const container = (image: string, mounts = m.mounts) => ({Image: image,
      Mounts: mounts.map((x: any) => ({Type: x.type, Source: x.source, Destination: x.target, RW: !x.read_only}))});
    expect(() => verifyContainer(m, fakeDocker(m, {container: container(m.candidate_image.id)}).docker, 'candidate')).not.toThrow();
    expect(() => verifyContainer(m, fakeDocker(m, {container: container(m.current_image.id)}).docker, 'current')).not.toThrow();
    expect(() => verifyContainer(m, fakeDocker(m, {container: container(m.current_image.id)}).docker, 'candidate')).toThrow('image id');
    expect(() => verifyContainer(m, fakeDocker(m, {container: container(m.candidate_image.id, m.mounts.slice(1))}).docker, 'candidate')).toThrow('mounts');
    expect(() => verifyContainer(m, fakeDocker(m, {ps: 'a\nb\n', container: container(m.candidate_image.id)}).docker, 'candidate')).toThrow('exactly one');
    const {calls, docker} = fakeDocker(m, {container: container(m.candidate_image.id)});
    rollout.postcheck(m, docker, 'candidate');
    expect(calls.map(c => c[0])).toEqual(['ps', 'inspect', 'image', 'image']); // read-only: no start/stop/up/rm/tag/pull
    // A tag moved during the window fails the postcheck even when the running container is right.
    const moved = {[m.current_image.ref]: 'sha256:' + '3'.repeat(64), [m.candidate_image.ref]: m.candidate_image.id};
    expect(() => rollout.postcheck(m, fakeDocker(m, {ids: moved, container: container(m.candidate_image.id)}).docker, 'candidate')).toThrow('pinned image id');
  });
});
