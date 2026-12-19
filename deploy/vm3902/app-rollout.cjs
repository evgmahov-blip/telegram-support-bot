'use strict';
// App-only (image-only) rollout for the existing VM3902 stack.
//
// The operator keeps the live Compose chain (base + every existing overlay) and its systemd drop-ins as they are.
// The only addition is compose.app-image.yaml, appended last, plus one drop-in rendered from an operator-verified
// manifest that lives outside this repository. This tool proves, without starting anything:
//   * the rendered models with and without the layer differ in services.supportbot.image only;
//   * both models resolve exactly the manifest's mounts (bind volumes, file secrets/configs);
//   * the candidate and the original (rollback) images resolve to the pinned image IDs;
//   * the systemd ExecStart is exactly the live command, plus or minus the one --file argument.
// Diagnostics never print rendered values (the model contains interpolated credentials); only key paths.
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');

const SCHEMA = 'most-support-bot-app-rollout-v1';
const LAYER = 'deploy/vm3902/compose.app-image.yaml';
const IMAGE_ENV = 'SUPPORTBOT_APP_IMAGE';
const TOKEN = /^[A-Za-z0-9@%+=:,./_-]+$/; // no whitespace, quotes, `$` or systemd `%` specifiers in argv tokens
const REF = /^[a-z0-9][a-z0-9._/-]*(:[A-Za-z0-9_][A-Za-z0-9._-]{0,127})?$/;
const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;
class RolloutError extends Error {}
const fail = message => { throw new RolloutError(message); };

function validateManifest(m) {
  const ok = m && m.schema === SCHEMA && typeof m.working_directory === 'string' && path.isAbsolute(m.working_directory) &&
    Array.isArray(m.compose_global_args) && Array.isArray(m.up_args) && Array.isArray(m.stop_args) &&
    typeof m.service === 'string' && typeof m.project === 'string' && Array.isArray(m.mounts) && m.mounts.length > 0 &&
    m.current_image && m.candidate_image;
  if (!ok) fail('manifest: missing or invalid fields');
  for (const t of [...m.compose_global_args, ...m.up_args, ...m.stop_args, m.service, m.project]) {
    if (typeof t !== 'string' || !TOKEN.test(t) || t.includes('%')) fail('manifest: unsafe command token');
  }
  const g = m.compose_global_args;
  const projectAt = g.indexOf('--project-name');
  if (projectAt < 0 || g[projectAt + 1] !== m.project || g.filter(a => a === '--project-name').length !== 1) {
    fail('manifest: compose_global_args must name the project once');
  }
  const files = g.filter((a, i) => g[i - 1] === '--file');
  if (!files.length || g.some((a, i) => a === '-f' || (a === '--file' && !g[i + 1]))) fail('manifest: use explicit --file FILE pairs');
  if (files.some(f => path.basename(f) === path.basename(LAYER))) fail('manifest: live chain must not already contain the app layer');
  if (g.includes('up') || g.includes('config')) fail('manifest: subcommands belong in up_args/stop_args');
  // Only Compose global flags: the tool itself prefixes `compose` (and the docker binary) exactly as the unit does.
  if (g.includes('compose') || g.includes('docker') || !g[0].startsWith('--')) fail('manifest: compose_global_args are Compose flags only, without docker/compose');
  if (m.up_args[0] !== 'up' || !m.up_args.includes('--no-build') || !m.up_args.includes('--no-deps')) {
    fail('manifest: up_args must be the live `up ... --no-build --no-deps` tail');
  }
  if (m.stop_args[0] !== 'stop') fail('manifest: stop_args must start with stop');
  for (const img of [m.current_image, m.candidate_image]) {
    if (!REF.test(img.ref || '') || !IMAGE_ID.test(img.id || '')) fail('manifest: image needs a local ref and sha256 image id');
  }
  if (m.current_image.ref === m.candidate_image.ref || m.current_image.id === m.candidate_image.id) {
    fail('manifest: candidate must differ from the original image in both ref and id');
  }
  if (m.candidate_image.source_revision !== undefined && !/^[0-9a-f]{40}$/.test(m.candidate_image.source_revision)) {
    fail('manifest: source_revision must be a full commit SHA');
  }
  // Non-secret interpolation values the live drop-ins set via Environment= (paths, origins). Credentials stay in the
  // operator's existing .env / secret files and are never copied into the manifest.
  if (m.environment !== undefined) {
    if (!m.environment || typeof m.environment !== 'object' || Array.isArray(m.environment)) fail('manifest: environment must be a map');
    for (const [k, v] of Object.entries(m.environment)) {
      if (!/^[A-Z][A-Z0-9_]*$/.test(k) || k === IMAGE_ENV || /PASSWORD|MONGO_URI|_TOKEN$/.test(k) ||
          typeof v !== 'string' || !TOKEN.test(v) || v.includes('%')) fail('manifest: unsafe environment entry');
    }
  }
  for (const bin of [m.docker_bin, m.node_bin]) {
    if (bin !== undefined && (typeof bin !== 'string' || !path.isAbsolute(bin) || !TOKEN.test(bin))) fail('manifest: invalid binary path');
  }
  const targets = new Set();
  for (const mount of m.mounts) {
    if (!['bind', 'volume'].includes(mount.type) || typeof mount.source !== 'string' || !path.isAbsolute(mount.target || '') ||
        (mount.type === 'bind' && !path.isAbsolute(mount.source)) || typeof mount.read_only !== 'boolean' ||
        targets.has(mount.target)) fail('manifest: invalid mount');
    targets.add(mount.target);
  }
  return m;
}

