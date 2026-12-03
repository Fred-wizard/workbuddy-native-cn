import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
export async function proof(name, value) {
  if (!process.env.SESSION_VERIFY_REPORT_DIR) return;
  await mkdir(process.env.SESSION_VERIFY_REPORT_DIR, { recursive: true });
  await writeFile(
    join(process.env.SESSION_VERIFY_REPORT_DIR, name + '.json'),
    JSON.stringify(value, null, 2)
  );
}
