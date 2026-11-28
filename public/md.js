// 极简 Markdown 渲染（零依赖）：模拟器里模拟手机端 IM 的渲染效果。先转义 HTML，再处理语法，链接只允许 http(s)。
(function () {
  const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function trimBareUrl(u) {
    let url = u.replace(/[.,;:!?*~_>]+$/, '');
    while (url.endsWith(')') && (url.match(/\(/g) || []).length < (url.match(/\)/g) || []).length) {
      url = url.slice(0, -1).replace(/[.,;:!?*~_>]+$/, '');
    }
    return url;
  }

  function inline(src) {
    const keep = [];
    const hold = (html) => `\u0000${keep.push(html) - 1}\u0000`;
    let s = src
      .replace(/`([^`\n]+)`|\\([\\`*_[\]<>|#])/g, (_, code, escCh) => (
        code !== undefined ? hold(`<code>${esc(code)}</code>`) : hold(esc(escCh))
      ))
      .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, t, u) => hold(`<a href="${esc(u)}" target="_blank" rel="noopener">${esc(t)}</a>`))
      .replace(/https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/g, (raw) => {
        const u = trimBareUrl(raw);
        const tail = raw.slice(u.length);
        return u ? `${hold(`<a href="${esc(u)}" target="_blank" rel="noopener">${esc(u)}</a>`)}${tail}` : raw;
      });
    s = esc(s)
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^\w*])\*([^*\n]+)\*(?!\w)/g, '$1<em>$2</em>')
      .replace(/~~(.+?)~~/g, '<del>$1</del>');
    // eslint-disable-next-line no-control-regex
    for (let pass = 0; pass < 5 && /\u0000\d+\u0000/.test(s); pass++) {
      // eslint-disable-next-line no-control-regex
      s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => keep[+i] ?? '');
    }
    return s;
  }

  function splitTableRow(row) {
    const trimmed = row.trim().replace(/^\|/, '').replace(/(^|[^\\])\|$/, '$1');
    const cells = [];
    let cur = '';
    let inCode = false;
    for (let j = 0; j < trimmed.length; j += 1) {
      const ch = trimmed[j];
      if (ch === '\\' && j + 1 < trimmed.length) {
        if (inCode && trimmed[j + 1] === '|') {
          cur += '|';
          j += 1;
          continue;
        }
        if (!inCode) {
          cur += ch + trimmed[++j];
          continue;
        }
      }
      if (ch === '`') {
        inCode = !inCode;
        cur += ch;
        continue;
      }
      if (ch === '|' && !inCode) {
        cells.push(inline(cur.trim()));
        cur = '';
        continue;
      }
      cur += ch;
    }
    cells.push(inline(cur.trim()));
    return cells;
  }

  function parseFenceOpen(line) {
    const bm = /^\s*(`{3,})\s*([^`\n]*)$/.exec(line);
    if (bm) return { ch: '`', len: bm[1].length, lang: bm[2].trim().split(/\s+/)[0] || '' };
    const tm = /^\s*(~{3,})\s*([^\n]*)$/.exec(line);
    if (tm) return { ch: '~', len: tm[1].length, lang: tm[2].trim().split(/\s+/)[0] || '' };
    return null;
  }

  function isFenceClose(line, ch, len) {
    const m = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
    return Boolean(m && m[1][0] === ch && m[1].length >= len);
  }

  function render(md) {
    const lines = String(md ?? '').replace(/\r/g, '').split('\n');
    const out = [];
    let i = 0;
    const para = [];
    const flush = () => {
      if (!para.length) return;
      out.push(`<p>${para.map((l) => inline(l.replace(/ {2,}$/, ''))).join('<br>')}</p>`);
      para.length = 0;
    };
    while (i < lines.length) {
      const l = lines[i];
      let m;
      const fo = parseFenceOpen(l);
      if (fo) {
        flush();
        const { ch: fChar, len: fLen, lang } = fo;
        const body = [];
        i++;
        while (i < lines.length && !isFenceClose(lines[i], fChar, fLen)) body.push(lines[i++]);
        i++;
        const html = body.map((b) => lang === 'diff' && /^[+-]/.test(b) ? `<span class="${b[0] === '+' ? 'add' : 'del'}">${esc(b)}</span>` : esc(b)).join('\n');
        out.push(`<pre><code>${html}</code></pre>`);
        continue;
      }
      if (!l.trim()) { flush(); i++; continue; }
      if ((m = l.match(/^(#{1,6})\s+(.*)$/))) { flush(); out.push(`<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`); i++; continue; }
      if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) { flush(); out.push('<hr>'); i++; continue; }
      if (/^\s*>/.test(l)) {
        flush();
        const q = [];
        while (i < lines.length && /^\s*>/.test(lines[i])) q.push(lines[i++].replace(/^\s*>\s?/, ''));
        out.push(`<blockquote>${render(q.join('\n'))}</blockquote>`);
        continue;
      }
      if (/^\s*([-*+]|\d+[.)])\s+/.test(l)) {
        flush();
        const ordered = /^\s*\d/.test(l);
        const itemRe = ordered ? /^\s*\d+[.)]\s+/ : /^\s*[-*+]\s+/;
        const items = [];
        while (i < lines.length && itemRe.test(lines[i])) {
          let item = lines[i++].replace(itemRe, '');
          while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !/^\s*([-*+]|\d+[.)])\s+/.test(lines[i])) item += '\n' + lines[i++].trim();
          items.push(`<li>${item.split('\n').map((x) => inline(x.replace(/ {2,}$/, ''))).join('<br>')}</li>`);
        }
        out.push(ordered ? `<ol>${items.join('')}</ol>` : `<ul>${items.join('')}</ul>`);
        continue;
      }
      if (/^\s*\|.*\|\s*$/.test(l) && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1] ?? '')) {
        flush();
        const head = splitTableRow(l);
        i += 2;
        const rows = [];
        while (i < lines.length && /^\s*\|/.test(lines[i])) rows.push(splitTableRow(lines[i++]));
        out.push(`<div class="tbl"><table><tr>${head.map((c) => `<th>${c}</th>`).join('')}</tr>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</table></div>`);
        continue;
      }
      para.push(l);
      i++;
    }
    flush();
    return out.join('');
  }

  window.renderMarkdown = render;
})();
