import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import {createHash} from 'crypto';
import {execFileSync, spawnSync} from 'child_process';
import * as YAML from 'yaml';

// Runs the real scripts/docker-validation.cjs against a fake `docker` on PATH (no daemon, no network).
const root = path.resolve(__dirname, '..');
const FAKE_DOCKER = `#!/usr/bin/env node
const fs = require('fs'), path = require('path'), {createHash} = require('crypto'), {execFileSync} = require('child_process');
const a = process.argv.slice(2), id = (t) => createHash('sha256').update(t).digest('hex');
fs.appendFileSync(process.env.FAKE_DOCKER_LOG, JSON.stringify(a) + '\\n');
if (a[0] === 'run') {
  const code = a[a.length - 1];
  if (code.includes('getuid')) console.log('1000:1000');
  else if (code.includes('readonly-smoke') && process.env.FAKE_SMOKE !== 'broken') console.log('ERROR readonly-smoke');
} else if (a[0] === 'image' && a[1] === 'inspect') console.log('sha256:' + id(a[a.length - 1]));
else if (a[0] === 'save') {
  const out = a[a.indexOf('--output') + 1], tag = a[a.length - 1], dir = fs.mkdtempSync(out + '.d');
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify([{Config: id(tag) + '.json', RepoTags: [tag], Layers: []}]));
  fs.writeFileSync(path.join(dir, id(tag) + '.json'), '{}');
  execFileSync('tar', ['-cf', out, '-C', dir, 'manifest.json', id(tag) + '.json']);
  fs.rmSync(dir, {recursive: true});
}
`;

describe('docker-validation: opt-in validated image artifact', () => {
  let dir: string, repo: string, sha: string, bin: string;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dv-artifact-'));
    repo = path.join(dir, 'repo');
    fs.mkdirSync(path.join(repo, 'deploy/vm3902'), {recursive: true});
    fs.writeFileSync(path.join(repo, 'deploy/vm3902/config-sample.yaml'), 'staff_roles: []\n');
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], {encoding: 'utf8'}).trim();
    git('init', '-q');
    git('add', '.');
    git('-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '-qm', 'synthetic');
    sha = git('rev-parse', 'HEAD');
    bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'docker'), FAKE_DOCKER, {mode: 0o755});
  });
  afterAll(() => fs.rmSync(dir, {recursive: true, force: true}));

  const validate = (name: string, extra: Record<string, string> = {}) => {
    const out = path.join(dir, name), log = path.join(dir, name + '.docker.log');
    const run = spawnSync(process.execPath, [path.join(root, 'scripts/docker-validation.cjs'), sha, out], {cwd: repo, encoding: 'utf8',
      env: {...process.env, PATH: `${bin}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}`,
        FAKE_DOCKER_LOG: log, DOCKER_VALIDATION_IMAGE_EXPORT: '', ...extra}});
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    return {status: run.status, result: JSON.parse(fs.readFileSync(path.join(out, 'result.json'), 'utf8')), calls};
  };

  test('without opt-in nothing is saved and behaviour is unchanged', () => {
    const {status, result, calls} = validate('plain');
    expect([status, result.status, result.image_artifact]).toEqual([0, 'passed', undefined]);
    expect(calls.some((c) => c[0] === 'save')).toBe(false);
    expect(calls.filter((c) => c[0] === 'image' && c[1] === 'rm')).toHaveLength(2); // both images still removed
  });

  test('opt-in after a passed smoke: gzip archive + manifest bound to source SHA, image ID and archive sha256', () => {
    const exportDir = path.join(dir, 'release-image');
    const {status, result, calls} = validate('export', {DOCKER_VALIDATION_IMAGE_EXPORT: exportDir});
    expect([status, result.status]).toEqual([0, 'passed']);
    expect(fs.readdirSync(exportDir).sort()).toEqual(['image-artifact.json', 'support-bot-image.tar.gz']);
    const manifest = JSON.parse(fs.readFileSync(path.join(exportDir, 'image-artifact.json'), 'utf8'));
    const archive = fs.readFileSync(path.join(exportDir, 'support-bot-image.tar.gz'));
    const tag = `support-bot-validation-runtime:${sha.slice(0, 12)}-`;
    expect(manifest).toMatchObject({schema: 'support-bot.image-artifact.v1', source_sha: sha, dockerfile: 'Dockerfile',
      image_id: result.images.production, archive: 'support-bot-image.tar.gz',
      archive_sha256: createHash('sha256').update(archive).digest('hex'), archive_bytes: archive.length,
      build_result: {status: 'passed'}});
    expect(manifest.image_tag.startsWith(tag)).toBe(true);
    expect(manifest.image_config_digest).toBe(manifest.image_id); // the archive's config is the validated image
    expect(manifest.build_result.steps.map((s: any) => s.name)).toEqual(expect.arrayContaining(
      ['archive', 'test-build', 'regressions', 'production-build', 'runtime-smoke', 'image-save', 'image-compress', 'image-recheck']));
    expect(manifest.build_result.steps.every((s: any) => s.exit_code === 0)).toBe(true);
    expect(result.image_artifact).toEqual({archive: manifest.archive, archive_sha256: manifest.archive_sha256, image_id: manifest.image_id});
    expect(zlib.gunzipSync(archive).length).toBeGreaterThan(0);
    // Order: save happens only after the smoke; the production image is saved, then removed as before.
    const names = calls.map((c) => c.join(' '));
    const smoke = names.findIndex((c) => c.includes('readonly-smoke')), save = names.findIndex((c) => c.startsWith('save'));
    expect(smoke).toBeGreaterThan(-1);
    expect(save).toBeGreaterThan(smoke);
    expect(calls[save][calls[save].length - 1]).toBe(manifest.image_tag);
    expect(names.some((c) => /^(push|login|tag)\b/.test(c))).toBe(false); // no registry, no retag
    expect(calls.filter((c) => c[0] === 'image' && c[1] === 'rm')).toHaveLength(2);
    // No secret material: the manifest holds only identifiers, hashes and step names.
    expect(Object.keys(manifest).sort()).toEqual(['archive', 'archive_bytes', 'archive_sha256', 'build_result', 'created_at',
      'dockerfile', 'image_config_digest', 'image_id', 'image_tag', 'schema', 'source_sha']);
  });

  test('a failed smoke exports nothing', () => {
    const exportDir = path.join(dir, 'broken-image');
    const {status, result, calls} = validate('broken', {DOCKER_VALIDATION_IMAGE_EXPORT: exportDir, FAKE_SMOKE: 'broken'});
    expect([status, result.status]).toEqual([1, 'failed']);
    expect(fs.existsSync(exportDir)).toBe(false);
    expect(calls.some((c) => c[0] === 'save')).toBe(false);
  });
});

