// Runs release.mjs against a fake GitHub API and local git repositories.
// Usage: node --test release/

import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

const SCRIPT = new URL('./release.mjs', import.meta.url).pathname;
const REPO = 'example/project';
const BRANCH = 'release-pr';
const LABEL = 'release';

// In-memory GitHub state, reset per scenario where needed.
const gh = {
  immutable: 'on', // 'on' | 'off' | 'forbidden'
  notesSuffix: '',
  pulls: [],
  tags: {},
  releases: [],
  nextId: 1,
  mergedPulls: {}, // sha -> pull numbers
};

function handle(req, body) {
  const url = new URL(req.url, 'http://fake');
  const p = url.pathname.replace(`/repos/${REPO}`, '');
  const key = `${req.method} ${p}`;
  let m;
  if (key === 'GET /immutable-releases') {
    if (gh.immutable === 'on') return [200, { enabled: true, enforced_by_owner: false }];
    if (gh.immutable === 'off') return [404, { message: 'Not Found' }];
    return [403, { message: 'Resource not accessible by integration' }];
  }
  if (key === 'POST /releases/generate-notes') {
    const { tag_name, previous_tag_name, target_commitish } = JSON.parse(body);
    return [200, { name: tag_name, body: `Changes in ${tag_name} since ${previous_tag_name} up to ${target_commitish}${gh.notesSuffix}` }];
  }
  if (key === 'GET /pulls') {
    const head = url.searchParams.get('head');
    return [200, gh.pulls.filter((pr) => pr.state === 'open' && `example:${pr.head.ref}` === head)];
  }
  if (key === 'POST /pulls') {
    const { title, body: prBody, head, base, draft } = JSON.parse(body);
    const pr = { number: gh.nextId++, state: 'open', title, body: prBody, draft, base: { ref: base }, head: { ref: head, repo: { full_name: REPO } }, labels: [], merged_at: null };
    gh.pulls.push(pr);
    return [201, pr];
  }
  if ((m = /^PATCH \/pulls\/(\d+)$/.exec(key))) {
    const pr = gh.pulls.find((x) => x.number === Number(m[1]));
    Object.assign(pr, JSON.parse(body));
    return [200, pr];
  }
  if ((m = /^POST \/issues\/(\d+)\/labels$/.exec(key))) {
    const pr = gh.pulls.find((x) => x.number === Number(m[1]));
    pr.labels.push(...JSON.parse(body).labels.map((name) => ({ name })));
    return [200, pr.labels];
  }
  if ((m = /^GET \/commits\/(\w+)\/pulls$/.exec(key))) {
    return [200, (gh.mergedPulls[m[1]] ?? []).map((n) => gh.pulls.find((x) => x.number === n))];
  }
  if ((m = /^GET \/git\/ref\/tags\/(.+)$/.exec(key))) {
    const sha = gh.tags[decodeURIComponent(m[1])];
    return sha ? [200, { object: { type: 'commit', sha } }] : [404, { message: 'Not Found' }];
  }
  if (key === 'POST /git/refs') {
    const { ref, sha } = JSON.parse(body);
    const tag = ref.replace('refs/tags/', '');
    if (gh.tags[tag]) return [422, { message: 'Reference already exists' }];
    gh.tags[tag] = sha;
    return [201, {}];
  }
  if (key === 'GET /releases') return [200, gh.releases];
  if (key === 'POST /releases') {
    const r = { id: gh.nextId++, assets: [], ...JSON.parse(body) };
    r.upload_url = `${baseUrl}/uploads/releases/${r.id}/assets{?name,label}`;
    gh.releases.unshift(r);
    return [201, r];
  }
  if ((m = /^PATCH \/releases\/(\d+)$/.exec(key))) {
    const r = gh.releases.find((x) => x.id === Number(m[1]));
    Object.assign(r, JSON.parse(body));
    return [200, r];
  }
  if ((m = /^DELETE \/releases\/assets\/(\d+)$/.exec(key))) {
    for (const r of gh.releases) r.assets = r.assets.filter((a) => a.id !== Number(m[1]));
    return [204, null];
  }
  if ((m = /^POST \/uploads\/releases\/(\d+)\/assets$/.exec(key))) {
    const r = gh.releases.find((x) => x.id === Number(m[1]));
    if (!r.draft) return [422, { message: 'immutable release' }];
    const asset = { id: gh.nextId++, name: url.searchParams.get('name'), content: body };
    r.assets.push(asset);
    return [201, asset];
  }
  return [500, { message: `fake server has no route for ${req.method} ${req.url}` }];
}

