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
  if (!binding.length) return [];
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

  // Claude strips spaces and tabs at line ends. The last run can be indentation
  // before untouched text, even when another match ends immediately before LF.
  function claudeReplacement(value: string, atLineEnd: boolean) {
    return value.replace(/[ \t]+/g, (spaces: string, offset: number) => {
      const next = value[offset + spaces.length];
      return next === '\n' || (atLineEnd && next === undefined) ? '' : spaces;
    });
  }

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
      return normalize(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, size)));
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
        value = normalize(replacement),
        expected = caller === 'gemini' ? row['expected_replacements'] : undefined;
      if (expected !== undefined && (!Number.isSafeInteger(expected) || expected < 1 || all !== undefined))
        return undefined;
      if (!needle) {
        if (ag || text.length !== 0 || (expected !== undefined && expected !== 1)) return undefined;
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
        // Claude checks ambiguity on the original needle. Empty or horizontal whitespace can
        // consume the following LF, but a replacement containing a line break preserves it.
        const join =
          caller === 'claude' && /^[^\S\r\n]*$/.test(value) && !needle.endsWith('\n') && text.includes(needle + '\n');
        if (join && !all && text.indexOf(needle, text.indexOf(needle) + needle.length) >= 0) return undefined;
        // Outside the deletion case, keep single-line edits literal. Only a multiline
        // replacement has line ends of its own to trim.
        const taken = join ? needle + '\n' : needle,
          multiline = caller === 'claude' && value.includes('\n'),
          inserted = join ? '' : multiline ? claudeReplacement(value, false) : value,
          atBreak = multiline && /[ \t]$/.test(inserted) ? claudeReplacement(inserted, true) : inserted;
        let count = 0;
        for (
          let start = text.indexOf(taken, from);
          start >= 0 && start + taken.length <= until;
          start = text.indexOf(taken, start + taken.length)
        ) {
          if ((++count > 1 && !all && expected === undefined) || count * inserted.length > limits.fileBytes)
            return undefined;
          // Disjoint chunks cannot consume more than the original. Bound the queue even before sorting for overlap.
          if (ag && (available -= taken.length) < 0) return undefined;
          const end = start + taken.length;
          changes.push({ start, end, replacement: end === text.length || text[end] === '\n' ? atBreak : inserted });
        }
        if (!count || (expected !== undefined && count !== expected)) return undefined;
      }
      // Claude applies each row to the preceding result. Antigravity chunks address the original file.
      if (!ag && !apply(changes.splice(0))) return undefined;
    }
    if (ag && !apply(changes)) return undefined;
  }

  // Follow the language scanner's logical lines. A list continues by bracket balance, prose by triple
  // quotes. Only LF ends a physical line. A comment or an escaped quote must not open either span.
  function headers(source: string) {
    const found = new Map<number, { word: string; line: string }>();
    let prose = false,
      depth = 0;
    for (let start = 0, end = 0; start < source.length; start = end + 1) {
      end = source.indexOf('\n', start);
      if (end < 0) end = source.length;
      const line = source.slice(start, end),
        inList = depth > 0,
        continuation = prose || inList,
        raw = start === 0 && line.startsWith('\ufeff') ? line.slice(1) : line,
        indent = continuation ? '' : /^[ \t]*/.exec(raw)![0],
        content = prose ? raw : inList ? raw.trim() : raw.slice(indent.length).trimEnd();
      // The scanner drops blocks below invalid indentation. Never let a dropped opener hide a record.
      if (content && (indent.length % 2 || indent.includes('\t'))) return undefined;
      let quoted = false,
        delta = 0,
        stop = content.length;
      for (let i = 0; i < content.length; i++) {
        const ch = content[i];
        if (quoted) {
          if (ch === '\\') i++;
          else if (ch === '"') quoted = false;
        } else if (content.startsWith('"""', i)) {
          prose = !prose;
          i += 2;
        } else if (!prose) {
          if (ch === '"') quoted = true;
          else if (ch === '#' && (i === 0 || ' \t"],'.includes(content[i - 1]!))) {
            stop = i;
            break;
          } else if (ch === '[') delta++;
          else if (ch === ']') delta--;
        }
      }
      if (inList) {
        depth = Math.max(0, depth + delta);
        prose = false;
      } else if (!continuation) {
        if (!quoted && !prose) depth = Math.max(0, delta);
        const header = /^@([a-z][a-z0-9-]*)[ \t]+[A-Za-z][A-Za-z0-9-]*$/.exec(content.slice(0, stop).trimEnd());
        if (header) found.set(start, { word: header[1]!, line });
      }
    }
    return prose || depth ? undefined : found;
  }

  // Only an original header can be unchanged. Closing a span may turn an untouched example into a record.
  // A replacement starting partway through a header can repeat its suffix just to anchor a field edit.
  const proposed = headers(text);
  if (!proposed) return undefined;
  // A repair can start with malformed source. Without a reliable baseline no header is exempt.
  const known = headers(before),
    words = new Set<string>();
  for (const [start, { word, line }] of proposed) if (known?.get(origin[start]! - 1)?.line !== line) words.add(word);
  return [...words];
}
