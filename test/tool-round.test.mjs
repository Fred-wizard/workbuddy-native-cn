import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {createNativeBridge} from '../src/native.mjs';

const fixture = fileURLToPath(new URL('../fixtures/cli-tool-round.mjs', import.meta.url));
const auth = {type: 'oauth', domain: 'www.workbuddy.ai', access: 'fixture'};
const url = 'https://example.invalid/v1/chat/completions';
const tools = [{type: 'function', function: {name: 'read_marker', parameters: {type: 'object', properties: {}}}}];

test('a quota handoff uses completed tool output on the next account without executing the tool again', {timeout: 12_000}, async t => {
  let launches=0;
  const bridge=createNativeBridge('workbuddy-ai',{cli:()=>{launches++;return fixture;}});
  t.after(()=>bridge.close());
  const messages=[{role:'user',content:'Call read_marker.'}];
  const request=(credential,scope='quota-handoff')=>bridge(url,{
    headers:{'x-magpie-workbuddy-session':scope},
    body:JSON.stringify({model:'hy4flash-free',messages,tools}),
    signal:AbortSignal.timeout(6000),
  },credential);
  const first=(await (await request(auth)).json()).choices[0].message;
  messages.push(first,{role:'tool',tool_call_id:first.tool_calls[0].id,content:'QUOTA_AFTER_TOOL'});
  const backup={...auth,access:'backup'};
  await assert.rejects(request(backup),{code:'tool_result_mismatch'});
  assert.equal((await (await request(auth)).json()).error.code,'upstream_quota');
  await assert.rejects(request(backup,'other-chat'),{code:'tool_result_mismatch'});
  const reply=await (await request(backup)).json();
  assert.equal(reply.choices[0].message.tool_calls,undefined);
  assert.match(JSON.parse(reply.choices[0].message.content).transcript,/QUOTA_AFTER_TOOL/);
  assert.equal(launches,2);
  await assert.rejects(request(backup),{code:'tool_result_already_consumed'});
});

for (const wire of ['chat/completions', 'messages']) {
  test(`${wire} accepts a pending result after old history is pruned`, {timeout: 12_000}, async t => {
    let launches = 0;
    const bridge = createNativeBridge('workbuddy-ai', {cli: () => {launches++; return fixture;}});
    t.after(() => bridge.close());
    const request = (messages, scope = 'original', credential = auth) => bridge(
      `https://example.invalid/v1/${wire}`, {
        headers: {'x-magpie-workbuddy-session': scope},
        body: JSON.stringify({model: 'hy4flash-free', messages, tools}),
        signal: AbortSignal.timeout(6000),
      }, credential);
    const first = await (await request([{role: 'user', content: 'Call read_marker.'}])).json();
    const call = wire === 'messages' ? first.content.find(x => x.type === 'tool_use') : first.choices[0].message.tool_calls[0];
    const result = {role: 'tool', tool_call_id: call.id, content: 'Verified output'};
    const pruned = [
      {role: 'user', content: 'Summary of the old conversation'},
      {role: 'assistant', content: 'Older tool output was trimmed'},
      result,
    ];
    await assert.rejects(request(pruned, 'foreign'), {code: 'tool_result_mismatch'});
    await assert.rejects(request(pruned, 'original', {...auth, access: 'other-account'}), {code: 'tool_result_mismatch'});
    await assert.rejects(request([...pruned, result]), {code: 'tool_result_mismatch'});
    await assert.rejects(request([...pruned.slice(0, -1), {...result, tool_call_id: 'wrong'}]), {code: 'tool_result_mismatch'});
    const response = await request(pruned);
    const payload = await response.json();
    assert.equal(response.status, 200);
    const text = wire === 'messages' ? payload.content.find(x => x.type === 'text').text : payload.choices[0].message.content;
    assert.equal(JSON.parse(text).value.content[0].text, 'Verified output');
    assert.equal(launches, 1);
    await assert.rejects(request(pruned), {code: 'tool_result_already_consumed'});
  });
}

