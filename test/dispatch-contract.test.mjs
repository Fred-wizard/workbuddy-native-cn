import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNativeBridge } from '../src/native.mjs';
import { proof } from '../fixtures/proof-output.mjs';
const fixture = fileURLToPath(new URL('../fixtures/cli-frame.mjs', import.meta.url));
test(
  'the actual CLI input preserves historical images, literal base64, tool identity and controls',
  { timeout: 12000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'wb-dispatch-'));
    const b = createNativeBridge('workbuddy-ai', { cli: () => fixture, stateRoot: root });
    t.after(async () => {
      b.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    });
    const image = (data) => ({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data }
    });
    const first = 'A'.repeat(500000),
      second = 'B'.repeat(700000);
    const messages = [
      { role: 'user', content: [{ type: 'text', text: 'literal-base64: QUJDRA==' }, image(first)] },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            type: 'function',
            id: 'historic-image',
            function: { name: 'read_marker', arguments: '{}' }
          }
        ]
      },
      {
        role: 'tool',
        tool_call_id: 'historic-image',
        content: [image(second), { type: 'text', text: 'Already executed' }]
      },
      { role: 'user', content: 'Use the old images and completed output.' }
    ];
    const response = await b(
      'http://example.invalid/v1/chat/completions',
      {
        headers: { 'x-magpie-workbuddy-session': 'dispatch' },
        body: JSON.stringify({
          model: 'hy4flash-free',
          messages,
          tools: [
            {
              type: 'function',
              function: { name: 'read_marker', parameters: { type: 'object', properties: {} } }
            }
          ],
          max_tokens: 321,
          reasoning_effort: 'high',
          thinking: { type: 'disabled' }
        })
      },
      { type: 'oauth', uid: 'frame-owner', domain: 'www.workbuddy.ai', access: 'fixture' }
    );
    const body = await response.json();
    assert.equal(body.error, undefined, JSON.stringify(body.error));
    const frame = JSON.parse(body.choices[0].message.content);
    assert.deepEqual(
      frame.images.map((x) => x.digest),
      [first, second].map((x) => createHash('sha256').update(x).digest('hex'))
    );
    assert.ok(frame.images.every((x) => x.kind === 'base64' && x.mime === 'image/png'));
    assert.ok(frame.text.length < 5000);
    assert.match(frame.text, /literal-base64: QUJDRA==/);
    assert.match(frame.text, /historic-image/);
    assert.match(frame.text, /Already executed/);
    assert.equal(frame.model, 'hy4flash-free');
    assert.equal(frame.maxTokens, '321');
    assert.equal(frame.effort, 'high');
    assert.equal(frame.thinking, '0');
    await proof('dispatch-frame', {
      scenario: 'actual-cli-stdin-frame',
      imageBlocks: frame.images.length,
      textCharacters: frame.text.length,
      imageDigests: frame.images.map((x) => x.digest),
      model: frame.model,
      effort: frame.effort,
      maxTokens: frame.maxTokens,
      thinking: frame.thinking,
      status: 'VERIFIED'
    });
    assert.equal(frame.permissionMode, 'dontAsk');
    assert.equal(frame.builtinTools, '');
    assert.equal(frame.allowedTools, 'mcp__relay__read_marker');
  }
);
