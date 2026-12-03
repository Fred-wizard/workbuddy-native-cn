import {randomUUID} from 'node:crypto';
import {mkdir, readFile, rename, unlink, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

const pendingTasks=new Map();
function serialize(path,action) {
  const prior=pendingTasks.get(path)??Promise.resolve();
  const current=prior.catch(()=>{}).then(action);
  pendingTasks.set(path,current);
  return current.finally(()=>{if(pendingTasks.get(path)===current)pendingTasks.delete(path);});
}

const sameOperation=(current,operation)=>typeof operation?.id==='string'&&!!operation.id
  &&typeof operation.sessionId==='string'&&!!operation.sessionId
  &&current?.id===operation.id&&current.sessionId===operation.sessionId;
const beforeTools=operation=>operation?.phase==='submitting'
  &&Array.isArray(operation.receipts)&&operation.receipts.length===0
  &&(operation.tools===undefined||Array.isArray(operation.tools)&&operation.tools.length===0);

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
      const complete = join(dir,'complete.json');
      const pending = join(dir,'pending.json');
      const failedPath=join(dir,'failed.json');
      return serialize(pending,async()=>{
        await mkdir(dir, {recursive: true, mode: 0o700});
        let inFlight = await read(pending);
        const cancelled = await read(join(dir,'cancelled.json'));
        const failed = await read(failedPath);
        const saved = await read(complete).catch(error=>{if(!inFlight)throw error;return null;});
        const committed=inFlight?.phase==='cli_finished'&&saved?.version===1
          &&sameOperation(inFlight,{id:saved.operationId,sessionId:saved.sessionId});
        const terminated=failed?.version===1&&failed.phase==='failed_before_tools'
          &&beforeTools(inFlight)&&sameOperation(inFlight,failed);
        const recovered=failed?.version===1&&failed.phase==='recovered_completed_tools'
          &&inFlight?.phase==='awaiting_tools'&&sameOperation(inFlight,failed)
          &&Array.isArray(inFlight.tools)&&JSON.stringify(inFlight.tools)===JSON.stringify(failed.tools);
        if(committed||terminated||recovered){await unlink(pending);inFlight=null;}
        const checkpoint=inFlight||saved?.sessionId===cancelled?.sessionId||saved?.sessionId===failed?.sessionId
          ? null : saved;
        return {
          dir, inFlight, checkpoint,
          reserve: operation => serialize(pending,()=>writeFile(pending, JSON.stringify(operation), {flag:'wx', mode:0o600})),
          record: operation => serialize(pending,async()=>{
            if(!sameOperation(await read(pending),operation))throw Error('WorkBuddy pending operation changed.');
            await replace(pending,operation);
          }),
          release: operation => serialize(pending,async()=>{
            if(operation&&!sameOperation(await read(pending),operation))return false;
            await unlink(pending);return true;
          }),
          cancel: operation => serialize(pending,async()=>{
            const current=await read(pending);
            if(!sameOperation(current,operation)||!beforeTools(current))return false;
            await replace(join(dir,'cancelled.json'),{...current,phase:'cancelled_before_tools'});
            await unlink(pending);return true;
          }),
          fail: (operation,errorCode) => serialize(pending,async()=>{
            const current=await read(pending);
            if(!sameOperation(current,operation)||!beforeTools(current))return false;
            await replace(failedPath,{...current,phase:'failed_before_tools',errorCode});
            await unlink(pending);return true;
          }),
          recoverTools: (operation,ids) => serialize(pending,async()=>{
            const current=await read(pending);
            const unique=new Set(ids);
            if(!sameOperation(current,operation)||current.phase!=='awaiting_tools'
              ||!Array.isArray(current.tools)||!ids.length||current.tools.length!==ids.length||unique.size!==ids.length
              ||new Set(current.tools).size!==ids.length
              ||!current.tools.every(id=>unique.has(id)))return false;
            await replace(failedPath,{...current,phase:'recovered_completed_tools',errorCode:'caller_confirmed_results'});
            await unlink(pending);return true;
          }),
          finish: state => serialize(pending,async()=>{
            const current=await read(pending);
            if(!sameOperation(current,{id:state.operationId,sessionId:state.sessionId}))throw Error('WorkBuddy pending operation changed.');
            await replace(complete, state);
            await unlink(pending);
          }),
        };
      });
    },
  };
}
