import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {execFileSync} from 'child_process';
const {validateManifest, effectiveMounts, verifyModels, realDocker, composeConfigArgs, LAYER, IMAGE_ENV} = require('../deploy/vm3902/app-rollout.cjs');

// Real `docker compose config` over a synthetic six-file chain shaped like the live VM3902 stack
// (base, runtime, support development, gateway, board, workspace) plus the real compose.app-image.yaml.
// CI sets REQUIRE_DOCKER_COMPOSE=1, so a missing Compose there is a failure rather than a skip.
const root = path.resolve(__dirname, '..');
const hasCompose = (() => {
  try { execFileSync('docker', ['compose', 'version'], {stdio: 'ignore'}); return true; } catch { return false; }
})();
if (!hasCompose && process.env.REQUIRE_DOCKER_COMPOSE === '1') {
  throw new Error('docker compose is required for this suite in CI');
}
const suite = hasCompose ? describe : describe.skip;

suite('VM3902 app-only rollout against real docker compose config', () => {
  let dir: string;
  let m: any;
  const write = (rel: string, text: string, mode = 0o644) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), {recursive: true});
    fs.writeFileSync(path.join(dir, rel), text, {mode});
  };
  const copy = (rel: string) => write(rel, fs.readFileSync(path.join(root, rel), 'utf8'));
  // Same argv the tool uses: `docker compose <globals> [--file layer] config --format json`.
  const render = (withLayer: boolean, env: Record<string, string>) => JSON.parse(realDocker(m)(composeConfigArgs(m, withLayer), env));

  beforeAll(() => {
    delete process.env[IMAGE_ENV];
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'app-rollout-compose-')));
    // 1, 3, 5: the repository's own base/development/board files; 7: the real layer, byte for byte.
    for (const rel of ['deploy/vm3902/compose.yaml', 'deploy/vm3902/compose.development.yaml', 'deploy/vm3902/compose.board.yaml', LAYER]) copy(rel);
    // 2, 4, 6: synthetic stand-ins for the operator-owned overlays.
    write('overlays/runtime.compose.yaml', 'services:\n  supportbot:\n    image: most-support-bot:synthetic-current\n');
    write('overlays/gateway.compose.yaml', [
      'services:', '  supportbot:', '    volumes:',
      `      - {type: bind, source: ${dir}/ws/organization-private.cjs, target: /bot/build/organization-private.cjs, read_only: true, bind: {create_host_path: false}}`,
      `      - {type: bind, source: ${dir}/ws/runtime, target: /run/secrets/workspace, read_only: true, bind: {create_host_path: false}}`, ''].join('\n'));
    write('overlays/workspace54.compose.yaml', [
      'services:', '  supportbot:', '    volumes:',
      `      - {type: bind, source: ${dir}/ws/nonce, target: /var/lib/support-workspace, read_only: false, bind: {create_host_path: false}}`,
      `      - {type: bind, source: ${dir}/dev/server.crt, target: /run/support-development/server.crt, read_only: true, bind: {create_host_path: false}}`, ''].join('\n'));
    write('.env', 'MONGO_ROOT_USERNAME=synthetic\nMONGO_ROOT_PASSWORD=synthetic-never-printed\nMONGO_APP_USERNAME=synthetic\n' +
      'MONGO_APP_PASSWORD=synthetic-never-printed\nMONGO_URI=mongodb://synthetic:synthetic-never-printed@mongodb:27017/support\n', 0o600);
    write('docker/mongo-init.js', '// synthetic\n');
    write('ws/organization-private.cjs', '// synthetic\n');
    write('dev/credential', 'synthetic\n', 0o600);
    write('dev/server.crt', 'synthetic\n');
    for (const d of ['deploy/vm3902/persistent-config', 'ws/runtime', 'ws/nonce']) fs.mkdirSync(path.join(dir, d), {recursive: true});
    m = validateManifest({
      schema: 'most-support-bot-app-rollout-v1', working_directory: dir, project: 'most-support-bot', service: 'supportbot',
      compose_global_args: ['--project-name', 'most-support-bot', '--env-file', `${dir}/.env`,
        '--file', 'deploy/vm3902/compose.yaml', '--file', 'overlays/runtime.compose.yaml',
        '--file', 'deploy/vm3902/compose.development.yaml', '--file', 'overlays/gateway.compose.yaml',
        '--file', 'deploy/vm3902/compose.board.yaml', '--file', 'overlays/workspace54.compose.yaml'],
      up_args: ['up', '--no-build', '--no-deps', '--abort-on-container-failure'], stop_args: ['stop'],
      environment: {SUPPORT_DEV_AOR_ORIGIN: 'https://dev.example.invalid:18443', SUPPORT_DEV_AOR_SECRET_PATH: `${dir}/dev/credential`,
        SUPPORT_BOARD_ORIGIN: 'https://board.example.invalid'},
      current_image: {ref: 'most-support-bot:synthetic-current', id: 'sha256:' + '1'.repeat(64)},
      candidate_image: {ref: 'most-support-bot:synthetic-candidate', id: 'sha256:' + '2'.repeat(64)},
      mounts: [
        {type: 'bind', source: `${dir}/deploy/vm3902/persistent-config`, target: '/bot/config', read_only: false},
        {type: 'bind', source: `${dir}/ws/organization-private.cjs`, target: '/bot/build/organization-private.cjs', read_only: true},
        {type: 'bind', source: `${dir}/ws/runtime`, target: '/run/secrets/workspace', read_only: true},
        {type: 'bind', source: `${dir}/ws/nonce`, target: '/var/lib/support-workspace', read_only: false},
        {type: 'bind', source: `${dir}/dev/credential`, target: '/run/secrets/support_development', read_only: true},
        {type: 'bind', source: `${dir}/dev/server.crt`, target: '/run/support-development/server.crt', read_only: true},
      ],
    });
  });
  afterAll(() => { if (dir) fs.rmSync(dir, {recursive: true, force: true}); });

  test('the layer under test is the repository file, byte for byte', () => {
    expect(fs.readFileSync(path.join(dir, LAYER), 'utf8')).toBe(fs.readFileSync(path.join(root, LAYER), 'utf8'));
  });

  test('exact image-only difference across the full six-file chain', () => {
    expect(verifyModels(m, realDocker(m))).toEqual({diff: ['services.supportbot.image']});
    expect(render(true, {[IMAGE_ENV]: m.candidate_image.ref}).services.supportbot.image).toBe(m.candidate_image.ref);
    expect(render(false, {}).services.supportbot.image).toBe(m.current_image.ref);
  });

  test('file secret is rendered as a secret, not a volume, and maps to the runtime mount', () => {
    const bot = render(false, {}).services.supportbot;
    expect(bot.volumes).toHaveLength(5);
    expect(bot.volumes.map((v: any) => v.target)).not.toContain('/run/secrets/support_development');
    expect(bot.secrets).toHaveLength(1);
    const mounts = effectiveMounts(render(false, {}), 'supportbot');
    expect(mounts).toHaveLength(6);
    expect(mounts).toContainEqual({type: 'bind', source: `${dir}/dev/credential`, target: '/run/secrets/support_development', read_only: true});
    // A manifest that describes the credential differently from the runtime mount fails.
    for (const change of [
      (x: any) => { x.mounts[4].target = '/run/support-development/credential'; },
      (x: any) => { x.mounts[4].read_only = false; },
      (x: any) => { x.mounts.splice(4, 1); },
    ]) {
      const bad = structuredClone(m);
      change(bad);
      expect(() => verifyModels(validateManifest(bad), realDocker(bad))).toThrow('mounts differ');
    }
  });

  test('the image variable is mandatory: the layer cannot render without it', () => {
    expect(() => render(true, {})).toThrow();
    expect(() => render(true, {[IMAGE_ENV]: ''})).toThrow();
    expect(() => render(false, {})).not.toThrow();
  });

  test('a layer that changes anything besides the image is rejected by the real render', () => {
    const original = fs.readFileSync(path.join(dir, LAYER), 'utf8');
    try {
      for (const extra of ['    ports: ["0.0.0.0:18444:18444"]\n', '    environment: {EXTRA: "1"}\n',
        `    volumes: [{type: bind, source: ${dir}/ws/runtime, target: /srv/extra, read_only: true}]\n`]) {
        fs.writeFileSync(path.join(dir, LAYER), original + extra);
        expect(() => verifyModels(m, realDocker(m))).toThrow('unexpected rendered differences');
      }
    } finally { fs.writeFileSync(path.join(dir, LAYER), original); }
  });
});