describe('most-core-ci docker-validation job', () => {
  const ci = YAML.parse(fs.readFileSync(path.join(root, '.github/workflows/most-core-ci.yml'), 'utf8'));
  const job = ci.jobs['docker-validation'];
  test('builds the exact PR head like rbac-docker-acceptance, not the merge commit', () => {
    const exact = '${{ github.event.pull_request.head.sha || github.sha }}';
    expect(ci.jobs['rbac-docker-acceptance'].steps[0].with.ref).toBe(exact);
    expect(job.env.CANDIDATE_SHA).toBe(exact);
    expect(job.steps[0].with).toEqual({ref: '${{ env.CANDIDATE_SHA }}', 'persist-credentials': false});
    const build = job.steps.find((s: any) => s.name === 'Build and run exact candidate in Docker').run;
    expect(build).toContain('test "$(git rev-parse HEAD)" = "$CANDIDATE_SHA"');
    expect(build).toContain('node scripts/docker-validation.cjs "$CANDIDATE_SHA"');
  });
  test('image export is scoped opt-in, short-lived, uploaded only on success and never pushed', () => {
    expect(job.env.EXPORT_RELEASE_IMAGE).toBe("${{ github.event_name == 'workflow_dispatch' || (github.event_name == 'pull_request' && "
      + "github.head_ref == 'integration/ainok2-ai-engineer-support-mongo-20261219' && github.event.pull_request.head.repo.full_name == github.repository) }}");
    const upload = job.steps.find((s: any) => /validated production image/.test(s.name || ''));
    expect(upload.if).toBe("success() && env.EXPORT_RELEASE_IMAGE == 'true'");
    expect(upload.with).toMatchObject({'retention-days': 3, 'if-no-files-found': 'error', 'compression-level': 0,
      name: '${{ env.CANDIDATE_SHA }}'.replace(/^/, 'support-bot-image-') + '-${{ github.run_id }}-${{ github.run_attempt }}'});
    expect(upload.with.path.trim().split('\n').map((p: string) => path.basename(p.trim()))).toEqual(['support-bot-image.tar.gz', 'image-artifact.json']);
    const text = JSON.stringify(ci);
    expect(text).not.toMatch(/docker (push|login)|secrets\.|registry/i);
    expect(ci.permissions).toEqual({contents: 'read'});
  });
});
