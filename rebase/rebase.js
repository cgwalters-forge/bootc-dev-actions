#!/usr/bin/env node
// Rebase a pull request onto its base branch when a maintainer comments
// `/rebase`. See README.md in this directory.
//
// This runs in the base repository's context with a write token, so it must
// never execute pull request content: git runs with no system or global
// config, hooks disabled and filter drivers turned off, and nothing else in
// the tree is run.
'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const COMMAND = '/rebase';
const WRITE_ROLES = new Set(['admin', 'maintain', 'write']);
const MAX_LISTED_FILES = 20;
const COMMITTER_NAME = 'github-actions[bot]';
const COMMITTER_EMAIL = '41898282+github-actions[bot]@users.noreply.github.com';
const BASE_REF = 'refs/rebase/base';
const HEAD_REF = 'refs/rebase/head';

// Environment for every git command: ignore the runner's system and global
// config (which may define LFS or other filter drivers) and fix the committer.
// Authors, messages and trailers are kept by rebase as they are.
function gitEnv(extra = {}) {
  return {
    PATH: process.env.PATH,
    HOME: os.tmpdir(),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_LFS_SKIP_SMUDGE: '1',
    GIT_COMMITTER_NAME: COMMITTER_NAME,
    GIT_COMMITTER_EMAIL: COMMITTER_EMAIL,
    ...extra,
  };
}

function git(dir, args, { env = {}, check = true } = {}) {
  const r = spawnSync('git', ['-C', dir, ...args], {
    env: gitEnv(env),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error) throw r.error;
  if (check && r.status !== 0) {
    throw new Error(`git ${args[0]} failed (exit ${r.status}): ${r.stderr.trim()}`);
  }
  return r;
}

// Pass credentials through environment config so they appear neither in argv
// nor in the repository's config file.
function authEnv(token) {
  if (!token) return {};
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.extraHeader',
    GIT_CONFIG_VALUE_0: `Authorization: basic ${basic}`,
  };
}

// Rebase `fetchRef` (expected to be at `headSha`) from `fetchUrl` onto
// `baseBranch`, then push the result to `headBranch` on `pushUrl` with a lease
// on `headSha`. Returns { status, ... } with status one of: rebased,
// up-to-date, moved, conflict, lease, push-failed.
function rebaseBranch({ dir, fetchUrl, pushUrl, baseBranch, fetchRef, headBranch, headSha, token }) {
  const auth = authEnv(token);
  git(dir, ['init', '-q']);
  const config = [
    ['core.hooksPath', '/dev/null'],
    ['core.attributesFile', '/dev/null'],
    ['core.fsmonitor', 'false'],
    ['submodule.recurse', 'false'],
    ['commit.gpgSign', 'false'],
  ];
  for (const [key, value] of config) git(dir, ['config', key, value]);
  // info/attributes takes precedence over in-tree .gitattributes, so this
  // turns off any filter a pull request names, LFS included.
  fs.writeFileSync(path.join(dir, '.git', 'info', 'attributes'), '* -filter\n');

  git(dir, ['fetch', '-q', '--no-tags', fetchUrl,
    `+refs/heads/${baseBranch}:${BASE_REF}`, `+${fetchRef}:${HEAD_REF}`], { env: auth });
  const fetched = git(dir, ['rev-parse', HEAD_REF]).stdout.trim();
  if (fetched !== headSha) return { status: 'moved', fetched };
  const base = git(dir, ['rev-parse', BASE_REF]).stdout.trim();
  if (git(dir, ['merge-base', '--is-ancestor', BASE_REF, HEAD_REF], { check: false }).status === 0) {
    return { status: 'up-to-date', base };
  }

  git(dir, ['checkout', '-q', '--detach', HEAD_REF]);
  const rebase = git(dir, ['rebase', '-q', BASE_REF], { check: false });
  if (rebase.status !== 0) {
    const files = git(dir, ['diff', '--name-only', '--diff-filter=U', '-z'], { check: false })
      .stdout.split('\0').filter(Boolean);
    git(dir, ['rebase', '--abort'], { check: false });
    return { status: 'conflict', base, files, error: rebase.stderr.trim() };
  }
  const rebased = git(dir, ['rev-parse', 'HEAD']).stdout.trim();

  const push = git(dir, ['push', '-q', '--porcelain',
    `--force-with-lease=refs/heads/${headBranch}:${headSha}`,
    pushUrl, `HEAD:refs/heads/${headBranch}`], { env: auth, check: false });
  if (push.status !== 0) {
    if (/stale info/.test(push.stdout + push.stderr)) return { status: 'lease', base, rebased };
    console.error(`git push failed (exit ${push.status}): ${push.stderr.trim()}`);
    return { status: 'push-failed', base, rebased };
  }
  return { status: 'rebased', base, rebased };
}

function isRebaseCommand(body) {
  const firstLine = (body || '').trim().split(/\r?\n/, 1)[0];
  return firstLine.trim() === COMMAND;
}