/** Effective container mounts of a rendered `docker compose config --format json` service. */
function effectiveMounts(model, service) {
  const svc = model.services?.[service];
  if (!svc) fail('rendered model: service missing');
  const out = [];
  for (const v of svc.volumes || []) {
    if (v.type !== 'bind' && v.type !== 'volume') fail('rendered model: unsupported mount type');
    out.push({type: v.type, source: v.source, target: v.target, read_only: v.read_only === true});
  }
  for (const [kind, defaultDir] of [['secrets', '/run/secrets/'], ['configs', '/']]) {
    for (const ref of svc[kind] || []) {
      const def = model[kind]?.[ref.source];
      if (!def || typeof def.file !== 'string') fail(`rendered model: only file-backed ${kind} are supported`);
      const target = ref.target ? (path.isAbsolute(ref.target) ? ref.target : defaultDir + ref.target) : defaultDir + ref.source;
      out.push({type: 'bind', source: def.file, target, read_only: true});
    }
  }
  return out;
}

const key = m => JSON.stringify([m.type, m.type === 'bind' ? path.resolve(m.source) : m.source, m.target, m.read_only]);
function sameMounts(actual, expected) {
  const a = actual.map(key).sort(), e = expected.map(key).sort();
  return a.length === e.length && a.every((k, i) => k === e[i]);
}

/** Key paths where two JSON values differ (values are never returned). */
function diffPaths(a, b, at = '') {
  if (Object.is(a, b)) return [];
  if (a && b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...keys].flatMap(k => diffPaths(a[k], b[k], at ? `${at}.${k}` : k));
  }
  return [at || '<root>'];
}

function liveCommand(m, withLayer) {
  const globals = withLayer ? [...m.compose_global_args, '--file', LAYER] : [...m.compose_global_args];
  return {start: ['compose', ...globals, ...m.up_args], stop: ['compose', ...globals, ...m.stop_args], globals};
}

/**
 * argv (after the docker binary) that renders the chain: the same `compose <globals>` prefix as the systemd
 * ExecStart, so the proof renders exactly what the unit starts. Docker CLI calls (image inspect, ps, inspect) differ.
 */
function composeConfigArgs(m, withLayer) {
  return [...liveCommand(m, withLayer).start.slice(0, -m.up_args.length), 'config', '--format', 'json'];
}

/** Core offline proof. `docker(args, env)` returns stdout; injectable for tests. */
function verifyModels(m, docker) {
  const current = JSON.parse(docker(composeConfigArgs(m, false), {}));
  const candidate = JSON.parse(docker(composeConfigArgs(m, true), {[IMAGE_ENV]: m.candidate_image.ref}));
  if (current.services?.[m.service]?.image !== m.current_image.ref) fail('live chain does not render the manifest\'s original image');
  const diff = diffPaths(current, candidate);
  const expected = `services.${m.service}.image`;
  if (diff.length !== 1 || diff[0] !== expected) fail(`unexpected rendered differences: ${diff.join(', ') || 'none'}`);
  if (candidate.services[m.service].image !== m.candidate_image.ref) fail('candidate model does not use the candidate image');
  for (const model of [current, candidate]) {
    if (!sameMounts(effectiveMounts(model, m.service), m.mounts)) fail('rendered mounts differ from the manifest');
  }
  return {diff};
}

