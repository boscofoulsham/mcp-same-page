// Every file mcp-same-page changes is copied to ~/.mcp-same-page/backups/<timestamp>/
// first, with a manifest so `mcp-same-page restore` can put things back.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export function backupRoot(ctx) {
  return path.join(ctx.home, '.mcp-same-page', 'backups');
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

export class SymlinkLoopError extends Error {}

const MAX_LINKS = 40; // what Linux allows before ELOOP

/**
 * Where a write to `file` would really land, following symlinks on the file
 * and on its folders. dangling: the file is a symlink to nothing.
 *
 * `..` in a link target is applied after the part before it is resolved, as
 * the OS does (sub/../x.json with sub -> /elsewhere/a/b is /elsewhere/a/x.json,
 * not ./x.json). A symlink loop throws SymlinkLoopError.
 */
export function realLocation(file) {
  const abs = path.resolve(file);
  if (fs.existsSync(abs)) {
    try {
      return { real: fs.realpathSync.native(abs), dangling: false };
    } catch (e) {
      if (e.code !== 'ELOOP') throw e;
    }
  }
  const r = walk(abs, { links: 0, file: abs });
  return { real: r.real, dangling: r.lastLink && !r.exists };
}

function walk(p, state) {
  const { root } = path.parse(p);
  const parts = p.slice(root.length).split(/[\\/]+/);
  let cur = root;
  let exists = true;
  let lastLink = false;
  for (const part of parts) {
    if (!part || part === '.') continue;
    lastLink = false;
    if (part === '..') {
      cur = path.dirname(cur);
      exists = exists && fs.existsSync(cur);
      continue;
    }
    const next = path.join(cur, part);
    let st = null;
    if (exists) {
      try {
        st = fs.lstatSync(next);
      } catch (e) {
        if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
      }
    }
    if (st?.isSymbolicLink()) {
      if (++state.links > MAX_LINKS) {
        throw new SymlinkLoopError(`${state.file} is a symlink loop (or a chain of more than ${MAX_LINKS} links), so mcp-same-page can't tell where it leads`);
      }
      const target = fs.readlinkSync(next);
      // not path.resolve: that would apply ".." before the link in front of it is followed
      const r = walk(path.isAbsolute(target) ? target : cur + path.sep + target, state);
      cur = r.real;
      exists = r.exists;
      lastLink = true;
    } else {
      cur = next;
      exists = st !== null;
    }
  }
  return { real: cur, exists, lastLink };
}

/**
 * The symlink rule for one config file. via: where it really leads, when that
 * isn't the plain path. error: why a write there is refused. In project scope
 * a file that leads outside the project, or to nothing, is refused, so a cloned
 * repo can't make mcp-same-page write elsewhere. User files may point anywhere
 * (dotfiles setups). A symlink loop is refused in either scope.
 */
export function symlinkRule(file, scope, projectDir, home) {
  let loc;
  try {
    loc = realLocation(file);
  } catch (e) {
    if (e instanceof SymlinkLoopError) return { error: 'is a symlink loop; mcp-same-page won\'t follow it' };
    if (e.code === 'EACCES' || e.code === 'EPERM') return { error: `can't be checked: a folder in its path can't be read (${e.code})` };
    throw e;
  }
  const base = scope === 'project' ? projectDir : home;
  const rel = path.relative(base, file);
  let plain;
  try {
    plain = rel.startsWith('..') || path.isAbsolute(rel)
      ? path.join(realLocation(path.dirname(file)).real, path.basename(file))
      : path.join(realLocation(base).real, rel);
  } catch (e) {
    if (e instanceof SymlinkLoopError) return { error: 'sits under a symlink loop; mcp-same-page won\'t follow it' };
    if (e.code === 'EACCES' || e.code === 'EPERM') return { error: `can't be checked: a folder in its path can't be read (${e.code})` };
    throw e;
  }
  const via = loc.real !== plain || loc.dangling ? loc.real : null;
  if (scope === 'project' && via) {
    const root = realLocation(projectDir).real;
    if (!isInside(loc.real, root)) {
      return { via, real: loc.real, error: `is a symlink to ${loc.real}, outside the project; mcp-same-page won't write through it in project scope` };
    }
    if (loc.dangling) {
      return { via, real: loc.real, error: `is a broken symlink (it points to ${loc.real}, which doesn't exist); mcp-same-page won't create a file through it` };
    }
  }
  return { via, real: loc.real };
}

export function isInside(p, root) {
  return p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

export class NotAFileError extends Error {}

/**
 * Read a config file, or null if there is none. Anything that isn't a regular
 * file is refused before it's opened: reading a named pipe would block forever.
 */
export function readOrNull(file) {
  let st;
  try {
    st = fs.statSync(file);
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  if (st.isDirectory()) throw Object.assign(new NotAFileError(`${file} is a folder, not a file`), { code: 'EISDIR' });
  if (!st.isFile()) throw Object.assign(new NotAFileError(`${file} is not a regular file (a named pipe, socket or device), so mcp-same-page won't read it`), { code: 'ENOTREG' });
  return fs.readFileSync(file, 'utf8');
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
export function recordWrite(set, entry, text, createdDir, meta = {}) {
  entry.afterHash = hash(text);
  if (createdDir) entry.createdDir = createdDir;
  // scope, projectDir and the real path written, so restore can apply the same symlink rule
  Object.assign(entry, meta);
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
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.mcp-same-page-${process.pid}.tmp`);
  try {
    fs.writeFileSync(tmp, text, mode === undefined ? undefined : { mode });
    if (mode !== undefined) fs.chmodSync(tmp, mode);
    if (expected !== undefined && readOrNull(target) !== expected) {
      throw new ChangedError(`${file} changed while mcp-same-page was running (another program wrote to it)`);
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

/** Remove a file mcp-same-page created, plus any now-empty folders it created for it. */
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
