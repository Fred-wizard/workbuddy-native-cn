import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createSessionStore } from '../src/session-store.mjs';
const fixture = fileURLToPath(new URL('../fixtures/state-writer.mjs', import.meta.url));
const binaries = [
  process.execPath,
  ...(process.env.MAGPIE_TEST_BUN ? [process.env.MAGPIE_TEST_BUN] : [])
];
function start(bin, args) {
  const child = spawn(bin, [fixture, ...args], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });
  const queued = [],
    wait = [];
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    const value = JSON.parse(line);
    const next = wait.shift();
    if (next) next(value);
    else queued.push(value);
  });
  return {
    child,
    next: () =>
      queued.length
        ? Promise.resolve(queued.shift())
        : new Promise((resolve) => wait.push(resolve)),
    send: (action) => child.stdin.write(JSON.stringify({ action }) + '\n')
  };
}
for (const bin of binaries)
  test(
    `cross-process guard holds condition and replace together with ${bin === process.execPath ? 'Node' : 'candidate runtime'}`,
    { timeout: 15000 },
    async (t) => {
      const root = await mkdtemp(join(tmpdir(), 'wb-writer-process-'));
      const worker = start(bin, [root, 'chat', 'pause-record']);
      t.after(async () => {
        worker.child.kill();
        await rm(root, { recursive: true, force: true, maxRetries: 5 });
      });
      const first = await worker.next();
      assert.equal(first.ready, true);
      worker.send('record');
      assert.equal((await worker.next()).paused, true);
      let opened = false;
      const contender = createSessionStore(root)
        .open('chat')
        .then((value) => {
          opened = true;
          return value;
        });
      await delay(100);
      assert.equal(
        opened,
        false,
        'A second process must not enter while the first is between its check and replace.'
      );
      worker.send('resume');
      assert.equal((await worker.next()).recorded, true);
      const second = await contender;
      assert.equal(
        await second.release(first.operation),
        false,
        'A foreign live writer cannot release this operation.'
      );
      assert.equal(
        JSON.parse(await readFile(join(root, 'chat', 'pending.json'), 'utf8')).id,
        first.operation.id
      );
    }
  );
if (process.platform === 'win32')
  test(
    'kill inside a guarded write releases the kernel gate and preserves the interrupted operation',
    { timeout: 12000 },
    async (t) => {
      const root = await mkdtemp(join(tmpdir(), 'wb-dead-writer-'));
      const worker = start(process.execPath, [root, 'chat', 'pause-record']);
      t.after(async () => {
        worker.child.kill();
        await rm(root, { recursive: true, force: true, maxRetries: 5 });
      });
      const first = await worker.next();
      worker.send('record');
      assert.equal((await worker.next()).paused, true);
      const ended = once(worker.child, 'exit');
      worker.child.kill();
      await ended;
      const store = createSessionStore(root);
      const snapshot = await store.inspect('chat');
      assert.equal(snapshot.operation.id, first.operation.id);
      const handle = await store.open('chat');
      assert.equal(handle.inFlight.id, first.operation.id);
      await assert.rejects(handle.record({ ...first.operation, comment: 'stale' }), {
        code: 'stale_generation'
      });
    }
  );