function verifyImages(m, docker) {
  for (const img of [m.current_image, m.candidate_image]) {
    const id = docker(['image', 'inspect', '--format', '{{.Id}}', img.ref], {}).trim();
    if (id !== img.id) fail('image ref does not resolve to the pinned image id');
  }
}

/** Read-only inspection of the running stack: exactly one service container, expected image id and mounts. */
function verifyContainer(m, docker, which) {
  const ids = docker(['ps', '--quiet', '--filter', `label=com.docker.compose.project=${m.project}`,
    '--filter', `label=com.docker.compose.service=${m.service}`], {}).split('\n').filter(Boolean);
  if (ids.length !== 1) fail('expected exactly one running service container');
  const [info] = JSON.parse(docker(['inspect', ids[0]], {}));
  const want = which === 'candidate' ? m.candidate_image.id : m.current_image.id;
  if (info.Image !== want) fail('running container uses an unexpected image id');
  const mounts = (info.Mounts || []).map(x => ({type: x.Type, source: x.Type === 'volume' ? x.Name : x.Source,
    target: x.Destination, read_only: x.RW === false}));
  if (!sameMounts(mounts, m.mounts)) fail('running container mounts differ from the manifest');
}

/** After a switch or rollback: the running container, then both tags still on their pinned IDs (no tag race). */
function postcheck(m, docker, which) { verifyContainer(m, docker, which); verifyImages(m, docker); }

const DROPIN = '68-app-image.conf';
const UNIT_PROPS = ['ExecStartPre', 'ExecStart', 'Environment', 'DropInPaths'];
/**
 * Parses `systemctl show UNIT -p ExecStartPre -p ExecStart -p Environment -p DropInPaths` (after daemon-reload).
 * Every property must be present, so a truncated or wrong capture cannot pass.
 */
function parseUnitShow(text) {
  const props = Object.fromEntries(UNIT_PROPS.map(k => [k, []]));
  for (const line of String(text).split('\n')) {
    const at = line.indexOf('=');
    if (at > 0 && line.slice(0, at) in props) props[line.slice(0, at)].push(line.slice(at + 1));
  }
  if (UNIT_PROPS.some(k => !props[k].length)) fail('unit capture must include ExecStartPre, ExecStart, Environment and DropInPaths');
  const argv = lines => lines.flatMap(l => [...l.matchAll(/argv\[\]=([^;]*) ;/g)].map(x => x[1].trim().split(/\s+/)));
  return {pre: argv(props.ExecStartPre), start: argv(props.ExecStart),
    env: props.Environment.join(' ').split(/\s+/).filter(Boolean), dropIns: props.DropInPaths.join(' ').split(/\s+/).filter(Boolean)};
}
function parseExecStart(text) { return parseUnitShow(text).start; }
/**
 * current: exactly the live ExecStart, and nothing of the app-rollout drop-in remains (no verify ExecStartPre,
 * no SUPPORTBOT_APP_IMAGE, no 68-app-image.conf). candidate: the live ExecStart plus one --file layer, the drop-in
 * loaded, the image variable equal to the manifest, and the verify ExecStartPre appended last.
 */
function verifyUnit(m, text, which, dockerBin = m.docker_bin || '/usr/bin/docker') {
  const unit = parseUnitShow(text);
  const want = [dockerBin, ...liveCommand(m, which === 'candidate').start];
  if (unit.start.length !== 1 || unit.start[0].join(' ') !== want.join(' ')) fail('ExecStart differs from the expected live command');
  const verifies = unit.pre.filter(a => a.some(t => t.endsWith('app-rollout.cjs')));
  const images = unit.env.filter(e => e.startsWith(IMAGE_ENV + '='));
  const loaded = unit.dropIns.filter(p => path.basename(p) === DROPIN);
  if (which === 'current') {
    if (verifies.length || images.length || loaded.length) fail('candidate-only drop-in settings are still loaded');
  } else if (verifies.length !== 1 || unit.pre[unit.pre.length - 1] !== verifies[0] || verifies[0][verifies[0].length - 2] !== 'verify' ||
             images.length !== 1 || images[0] !== `${IMAGE_ENV}=${m.candidate_image.ref}` || loaded.length !== 1) {
    fail('candidate drop-in is not loaded exactly as rendered');
  }
}

