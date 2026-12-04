import { createInterface } from 'node:readline';
const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
const emit = (value) => process.stdout.write(JSON.stringify(value) + '\n');
emit({ type: 'system', subtype: 'init', model: arg('--model'), session_id: arg('--session-id') });
for await (const line of createInterface({ input: process.stdin })) {
  const input = JSON.parse(line).message.content[0].text;
  const reason = 'Illegal API invocation from an unapproved channel';
  if (input.startsWith('stale-') || input === 'eof') process.stderr.write(`11128 400 ${reason}\n`);
  if (input === 'eof') process.exit(1);
  if (input === 'stale-success') { emit({ type: 'result', subtype: 'success', result: 'OK' }); continue; }
  const errors = {
    string: { errors: [`API Error: 400 ${reason}`] },
    structured: { error: { code: 11128, status: 400, isRetryable: false, message: reason } },
    validation: { error: { code: 11128, status: 400, isRetryable: false, message: 'first message is not system prompt' } },
    unknown: { error: { code: 11128, status: 400, isRetryable: false } },
    'stale-rate': { errors: ['429 rate limit'] },
    'stale-auth': { errors: ['401 invalid token'] },
    unrelated: { errors: ['400 unrelated request error'] }
  };
  emit({ type: 'result', subtype: 'error_during_execution', is_error: true, ...errors[input] });
}
