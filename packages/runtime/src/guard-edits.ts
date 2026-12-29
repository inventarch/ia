import type { InputLimits } from '@inventarch/db';

interface HostEdit {
  readonly caller: string;
  readonly name: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly target: string;
}

interface WordLimit {
  readonly binds?: boolean;
  readonly participant?: string | null;
  readonly moves?: readonly string[] | null;
  readonly words?: readonly string[] | null;
  readonly excludedWords?: readonly string[];
}

/**
 * Shared with the zero-dependency plugin, which embeds this emitted function. Keep dependencies explicit.
 * An empty result means no header needs a word judgement. An unknown result must refuse the edit.
 */
export function sourceEditWords(
  paths: readonly string[],
  mandates: readonly WordLimit[],
  edit: HostEdit,
  fs: typeof import('node:fs'),
  limits: Pick<InputLimits, 'fileBytes' | 'totalBytes'>,
): readonly string[] | undefined {
  if (!paths.some((path) => path.startsWith('.ia/src/') && path.endsWith('.ia'))) return [];
  const binding = mandates.filter((m) => m.binds !== false);
  // An unrestricted grant covers every word unless a binding exclusion or participant-less ceiling also applies.
  if (
    !binding.some((m) => m.excludedWords?.length || (m.participant == null && m.words != null)) &&
    binding.some((m) => m.words == null && (m.moves == null || m.moves.includes('Synthesis')))
  )
    return [];

  const { caller, name, input, target } = edit,
    ag = caller === 'antigravity',
    cli = ag && (name === 'write_file' || name === 'edit_file'),
    write = name === 'Write' || name === 'write_file' || name === 'write_to_file',
    append = cli && name === 'write_file' && input['Append'] === true;
  const normalize = (text: string) => text.replaceAll('\r\n', '\n');

  // Open the already resolved, unaliased target once. Do not follow a link or block on a FIFO.
  function original(): string | undefined {
    let fd: number | undefined;
    try {
      const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
      fd = fs.openSync(target, O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0));
      const stat = fs.fstatSync(fd, { bigint: true });
      const same = (other: typeof stat) =>
        other.isFile() &&
        other.nlink === 1n &&
        other.dev === stat.dev &&
        other.ino === stat.ino &&
        other.size === stat.size &&
        other.mtimeNs === stat.mtimeNs &&
        other.ctimeNs === stat.ctimeNs;
      const stable = () => same(fs.lstatSync(target, { bigint: true })) && fs.realpathSync.native(target) === target;
      if (!same(stat) || stat.size > BigInt(limits.fileBytes) || !stable()) return undefined;
      const buffer = Buffer.alloc(Number(stat.size) + 1);
      let size = 0;
      while (size < buffer.length) {
        const count = fs.readSync(fd, buffer, size, buffer.length - size, null);
        if (count === 0) break;
        size += count;
      }
      if (size !== Number(stat.size) || !same(fs.fstatSync(fd, { bigint: true })) || !stable()) return undefined;
      return normalize(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size)));
    } catch (error) {
      return fd === undefined && (error as NodeJS.ErrnoException).code === 'ENOENT' ? '' : undefined;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  const before = write && !append ? '' : original();
  if (before === undefined) return undefined;
  let text = before,
    budget = limits.totalBytes;
  // Preserve each copied character's original offset plus one. Zero marks replacement text.
  let origin = Int32Array.from({ length: before.length }, (_, i) => i + 1);
  type Change = { start: number; end: number; replacement: string };
  function apply(changes: Change[]): boolean {
    // An overlap can count a deletion twice. Validate spans before using the resulting size.
    let size = text.length,
      previousEnd = 0;
    for (const { start, end, replacement } of changes.sort((a, b) => a.start - b.start)) {
      if (start < previousEnd) return false;
      size += replacement.length - (end - start);
      previousEnd = end;
    }
    if (size > limits.fileBytes) return false;
    const next = new Int32Array(size);
    let output = '',
      from = 0;
    for (const { start, end, replacement } of changes) {
      next.set(origin.subarray(from, start), output.length);
      output += text.slice(from, start) + replacement;
      from = end;
    }
    next.set(origin.subarray(from), output.length);
    text = output + text.slice(from);
    origin = next;
    return Buffer.byteLength(text) <= limits.fileBytes;
  }

  if (write) {
    const content = input[ag ? (cli ? 'Content' : 'CodeContent') : 'content'];
    if (typeof content !== 'string' || (cli && input['Append'] !== undefined && typeof input['Append'] !== 'boolean'))
      return undefined;
    if (!apply([{ start: before.length, end: before.length, replacement: normalize(content) }])) return undefined;
  } else {
    const rows =
      name === 'MultiEdit'
        ? input['edits']
        : name === 'multi_replace_file_content'
          ? input['ReplacementChunks']
          : [input];
    if (!Array.isArray(rows) || rows.length === 0) return undefined;
    const changes: Change[] = [];
    let available = before.length;
    for (const row of rows) {
      if (!row || typeof row !== 'object' || Array.isArray(row) || (budget -= Buffer.byteLength(text)) < 0)
        return undefined;
      const old = row[ag ? (cli ? 'Target' : 'TargetContent') : 'old_string'],
        replacement = row[ag ? (cli ? 'Replacement' : 'ReplacementContent') : 'new_string'],
        all = row[ag ? 'AllowMultiple' : caller === 'gemini' ? 'allow_multiple' : 'replace_all'];
      if (typeof old !== 'string' || typeof replacement !== 'string' || (all !== undefined && typeof all !== 'boolean'))
        return undefined;
      const needle = normalize(old),
        value = normalize(replacement);
      if (!needle) {
        if (ag || text.length !== 0) return undefined;
        changes.push({ start: 0, end: 0, replacement: value });
      } else {
        let from = 0,
          until = text.length;
        if (ag && (row.StartLine !== undefined || row.EndLine !== undefined)) {
          const { StartLine, EndLine } = row;
          if (
            !Number.isSafeInteger(StartLine) ||
            !Number.isSafeInteger(EndLine) ||
            StartLine < 1 ||
            EndLine < StartLine
          )
            return undefined;
          for (let line = 1; line < StartLine; line++) {
            from = text.indexOf('\n', from) + 1;
            if (!from) return undefined;
          }
          until = from;
          for (let line = StartLine; line <= EndLine && until < text.length; line++) {
            const end = text.indexOf('\n', until);
            until = end < 0 ? text.length : end + 1;
          }
        }
        let count = 0;
        for (
          let start = text.indexOf(needle, from);
          start >= 0 && start + needle.length <= until;
          start = text.indexOf(needle, start + needle.length)
        ) {
          if ((++count > 1 && !all) || count * value.length > limits.fileBytes) return undefined;
          // Disjoint chunks cannot consume more than the original. Bound the queue even before sorting for overlap.
          if (ag && (available -= needle.length) < 0) return undefined;
          changes.push({ start, end: start + needle.length, replacement: value });
        }
        if (!count) return undefined;
      }
      // Claude applies each row to the preceding result. Antigravity chunks address the original file.
      if (!ag && !apply(changes.splice(0))) return undefined;
    }
    if (ag && !apply(changes)) return undefined;
  }

  // Only a complete, contiguous line copied from the original is untouched. A deletion alone can expose a header.
  const words = new Set<string>();
  for (const match of text.matchAll(/^[ \t\ufeff]*@([a-z][a-z0-9-]*)[ \t]+[A-Za-z][A-Za-z0-9-]*[^\S\n]*(?:#.*)?$/gm)) {
    const start = match.index!,
      end = start + match[0].length,
      first = origin[start]! - 1,
      last = first + match[0].length;
    if (
      first >= 0 &&
      (first === 0 || before[first - 1] === '\n') &&
      (last === before.length || before[last] === '\n') &&
      origin.subarray(start, end).every((offset, i) => offset === first + i + 1)
    )
      continue;
    words.add(match[1]!);
  }
  return [...words];
}
