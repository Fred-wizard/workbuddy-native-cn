import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {createNativeBridge} from '../src/native.mjs';

const fixture = fileURLToPath(new URL('../fixtures/cli-tool-round.mjs', import.meta.url));
const auth = {type: 'oauth', domain: 'copilot.tencent.com', access: 'fixture'};
const url = 'https://example.invalid/v1/chat/completions';
const tools = [{type: 'function', function: {name: 'read_marker', parameters: {type: 'object', properties: {}}}}];

test('a DSH tool result with surrounding user context resumes the same CLI turn', {timeout: 12_000}, async () => {
  let launches = 0;
  const bridge = createNativeBridge('workbuddy', {cli: () => {launches++; return fixture;}});
  const messages = [{role: 'user', content: 'Call read_marker.'}];
  async function request(scope = 'original', input = messages) {
    const response = await bridge(url, {
      headers: {'x-magpie-workbuddy-session': scope},
      body: JSON.stringify({model: 'auto', messages: input, tools}),
      signal: AbortSignal.timeout(6000),
    }, auth);
    const payload = await response.json();
    assert.equal(response.status, 200, JSON.stringify(payload.error));
    return payload.choices[0].message;
  }
  try {
    const assistant = await request();
    const id = assistant.tool_calls[0].id;
    const toolResult = {role: 'tool', tool_call_id: id, content: 'Tool result'};
    await assert.rejects(request('foreign', [...messages, assistant, toolResult]), {code: 'tool_result_mismatch'});
    messages.push(assistant, {role: 'user', content: 'Workspace notice'}, toolResult,
      {role: 'user', content: 'Context queued after the tool result'});
    const reply = await request();
    const {turn, value} = JSON.parse(reply.content);
    assert.equal(turn, 1);
    assert.equal(value.content[0].text, 'Tool result');
    const context = value.content.slice(1).map(part => part.text).join('\n');
    assert.match(context, /Workspace notice[\s\S]*Context queued after the tool result/);
    messages.push(reply, {role: 'user', content: 'Continue in the same session.'});
    assert.equal(JSON.parse((await request()).content).turn, 2);
    assert.equal(launches, 1);
  } finally {
    bridge.close();
  }
});

test('a tool round preserved in chat history can continue after a plugin restart', {timeout: 12_000}, async () => {
  const bridge = createNativeBridge('workbuddy', {cli: () => fixture});
  const toolId = 'call_previous';
  const messages = [
    {role: 'user', content: 'Run the tool.'},
    {role: 'assistant', content: null, tool_calls: [{id: toolId, type: 'function', function: {name: 'read_marker', arguments: '{}'}}]},
    {role: 'tool', tool_call_id: toolId, content: 'Previous tool output'},
    {role: 'user', content: 'New instruction after restarting the plugin'},
  ];
  const request = input => bridge(url, {
    headers: {'x-magpie-workbuddy-session': 'previous-chat'},
    body: JSON.stringify({model: 'auto', messages: input, tools}),
    signal: AbortSignal.timeout(6000),
  }, auth);
  try {
    await assert.rejects(request([messages[0], messages[2], messages[3]]), {code: 'tool_result_mismatch'});
    const payload = await (await request(messages)).json();
    const reply = payload.choices[0].message;
    assert.equal(reply.tool_calls, undefined);
    const {transcript} = JSON.parse(reply.content);
    assert.match(transcript, /Earlier actions are historical/);
    assert.match(transcript, /Previous tool output/);
    assert.match(transcript, /New instruction after restarting the plugin/);
  } finally {
    bridge.close();
  }
});
