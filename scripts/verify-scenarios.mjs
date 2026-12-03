import { spawn } from 'node:child_process';
import { readFile, mkdtemp, mkdir, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..'),
  args = process.argv.slice(2);
const option = (name) => {
  const i = args.indexOf(name);
  return i < 0 ? undefined : args[i + 1];
};
const output = option('--output')
  ? resolve(option('--output'))
  : await mkdtemp(join(tmpdir(), 'workbuddy-scenarios-'));
await mkdir(output, { recursive: true });
const seed = option('--seed');
if (
  seed !== undefined &&
  (!Number.isSafeInteger(Number(seed)) || Number(seed) < 0 || Number(seed) > 0xffffffff)
)
  throw Error('The seed must be an unsigned 32-bit integer.');
const env = {
  ...process.env,
  SESSION_VERIFY_REPORT_DIR: join(output, 'evidence'),
  ...(seed !== undefined ? { SESSION_TEST_SEED: seed } : {})
};
const files = [
  'test/lifecycle-scenarios.test.mjs',
  'test/auth-recovery.test.mjs',
  'test/cross-account-receipt.test.mjs',
  'test/session-ledger.test.mjs',
  'test/dispatch-contract.test.mjs',
  'test/round-snapshot.test.mjs',
  'test/writer-process.test.mjs',
  'test/recovery-interface.test.mjs'
];
const child = spawn(process.execPath, ['--test', '--test-concurrency=1', ...files], {
  cwd: root,
  env,
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true
});
let stdout = '',
  stderr = '';
child.stdout.on('data', (data) => (stdout += data));
child.stderr.on('data', (data) => (stderr += data));
const exitCode = await new Promise((resolve, reject) => {
  child.once('exit', resolve);
  child.once('error', reject);
});
await writeFile(join(output, 'tests.tap'), stdout + stderr);
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const evidence = [];
try {
  for (const name of await readdir(join(output, 'evidence')))
    if (name.endsWith('.json'))
      evidence.push(JSON.parse(await readFile(join(output, 'evidence', name), 'utf8')));
} catch (e) {
  if (e.code !== 'ENOENT') throw e;
}
const report = {
  provider: pkg.name,
  version: pkg.version,
  node: process.version,
  platform: process.platform,
  seed: seed ?? 'fixed-defaults',
  files,
  status: exitCode === 0 ? 'VERIFIED' : 'NOT VERIFIED',
  exitCode,
  evidence,
  limits: [
    'These are isolated fixtures, not real upstream generation.',
    'Actual external execution counts come from the caller fixture log.',
    'CLI-internal HTTP count remains unknown unless separately observed.'
  ]
};
await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2));
console.log(
  JSON.stringify({ status: report.status, report: join(output, 'report.json'), exitCode })
);
process.exitCode = exitCode ?? 1;
