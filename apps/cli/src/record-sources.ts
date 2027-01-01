/**
 * What `languageFloor` reads of a workspace or kit, and how a gap it finds is said: shared by `ia update`/`ia install`
 * (distribute.ts), `ia floor` and `ia pack` (floor.ts), so the minimum and its reason are computed and worded one way.
 */
import { readInputs } from '@inventarch/db';
import type { Gap, UsageSource } from '@inventarch/db/distribution';

/**
 * The workspace's authored record trees as `languageFloor` reads them: every corpus `.ia` source under `.ia/src`, by
 * its workspace-relative path. Only record trees count (a kit's other assets would say nothing true about its minimum),
 * and links are not followed.
 */
export function recordSources(root: string): UsageSource[] {
  // The shared reader rejects linked source roots and entries, and verifies each opened source against its path.
  // Installed and adopted inputs are outside this calculation. Its embedded floor is too: only a floor present in the
  // workspace's own `.ia/src` tree is one of this workspace's record sources.
  const input = readInputs(root, { adopted: [], candidateInstallation: null });
  return input.sources
    .filter(
      ({ path }) =>
        path.startsWith('.ia/src/') && (input.floorOrigin === 'local' || !path.startsWith('.ia/src/floor/')),
    )
    .map(({ path, text }) => ({ path, text }));
}

/** One gap, said as what the record does and what the base it fails on makes of that. */
export function gapText(gap: Gap): string {
  const owner = gap.record === '' ? '' : ` (@${gap.word} ${gap.record})`;
  const [regWord = gap.key, baseSchema = gap.key] = gap.key.split(':');
  const said: Readonly<Record<Gap['kind'], string>> = {
    word: `uses the word ${gap.key}, which ${gap.base} does not register`,
    section: `uses the section ${gap.key}, which ${gap.base} does not declare`,
    field: `uses the field ${gap.key}, which ${gap.base} does not declare`,
    value: `uses the value ${gap.key}, which ${gap.base} does not admit`,
    form: `uses the value ${gap.key}, which is not in the text form ${gap.base} requires`,
    type: `gives ${gap.key} a value ${gap.base} does not admit`,
    'required-section': `lacks the section ${gap.key}, which ${gap.base} requires`,
    'required-field': `lacks the field ${gap.key}, which ${gap.base} requires`,
    'schema-unreferenced': `registers ${regWord} with another schema, leaving ${gap.base}'s @schema ${baseSchema} without a word`,
    'schema-multiple': `registers ${regWord} with @schema ${baseSchema}, which ${gap.base} already enrolls`,
    parse: `does not parse (${gap.key})`,
  };
  return `${gap.source}${owner} ${said[gap.kind]}`;
}
