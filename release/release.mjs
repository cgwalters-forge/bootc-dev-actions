#!/usr/bin/env node
// Release-PR flow for the reusable release workflow; see README.md for the
// hook contract. Usage: release.mjs prepare|publish, run from the root of a
// full clone of the caller's repository, configured through the environment.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Marks a body we generated, with a hash of the notes below it. A body whose
// notes no longer match the hash was edited by a maintainer and is kept.
// The web editor saves bodies with CRLF line endings.
const MARKER_RE = /^<!-- release-notes-generated sha256=([0-9a-f]{64}) -->\r?\n/;
const BOT_NAME = 'github-actions[bot]';
const BOT_EMAIL = '41898282+github-actions[bot]@users.noreply.github.com';
// Kept out of the hooks' environment so tools there don't pick them up by
// default. This is not a boundary: hooks run in the same job and are trusted.
const HOOK_ENV_DENY = ['GITHUB_TOKEN', 'RELEASE_IMMUTABILITY_TOKEN'];

function env(name, fallback) {
  const v = process.env[name];
  if (v) return v;
  if (fallback !== undefined) return fallback;
  throw new Error(`missing required environment variable ${name}`);
}

const cfg = {
  api: env('GITHUB_API_URL'),
  token: env('GITHUB_TOKEN'),
  repo: env('GITHUB_REPOSITORY'),
  base: env('RELEASE_BASE'),
  prefix: env('RELEASE_TAG_PREFIX', 'v'),
  branch: env('RELEASE_BRANCH', 'release-pr'),
  label: env('RELEASE_LABEL', 'release'),
};

function log(msg) {
  console.log(`release: ${msg}`);
}

async function gh(method, path, { body, token = cfg.token, allow = [], url } = {}) {
  const res = await fetch(url ?? `${cfg.api}${path}`, {
    method,
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`,
      'x-github-api-version': '2022-11-28',
      ...(body instanceof Buffer
        ? { 'content-type': 'application/octet-stream' }
        : body ? { 'content-type': 'application/json' } : {}),
    },
    body: body instanceof Buffer || body === undefined ? body : JSON.stringify(body),
  });
  if (allow.includes(res.status)) return { status: res.status, data: null };
  if (!res.ok) {
    throw new Error(`${method} ${path ?? url}: HTTP ${res.status}: ${await res.text()}`);
  }
  return { status: res.status, data: res.status === 204 ? null : await res.json() };
}

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8' }).trim();
}

// Pushes with the token in git's environment rather than its arguments, which
// would show up in error messages.
function gitPush(...args) {
  const auth = Buffer.from(`x-access-token:${cfg.token}`).toString('base64');
  execFileSync('git', ['push', ...args], {
    stdio: 'inherit',
    env: {
      ...process.env,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.extraheader',
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${auth}`,
    },
  });
}

function tryGit(...args) {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: 'pipe' }).trim();
  } catch {
    return null;
  }
}

// Runs a hook command; returns its stdout when capture is set, else shows it.
function runHook(name, command, extraEnv, capture = false) {
  const hookEnv = { ...process.env, ...extraEnv };
  for (const k of HOOK_ENV_DENY) delete hookEnv[k];
  log(`running ${name} hook`);
  return execFileSync('bash', ['-euo', 'pipefail', '-c', command], {
    env: hookEnv,
    encoding: 'utf8',
    stdio: ['ignore', capture ? 'pipe' : 'inherit', 'inherit'],
  });
}

function readVersion(extraEnv) {
  const out = runHook('version', env('RELEASE_VERSION_COMMAND'), extraEnv, true).trim();
  if (!out || /\s/.test(out)) throw new Error(`version hook printed ${JSON.stringify(out)}, expected one version`);
  return out;
}