function renderDropIn(m, manifestPath, dockerBin = m.docker_bin || '/usr/bin/docker', nodeBin = m.node_bin || '/usr/bin/node') {
  if (!path.isAbsolute(manifestPath) || !TOKEN.test(manifestPath)) fail('manifest path must be absolute and plain');
  const c = liveCommand(m, true);
  return [
    '# Generated by deploy/vm3902/app-rollout.cjs render-dropin. App-only rollout; remove to roll back.',
    '# Additive: existing drop-ins and their ExecStartPre checks stay in force; only ExecStart/ExecStop are',
    '# replaced by the identical live command with one extra --file layer.',
    '[Service]',
    `Environment=${IMAGE_ENV}=${m.candidate_image.ref}`,
    `ExecStartPre=${nodeBin} deploy/vm3902/app-rollout.cjs verify ${manifestPath}`,
    'ExecStart=',
    `ExecStart=${[dockerBin, ...c.start].join(' ')}`,
    'ExecStop=',
    `ExecStop=${[dockerBin, ...c.stop].join(' ')}`,
    '',
  ].join('\n');
}

function loadManifest(file) {
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.isSymbolicLink() || (st.mode & 0o022)) fail('manifest must be a regular file not writable by group/others');
  return validateManifest(JSON.parse(fs.readFileSync(file, 'utf8')));
}

function realDocker(m) {
  const bin = m.docker_bin || '/usr/bin/docker';
  return (args, env) => execFileSync(bin, args, {cwd: m.working_directory, encoding: 'utf8',
    env: {...process.env, ...(m.environment || {}), ...env}, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 << 20});
}

/** Under systemd the unit's own environment must equal the manifest's, so the proof renders the real chain. */
function verifyEnvironment(m, env) {
  if (env[IMAGE_ENV] !== m.candidate_image.ref) fail('drop-in image does not match the manifest');
  for (const [k, v] of Object.entries(m.environment || {})) if (env[k] !== v) fail('unit environment differs from the manifest');
}

module.exports = {validateManifest, effectiveMounts, diffPaths, verifyModels, verifyImages, verifyContainer,
  verifyUnit, postcheck, verifyEnvironment, parseExecStart, parseUnitShow, renderDropIn, liveCommand, composeConfigArgs, realDocker, LAYER, IMAGE_ENV, SCHEMA, DROPIN};

if (require.main === module) {
  const [action, manifestPath, which, ...extra] = process.argv.slice(2);
  try {
    if (!manifestPath || extra.length || (which !== undefined && !['check-unit', 'postcheck'].includes(action))) fail('usage');
    const m = loadManifest(manifestPath);
    const docker = realDocker(m);
    if (action === 'plan') {                 // read-only, before switching: prove model, images and live container
      verifyModels(m, docker); verifyImages(m, docker); verifyContainer(m, docker, 'current');
      console.log('app-rollout plan: only services.' + m.service + '.image differs; mounts, images and live container verified');
    } else if (action === 'render-dropin') { // prints the drop-in; the operator installs it
      verifyModels(m, docker); verifyImages(m, docker);
      process.stdout.write(renderDropIn(m, path.resolve(manifestPath)));
    } else if (action === 'verify') {        // ExecStartPre of the drop-in
      verifyEnvironment(m, process.env);
      verifyModels(m, docker); verifyImages(m, docker);
      console.log('app-rollout verify: passed (values omitted)');
    } else if (action === 'check-unit' && ['candidate', 'current'].includes(which)) {
      verifyUnit(m, fs.readFileSync(0, 'utf8'), which);
      console.log(`app-rollout check-unit: unit is exactly the ${which} configuration`);
    } else if (action === 'postcheck' && ['candidate', 'current'].includes(which)) {
      postcheck(m, docker, which);
      console.log(`app-rollout postcheck: one container, ${which} image id, manifest mounts, image tags unchanged`);
    } else fail('usage');
  } catch (e) {
    // Foreign errors (docker, JSON parsing) may quote rendered values; print only our own fixed messages.
    console.error(e.message === 'usage'
      ? 'Usage: node app-rollout.cjs plan|render-dropin|verify MANIFEST | check-unit|postcheck MANIFEST candidate|current'
      : `app-rollout failed: ${e instanceof RolloutError ? e.message : 'docker/parse error (details omitted)'}`);
    process.exitCode = 1;
  }
}
