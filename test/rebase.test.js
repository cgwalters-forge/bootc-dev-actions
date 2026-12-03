// Tests for rebase/rebase.js against local git repositories.
// Run with: node --test test/rebase.test.js
'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { rebaseBranch, isRebaseCommand } = require('../rebase/rebase.js');

const AUTHOR = 'Jane Doe <jane@example.com>';

function git(dir, ...args) {
  const r = spawnSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'Jane Doe',
      GIT_AUTHOR_EMAIL: 'jane@example.com',
      GIT_COMMITTER_NAME: 'Jane Doe',
      GIT_COMMITTER_EMAIL: 'jane@example.com',
    },
  });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function commit(dir, file, content, message) {
  fs.writeFileSync(path.join(dir, file), content);
  git(dir, 'add', file);
  git(dir, 'commit', '-q', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
}

// A bare "remote" with main and a feature branch forked from main's first
// commit, plus a working clone to make further commits in.
function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rebase-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const remote = path.join(root, 'remote.git');
  const work = path.join(root, 'work');
  git(root, 'init', '-q', '--bare', '-b', 'main', remote);
  git(root, 'init', '-q', '-b', 'main', work);
  commit(work, 'a', 'a\n', 'initial');
  git(work, 'checkout', '-q', '-b', 'feature');
  const head = commit(work, 'b', 'b\n', 'add b\n\nSigned-off-by: Jane Doe <jane@example.com>');
  git(work, 'push', '-q', remote, 'main', 'feature');
  git(work, 'checkout', '-q', 'main');
  const run = (overrides = {}) => rebaseBranch({
    dir: fs.mkdtempSync(path.join(root, 'job-')),
    fetchUrl: remote,
    pushUrl: remote,
    baseBranch: 'main',
    fetchRef: 'refs/heads/feature',
    headBranch: 'feature',
    headSha: head,
    ...overrides,
  });
  return { remote, work, head, run };
}

test('clean rebase keeps author and trailers', (t) => {
  const { remote, work, run } = setup(t);
  const base = commit(work, 'c', 'c\n', 'add c');
  git(work, 'push', '-q', remote, 'main');

  const result = run();
  assert.equal(result.status, 'rebased');
  assert.equal(result.base, base);
  assert.equal(git(remote, 'rev-parse', 'feature'), result.rebased);
  assert.equal(git(remote, 'rev-parse', 'feature~1'), base);
  assert.equal(git(remote, 'log', '-1', '--format=%an <%ae>', 'feature'), AUTHOR);
  assert.match(git(remote, 'log', '-1', '--format=%B', 'feature'), /Signed-off-by: Jane Doe/);
  assert.equal(git(remote, 'log', '-1', '--format=%cn', 'feature'), 'github-actions[bot]');
});

test('conflict aborts and pushes nothing', (t) => {
  const { remote, work, head, run } = setup(t);
  commit(work, 'b', 'other\n', 'conflicting b');
  git(work, 'push', '-q', remote, 'main');

  const result = run();
  assert.equal(result.status, 'conflict');
  assert.deepEqual(result.files, ['b']);
  assert.equal(git(remote, 'rev-parse', 'feature'), head);
});

test('already up to date pushes nothing', (t) => {
  const { remote, head, run } = setup(t);
  const result = run();
  assert.equal(result.status, 'up-to-date');
  assert.equal(git(remote, 'rev-parse', 'feature'), head);
});

test('lease refuses to overwrite a concurrent push', (t) => {
  const { remote, work, head, run } = setup(t);
  commit(work, 'c', 'c\n', 'add c');
  git(work, 'push', '-q', remote, 'main');
  // The pull ref still names the head observed at the start, while the
  // branch itself has since moved on.
  git(remote, 'update-ref', 'refs/pull/1/head', head);
  git(work, 'checkout', '-q', 'feature');
  const moved = commit(work, 'd', 'd\n', 'concurrent push');
  git(work, 'push', '-q', remote, 'feature');

  const result = run({ fetchRef: 'refs/pull/1/head' });
  assert.equal(result.status, 'lease');
  assert.equal(git(remote, 'rev-parse', 'feature'), moved);
});

test('head that moved before fetching is not rebased', (t) => {
  const { remote, run } = setup(t);
  const before = git(remote, 'rev-parse', 'feature');
  const result = run({ headSha: '0'.repeat(40) });
  assert.equal(result.status, 'moved');
  assert.equal(git(remote, 'rev-parse', 'feature'), before);
});

test('recognizes the command', () => {
  for (const body of ['/rebase', ' /rebase \n', '/rebase\r\nplease']) {
    assert.ok(isRebaseCommand(body), JSON.stringify(body));
  }
  for (const body of ['', null, '/rebase now', 'please\n/rebase', '/rebased']) {
    assert.ok(!isRebaseCommand(body), JSON.stringify(body));
  }
});
