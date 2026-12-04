import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
import { createSessionStore } from '../src/session-store.mjs';

const args = process.argv.slice(2),
  command = args[0];
const option = (name) => {
  const i = args.indexOf(name);
  return i < 0 ? undefined : args[i + 1];
};
if (command === '--help' || !command) {
  console.log(
    'session-recovery inspect|reconcile --site workbuddy|workbuddy-ai --key <state-key> [--root <state-root>] [--operation <id> --generation <id> --action cancel-prepared|settle|use-recorded-results|replay-completed|retire-unknown] [--results <private-json-file>] [--evidence <private-json-file>] [--include-results]'
  );
  process.exit(0);
}
try {
  const site = option('--site');
  if (!['workbuddy', 'workbuddy-ai'].includes(site))
    throw Error('An explicit provider region is required.');
  const root = resolve(
    option('--root') ??
      join(
        process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'),
        'magpie',
        'workbuddy-native',
        site
      )
  );
  const store = createSessionStore(root),
    key = option('--key');
  let result;
  if (command === 'inspect')
    result = await store.inspect(key, { includeResults: args.includes('--include-results') });
  else if (command === 'reconcile')
    result = await store.reconcile(key, {
      operationId: option('--operation'),
      generation: option('--generation'),
      action: option('--action'),
      ...(option('--evidence') ? { evidence: JSON.parse(await readFile(option('--evidence'), 'utf8')) } : {}),
      ...(option('--results')
        ? { results: JSON.parse(await readFile(option('--results'), 'utf8')) }
        : {})
    });
  else throw Error('Use inspect or reconcile.');
  console.log(JSON.stringify(result, null, 2));
} catch (e) {
  console.error(
    JSON.stringify({ error: { code: e.code ?? 'invalid_recovery_command', message: e.message } })
  );
  process.exitCode = 1;
}
