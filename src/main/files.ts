import { readdir, stat } from 'node:fs/promises';
import { extname, join } from 'node:path';

export async function collectMkvFiles(paths: string[]): Promise<string[]> {
  const found = new Set<string>();

  async function visit(pathValue: string): Promise<void> {
    const fileStat = await stat(pathValue).catch(() => undefined);
    if (!fileStat) return;

    if (fileStat.isFile()) {
      if (extname(pathValue).toLowerCase() === '.mkv') {
        found.add(pathValue);
      }
      return;
    }

    if (!fileStat.isDirectory()) return;

    const entries = await readdir(pathValue, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      await visit(join(pathValue, entry.name));
    }
  }

  for (const pathValue of paths) {
    await visit(pathValue);
  }

  return [...found].sort((a, b) => a.localeCompare(b));
}