test('a DSH tool result with surrounding user context resumes the same CLI turn', {timeout: 12_000}, async () => {
  let launches = 0;
  const bridge = createNativeBridge('workbuddy-ai', {cli: () => {launches++; return fixture;}});
  const messages = [{role: 'user', content: 'Call read_marker.'}];
  async function request(scope = 'original', input = messages) {
    const response = await bridge(url, {
      headers: {'x-magpie-workbuddy-session': scope},
      body: JSON.stringify({model: 'hy4flash-free', messages: input, tools}),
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
  const bridge = createNativeBridge('workbuddy-ai', {cli: () => fixture});
  const toolId = 'call_previous';
  const messages = [
    {role: 'user', content: 'Run the tool.'},
    {role: 'assistant', content: null, tool_calls: [{id: toolId, type: 'function', function: {name: 'read_marker', arguments: '{}'}}]},
    {role: 'tool', tool_call_id: toolId, content: 'Previous tool output'},
    {role: 'user', content: 'New instruction after restarting the plugin'},
  ];
  const request = input => bridge(url, {
    headers: {'x-magpie-workbuddy-session': 'previous-chat'},
    body: JSON.stringify({model: 'hy4flash-free', messages: input, tools}),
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

test('tool list updates take effect after the active turn accepts its published call', {timeout: 12_000}, async t => {
  let launches = 0;
  const bridge = createNativeBridge('workbuddy-ai', {cli: () => {launches++; return fixture;}});
  t.after(() => bridge.close());
  const updatedTools = [{type: 'function', function: {name: 'new_marker', parameters: {type: 'object', properties: {}}}}];
  const messages = [{role: 'user', content: 'Call read_marker.'}];
  async function request(advertised, scope = 'original') {
    const response = await bridge(url, {
      headers: {'x-magpie-workbuddy-session': scope},
      body: JSON.stringify({model: 'hy4flash-free', messages, tools: advertised}),
      signal: AbortSignal.timeout(6000),
    }, auth);
    const payload = await response.json();
    assert.equal(response.status, 200, JSON.stringify(payload.error));
    return payload.choices[0].message;
  }

  const assistant = await request(tools);
  messages.push(assistant, {role: 'tool', tool_call_id: assistant.tool_calls[0].id, content: 'Original result'});
  await assert.rejects(request(updatedTools, 'foreign'), {code: 'tool_result_mismatch'});
  const reply = await request(updatedTools);
  const active = JSON.parse(reply.content);
  assert.equal(active.value.content[0].text, 'Original result');
  assert.deepEqual(active.tools, ['read_marker']);
  assert.equal(launches, 1);

  messages.push(reply, {role: 'user', content: 'Continue with the updated tools.'});
  const next = JSON.parse((await request(updatedTools)).content);
  assert.deepEqual(next.tools, ['new_marker']);
  assert.match(next.transcript, /Original result/);
  assert.equal(launches, 2);
});

test('each response bills only its part of a native turn and receives a tool result once', {timeout: 12_000}, async t => {
  const bridge = createNativeBridge('workbuddy-ai', {cli: () => fixture});
  t.after(() => bridge.close());
  const messages = [{role: 'user', content: 'Call read_marker.'}];
  const request = (history = messages) => bridge(url, {
    headers: {'x-magpie-workbuddy-session': 'usage'},
    body: JSON.stringify({model: 'hy4flash-free', messages: history, tools}),
  }, auth).then(response => response.json());
  const first = await request();
  assert.equal(first.usage?.total_tokens, 130);
  const call = first.choices[0].message;
  messages.push(call, {role: 'tool', tool_call_id: call.tool_calls[0].id, content: 'The unique result'});
  const history = [...messages];
  const continuation = request();
  await assert.rejects(request(history), {code: 'tool_result_already_consumed'});
  const second = await continuation;
  assert.equal(second.usage?.total_tokens, 65);
  assert.equal(JSON.parse(second.choices[0].message.content).value.content[0].text, 'The unique result');
  await assert.rejects(request(history), {code: 'tool_result_already_consumed'});
  messages.push(second.choices[0].message, {role: 'user', content: 'New turn'});
  const third = await request();
  assert.equal(third.usage?.total_tokens, 35);
  bridge.close();
  await assert.rejects(request(history), {code: 'tool_result_already_consumed'});
});

test('cancelling a streaming turn releases its session for a fresh request', {timeout: 12_000}, async t => {
  const bridge = createNativeBridge('workbuddy-ai', {cli: () => fixture});
  t.after(() => bridge.close());
  const controller = new AbortController();
  const request = (content, stream, signal) => bridge(url, {
    headers: {'x-magpie-workbuddy-session': 'abort'},
    body: JSON.stringify({model: 'hy4flash-free', messages: [{role: 'user', content}], tools, stream}),
    signal,
  }, auth);
  const response = await request('Wait until cancelled.', true, controller.signal);
  controller.abort();
  assert.match(await response.text(), /"code":"cancelled"/);
  const fresh = await (await request('Call read_marker.', false)).json();
  assert.equal(fresh.choices[0].message.tool_calls[0].function.name, 'read_marker');
});
