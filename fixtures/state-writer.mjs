import { createInterface } from 'node:readline';
import { createSessionStore } from '../src/session-store.mjs';
import { randomUUID } from 'node:crypto';
const [root, key, mode] = process.argv.slice(2);
const out = (value) => process.stdout.write(JSON.stringify(value) + '\n');
let resume;
const store = createSessionStore(root, {
  fault: async (event) => {
    if (mode === 'pause-record' && event.point === 'before_pending_replace') {
      out({ paused: true });
      await new Promise((resolve) => (resume = resolve));
    }
  }
});
const handle = await store.open(key);
const operation = {
  version: 1,
  id: randomUUID(),
  sessionId: randomUUID(),
  phase: 'submitting',
  receipts: []
};
await handle.reserve(operation);
out({ ready: true, operation });
const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  const command = JSON.parse(line);
  if (command.action === 'record')
    void handle.record({ ...operation, comment: 'written by owner' }).then(
      () => out({ recorded: true }),
      (e) => out({ error: e.code })
    );
  if (command.action === 'resume') resume?.();
  if (command.action === 'retire') {
    await handle.retire(operation);
    out({ retired: true });
  }
  if (command.action === 'exit') process.exit(0);
}
