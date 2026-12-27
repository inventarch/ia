export function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function renderInline(line: string): string {
  let out = escapeHtml(line);
  // Inline code first so contents are not double-formatted
  const codeSlots: string[] = [];
  out = out.replace(/`([^`]+)`/g, (_m, code: string) => {
    const idx = codeSlots.length;
    codeSlots.push(`<code>${code}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/\*([^*]+)\*/g, '<em>$1</em>');
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label: string, url: string) => {
    const safeUrl = /^https?:\/\//i.test(url) ? url : '#';
    return `<a href="${safeUrl}" data-ext-link="${escapeHtml(url)}">${label}</a>`;
  });
  out = out.replace(/\u0000CODE(\d+)\u0000/g, (_m, idx: string) => codeSlots[Number(idx)] ?? '');
  return out;
}

export function renderMarkdown(markdown: string): string {
  const lines = markdown.replaceAll('\r\n', '\n').split('\n');
  const html: string[] = [];
  let inCode = false;
  let codeLines: string[] = [];
  let inList: 'ul' | 'ol' | null = null;
  let tableRows: string[][] = [];

  const flushList = () => {
    if (inList) {
      html.push(`</${inList}>`);
      inList = null;
    }
  };

  const flushTable = () => {
    if (tableRows.length === 0) return;
    const [header, ...rest] = tableRows;
    const bodyRows = rest.filter((row) => !row.every((c) => /^[-:]+$/.test(c.trim())));
    html.push('<table><thead><tr>');
    for (const cell of header ?? []) html.push(`<th>${renderInline(cell.trim())}</th>`);
    html.push('</tr></thead><tbody>');
    for (const row of bodyRows) {
      html.push('<tr>');
      for (const cell of row) html.push(`<td>${renderInline(cell.trim())}</td>`);
      html.push('</tr>');
    }
    html.push('</tbody></table>');
    tableRows = [];
  };

  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      flushList();
      flushTable();
      if (!inCode) {
        inCode = true;
        codeLines = [];
      } else {
        html.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
        inCode = false;
      }
      continue;
    }
    if (inCode) {
      codeLines.push(line);
      continue;
    }

    const trimmed = line.trim();
    if (trimmed.startsWith('|') && trimmed.endsWith('|')) {
      flushList();
      tableRows.push(trimmed.slice(1, -1).split('|'));
      continue;
    } else {
      flushTable();
    }

    if (trimmed === '') {
      flushList();
      continue;
    }

    const heading = /^(#{1,4})\s+(.*)$/.exec(trimmed);
    if (heading) {
      flushList();
      const level = heading[1]!.length;
      html.push(`<h${level}>${renderInline(heading[2]!)}</h${level}>`);
      continue;
    }

    if (trimmed.startsWith('>')) {
      flushList();
      html.push(`<blockquote>${renderInline(trimmed.slice(1).trim())}</blockquote>`);
      continue;
    }

    const ulMatch = /^[-*]\s+(.*)$/.exec(trimmed);
    if (ulMatch) {
      if (inList !== 'ul') {
        flushList();
        inList = 'ul';
        html.push('<ul>');
      }
      html.push(`<li>${renderInline(ulMatch[1]!)}</li>`);
      continue;
    }

    const olMatch = /^\d+\.\s+(.*)$/.exec(trimmed);
    if (olMatch) {
      if (inList !== 'ol') {
        flushList();
        inList = 'ol';
        html.push('<ol>');
      }
      html.push(`<li>${renderInline(olMatch[1]!)}</li>`);
      continue;
    }

    flushList();
    html.push(`<p>${renderInline(trimmed)}</p>`);
  }

  flushList();
  flushTable();
  if (inCode) {
    html.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
  }
  return html.join('\n');
}
