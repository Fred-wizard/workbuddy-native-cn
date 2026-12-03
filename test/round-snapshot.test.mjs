import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNativeBridge, BridgeError } from '../src/native.mjs';
const fixture = fileURLToPath(new URL('../fixtures/cli-tool-round.mjs', import.meta.url));
const auth = {
  type: 'oauth',
  uid: 'snapshot-owner',
  domain: 'www.workbuddy.ai',
  access: 'fixture'
};
const tools = (name) => [
  { type: 'function', function: { name, parameters: { type: 'object', properties: {} } } }
];
for (const reload of [false, true])
  test(
    `${reload ? 'reloaded' : 'live'} tool round keeps every old control; next ordinary round applies new controls`,
    { timeout: 15000 },
    async (t) => {
      const root = await mkdtemp(join(tmpdir(), 'wb-snapshot-'));
      const bridges = [];
      const make = () => {
        const b = createNativeBridge('workbuddy-ai', { cli: () => fixture, stateRoot: root });
        bridges.push(b);
        return b;
      };
      t.after(async () => {
        bridges.forEach((b) => b.close());
        await rm(root, { recursive: true, force: true, maxRetries: 5 });
      });
      const old = {
        model: 'model_a',
        tools: tools('read_marker'),
        reasoning_effort: 'low',
        max_tokens: 256,
        thinking: { type: 'disabled' }
      };
      const fresh = {
        model: 'model_b',
        tools: tools('new_marker'),
        reasoning_effort: 'max',
        max_tokens: 4096
      };
      const messages = [
        { role: 'system', content: 'original system' },
        { role: 'user', content: 'Call read_marker.' }
      ];
      const ask = (b, config, input = messages, authorizeNativeModel) =>
        b(
          'http://example.invalid/v1/chat/completions',
          {
            headers: { 'x-magpie-workbuddy-session': 'snapshot' },
            authorizeNativeModel,
            body: JSON.stringify({ ...config, messages: input })
          },
          auth
        );
      const first = make();
      const call = (await (await ask(first, old)).json()).choices[0].message;
      messages[0] = { role: 'system', content: 'new system' };
      messages.push(call, {
        role: 'tool',
        tool_call_id: call.tool_calls[0].id,
        content: 'Recorded once'
      });
      let next = first;
      if (reload) {
        first.close();
        next = make();
      }
      const checked = [];
      if (reload) {
        await assert.rejects(
          ask(next, fresh, messages, async (model) => {
            checked.push(model);
            throw new BridgeError(403, 'free_model_required', 'not free');
          }),
          { code: 'free_model_required' }
        );
        assert.deepEqual(checked, ['model_a']);
        next = make();
      }
      const response = await ask(next, fresh, messages, async (model) => {
        assert.equal(model, 'model_a');
      });
      const reply = (await response.json()).choices[0].message;
      const value = JSON.parse(reply.content);
      assert.equal(response.status, 200);
      assert.equal(value.model, 'model_a');
      assert.deepEqual(value.tools, ['read_marker']);
      assert.equal(value.effort, 'low');
      assert.equal(value.maxTokens, '256');
      assert.equal(value.thinking, '0');
      assert.equal(value.system, 'original system');
      const following = (
        await (
          await ask(
            next,
            fresh,
            [
              ...messages,
              reply,
              { role: 'user', content: 'Now use the next-round configuration.' }
            ],
            async (model) => {
              assert.equal(model, 'model_b');
            }
          )
        ).json()
      ).choices[0].message;
      const changed = JSON.parse(following.content);
      assert.equal(changed.model, 'model_b');
      assert.deepEqual(changed.tools, ['new_marker']);
      assert.equal(changed.effort, 'max');
      assert.equal(changed.maxTokens, '4096');
      assert.equal(changed.thinking, undefined);
      assert.equal(changed.system, 'new system');
    }
  );