// Fails unless the settings API says immutable releases are enabled. Reading
// it needs Administration read, hence the separate token used only here.
async function requireImmutable() {
  const token = process.env.RELEASE_IMMUTABILITY_TOKEN || cfg.token;
  let res;
  try {
    res = await gh('GET', `/repos/${cfg.repo}/immutable-releases`, { token, allow: [404] });
  } catch (e) {
    throw new Error(`cannot read the immutable releases setting (does immutability-token have Administration read?): ${e.message}`);
  }
  if (res.status === 404 || res.data?.enabled !== true) {
    throw new Error(`immutable releases are not enabled for ${cfg.repo}, or the immutability App is not installed on it`);
  }
}

function sha256(s) {
  return createHash('sha256').update(s).digest('hex');
}

function markBody(notes) {
  return `<!-- release-notes-generated sha256=${sha256(notes)} -->\n${notes}`;
}

function isUntouched(body) {
  const m = MARKER_RE.exec(body ?? '');
  return m !== null && sha256(body.slice(m[0].length)) === m[1];
}

function stripMarker(body) {
  return (body ?? '').replace(MARKER_RE, '');
}

async function prepare() {
  await requireImmutable();
  const head = git('rev-parse', 'HEAD');
  const prevTag = tryGit('describe', '--tags', '--abbrev=0', '--match', `${cfg.prefix}*`, 'HEAD');
  if (prevTag && git('rev-list', '--count', `${prevTag}..HEAD`) === '0') {
    log(`nothing new since ${prevTag}`);
    return;
  }

  git('checkout', '-B', cfg.branch);
  const hookEnv = { RELEASE_PREVIOUS_TAG: prevTag ?? '' };
  runHook('bump', env('RELEASE_BUMP_COMMAND'), hookEnv);
  const version = readVersion(hookEnv);
  const tag = `${cfg.prefix}${version}`;
  if (tryGit('rev-parse', '--verify', '--quiet', `refs/tags/${tag}`)) {
    throw new Error(`tag ${tag} already exists; the bump hook did not change the version`);
  }
  git('add', '--all');
  if (!git('status', '--porcelain')) throw new Error('the bump hook changed nothing');
  git('-c', `user.name=${BOT_NAME}`, '-c', `user.email=${BOT_EMAIL}`, 'commit', '--quiet', '-m', `Release ${tag}`);
  // An identical push would only restart the PR's CI, which waits for approval.
  const remote = `refs/remotes/origin/${cfg.branch}`;
  if (tryGit('rev-parse', `${remote}^`) === head && git('rev-parse', `${remote}^{tree}`) === git('rev-parse', 'HEAD^{tree}')) {
    log(`${cfg.branch} is up to date`);
  } else {
    gitPush('--quiet', '--force', 'origin', `HEAD:refs/heads/${cfg.branch}`);
  }

  const { data: notes } = await gh('POST', `/repos/${cfg.repo}/releases/generate-notes`, {
    body: {
      tag_name: tag,
      target_commitish: head,
      ...(prevTag ? { previous_tag_name: prevTag } : {}),
    },
  });
  const body = markBody(notes.body);
  const title = `Release ${tag}`;
  const owner = cfg.repo.split('/')[0];
  const { data: open } = await gh('GET', `/repos/${cfg.repo}/pulls?state=open&base=${encodeURIComponent(cfg.base)}&head=${encodeURIComponent(`${owner}:${cfg.branch}`)}`);
  if (open.length === 0) {
    const { data: pr } = await gh('POST', `/repos/${cfg.repo}/pulls`, {
      body: { title, body, head: cfg.branch, base: cfg.base, draft: true },
    });
    await gh('POST', `/repos/${cfg.repo}/issues/${pr.number}/labels`, { body: { labels: [cfg.label] } });
    log(`opened draft release PR #${pr.number} for ${tag}`);
    return;
  }
  const pr = open[0];
  if (isUntouched(pr.body)) {
    await gh('PATCH', `/repos/${cfg.repo}/pulls/${pr.number}`, { body: { title, body } });
    log(`refreshed release PR #${pr.number} for ${tag}`);
  } else {
    await gh('PATCH', `/repos/${cfg.repo}/pulls/${pr.number}`, { body: { title } });
    console.log(`::warning::release PR #${pr.number} notes were edited and are kept; check them against the changes up to ${head}`);
  }
}

