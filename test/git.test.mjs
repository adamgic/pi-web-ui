import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { setImmediate } from 'node:timers/promises';
import { readGitBranch, watchGitBranch } from '../src/git.mjs';

const result = (code, stdout = '', extra = {}) => ({ code, stdout, stderr: '', killed: false, truncated: false, ...extra });

test('Git lookup handles nested working directories, unborn branches and non-repositories', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pi-web-git-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = promisify(execFile);
  const repo = join(root, 'repo');
  await run('git', ['init', '-b', 'main', repo]);
  const cwd = join(repo, 'nested folder');
  await mkdir(cwd);
  const pi = { exec: async (command, args, options) => {
    try { return { ...result(0), ...await run(command, args, options) }; }
    catch (error) { return result(error.code, error.stdout); }
  } };
  assert.equal(await readGitBranch(pi, cwd), 'main');
  await run('git', ['symbolic-ref', 'HEAD', 'refs/heads/feature/sidebar'], { cwd });
  assert.equal(await readGitBranch(pi, cwd), 'feature/sidebar');
  assert.equal(await readGitBranch(pi, root), null);
});

test('detached HEAD is identified and execution failures do not leak stale branch names', async () => {
  const responses = [result(1), result(0, 'abc1234\n')];
  const calls = [];
  const pi = { exec: async (...args) => { calls.push(args); return responses.shift(); } };
  assert.equal(await readGitBranch(pi, '/project'), 'Detached HEAD (abc1234)');
  assert.equal(calls[0][0], 'git');
  assert.equal(calls[0][2].cwd, '/project');
  assert.equal(calls[0][2].timeout, 2000);
  assert.deepEqual(calls[1][1], ['--no-optional-locks', 'rev-parse', '--short', 'HEAD']);
  for (const response of [result(128), result(0, 'partial', { truncated: true }), result(0, 'partial', { killed: true })]) {
    assert.equal(await readGitBranch({ exec: async () => response }, '/project'), null);
  }
  assert.equal(await readGitBranch({ exec: async () => { throw new Error('Git unavailable'); } }, '/project'), null);
});

test('watcher refreshes external branch changes and cancels polling on shutdown', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let branch = 'main';
  const values = [];
  const stop = watchGitBranch({ exec: async () => result(0, branch) }, '/project', value => values.push(value));
  t.after(stop);
  await setImmediate();
  assert.deepEqual(values, ['main']);
  branch = 'feature/new';
  t.mock.timers.tick(5000);
  await setImmediate();
  assert.deepEqual(values, ['main', 'feature/new']);
  stop();
  t.mock.timers.tick(5000);
  await setImmediate();
  assert.equal(values.length, 2);
});

test('a stopped watcher ignores an in-flight reply from the previous session', async () => {
  let resolve;
  let signal;
  const values = [];
  const stop = watchGitBranch({ exec: (_command, _args, options) => {
    signal = options.signal;
    return new Promise(done => { resolve = done; });
  } }, '/old-project', value => values.push(value));
  stop();
  assert.equal(signal.aborted, true);
  resolve(result(0, 'stale-branch'));
  await setImmediate();
  assert.deepEqual(values, []);
});
