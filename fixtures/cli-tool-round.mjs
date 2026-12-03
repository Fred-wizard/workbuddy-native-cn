import {readFileSync} from 'node:fs';
import {createInterface} from 'node:readline';

const arg = name => process.argv[process.argv.indexOf(name) + 1];
const {mcpServers} = JSON.parse(readFileSync(arg('--mcp-config'), 'utf8'));
const [, endpoint, authorization] = mcpServers.relay.args;
const output = value => process.stdout.write(JSON.stringify(value) + '\n');
const read = createInterface({input: process.stdin});
output({type: 'system', subtype: 'init', model: arg('--model')});

let turns = 0;
for await (const line of read) {
  const input = JSON.parse(line);
  const turn = ++turns;
  const transcript = input.message.content[0]?.text;
  if (transcript?.includes('Earlier actions are historical.')) {
    output({type: 'result', subtype: 'success', result: JSON.stringify({turn, transcript})});
    continue;
  }
  if (turn === 1) {
    const result = await fetch(endpoint, {
      method: 'POST', headers: {authorization, 'content-type': 'application/json'},
      body: JSON.stringify({method: 'tools/call', params: {name: 'read_marker', arguments: {}}}),
    });
    const value = await result.json();
    output({type: 'result', subtype: 'success', result: JSON.stringify({turn, value})});
  } else {
    output({type: 'result', subtype: 'success', result: JSON.stringify({turn})});
  }
}
