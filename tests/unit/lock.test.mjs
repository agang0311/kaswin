import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const lockModule = new URL('../web/lock.mjs', import.meta.url).href;
const workerCode = `
  const {acquireWalletLock} = await import(process.argv[1]);
  const dir = process.argv[2];
  let release;
  process.on('message', message => {
    if (message === 'acquire') {
      try {
        release = acquireWalletLock(dir, 'shared', 'offline test');
        process.send({type: 'acquired', pid: process.pid});
      } catch (error) {
        process.send({type: 'error', message: error.message});
      }
    } else if (message === 'release') {
      if (release) release();
      process.send({type: 'released'});
    }
  });
  process.send({type: 'ready'});
`;

function nextMessage(child) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      child.off('message', onMessage);
      child.off('error', onError);
      child.off('exit', onExit);
    };
    const onMessage = message => { cleanup(); resolve(message); };
    const onError = error => { cleanup(); reject(error); };
    const onExit = (code, signal) => {
      cleanup();
      reject(new Error(`lock worker exited before responding (code ${code}, signal ${signal})`));
    };
    child.once('message', onMessage);
    child.once('error', onError);
    child.once('exit', onExit);
  });
}

function setup(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'kaswin-lock-test-'));
  const children = [];
  t.after(async () => {
    await Promise.all(children.map(child => new Promise(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once('exit', resolve);
      child.kill('SIGKILL');
    })));
    rmSync(dir, {recursive: true, force: true});
  });
  const start = async () => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', workerCode, lockModule, dir], {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      cwd: fileURLToPath(new URL('.', import.meta.url)),
    });
    children.push(child);
    assert.deepEqual(await nextMessage(child), {type: 'ready'});
    return child;
  };
  return {dir, start};
}

async function request(child, command) {
  const response = nextMessage(child);
  child.send(command);
  return response;
}

test('concurrent processes have one winner and can reacquire after release', {timeout: 15000}, async t => {
  const {dir, start} = setup(t);
  const workers = await Promise.all(Array.from({length: 6}, () => start()));
  const results = await Promise.all(workers.map(worker => request(worker, 'acquire')));
  const winners = results.map((result, index) => result.type === 'acquired' ? index : -1).filter(index => index !== -1);
  assert.equal(winners.length, 1, JSON.stringify(results));
  for (const result of results.filter(result => result.type !== 'acquired')) {
    assert.equal(result.type, 'error');
    assert.match(result.message, /正被另一个运行占用/);
  }
  const lockFile = path.join(dir, '.wallet-shared.lock');
  assert.equal(JSON.parse(readFileSync(lockFile, 'utf8')).pid, results[winners[0]].pid);
  assert.deepEqual(await request(workers[winners[0]], 'release'), {type: 'released'});
  const nextWinner = workers.find((_, index) => index !== winners[0]);
  assert.equal((await request(nextWinner, 'acquire')).type, 'acquired');
  assert.deepEqual(await request(nextWinner, 'release'), {type: 'released'});
  assert.deepEqual(readdirSync(dir), []);
});

test('a fresh malformed lock is preserved and acquisition fails', {timeout: 15000}, async t => {
  const {dir, start} = setup(t);
  const worker = await start();
  const lockFile = path.join(dir, '.wallet-shared.lock');
  const corrupt = '{incomplete json';
  writeFileSync(lockFile, corrupt);
  const result = await request(worker, 'acquire');
  assert.equal(result.type, 'error');
  assert.match(result.message, /锁文件正在由另一进程写入/);
  assert.equal(readFileSync(lockFile, 'utf8'), corrupt);
  assert.deepEqual(readdirSync(dir), ['.wallet-shared.lock']);
});

test('an old malformed lock can be reclaimed', {timeout: 15000}, async t => {
  const {dir, start} = setup(t);
  const worker = await start();
  const lockFile = path.join(dir, '.wallet-shared.lock');
  writeFileSync(lockFile, '{broken');
  const old = new Date(Date.now() - 60_000);
  utimesSync(lockFile, old, old);
  const result = await request(worker, 'acquire');
  assert.equal(result.type, 'acquired');
  assert.equal(JSON.parse(readFileSync(lockFile, 'utf8')).pid, result.pid);
  assert.deepEqual(await request(worker, 'release'), {type: 'released'});
  assert.deepEqual(readdirSync(dir), []);
});