// Quote a path or branch name for a Markdown code span. These come from PR
// content, so control characters (newlines would end the span and let the
// name inject Markdown or mentions) are replaced and backticks out-fenced.
function codeSpan(name) {
  const s = name.replace(/[\x00-\x1f\x7f]/g, '�');
  const fence = '`'.repeat((s.match(/`+/g) || ['']).reduce((a, b) => Math.max(a, b.length), 0) + 1);
  return `${fence} ${s} ${fence}`;
}

function describe(result, pr) {
  const short = (sha) => sha.slice(0, 12);
  switch (result.status) {
    case 'rebased':
      return `Rebased onto ${codeSpan(pr.base.ref)} (${short(result.base)}); new head is ${short(result.rebased)}.`;
    case 'up-to-date':
      return `Already up to date with ${codeSpan(pr.base.ref)}; nothing pushed.`;
    case 'moved':
      return 'The pull request head changed while starting; nothing pushed. Comment `/rebase` again.';
    case 'lease':
      return 'The branch was pushed to while rebasing; nothing pushed. Comment `/rebase` again.';
    case 'push-failed':
      return `Rebased, but pushing to ${pr.head.repo.full_name} failed; ` +
        'the token may lack write access there. See the workflow run log.';
    case 'conflict': {
      const listed = result.files.slice(0, MAX_LISTED_FILES).map((f) => `- ${codeSpan(f)}`);
      if (result.files.length > MAX_LISTED_FILES) {
        listed.push(`- and ${result.files.length - MAX_LISTED_FILES} more`);
      }
      return [`Rebasing onto ${codeSpan(pr.base.ref)} conflicts; nothing pushed. ` +
        'This rebase needs a human or an agent.', '', ...listed].join('\n');
    }
    default:
      throw new Error(`unknown status ${result.status}`);
  }
}

function makeApi(token) {
  const apiUrl = process.env.GITHUB_API_URL || 'https://api.github.com';
  return async (method, route, body) => {
    const res = await fetch(`${apiUrl}${route}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'bootc-dev-actions-rebase',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${method} ${route}: HTTP ${res.status} ${await res.text()}`);
    return res.status === 204 ? null : res.json();
  };
}

async function main() {
  const token = process.env.INPUT_TOKEN;
  if (!token) throw new Error('token input is empty');
  const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  if (process.env.GITHUB_EVENT_NAME !== 'issue_comment' || event.action !== 'created'
    || !event.issue?.pull_request || !isRebaseCommand(event.comment?.body)) {
    console.log('Not a /rebase comment on a pull request; nothing to do.');
    return;
  }

  const api = makeApi(token);
  const repo = event.repository.full_name;
  const number = event.issue.number;
  const commentId = event.comment.id;
  const login = event.comment.user.login;
  const server = process.env.GITHUB_SERVER_URL || 'https://github.com';
  const runUrl = `${server}/${repo}/actions/runs/${process.env.GITHUB_RUN_ID}`;
  const react = (content) => api('POST', `/repos/${repo}/issues/comments/${commentId}/reactions`, { content });
  const reply = (text) => api('POST', `/repos/${repo}/issues/${number}/comments`, { body: `@${login} ${text}` });

  // A lookup failure (e.g. a login the endpoint does not resolve) counts as
  // no permission.
  const perm = await api('GET', `/repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`)
    .catch((e) => {
      console.error(e.message);
      return {};
    });
  if (!WRITE_ROLES.has(perm.role_name) && !WRITE_ROLES.has(perm.permission)) {
    await react('-1');
    await reply('`/rebase` needs write permission on this repository.');
    return;
  }
  await react('eyes');

  try {
    const pr = await api('GET', `/repos/${repo}/pulls/${number}`);
    const headRepo = pr.head.repo?.full_name;
    let refusal = null;
    if (pr.state !== 'open') refusal = 'This pull request is not open; nothing to rebase.';
    else if (!headRepo) refusal = 'The head repository of this pull request no longer exists.';
    else if (headRepo !== repo && !pr.maintainer_can_modify) {
      refusal = `The head branch is in ${headRepo} and the pull request does not allow edits by maintainers.`;
    } else if (headRepo === repo) {
      // A PR's head can be any branch of this repository. Without this, a
      // commenter with write permission could have the action's token, which
      // may bypass branch protection, force-push the default or a protected
      // branch.
      const branch = await api('GET', `/repos/${repo}/branches/${encodeURIComponent(pr.head.ref)}`);
      if (pr.head.ref === pr.base.repo.default_branch || branch.protected) {
        refusal = `The head branch ${codeSpan(pr.head.ref)} is the default or a protected branch; not force-pushing it.`;
      }
    }
    if (refusal) {
      await react('confused');
      await reply(refusal);
      return;
    }

    const dir = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'rebase-'));
    let result;
    try {
      result = rebaseBranch({
        dir,
        fetchUrl: `${server}/${repo}.git`,
        pushUrl: `${server}/${headRepo}.git`,
        baseBranch: pr.base.ref,
        fetchRef: `refs/pull/${number}/head`,
        headBranch: pr.head.ref,
        headSha: pr.head.sha,
        token,
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    console.log(`Result: ${result.status}`);
    await react(['rebased', 'up-to-date'].includes(result.status) ? '+1' : 'confused');
    await reply(describe(result, pr));
  } catch (e) {
    await react('confused').catch(() => {});
    await reply(`Rebase failed; see ${runUrl}`).catch(() => {});
    throw e;
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`::error::${e.message}`);
    process.exit(1);
  });
}

module.exports = { rebaseBranch, isRebaseCommand, describe };
