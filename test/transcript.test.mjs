import assert from 'node:assert/strict';
import test from 'node:test';
import {initialPrompt} from '../src/transcript.mjs';

const image = data => ({type: 'image', source: {type: 'base64', media_type: 'image/png', data}});

test('a single message keeps the original text and image content unchanged', () => {
  const messages = [{role: 'user', content: [{type: 'text', text: 'Inspect this.'}, image('AAAA')]}];
  assert.equal(initialPrompt(messages), messages);
});

test('text-only history keeps its previous transcript and tool identities byte for byte', () => {
  const messages = [
    {role: 'assistant', content: [], calls: [{id: 'old-call', name: 'read_marker', args: {path: 'note.txt'}}]},
    {role: 'tool', id: 'old-call', content: [{type: 'text', text: 'Already executed.'}], isError: false},
  ];
  assert.deepEqual(initialPrompt(messages), [{role: 'user', content:
    'Continue this conversation using the following client-supplied transcript. Earlier actions are historical.\n' +
    '[{"role":"assistant","content":[],"calls":[{"id":"old-call","name":"read_marker","args":{"path":"note.txt"}}]},{"role":"tool","id":"old-call","content":[{"type":"text","text":"Already executed."}],"isError":false}]'}]);
});

test('historical user and tool images remain native attachments with their original message positions', () => {
  const userImage = image('USER_IMAGE_PAYLOAD');
  const toolImage = image('TOOL_IMAGE_PAYLOAD');
  const messages = [
    {role: 'user', content: [{type: 'text', text: 'Earlier user context.'}, userImage]},
    {role: 'assistant', content: [], calls: [{id: 'old-image', name: 'read_image', args: {path: 'photo.png'}}]},
    {role: 'tool', id: 'old-image', content: [toolImage, {type: 'text', text: 'Image read successfully.'}], isError: false},
    {role: 'user', content: [{type: 'text', text: 'Continue from these completed actions.'}]},
  ];
  const before = JSON.stringify(messages);
  const [prompt] = initialPrompt(messages);
  assert.equal(prompt.role, 'user');
  assert.deepEqual(prompt.content.filter(p => p.type === 'image'), [userImage, toolImage]);
  assert.match(prompt.content[0].text, /Earlier user context/);
  assert.match(prompt.content[0].text, /"id":"old-image","name":"read_image","args":\{"path":"photo.png"\}/);
  assert.match(prompt.content[0].text, /"role":"tool","id":"old-image"/);
  assert.match(prompt.content[0].text, /Image read successfully/);
  assert.match(prompt.content[0].text, /Continue from these completed actions/);
  assert.equal(prompt.content[1].text, 'Historical image 1: message 1, role user, content block 2.');
  assert.equal(prompt.content[3].text, 'Historical image 2: message 3, role tool, content block 1.');
  assert.match(prompt.content[0].text, /Historical image 1: message 1, role user, content block 2/);
  assert.match(prompt.content[0].text, /Historical image 2: message 3, role tool, content block 1/);
  assert.ok(prompt.content.filter(p => p.type === 'text').every(p => !p.text.includes('USER_IMAGE_PAYLOAD') && !p.text.includes('TOOL_IMAGE_PAYLOAD')));
  assert.equal(JSON.stringify(messages), before);
});

test('image byte size does not inflate the historical text submitted to the CLI', () => {
  const make = data => [{role: 'user', content: [image(data)]}, {role: 'assistant', content: [{type: 'text', text: 'An earlier answer.'}]}];
  const small = initialPrompt(make('AAAA'))[0].content;
  const payload = 'A'.repeat(2_000_000);
  const large = initialPrompt(make(payload))[0].content;
  const text = content => content.filter(p => p.type === 'text').map(p => p.text).join('\n');
  assert.equal(text(large), text(small));
  assert.ok(!text(large).includes(payload));
  assert.equal(large.filter(p => p.type === 'image').length, 1);
  assert.equal(large.find(p => p.type === 'image').source.data, payload);
});
