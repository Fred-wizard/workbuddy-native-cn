import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
const sessionId = arg('--session-id') ?? arg('--resume'),
  model = arg('--model');
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId, model }));
for await (const line of createInterface({ input: process.stdin })) {
  const packet = JSON.parse(line),
    parts = packet.message.content;
  const result = {
    text: parts
      .filter((p) => p.type === 'text')
      .map((p) => p.text)
      .join('\n'),
    images: parts
      .filter((p) => p.type === 'image')
      .map((p) => ({
        kind: p.source.type,
        mime: p.source.media_type,
        digest: createHash('sha256').update(p.source.data).digest('hex')
      })),
    model,
    effort: arg('--effort'),
    maxTokens: process.env.CODEBUDDY_CODE_MAX_OUTPUT_TOKENS,
    thinking: process.env.MAX_THINKING_TOKENS,
    permissionMode: arg('--permission-mode'),
    builtinTools: arg('--tools'),
    allowedTools: arg('--allowedTools')
  };
  console.log(
    JSON.stringify({
      type: 'result',
      subtype: 'success',
      result: JSON.stringify(result),
      session_id: sessionId
    })
  );
}
