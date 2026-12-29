/**
 * What `languageFloor` reads of a workspace or kit, and how a gap it finds is said: shared by `ia update`/`ia install`
 * (distribute.ts), `ia floor` and `ia pack` (floor.ts), so the minimum and its reason are computed and worded one way.
 */
import { readInputs, systemMember } from '@inventarch/db';
import type { Gap, UsageSource } from '@inventarch/db/distribution';

/**
 * The workspace's authored record trees as `languageFloor` reads them: every corpus `.ia` source under `.ia/src`, by
 * its workspace-relative path. Only record trees count (a kit's other assets would say nothing true about its minimum),
 * and links are not followed.
 *
 * `scope` says what the minimum is asked for. A workspace that updates or installs keeps every source beside its
 * records, so a word it registers with a schema of its own is its own wherever the two are declared. A release ships
 * whole system folders, and outside them only the file of a root release control (`preparePack` in
 * `apps/distribution/src/snapshot.ts`). So every source names the unit it would ship in, the folder of its system or
 * else the file itself, and a record is left to a registration and a schema of the same unit only: the three ship
 * together or not at all. A source of the workspace's own floor never owns what it declares, since an installed base
 * is read above it.
 */
export function recordSources(root: string, scope: 'workspace' | 'release' = 'workspace'): UsageSource[] {
  // The shared reader rejects linked source roots and entries, and verifies each opened source against its path.
  // Installed and adopted inputs are outside this calculation. Its embedded floor is too: only a floor present in the
  // workspace's own `.ia/src` tree is one of this workspace's record sources.
  const input = readInputs(root, { adopted: [], candidateInstallation: null });
  return input.sources
    .filter(
      ({ path }) =>
        path.startsWith('.ia/src/') && (input.floorOrigin === 'local' || !path.startsWith('.ia/src/floor/')),
    )
    .map(({ path, text }) => {
      const owns = !path.startsWith('.ia/src/floor/');
      return scope === 'release' ? { path, text, owns, unit: systemMember(path)?.root ?? path } : { path, text, owns };
    });
}

/** One gap, said as what the record does and what the base it fails on makes of that. */
export function gapText(gap: Gap): string {
  const owner = gap.record === '' ? '' : ` (@${gap.word} ${gap.record})`;
  const said: Readonly<Record<Gap['kind'], string>> = {
    word: `uses the word ${gap.key}, which ${gap.base} does not register`,
    section: `uses the section ${gap.key}, which ${gap.base} does not declare`,
    field: `uses the field ${gap.key}, which ${gap.base} does not declare`,
    value: `uses the value ${gap.key}, which ${gap.base} does not admit`,
    form: `uses the value ${gap.key}, which is not in the text form ${gap.base} requires`,
    type: `gives ${gap.key} a value ${gap.base} does not admit`,
    'required-section': `lacks the section ${gap.key}, which ${gap.base} requires`,
    'required-field': `lacks the field ${gap.key}, which ${gap.base} requires`,
    parse: `does not parse (${gap.key})`,
  };
  return `${gap.source}${owner} ${said[gap.kind]}`;
}
