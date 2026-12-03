import {createInterface} from 'node:readline';

const [endpoint, authorization] = process.argv.slice(2);
const input = createInterface({input:process.stdin});
delete process.env.CODEBUDDY_AUTH_TOKEN;
delete process.env.CODEBUDDY_API_KEY;

input.on('line', async line => {
  let item;
  try { item = JSON.parse(line); } catch { return; }
  if (item.id == null) return;
  try {
    if (item.method === 'initialize') {
      return reply(item.id, {protocolVersion:item.params.protocolVersion,
        capabilities:{tools:{}},serverInfo:{name:'magpie-relay',version:'1.0.0'}});
    }
    if (item.method === 'ping') return reply(item.id, {});
    if (!['tools/list','tools/call'].includes(item.method)) {
      return respond(item.id, {error:{code:-32601,message:'Unsupported MCP method'}});
    }
    const result = await fetch(endpoint, {
      method:'POST', headers:{authorization, 'content-type':'application/json'},
      body:JSON.stringify({method:item.method,params:item.params}),
    });
    if (!result.ok) throw Error('Tool relay is unavailable');
    reply(item.id, await result.json());
  } catch {
    respond(item.id,{error:{code:-32603,message:'Tool relay is unavailable'}});
  }
});
function reply(id,result){respond(id,{result});}
function respond(id,body){process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,...body})+'\n');}