let server;
let baseUrl;
let origin;
let work;

before(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const [status, data] = handle(req, body);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(data === null ? '' : JSON.stringify(data));
    });
  });
  await new Promise((resolve) => server.listen(0, 'localhost', resolve));
  baseUrl = `http://localhost:${server.address().port}`;

  const dir = mkdtempSync(join(tmpdir(), 'release-test-'));
  origin = join(dir, 'origin.git');
  work = join(dir, 'work');
  execFileSync('git', ['init', '--quiet', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['init', '--quiet', '-b', 'main', work]);
  git('remote', 'add', 'origin', origin);
  writeFileSync(join(work, 'VERSION'), '0.1.0\n');
  commit('Initial commit');
  git('tag', 'v0.1.0');
  git('push', '--quiet', 'origin', 'HEAD:main', 'v0.1.0');
});

after(() => server.close());

function git(...args) {
  return execFileSync('git', ['-C', work, ...args], { encoding: 'utf8' }).trim();
}

function commit(msg) {
  git('add', '--all');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '--quiet', '--allow-empty', '-m', msg);
  return git('rev-parse', 'HEAD');
}

function run(cmd, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, cmd], {
      cwd: work,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        GITHUB_API_URL: baseUrl,
        GITHUB_TOKEN: 'fake-token',
        GITHUB_REPOSITORY: REPO,
        RELEASE_BASE: 'main',
        RELEASE_BRANCH: BRANCH,
        RELEASE_LABEL: LABEL,
        RELEASE_BUMP_COMMAND: 'echo "$NEXT_VERSION" > VERSION',
        RELEASE_VERSION_COMMAND: 'cat VERSION',
        ...extraEnv,
      },
    });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { out += c; });
    child.on('close', (code) => resolve({ code, out }));
  });
}

function prepare(extraEnv) {
  git('checkout', '--quiet', 'main');
  return run('prepare', { NEXT_VERSION: '0.1.1', ...extraEnv });
}

test('prepare skips when nothing is new since the last tag', async () => {
  const r = await prepare();
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /nothing new since v0\.1\.0/);
  assert.equal(gh.pulls.length, 0);
});

test('prepare fails when immutable releases are off or unreadable', async () => {
  commit('Feature A');
  for (const [state, msg] of [['off', /not enabled/], ['forbidden', /cannot read/]]) {
    gh.immutable = state;
    const r = await prepare();
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, msg);
  }
  gh.immutable = 'on';
  assert.equal(gh.pulls.length, 0);
});

