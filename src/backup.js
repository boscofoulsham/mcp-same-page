// Every file mcp-sync changes is copied to ~/.mcp-sync/backups/<timestamp>/
// first, with a manifest so `mcp-sync restore` can put things back.
import fs from 'node:fs';
import path from 'node:path';

export function backupRoot(ctx) {
  return path.join(ctx.home, '.mcp-sync', 'backups');
}

export function startBackup(ctx) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let dir = path.join(backupRoot(ctx), stamp);
  for (let n = 1; fs.existsSync(dir); n++) dir = path.join(backupRoot(ctx), `${stamp}-${n}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return { dir, entries: [] };
}

export function backupFile(set, file) {
  const entry = { file, existed: fs.existsSync(file) };
  if (entry.existed) {
    entry.backup = path.join(set.dir, `${set.entries.length + 1}-${path.basename(file)}`);
    fs.copyFileSync(file, entry.backup);
    fs.chmodSync(entry.backup, 0o600);
  }
  set.entries.push(entry);
  fs.writeFileSync(path.join(set.dir, 'manifest.json'), JSON.stringify(set.entries, null, 2) + '\n', { mode: 0o600 });
  return entry;
}

/** Write via a temp file + rename, keeping the original file mode. */
export function writeFileAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let mode;
  try {
    mode = fs.statSync(file).mode & 0o777;
  } catch {
    mode = undefined;
  }
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.mcp-sync-${process.pid}.tmp`);
  fs.writeFileSync(tmp, text, mode === undefined ? undefined : { mode });
  if (mode !== undefined) fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, file);
}

export function latestBackup(ctx) {
  const root = backupRoot(ctx);
  if (!fs.existsSync(root)) return null;
  const dirs = fs
    .readdirSync(root)
    .filter((d) => !d.endsWith('-restored') && fs.existsSync(path.join(root, d, 'manifest.json')))
    .sort();
  if (!dirs.length) return null;
  const dir = path.join(root, dirs[dirs.length - 1]);
  return { dir, entries: JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) };
}
