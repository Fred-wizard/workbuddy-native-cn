import { createHash, randomUUID } from 'node:crypto';
import { createServer, createConnection } from 'node:net';
import { mkdir, readFile, writeFile, unlink, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const queues = new Map();
export class StateError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.status = 409;
  }
}
export function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return null;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'ESRCH' ? false : true;
  }
}
async function owner(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    return { unreadable: true };
  }
}
const pipeFor = (dir) =>
  '\\\\.\\pipe\\magpie-workbuddy-state-' +
  createHash('sha256').update(dir.toLowerCase()).digest('hex');
async function canonical(dir) {
  return (await realpath(dir)).replace(/^\\\\\?\\/, '');
}
export async function writerInfo(dir) {
  if (process.platform !== 'win32') {
    const current = await owner(join(dir, 'writer.lock'));
    return {
      mechanism: 'exclusive_file',
      owner: current,
      status: !current ? 'free' : alive(current.pid) === true ? 'held' : 'needs_operator_recovery',
      recoverySteps:
        current && alive(current.pid) !== true
          ? [
              'Stop provider writers.',
              'Verify the recorded PID has exited.',
              'Archive writer.lock while keeping pending and receipt files.',
              'Inspect before applying conditional recovery.'
            ]
          : []
    };
  }
  let path;
  try {
    path = pipeFor(await canonical(dir));
  } catch (e) {
    if (e.code === 'ENOENT') return { mechanism: 'named_pipe', held: false };
    throw e;
  }
  return new Promise((resolve) => {
    const socket = createConnection(path);
    let done = false;
    const finish = (held) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve({ mechanism: 'named_pipe', held });
    };
    socket.once('connect', () => finish(true));
    socket.once('error', (e) =>
      finish(e.code === 'ENOENT' || e.code === 'ECONNREFUSED' ? false : null)
    );
    socket.setTimeout(200, () => finish(null));
  });
}
async function kernelGate(dir, action) {
  const path = pipeFor(dir);
  let server;
  for (let i = 0; i < 250; i++) {
    server = createServer((socket) => socket.destroy());
    const error = await new Promise((resolve) => {
      server.once('error', resolve);
      server.listen(path, () => resolve(null));
    });
    if (!error) break;
    server.close(() => {});
    server = null;
    if (error.code !== 'EADDRINUSE') throw error;
    await delay(20);
  }
  if (!server)
    throw new StateError('native_session_busy', 'Another process is writing this chat state.');
  try {
    return await action();
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}
async function fileGate(dir, action) {
  const path = join(dir, 'writer.lock'),
    mine = { pid: process.pid, token: randomUUID() };
  let acquired = false;
  for (let i = 0; i < 100; i++) {
    try {
      await writeFile(path, JSON.stringify(mine), { flag: 'wx', mode: 0o600 });
      acquired = true;
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    const current = await owner(path);
    if (!current || alive(current.pid) !== true)
      throw new StateError(
        'storage_recovery_required',
        'The file writer lock has an unverified or dead owner. Stop writers and archive the lock before recovery; pending and receipt records must remain intact.'
      );
    await delay(20);
  }
  if (!acquired)
    throw new StateError('native_session_busy', 'Another process is writing this chat state.');
  try {
    return await action();
  } finally {
    if ((await owner(path))?.token === mine.token)
      await unlink(path).catch((e) => {
        if (e.code !== 'ENOENT') throw e;
      });
  }
}
export function withWriter(dir, action) {
  const queueKey=process.platform==='win32'?resolve(dir).toLowerCase():resolve(dir);
  const previous=queues.get(queueKey)??Promise.resolve();
  const current=previous.catch(()=>{}).then(async()=>{
    await mkdir(dir,{recursive:true,mode:0o700});
    const key=await canonical(resolve(dir));
    return process.platform==='win32'?kernelGate(key,action):fileGate(key,action);
  });
  queues.set(queueKey,current);
  return current.finally(()=>{if(queues.get(queueKey)===current)queues.delete(queueKey);});
}
