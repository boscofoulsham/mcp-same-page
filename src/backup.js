// Every file mcp-sync changes is copied to ~/.mcp-sync/backups/<timestamp>/
// first, with a manifest so `mcp-sync restore` can put things back.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export function backupRoot(ctx) {
  return path.join(ctx.home, '.mcp-sync', 'backups');
}

export function hash(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

export class ChangedError extends Error {}

/**
 * The file that actually holds the data. Config files are often symlinks into
 * a dotfiles repo; writing must go to the target, not replace the link.
 */
export function realTarget(file) {
  return realLocation(file).real;
}

/**
 * Where a write to `file` would really land, following symlinks on the file
 * and on its folders. dangling: the file is a symlink to nothing.
 */
export function realLocation(file) {
  const abs = path.resolve(file);
  let st;
  try {
    st = fs.lstatSync(abs);
  } catch {
    st = null;
  }
  if (st?.isSymbolicLink()) {
    try {
      return { real: fs.realpathSync(abs), dangling: false };
    } catch {
      return { real: realLocation(path.resolve(path.dirname(abs), fs.readlinkSync(abs))).real, dangling: true };
    }
  }
  if (st) return { real: fs.realpathSync(abs), dangling: false };
  const parent = path.dirname(abs);
  if (parent === abs) return { real: abs, dangling: false };
  return { real: path.join(realLocation(parent).real, path.basename(abs)), dangling: false };
}

export function isInside(p, root) {
  return p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

export function readOrNull(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

export function isReadOnly(file) {
  try {
    return (fs.statSync(file).mode & 0o200) === 0;
  } catch {
    return false;
  }
}

export function startBackup(ctx) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let dir = path.join(backupRoot(ctx), stamp);
  for (let n = 1; fs.existsSync(dir); n++) dir = path.join(backupRoot(ctx), `${stamp}-${n}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return { dir, entries: [] };
}

function saveManifest(set) {
  fs.writeFileSync(path.join(set.dir, 'manifest.json'), JSON.stringify(set.entries, null, 2) + '\n', { mode: 0o600 });
}

export function backupFile(set, file) {
  const entry = { file, existed: fs.existsSync(file) };
  if (entry.existed) {
    entry.backup = path.join(set.dir, `${set.entries.length + 1}-${path.basename(file)}`);
    fs.copyFileSync(file, entry.backup);
    fs.chmodSync(entry.backup, 0o600);
  }
  set.entries.push(entry);
  saveManifest(set);
  return entry;
}

/** Note what was written, so restore can tell if the file changed since. */
export function recordWrite(set, entry, text, createdDir) {
  entry.afterHash = hash(text);
  if (createdDir) entry.createdDir = createdDir;
  saveManifest(set);
}

/**
 * Write via a temp file + rename in the target's own folder, keeping its mode.
 * expected: the text the file had when the plan was made (null = didn't exist).
 * If it changed in the meantime, nothing is written and ChangedError is thrown.
 * Returns the first folder it had to create, if any.
 */
export function writeFileAtomic(file, text, { expected, mode: newMode } = {}) {
  const target = realTarget(file);
  const createdDir = fs.mkdirSync(path.dirname(target), { recursive: true });
  let mode;
  try {
    mode = fs.statSync(target).mode & 0o777;
  } catch {
    mode = newMode;
  }
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.mcp-sync-${process.pid}.tmp`);
  try {
    fs.writeFileSync(tmp, text, mode === undefined ? undefined : { mode });
    if (mode !== undefined) fs.chmodSync(tmp, mode);
    if (expected !== undefined && readOrNull(target) !== expected) {
      throw new ChangedError(`${file} changed while mcp-sync was running (another program wrote to it)`);
    }
    fs.renameSync(tmp, target);
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* already gone */
    }
    removeEmptyDirs(path.dirname(target), createdDir); // don't leave a new empty .cursor/ behind
    throw e;
  }
  return createdDir;
}

/** Remove a file mcp-sync created, plus any now-empty folders it created for it. */
export function removeCreated(file, createdDir) {
  const target = realTarget(file);
  if (fs.existsSync(target)) fs.unlinkSync(target);
  removeEmptyDirs(path.dirname(target), createdDir);
}

/** rmdir dir and its parents up to and including createdDir, while they're empty. */
function removeEmptyDirs(dir, createdDir) {
  if (!createdDir) return;
  const stop = path.dirname(createdDir);
  while (isInside(dir, createdDir) && dir !== stop) {
    try {
      fs.rmdirSync(dir);
    } catch {
      break; // not empty
    }
    dir = path.dirname(dir);
  }
}

export function markBackup(set, suffix) {
  fs.renameSync(set.dir, `${set.dir}-${suffix}`);
}

export function latestBackup(ctx) {
  const root = backupRoot(ctx);
  if (!fs.existsSync(root)) return null;
  const dirs = fs
    .readdirSync(root)
    .filter((d) => !/-(restored|rolled-back)$/.test(d) && fs.existsSync(path.join(root, d, 'manifest.json')))
    .sort();
  if (!dirs.length) return null;
  const dir = path.join(root, dirs[dirs.length - 1]);
  return { dir, entries: JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) };
}
