// Run only against a committed candidate. Never starts the bot or Compose stack.
const {spawnSync} = require('node:child_process');
const {createHash} = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const [sha, output] = process.argv.slice(2);
if (!/^[a-f0-9]{40}$/.test(sha || '') || !output) {
  console.error('Usage: node scripts/docker-validation.cjs <full-commit-sha> <output-directory>');
  process.exit(2);
}
const destination = path.resolve(output);
fs.mkdirSync(destination, {recursive: true});
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'support-bot-validation-'));
const context = path.join(temporary, 'source');
fs.mkdirSync(context);
const result = {schema: 'support-bot.docker-validation.v1', sha, status: 'failed',
  started_at: new Date().toISOString(), steps: [], images: {}};
const images = [];
// Opt-in (CI release branch / manual run only): keep the validated production image as a compressed
// `docker save` archive plus a manifest, written only after every validation stage has passed.
const exportDir = process.env.DOCKER_VALIDATION_IMAGE_EXPORT ? path.resolve(process.env.DOCKER_VALIDATION_IMAGE_EXPORT) : null;
function sha256File(file) {
  const hash = createHash('sha256'), buffer = Buffer.alloc(1 << 20), fd = fs.openSync(file, 'r');
  try { for (let n; (n = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0;) hash.update(buffer.subarray(0, n)); }
  finally { fs.closeSync(fd); }
  return hash.digest('hex');
}
function exportImage(tag) {
  fs.mkdirSync(exportDir, {recursive: true});
  const tar = path.join(exportDir, 'support-bot-image.tar');
  run('image-save', 'docker', ['save', '--output', tar, tag]);
  // The image config digest from the archive itself (what `docker load` reports as the image ID).
  const saved = JSON.parse(run('image-archive-manifest', 'tar', ['-xOf', tar, 'manifest.json']));
  if (!Array.isArray(saved) || saved.length !== 1 || !saved[0].RepoTags?.includes(tag)) throw new Error('Unexpected docker save manifest');
  const configDigest = 'sha256:' + path.basename(saved[0].Config).replace(/\.json$/, '');
  run('image-compress', 'gzip', ['-n', '-9', tar]);
  const archive = tar + '.gz';
  // The tag must still name the validated image after saving (no tag race inside the job).
  if (run('image-recheck', 'docker', ['image', 'inspect', '--format={{.Id}}', tag]) !== result.images.production) {
    throw new Error('Production image changed during export');
  }
  const manifest = {schema: 'support-bot.image-artifact.v1', source_sha: sha, dockerfile: 'Dockerfile',
    image_id: result.images.production, image_config_digest: configDigest, image_tag: tag,
    archive: path.basename(archive), archive_sha256: sha256File(archive), archive_bytes: fs.statSync(archive).size,
    build_result: {status: 'passed', steps: result.steps.map(({name, exit_code}) => ({name, exit_code}))},
    created_at: new Date().toISOString()};
  fs.writeFileSync(path.join(exportDir, 'image-artifact.json'), JSON.stringify(manifest, null, 2) + '\n');
  result.image_artifact = {archive: manifest.archive, archive_sha256: manifest.archive_sha256, image_id: manifest.image_id};
}
function run(name, command, args, options = {}) {
  const log = path.join(destination, `${name}.log`);
  const fd = fs.openSync(log, 'w');
  let execution;
  try {
    execution = spawnSync(command, args, {cwd: context, stdio: ['ignore', fd, fd],
      timeout: 30 * 60 * 1000, ...options});
  } finally { fs.closeSync(fd); }
  result.steps.push({name, exit_code: execution.status, error: execution.error?.message || null});
  if (execution.error || execution.status !== 0) throw new Error(`${name} failed; see ${log}`);
  return fs.readFileSync(log, 'utf8').trim();
}
try {
  // Archive exactly the reviewed commit: no node_modules, generated config, or dirty files.
  const archive = path.join(temporary, 'source.tar');
  run('archive', 'git', ['archive', '--format=tar', `--output=${archive}`, sha], {cwd: process.cwd()});
  run('extract', 'tar', ['-xf', archive, '-C', context]);
  run('docker-version', 'docker', ['version']);
  const suffix = `${sha.slice(0, 12)}-${process.pid}`;
  const tests = `support-bot-validation-tests:${suffix}`;
  images.push(tests);
  run('test-build', 'docker', ['build', '--pull', '--no-cache', '-f', 'docker/Dockerfile.ci', '-t', tests, '.']);
  // Installer checks refuse root, so Jest runs as the production UID/GID.
  const identity = run('regressions-identity', 'docker', ['run', '--rm', '--network=none', '--user=1000:1000',
    '--entrypoint=node', tests, '-e', 'console.log(`${process.getuid()}:${process.getgid()}`)']);
  if (identity !== '1000:1000') throw new Error(`Unexpected test identity ${identity}`);
  run('regressions', 'docker', ['run', '--rm', '--network=none', '--user=1000:1000', tests]);
  const production = `support-bot-validation-runtime:${suffix}`;
  images.push(production);
  run('production-build', 'docker', ['build', '--pull', '--no-cache', '-t', production, '.']);
  for (const [kind, tag] of [['tests', tests], ['production', production]]) {
    result.images[kind] = run(`inspect-${kind}`, 'docker', ['image', 'inspect', '--format={{.Id}}', tag]);
  }
  const smoke = "const assert = require('node:assert/strict'); assert.equal(process.versions.node.split('.')[0], '24'); require('yaml'); require('mongoose'); require('grammy'); require('better-sqlite3'); require('./build/logger').error('readonly-smoke');";
  const smokeOutput = run('runtime-smoke', 'docker', ['run', '--rm', '--network=none', '--read-only',
    '--cap-drop=ALL', '--security-opt=no-new-privileges', '--user=65534:65534',
    '--mount', `type=bind,src=${path.join(context, 'deploy/vm3902/config-sample.yaml')},dst=/bot/config/config.yaml,readonly`,
    '--entrypoint=node', production, '-e', smoke]);
  if (!smokeOutput.includes('readonly-smoke')) throw new Error('Runtime ERROR log missing');
  if (exportDir) exportImage(production);
  result.status = 'passed';
} catch (error) {
  result.error = error.message;
  process.exitCode = 1;
} finally {
  for (let i = 0; i < images.length; i++) {
    try { run(`cleanup-image-${i}`, 'docker', ['image', 'rm', images[i]]); }
    catch (error) { result.cleanup_error = error.message; result.status = 'failed'; process.exitCode = 1; }
  }
  fs.rmSync(temporary, {recursive: true, force: true});
  result.finished_at = new Date().toISOString();
  fs.writeFileSync(path.join(destination, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(`${result.status}: ${path.join(destination, 'result.json')}`);
}
