import {randomUUID} from 'node:crypto';
import {mkdir, readFile, rename, unlink, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

export function createSessionStore(root) {
  async function read(path) {
    try {
      return JSON.parse(await readFile(path, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  async function replace(path, state) {
    const temp = `${path}.${randomUUID()}.tmp`;
    await writeFile(temp, JSON.stringify(state), {flag: 'wx', mode: 0o600});
    try { await rename(temp, path); }
    finally { await unlink(temp).catch(() => {}); }
  }

  return {
    async open(key) {
      const dir = join(root,key);
      await mkdir(dir, {recursive: true, mode: 0o700});
      const complete = join(dir,'complete.json');
      const pending = join(dir,'pending.json');
      // Read pending first so an operation being committed cannot appear complete
      // until the completion record is present.
      const inFlight = await read(pending);
      const cancelled = await read(join(dir,'cancelled.json'));
      const saved = inFlight ? null : await read(complete);
      const checkpoint = saved?.sessionId===cancelled?.sessionId ? null : saved;
      return {
        dir, inFlight, checkpoint,
        reserve: operation => writeFile(pending, JSON.stringify(operation), {flag:'wx', mode:0o600}),
        record: operation => replace(pending, operation),
        release: () => unlink(pending),
        async cancel(operation) {
          const current=await read(pending);
          if(current?.id!==operation.id||current.phase!=='submitting'||current.tools?.length||current.receipts?.length) return;
          await replace(join(dir,'cancelled.json'),{...current,phase:'cancelled_before_tools'});
          await unlink(pending);
        },
        async finish(state) {
          await replace(complete, state);
          await unlink(pending);
        },
      };
    },
  };
}