test('prepare opens, refreshes, then keeps edited notes', async () => {
  let r = await prepare();
  assert.equal(r.code, 0, r.out);
  assert.equal(gh.pulls.length, 1);
  const pr = gh.pulls[0];
  assert.equal(pr.draft, true);
  assert.equal(pr.title, 'Release v0.1.1');
  assert.deepEqual(pr.labels, [{ name: LABEL }]);
  assert.match(pr.body, /^<!-- release-notes-generated sha256=/);
  assert.match(pr.body, /Changes in v0\.1\.1 since v0\.1\.0/);
  assert.equal(execFileSync('git', ['-C', origin, 'show', `${BRANCH}:VERSION`], { encoding: 'utf8' }), '0.1.1\n');

  // Nothing changed: the branch isn't pushed again.
  const pushed = execFileSync('git', ['-C', origin, 'rev-parse', BRANCH], { encoding: 'utf8' });
  r = await prepare();
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /is up to date/);
  assert.equal(execFileSync('git', ['-C', origin, 'rev-parse', BRANCH], { encoding: 'utf8' }), pushed);

  // Untouched notes are refreshed when new commits land.
  git('checkout', '--quiet', 'main');
  const head = commit('Feature B');
  git('push', '--quiet', 'origin', 'HEAD:main');
  gh.notesSuffix = ' (refreshed)';
  r = await prepare({ NEXT_VERSION: '0.2.0' });
  assert.equal(r.code, 0, r.out);
  assert.equal(gh.pulls.length, 1);
  assert.equal(pr.title, 'Release v0.2.0');
  assert.match(pr.body, new RegExp(`up to ${head} \\(refreshed\\)$`));

  // Edited notes are kept; the title still follows the version. The web
  // editor saves CRLF line endings.
  pr.body = `${pr.body}\n\nHighlights written by a maintainer.`.replaceAll('\n', '\r\n');
  const edited = pr.body;
  gh.notesSuffix = ' (again)';
  r = await prepare({ NEXT_VERSION: '0.2.1' });
  assert.equal(r.code, 0, r.out);
  assert.equal(pr.body, edited);
  assert.equal(pr.title, 'Release v0.2.1');
  assert.match(r.out, /notes were edited and are kept/);
});

test('publish ignores pushes that are not a merged release PR', async () => {
  const r = await run('publish', { GITHUB_SHA: git('rev-parse', 'main') });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /is not a merged release PR/);
  assert.deepEqual(gh.tags, {});
});

test('publish tags, releases and resumes after a failed attempt', async () => {
  const pr = gh.pulls[0];
  git('checkout', '--quiet', 'main');
  git('merge', '--quiet', '--ff-only', `origin/${BRANCH}`);
  const sha = git('rev-parse', 'HEAD');
  pr.state = 'closed';
  pr.merged_at = '2026-01-01T00:00:00Z';
  gh.mergedPulls[sha] = [pr.number];
  const flag = join(mkdtempSync(join(tmpdir(), 'release-flag-')), 'failed-once');
  const hooks = {
    GITHUB_SHA: sha,
    RELEASE_PACKAGE_COMMAND: 'echo "$RELEASE_TAG" > "$RELEASE_ASSETS_DIR/artifact.txt"; test -z "${GITHUB_TOKEN:-}"',
    RELEASE_PUBLISH_COMMAND: `test -e ${flag} || { touch ${flag}; exit 1; }`,
  };

  let r;
  for (const state of ['off', 'forbidden']) {
    gh.immutable = state;
    r = await run('publish', hooks);
    assert.equal(r.code, 1, r.out);
    assert.deepEqual(gh.tags, {});
  }
  gh.immutable = 'on';

  // The publish hook fails once: the tag and draft stay for the retry.
  r = await run('publish', hooks);
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(gh.tags, { 'v0.2.1': sha });
  assert.equal(gh.releases.length, 1);
  assert.equal(gh.releases[0].draft, true);
  // An asset left by an earlier attempt doesn't end up in the release.
  gh.releases[0].assets.push({ id: gh.nextId++, name: 'stale.txt', content: '' });

  r = await run('publish', hooks);
  assert.equal(r.code, 0, r.out);
  const rel = gh.releases[0];
  assert.equal(gh.releases.length, 1);
  assert.equal(rel.draft, false);
  assert.equal(rel.tag_name, 'v0.2.1');
  assert.equal(rel.target_commitish, sha);
  assert.equal(rel.body, pr.body.replace(/^<!--.*-->\r\n/, ''));
  assert.doesNotMatch(rel.body, /^<!--/);
  assert.match(rel.body, /Highlights written by a maintainer\.$/);
  assert.deepEqual(rel.assets.map((a) => [a.name, a.content]), [['artifact.txt', 'v0.2.1\n']]);

  r = await run('publish', hooks);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /already published/);
});

test('publish refuses to move an existing tag', async () => {
  gh.tags['v0.2.1'] = '0'.repeat(40);
  gh.releases = [];
  const r = await run('publish', { GITHUB_SHA: git('rev-parse', 'HEAD') });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /tags never move/);
  assert.equal(gh.releases.length, 0);
});
