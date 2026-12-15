import { lstat, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { failedPrecondition } from '@hikoo-core/ai-law-contracts';
import { checkId, readCatalog, workspacePaths } from '@hikoo-core/ai-scroll-spec';

/** Only a registered run directly below its real, unlinked run directory may be removed. */
export async function checkRunRoot(home: string, run: { root: string; materialsId: string }): Promise<boolean> {
  if (!isAbsolute(run.root) || basename(run.root) !== checkId(run.materialsId)) throw failedPrecondition('Invalid material run location.');
  let info;
  try { info = await lstat(run.root); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
  if (!info.isDirectory()) throw failedPrecondition('Material run must be a directory without links.');
  const openRoot = await realpath(home), candidates = [{ anchor: openRoot, parent: join(openRoot, 'runs') }];
  for (const entry of (await readCatalog(home, ['workspace'])).resources) {
    if (entry.kind !== 'workspace') continue;
    try { const root = await realpath(entry.rootPath); candidates.push({ anchor: root, parent: workspacePaths(root).runs }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  for (const { anchor, parent } of candidates) {
    if (run.root !== join(parent, run.materialsId)) continue;
    let path = anchor;
    for (const part of relative(anchor, parent).split(sep)) {
      path = join(path, part);
      if (!(await lstat(path)).isDirectory()) throw failedPrecondition('Material directory was replaced with a link.');
    }
    if (await realpath(run.root) !== run.root) throw failedPrecondition('Material run location changed.');
    return true;
  }
  throw failedPrecondition('Material run is outside its registered directory.');
}