async function findReleasePR(sha) {
  const { data: pulls } = await gh('GET', `/repos/${cfg.repo}/commits/${sha}/pulls`);
  return pulls.find((p) => p.merged_at && p.base.ref === cfg.base
    && p.head.ref === cfg.branch && p.head.repo?.full_name === cfg.repo
    && p.labels.some((l) => l.name === cfg.label));
}

async function ensureTag(tag, sha) {
  const { data: ref } = await gh('GET', `/repos/${cfg.repo}/git/ref/tags/${encodeURIComponent(tag)}`, { allow: [404] });
  if (ref) {
    let target = ref.object;
    if (target.type === 'tag') ({ data: { object: target } } = await gh('GET', `/repos/${cfg.repo}/git/tags/${target.sha}`));
    if (target.sha !== sha) throw new Error(`tag ${tag} already points at ${target.sha}, not ${sha}; tags never move`);
    log(`tag ${tag} already at ${sha}`);
    return;
  }
  await gh('POST', `/repos/${cfg.repo}/git/refs`, { body: { ref: `refs/tags/${tag}`, sha } });
  log(`tagged ${sha} as ${tag}`);
}

async function uploadAssets(release, dir) {
  const files = readdirSync(dir).filter((f) => statSync(join(dir, f)).isFile());
  const uploadUrl = release.upload_url.replace(/\{.*\}$/, '');
  // A retry rebuilt the assets; drop everything an earlier attempt uploaded,
  // since the published release can't be changed.
  for (const old of release.assets ?? []) {
    await gh('DELETE', `/repos/${cfg.repo}/releases/assets/${old.id}`);
  }
  for (const name of files) {
    await gh('POST', null, { url: `${uploadUrl}?name=${encodeURIComponent(name)}`, body: readFileSync(join(dir, name)) });
    log(`attached ${name}`);
  }
}

async function publish() {
  const sha = env('GITHUB_SHA');
  const pr = await findReleasePR(sha);
  if (!pr) {
    log(`${sha} is not a merged release PR`);
    return;
  }
  await requireImmutable();
  const version = readVersion({});
  const tag = `${cfg.prefix}${version}`;
  await ensureTag(tag, sha);

  const notes = stripMarker(pr.body);
  const { data: releases } = await gh('GET', `/repos/${cfg.repo}/releases?per_page=100`);
  let release = releases.find((r) => r.tag_name === tag);
  if (release && !release.draft) {
    log(`release ${tag} is already published`);
    return;
  }
  if (release) {
    ({ data: release } = await gh('PATCH', `/repos/${cfg.repo}/releases/${release.id}`, { body: { body: notes } }));
  } else {
    ({ data: release } = await gh('POST', `/repos/${cfg.repo}/releases`, {
      body: { tag_name: tag, target_commitish: sha, name: tag, body: notes, draft: true },
    }));
  }

  const assetsDir = mkdtempSync(join(tmpdir(), 'release-assets-'));
  const hookEnv = { RELEASE_TAG: tag, RELEASE_VERSION: version, RELEASE_ASSETS_DIR: assetsDir };
  if (process.env.RELEASE_PACKAGE_COMMAND) runHook('package', process.env.RELEASE_PACKAGE_COMMAND, hookEnv);
  if (process.env.RELEASE_PUBLISH_COMMAND) runHook('publish', process.env.RELEASE_PUBLISH_COMMAND, hookEnv);
  await uploadAssets(release, assetsDir);
  await gh('PATCH', `/repos/${cfg.repo}/releases/${release.id}`, { body: { draft: false } });
  log(`published release ${tag}`);
}

const commands = { prepare, publish };
const cmd = commands[process.argv[2]];
if (!cmd) {
  console.error('usage: release.mjs prepare|publish');
  process.exit(2);
}
try {
  await cmd();
} catch (e) {
  console.error(`::error::${e.message}`);
  process.exit(1);
}
