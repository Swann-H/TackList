// ============================================================================
// Markdown 划选样式工具条与格式化引擎
// 依赖 markdown.js（需在其后加载）：_mdEditor / mdParseBlocks / mdRenderBlock /
// _mdIsMarkdownOn / _mdSourceOffsetFromSelectionPoint / _mdActiveBlock 等
//
// 设计要点：
//   · 不改变存储格式：所有按钮操作都改写 Markdown 源文（_mdEditor.source / 活动 textarea）；
//   · 纯函数引擎（_mf*）+ 工具条 UI（_mf*）分离，便于回归测试；
//   · 支持两种选区态：渲染态原生选区（DOM Range）与行内 textarea 选区；
//   · 首期仅桌面端（hover:hover + pointer:fine）启用，触屏沿用系统原生选择菜单。
// ============================================================================

/* ==================== 基础常量 ==================== */

const MF_BOLD = 1;
const MF_ITALIC = 2;
const MF_STRIKE = 4;
const MF_UNDERLINE = 8;
const MF_HIGHLIGHT = 16;
const MF_MARKS_ALL = MF_BOLD | MF_ITALIC | MF_STRIKE | MF_UNDERLINE | MF_HIGHLIGHT;
// 规范嵌套顺序（外 → 内）：高亮 → 下划线 → 加粗 → 删除线 → 斜体
const MF_MARK_ORDER = [MF_HIGHLIGHT, MF_UNDERLINE, MF_BOLD, MF_STRIKE, MF_ITALIC];

const MF_STYLE_ITEMS = [
    { key: 'p', label: '正文', icon: '<i class="fas fa-paragraph"></i>' },
    { key: 'h1', label: '一级标题', icon: '<span class="mf-h-glyph">H<sub>1</sub></span>' },
    { key: 'h2', label: '二级标题', icon: '<span class="mf-h-glyph">H<sub>2</sub></span>' },
    { key: 'h3', label: '三级标题', icon: '<span class="mf-h-glyph">H<sub>3</sub></span>' },
    { key: 'ul', label: '无序列表', icon: '<i class="fas fa-list-ul"></i>' },
    { key: 'ol', label: '有序列表', icon: '<i class="fas fa-list-ol"></i>' },
    { key: 'task', label: '检查项', icon: '<i class="fas fa-square-check"></i>' },
    { key: 'quote', label: '引用', icon: '<i class="fas fa-quote-right"></i>' }
];

/* ==================== 块模型辅助 ==================== */

// 块正文内容在源码中的区间（排除标题 # / 引用 > / 列表标记 / 任务复选框 / 缩进）。
// 返回 null 表示该块不参与行内格式化（代码块 / 空行 / 分割线）。
function _mfBlockContentRange(block) {
    if (!block) return null;
    if (block.type === 'code' || block.type === 'blank' || block.type === 'hr') return null;
    const raw = block.raw || '';
    if (block.type === 'heading' || block.type === 'quote') {
        const text = block.text != null ? block.text : '';
        const start = block.start + Math.max(0, raw.length - text.length);
        return { start: start, end: start + text.length, text: text };
    }
    if (block.type === 'li') {
        let localStart = block.prefixLen || 0;
        if (block.task) {
            const m = raw.slice(localStart).match(/^\[([ xX])\]\s+/);
            if (m) localStart += m[0].length;
        }
        const text = block.content != null ? block.content : raw.slice(localStart);
        const start = block.start + localStart;
        return { start: start, end: start + text.length, text: text };
    }
    // 普通段落
    return { start: block.start, end: block.start + raw.length, text: raw };
}

function _mfBlockStyle(block) {
    if (!block) return null;
    if (block.type === 'heading') return 'h' + Math.max(1, Math.min(3, block.level || 1));
    if (block.type === 'quote') return 'quote';
    if (block.type === 'li') return block.task ? 'task' : (block.ordered ? 'ol' : 'ul');
    if (block.type === 'p' || block.type === 'paragraph') return 'p';
    return null;
}

/* ==================== 行内扫描器 ==================== */
// 把一行正文解析为原子数组，原子携带源码区间、可见文本与已有强调标记位。
// 解析优先级与 mdInline / mdInlineEmphasis 保持一致：
//   行内代码 → 反斜杠转义 → 图片 → 链接 → @提及 → 加粗 → 删除线 → 下划线 → 高亮 → 斜体
// 说明：受保护 token 在强调扫描中整体替换为 \u0000 占位符，外层强调标记会落在 token 原子上；
//       链接被拆平为 [ / 标签原子 / ](url) 三段，标签内部递归扫描（与 mdInline 对 label 再跑强调一致）。

function _mfScanLineAtoms(text) {
    text = String(text == null ? '' : text);
    const len = text.length;
    const work = text.split('');
    const tokens = [];

    const rangeMasked = function (start, end) {
        for (let i = start; i < end; i++) {
            if (work[i] === '\u0000') return true;
        }
        return false;
    };
    const maskRange = function (start, end) {
        for (let i = start; i < end; i++) work[i] = '\u0000';
    };

    // 1) 行内代码
    let m;
    let re = /`([^`\n]+)`/g;
    while ((m = re.exec(text)) !== null) {
        const start = m.index;
        const end = start + m[0].length;
        if (rangeMasked(start, end)) continue;
        tokens.push({ start: start, end: end, type: 'code', raw: m[0], text: m[1], markable: false, atomic: true });
        maskRange(start, end);
    }

    // 2) 反斜杠转义
    re = /\\([\\`*_{}\[\]()#+\-.!~>])/g;
    while ((m = re.exec(text)) !== null) {
        const start = m.index;
        const end = start + m[0].length;
        if (rangeMasked(start, end)) continue;
        tokens.push({ start: start, end: end, type: 'escape', raw: m[0], text: m[1], markable: true, atomic: false });
        maskRange(start, end);
    }

    // 3) 图片
    re = /!\[([^\]\n]*)\]\(([^)\s]+)(?:\s+["']([^"']*)["'])?\)/g;
    while ((m = re.exec(text)) !== null) {
        const start = m.index;
        const end = start + m[0].length;
        if (rangeMasked(start, end)) continue;
        const safe = (typeof mdSanitizeUrl === 'function') ? mdSanitizeUrl(m[2]) : m[2];
        if (!safe) continue;
        tokens.push({ start: start, end: end, type: 'image', raw: m[0], text: '', markable: false, atomic: true });
        maskRange(start, end);
    }

    // 4) 链接
    re = /\[([^\]\n]+)\]\(([^)\s]+)(?:\s+["']([^"']*)["'])?\)/g;
    while ((m = re.exec(text)) !== null) {
        const start = m.index;
        const end = start + m[0].length;
        if (rangeMasked(start, end)) continue;
        const safe = (typeof mdSanitizeUrl === 'function') ? mdSanitizeUrl(m[2]) : m[2];
        if (!safe) continue;
        const labelStart = start + 1;
        const labelText = m[1];
        const labelAtoms = _mfScanLineAtoms(labelText);
        labelAtoms.forEach(function (a) { a.start += labelStart; a.end += labelStart; });
        tokens.push({
            start: start, end: end, type: 'link', raw: m[0], text: labelText,
            markable: false, atomic: false,
            labelStart: labelStart, labelEnd: labelStart + labelText.length,
            labelAtoms: labelAtoms,
            url: m[2], title: m[3] || ''
        });
        maskRange(start, end);
    }

    // 5) @提及（在已遮罩代码/转义/图片/链接的副本上解析，索引与原文一致）
    if (typeof parsePeopleMentions === 'function' && work.indexOf('@') !== -1) {
        let mentions = [];
        try { mentions = parsePeopleMentions(work.join('')); } catch (e) { mentions = []; }
        mentions.forEach(function (mt) {
            const start = mt.start;
            const end = mt.end;
            if (start == null || end == null || end <= start || end > len) return;
            if (rangeMasked(start, end)) return;
            tokens.push({ start: start, end: end, type: 'mention', raw: text.slice(start, end), text: text.slice(start, end), markable: false, atomic: true });
            maskRange(start, end);
        });
    }

    tokens.sort(function (a, b) { return a.start - b.start; });

    // 6) 强调标记扫描（在遮罩后的字符串上按 mdInlineEmphasis 同序执行）
    const charMarks = new Uint16Array(len);
    const markRange = function (start, end, bit) {
        const s = Math.max(0, start);
        const e = Math.min(len, end);
        for (let i = s; i < e; i++) charMarks[i] |= bit;
    };
    let masked = work.join('');

    masked = masked.replace(/\*\*([^\n]+?)\*\*/g, function (match, content, offset) {
        markRange(offset + 2, offset + match.length - 2, MF_BOLD);
        return '\u0000\u0000' + content + '\u0000\u0000';
    });
    masked = masked.replace(/__([^\n]+?)__/g, function (match, content, offset) {
        markRange(offset + 2, offset + match.length - 2, MF_BOLD);
        return '\u0000\u0000' + content + '\u0000\u0000';
    });
    masked = masked.replace(/~~([^\n]+?)~~/g, function (match, content, offset) {
        markRange(offset + 2, offset + match.length - 2, MF_STRIKE);
        return '\u0000\u0000' + content + '\u0000\u0000';
    });
    masked = masked.replace(/(^|[^+])\+\+([^\n]+?)\+\+(?!\+)/g, function (match, before, content, offset, full) {
        const openPos = offset + before.length;
        const closePos = offset + match.length - 2;
        const canOpen = (typeof _mdCanOpenDoubleDelim === 'function') ? _mdCanOpenDoubleDelim(full, openPos) : true;
        const canClose = (typeof _mdCanCloseDoubleDelim === 'function') ? _mdCanCloseDoubleDelim(full, closePos) : true;
        if (!canOpen || !canClose) return match;
        markRange(openPos + 2, closePos, MF_UNDERLINE);
        return before + '\u0000\u0000' + content + '\u0000\u0000';
    });
    masked = masked.replace(/(^|[^=])==([^\n]+?)==(?!\=)/g, function (match, before, content, offset, full) {
        const openPos = offset + before.length;
        const closePos = offset + match.length - 2;
        const canOpen = (typeof _mdCanOpenDoubleDelim === 'function') ? _mdCanOpenDoubleDelim(full, openPos) : true;
        const canClose = (typeof _mdCanCloseDoubleDelim === 'function') ? _mdCanCloseDoubleDelim(full, closePos) : true;
        if (!canOpen || !canClose) return match;
        markRange(openPos + 2, closePos, MF_HIGHLIGHT);
        return before + '\u0000\u0000' + content + '\u0000\u0000';
    });
    masked = masked.replace(/(^|[^*])\*([^*\n]+?)\*(?!\*)/g, function (match, before, content, offset, full) {
        const openPos = offset + before.length;
        const closePos = offset + match.length - 1;
        const canOpen = (typeof _mdCanOpenEmphasis === 'function') ? _mdCanOpenEmphasis(full, openPos) : true;
        const canClose = (typeof _mdCanCloseEmphasis === 'function') ? _mdCanCloseEmphasis(full, closePos) : true;
        if (!canOpen || !canClose) return match;
        markRange(openPos + 1, closePos, MF_ITALIC);
        return before + '\u0000' + content + '\u0000';
    });
    masked = masked.replace(/(^|[^_\w])_([^_\n]+?)_(?!\w)/g, function (match, before, content, offset) {
        const openPos = offset + before.length;
        const closePos = offset + match.length - 1;
        markRange(openPos + 1, closePos, MF_ITALIC);
        return before + '\u0000' + content + '\u0000';
    });

    // 7) 组装原子（按源码顺序：空隙逐字符 → 受保护 token）
    const atoms = [];
    let cursor = 0;
    const pushPlain = function (from, to) {
        for (let i = from; i < to; i++) {
            // 强调定界符已在 masked 中置为 \u0000：不再作为正文字符输出（由 marks 重新序列化）
            if (masked.charAt(i) === '\u0000') continue;
            atoms.push({
                start: i, end: i + 1, type: 'text', raw: text[i], text: text[i],
                markable: true, atomic: false, marks: charMarks[i] & MF_MARKS_ALL
            });
        }
    };
    tokens.forEach(function (tok) {
        if (tok.start < cursor) return;
        pushPlain(cursor, tok.start);
        const outerMarks = charMarks[tok.start] & MF_MARKS_ALL;
        if (tok.type === 'link') {
            // 拆平链接：[ + 标签原子 + ](url)
            atoms.push({ start: tok.start, end: tok.start + 1, type: 'syntax', raw: '[', text: '', markable: false, atomic: true, marks: 0 });
            tok.labelAtoms.forEach(function (a) {
                const copy = Object.assign({}, a);
                copy.marks = (copy.marks | outerMarks) & MF_MARKS_ALL;
                atoms.push(copy);
            });
            const suffixStart = tok.labelEnd;
            atoms.push({
                start: suffixStart, end: tok.end, type: 'syntax',
                raw: text.slice(suffixStart, tok.end), text: '', markable: false, atomic: true, marks: 0
            });
        } else {
            atoms.push({
                start: tok.start, end: tok.end, type: tok.type, raw: tok.raw, text: tok.text,
                markable: !!tok.markable, atomic: !!tok.atomic, marks: outerMarks
            });
        }
        cursor = tok.end;
    });
    pushPlain(cursor, len);
    return atoms;
}

// 把原子序列按规范标记序列化回 Markdown 源文；同时写入每个原子的 _newStart/_newEnd（新文本偏移）。
function _mfSerializeAtoms(atoms) {
    const chunks = [];
    let pos = 0;
    const emit = function (s) { if (s) { chunks.push(s); pos += s.length; } };
    const stack = []; // [{ mark, token }]
    const marksOf = function (a) { return a.marks & MF_MARKS_ALL; };

    const chooseItalicToken = function (i) {
        const cur = atoms[i];
        if (cur.marks & MF_BOLD) return '_';
        if (i > 0 && (atoms[i - 1].marks & MF_BOLD) && !(atoms[i - 1].marks & MF_ITALIC)) return '_';
        // 向后看：斜体连续段结束后若紧邻加粗，闭合的 * 会与 ** 粘连成 ***，改用 _
        let j = i;
        while (j < atoms.length && (atoms[j].marks & MF_ITALIC)) j++;
        if (j < atoms.length && (atoms[j].marks & MF_BOLD) && !(atoms[j].marks & MF_ITALIC)) return '_';
        return '*';
    };
    const tokenFor = function (mark, atomIndex) {
        if (mark === MF_HIGHLIGHT) return '==';
        if (mark === MF_UNDERLINE) return '++';
        if (mark === MF_BOLD) return '**';
        if (mark === MF_STRIKE) return '~~';
        if (mark === MF_ITALIC) return chooseItalicToken(atomIndex);
        return '';
    };

    for (let i = 0; i < atoms.length; i++) {
        const a = atoms[i];
        const mask = marksOf(a);
        const desired = [];
        for (let k = 0; k < MF_MARK_ORDER.length; k++) {
            if (mask & MF_MARK_ORDER[k]) desired.push(MF_MARK_ORDER[k]);
        }
        let common = 0;
        while (common < stack.length && common < desired.length && stack[common].mark === desired[common]) common++;
        while (stack.length > common) {
            emit(stack.pop().token);
        }
        for (let k = common; k < desired.length; k++) {
            const mark = desired[k];
            const token = tokenFor(mark, i);
            stack.push({ mark: mark, token: token });
            emit(token);
        }
        a._newStart = pos;
        emit(a.raw);
        a._newEnd = pos;
    }
    while (stack.length) emit(stack.pop().token);
    return chunks.join('');
}

/* ==================== 行内格式引擎 ==================== */

function _mfTrimRange(text, s, e) {
    s = Math.max(0, Math.min(text.length, s));
    e = Math.max(0, Math.min(text.length, e));
    if (s > e) { const t = s; s = e; e = t; }
    while (s < e && /\s/.test(text.charAt(s))) s++;
    while (e > s && /\s/.test(text.charAt(e - 1))) e--;
    return (s < e) ? { from: s, to: e } : null;
}

function _mfResolveTargets(atoms, from, to) {
    const idx = [];
    for (let i = 0; i < atoms.length; i++) {
        const a = atoms[i];
        if (!a.markable) continue;
        if (a.end > from && a.start < to) idx.push(i);
    }
    return idx;
}

function _mfToggleMarkInLine(lineText, s, e, bit) {
    const trimmed = _mfTrimRange(lineText, s, e);
    if (!trimmed) return null;
    const atoms = _mfScanLineAtoms(lineText);
    let targetIdx = _mfResolveTargets(atoms, trimmed.from, trimmed.to);
    if (!targetIdx.length) return null;
    const allHave = targetIdx.every(function (i) { return !!(atoms[i].marks & bit); });
    if ((bit === MF_ITALIC || bit === MF_UNDERLINE || bit === MF_HIGHLIGHT) && !allHave) {
        // 单 * 斜体 / ++下划线++ / ==高亮== 在英文词内无法通过 flank 判定：自动扩展到完整单词边界
        const isWordAtom = function (a) {
            return a && a.type === 'text' && a.raw.length === 1 && /[A-Za-z0-9]/.test(a.raw);
        };
        let first = targetIdx[0];
        let last = targetIdx[targetIdx.length - 1];
        while (first > 0 && isWordAtom(atoms[first - 1])) { first--; targetIdx.unshift(first); }
        while (last < atoms.length - 1 && isWordAtom(atoms[last + 1])) { last++; targetIdx.push(last); }
    }
    targetIdx.forEach(function (i) {
        if (allHave) atoms[i].marks &= ~bit;
        else atoms[i].marks |= bit;
    });
    const newText = _mfSerializeAtoms(atoms);
    const firstAtom = atoms[targetIdx[0]];
    const lastAtom = atoms[targetIdx[targetIdx.length - 1]];
    return {
        text: newText,
        from: firstAtom._newStart,
        to: lastAtom._newEnd,
        changed: newText !== lineText
    };
}

function _mfGetLineMarks(lineText, s, e) {
    const trimmed = _mfTrimRange(lineText, s, e);
    if (!trimmed) return { marks: 0, hasTarget: false };
    const atoms = _mfScanLineAtoms(lineText);
    const targetIdx = _mfResolveTargets(atoms, trimmed.from, trimmed.to);
    if (!targetIdx.length) return { marks: 0, hasTarget: false };
    let mask = MF_MARKS_ALL;
    targetIdx.forEach(function (i) { mask &= atoms[i].marks; });
    return { marks: mask & MF_MARKS_ALL, hasTarget: true };
}

// 对一段块正文（可含换行）应用行内标记；返回新正文与新选区（正文内相对偏移）
function _mfApplyInlineToContent(content, s, e, bit) {
    content = String(content == null ? '' : content);
    const lines = content.split('\n');
    const newLines = [];
    const targets = [];
    let lineStart = 0;
    let changed = false;
    for (let li = 0; li < lines.length; li++) {
        const line = lines[li];
        const lineEnd = lineStart + line.length;
        const ls = Math.max(0, s - lineStart);
        const le = Math.min(line.length, e - lineStart);
        let res = null;
        if (le > ls) res = _mfToggleMarkInLine(line, ls, le, bit);
        if (res && res.changed) {
            changed = true;
            newLines.push(res.text);
            targets.push({ line: li, from: res.from, to: res.to });
        } else {
            newLines.push(line);
        }
        lineStart = lineEnd + 1;
    }
    if (!changed) return { content: content, from: s, to: e, changed: false };
    // 计算新行起点
    const newStarts = [];
    let off = 0;
    for (let i = 0; i < newLines.length; i++) {
        newStarts[i] = off;
        off += newLines[i].length + 1;
    }
    const first = targets[0];
    const last = targets[targets.length - 1];
    return {
        content: newLines.join('\n'),
        from: newStarts[first.line] + first.from,
        to: newStarts[last.line] + last.to,
        changed: true
    };
}

function _mfGetContentMarks(content, s, e) {
    const lines = String(content == null ? '' : content).split('\n');
    let lineStart = 0;
    let any = false;
    let mask = MF_MARKS_ALL;
    for (let li = 0; li < lines.length; li++) {
        const line = lines[li];
        const ls = Math.max(0, s - lineStart);
        const le = Math.min(line.length, e - lineStart);
        if (le > ls) {
            const r = _mfGetLineMarks(line, ls, le);
            if (r.hasTarget) {
                any = true;
                mask &= r.marks;
            }
        }
        lineStart += line.length + 1;
    }
    return { marks: any ? (mask & MF_MARKS_ALL) : 0, hasTarget: any };
}

// 对整篇源码应用行内标记；返回 { source, from, to, changed }
function mfApplyInlineMark(source, from, to, bit) {
    source = (typeof mdNormalizeSource === 'function') ? mdNormalizeSource(source) : String(source == null ? '' : source);
    from = Math.max(0, Math.min(source.length, from));
    to = Math.max(0, Math.min(source.length, to));
    if (from > to) { const t = from; from = to; to = t; }
    const blocks = (typeof mdParseBlocks === 'function') ? mdParseBlocks(source) : [];
    let out = '';
    let cursor = 0;
    let changed = false;
    let selFrom = null;
    let selTo = null;
    blocks.forEach(function (block) {
        if (!(block.start < to && block.end > from)) return;
        const range = _mfBlockContentRange(block);
        if (!range) return;
        const localFrom = Math.max(0, from - range.start);
        const localTo = Math.min(range.text.length, to - range.start);
        if (localTo <= localFrom) return;
        const res = _mfApplyInlineToContent(range.text, localFrom, localTo, bit);
        if (!res || !res.changed) return;
        changed = true;
        const newRaw = source.slice(block.start, range.start) + res.content + source.slice(range.end, block.end);
        out += source.slice(cursor, block.start) + newRaw;
        const newBlockStart = out.length - newRaw.length;
        const prefixLen = range.start - block.start;
        if (selFrom == null) selFrom = newBlockStart + prefixLen + res.from;
        selTo = newBlockStart + prefixLen + res.to;
        cursor = block.end;
    });
    if (!changed) return { source: source, from: from, to: to, changed: false };
    out += source.slice(cursor);
    return { source: out, from: selFrom, to: selTo, changed: true };
}

// 查询选区当前格式状态（工具条按钮激活态 / T 菜单当前样式）
function mfGetFormatState(source, from, to) {
    source = (typeof mdNormalizeSource === 'function') ? mdNormalizeSource(source) : String(source == null ? '' : source);
    from = Math.max(0, Math.min(source.length, from));
    to = Math.max(0, Math.min(source.length, to));
    if (from > to) { const t = from; from = to; to = t; }
    const blocks = (typeof mdParseBlocks === 'function') ? mdParseBlocks(source) : [];
    let anyTarget = false;
    let mask = MF_MARKS_ALL;
    const styles = [];
    blocks.forEach(function (block) {
        if (!(block.start < to && block.end > from)) return;
        const style = _mfBlockStyle(block);
        if (style) styles.push(style);
        const range = _mfBlockContentRange(block);
        if (!range) return;
        const localFrom = Math.max(0, from - range.start);
        const localTo = Math.min(range.text.length, to - range.start);
        if (localTo <= localFrom) return;
        const r = _mfGetContentMarks(range.text, localFrom, localTo);
        if (r.hasTarget) {
            anyTarget = true;
            mask &= r.marks;
        }
    });
    let blockStyle = null;
    if (styles.length) {
        const same = styles.every(function (s) { return s === styles[0]; });
        blockStyle = same ? styles[0] : null;
    }
    return {
        marks: anyTarget ? (mask & MF_MARKS_ALL) : 0,
        hasTarget: anyTarget,
        blockStyle: blockStyle
    };
}

/* ==================== 块级样式引擎 ==================== */

// 对选区覆盖的块应用段落样式（p / h1 / h2 / h3 / ul / ol / task / quote）
function mfApplyBlockStyle(source, from, to, style) {
    source = (typeof mdNormalizeSource === 'function') ? mdNormalizeSource(source) : String(source == null ? '' : source);
    from = Math.max(0, Math.min(source.length, from));
    to = Math.max(0, Math.min(source.length, to));
    if (from > to) { const t = from; from = to; to = t; }
    const blocks = (typeof mdParseBlocks === 'function') ? mdParseBlocks(source) : [];
    const affected = blocks.filter(function (b) {
        return b.start < to && b.end > from && _mfBlockStyle(b) != null;
    });
    if (!affected.length) return { source: source, from: from, to: to, changed: false };
    let out = '';
    let cursor = 0;
    let changed = false;
    let olIndex = 1;
    let selFrom = null;
    let selTo = null;
    affected.forEach(function (b) {
        const range = _mfBlockContentRange(b);
        if (!range) return;
        const cur = _mfBlockStyle(b);
        const content = range.text;
        const raw = b.raw || '';
        const indentMatch = raw.match(/^[ \t]*/);
        const indent = indentMatch ? indentMatch[0] : '';
        let newRaw = raw;
        if (style === 'ol') {
            // 有序列表：选区内的有序项统一从 1 重新编号
            newRaw = indent + (olIndex++) + '. ' + content;
        } else if (style !== cur) {
            switch (style) {
                case 'p': newRaw = content; break;
                case 'h1': newRaw = '# ' + content; break;
                case 'h2': newRaw = '## ' + content; break;
                case 'h3': newRaw = '### ' + content; break;
                case 'ul': newRaw = indent + '- ' + content; break;
                case 'task': newRaw = indent + '- [ ] ' + content; break;
                case 'quote': newRaw = '> ' + content; break;
                default: newRaw = raw;
            }
        }
        if (newRaw !== raw) changed = true;
        out += source.slice(cursor, b.start) + newRaw;
        const newBlockStart = out.length - newRaw.length;
        const newContentStart = newBlockStart + (newRaw.length - content.length);
        if (selFrom == null) selFrom = newContentStart;
        selTo = newContentStart + content.length;
        cursor = b.end;
    });
    if (!changed) return { source: source, from: from, to: to, changed: false };
    out += source.slice(cursor);
    return { source: out, from: selFrom, to: selTo, changed: true };
}

/* ==================== 链接引擎 ==================== */

// 在单行正文里查找合法链接（先遮罩行内代码，避免代码中的 [x](y) 被误认）
function _mfFindLinksInContent(content) {
    const out = [];
    if (!content || content.indexOf('[') === -1) return out;
    const masked = content.replace(/`([^`\n]+)`/g, function (all) { return new Array(all.length + 1).join('\u0000'); });
    const re = /\[([^\]\n]+)\]\(([^)\s]+)(?:\s+["']([^"']*)["'])?\)/g;
    let m;
    while ((m = re.exec(masked)) !== null) {
        const safe = (typeof mdSanitizeUrl === 'function') ? mdSanitizeUrl(m[2]) : m[2];
        if (!safe) continue;
        const start = m.index;
        const end = start + m[0].length;
        const labelStart = start + 1;
        const labelEnd = labelStart + m[1].length;
        out.push({
            start: start, end: end, labelStart: labelStart, labelEnd: labelEnd,
            label: content.slice(labelStart, labelEnd),
            url: m[2], title: m[3] || '',
            raw: content.slice(start, end)
        });
    }
    return out;
}

function _mfLocateLinkInContent(content, s, e) {
    const links = _mfFindLinksInContent(content);
    for (let i = 0; i < links.length; i++) {
        const l = links[i];
        if (l.start < e && l.end > s) return l;
    }
    return null;
}

function _mfNormalizeLinkInput(url, title) {
    let clean = String(url == null ? '' : url).trim();
    if (!clean) return { error: '请输入链接地址' };
    if (/[\s)]/.test(clean)) return { error: '链接地址不能包含空格或右括号' };
    const safe = (typeof mdSanitizeUrl === 'function') ? mdSanitizeUrl(clean) : clean;
    if (!safe) return { error: '链接地址格式无效' };
    const href = (typeof mdNormalizeLinkHref === 'function') ? mdNormalizeLinkHref(safe) : safe;
    if (!href) return { error: '链接格式无效（支持 http(s)://、站内路径或域名）' };
    const t = String(title == null ? '' : title).replace(/["'\r\n]/g, '').trim();
    return { href: href, title: t };
}

// 应用链接：插入 / 更新 / 移除（remove=true 时移除已有链接）
function mfApplyLink(source, from, to, url, title, remove) {
    source = (typeof mdNormalizeSource === 'function') ? mdNormalizeSource(source) : String(source == null ? '' : source);
    from = Math.max(0, Math.min(source.length, from));
    to = Math.max(0, Math.min(source.length, to));
    if (from > to) { const t = from; from = to; to = t; }
    const blocks = (typeof mdParseBlocks === 'function') ? mdParseBlocks(source) : [];
    const hitBlocks = blocks.filter(function (b) { return b.start < to && b.end > from; });
    const contentBlocks = hitBlocks.filter(function (b) { return _mfBlockContentRange(b) != null; });
    if (contentBlocks.length !== 1 || hitBlocks.some(function (b) { return b.type === 'code'; })) {
        return { error: '链接仅支持单行文本' };
    }
    const block = contentBlocks[0];
    const range = _mfBlockContentRange(block);
    if (!range) return { error: '链接仅支持单行文本' };
    const content = range.text;
    const localFrom = Math.max(0, Math.min(content.length, from - range.start));
    const localTo = Math.max(0, Math.min(content.length, to - range.start));
    if (localTo <= localFrom) return { error: '请先选中文字' };

    const existing = _mfLocateLinkInContent(content, localFrom, localTo);
    let newContent = content;
    let newLocalFrom = localFrom;
    let newLocalTo = localTo;

    if (remove) {
        if (!existing) return { changed: false, source: source, from: from, to: to };
        newContent = content.slice(0, existing.start) + existing.label + content.slice(existing.end);
        newLocalFrom = existing.start;
        newLocalTo = existing.start + existing.label.length;
    } else {
        const norm = _mfNormalizeLinkInput(url, title);
        if (norm.error) return { error: norm.error };
        const linkTail = '(' + norm.href + (norm.title ? ' "' + norm.title + '"' : '') + ')';
        if (existing) {
            const newRaw = '[' + existing.label + ']' + linkTail;
            newContent = content.slice(0, existing.start) + newRaw + content.slice(existing.end);
            newLocalFrom = existing.start + 1;
            newLocalTo = newLocalFrom + existing.label.length;
        } else {
            const trimmed = _mfTrimRange(content, localFrom, localTo);
            if (!trimmed) return { error: '请先选中文字' };
            const label = content.slice(trimmed.from, trimmed.to);
            if (label.indexOf(']') !== -1 || label.indexOf('\n') !== -1) {
                return { error: '所选文字包含 ] 或换行，无法创建链接' };
            }
            const newRaw = '[' + label + ']' + linkTail;
            newContent = content.slice(0, trimmed.from) + newRaw + content.slice(trimmed.to);
            newLocalFrom = trimmed.from + 1;
            newLocalTo = newLocalFrom + label.length;
        }
    }
    if (newContent === content) return { changed: false, source: source, from: from, to: to };
    const newRawBlock = source.slice(block.start, range.start) + newContent + source.slice(range.end, block.end);
    const newSource = source.slice(0, block.start) + newRawBlock + source.slice(block.end);
    const prefixLen = range.start - block.start;
    return {
        source: newSource,
        from: range.start + newLocalFrom,
        to: range.start + newLocalTo,
        changed: true
    };
}

// 查询选区所在链接（供链接气泡预填 / 移除按钮）
function mfGetLinkInfoAt(source, from, to) {
    source = (typeof mdNormalizeSource === 'function') ? mdNormalizeSource(source) : String(source == null ? '' : source);
    from = Math.max(0, Math.min(source.length, from));
    to = Math.max(0, Math.min(source.length, to));
    if (from > to) { const t = from; from = to; to = t; }
    const blocks = (typeof mdParseBlocks === 'function') ? mdParseBlocks(source) : [];
    for (let i = 0; i < blocks.length; i++) {
        const b = blocks[i];
        if (!(b.start < to && b.end > from)) continue;
        const range = _mfBlockContentRange(b);
        if (!range) continue;
        const localFrom = Math.max(0, from - range.start);
        const localTo = Math.min(range.text.length, to - range.start);
        if (localTo <= localFrom) continue;
        const link = _mfLocateLinkInContent(range.text, localFrom, localTo);
        if (link) return link;
    }
    return null;
}

/* ==================== 可见文本投影 / 反向选区恢复 ==================== */

// 源码偏移 → 块内可见文本（DOM textContent）下标。用于重渲染后反推选区。
function _mfSourceOffsetToVisible(block, pos) {
    if (!block) return null;
    if (block.type === 'code') {
        const raw = block.raw || '';
        const prefixLen = raw.indexOf('\n') + 1 || raw.length;
        const codeStart = block.start + prefixLen;
        const codeLen = (block.codeText || '').length;
        if (pos <= codeStart) return 0;
        if (pos >= codeStart + codeLen) return codeLen;
        return pos - codeStart;
    }
    const range = _mfBlockContentRange(block);
    if (!range) return 0;
    const raw = block.raw || '';
    let prefixVisible = 0;
    if (block.type === 'li') {
        const indentLen = (block.indent || '').length;
        prefixVisible = indentLen;
        if (!block.task) {
            prefixVisible += (block.marker || '').length + 1; // marker + 空格
        }
    }
    const content = range.text;
    const atoms = _mfScanLineAtoms(content);
    let rel = pos - range.start;
    if (rel <= 0) return prefixVisible;
    let visible = 0;
    for (let i = 0; i < atoms.length; i++) {
        const a = atoms[i];
        if (rel <= a.start) break;
        const tlen = (a.text || '').length;
        if (rel < a.end) {
            if (a.type === 'code') {
                // 行内代码原始区间含两侧反引号，可见文本从 a.start+1 开始
                const innerStart = a.start + 1;
                const innerEnd = a.end - 1;
                if (rel <= innerStart) return prefixVisible + visible;
                if (rel >= innerEnd) return prefixVisible + visible + tlen;
                return prefixVisible + visible + Math.min(tlen, rel - innerStart);
            }
            return prefixVisible + visible + Math.min(tlen, Math.max(0, rel - a.start));
        }
        visible += tlen;
    }
    return prefixVisible + visible;
}

function _mfVisiblePointToDom(wrap, idx) {
    const walker = document.createTreeWalker(wrap, NodeFilter.SHOW_TEXT);
    let acc = 0;
    let last = null;
    let n;
    while ((n = walker.nextNode())) {
        const len = n.nodeValue.length;
        if (idx <= acc + len) return { node: n, offset: Math.max(0, idx - acc) };
        acc += len;
        last = n;
    }
    if (last) return { node: last, offset: last.nodeValue.length };
    return { node: wrap, offset: wrap.childNodes.length };
}

function _mfFindBlockForOffset(blocks, pos, preferEnd) {
    let best = null;
    for (let i = 0; i < blocks.length; i++) {
        const b = blocks[i];
        if (b.type === 'blank' || b.type === 'hr') continue;
        if (pos >= b.start && pos <= b.end) {
            const r = _mfBlockContentRange(b);
            if (r && pos >= r.start && pos <= r.end) return b;
            if (!best) best = b;
            if (preferEnd && pos === b.end) best = b;
        }
    }
    if (best) return best;
    // 边界容错：取最接近的块
    for (let i = 0; i < blocks.length; i++) {
        if (blocks[i].start > pos) return blocks[i];
    }
    return blocks.length ? blocks[blocks.length - 1] : null;
}

// 重渲染后按源码区间恢复渲染态选区；失败返回 false
function _mfRestoreRenderedSelection(source, from, to) {
    const el = (typeof _mdEditorEl === 'function') ? _mdEditorEl() : null;
    if (!el || !window.getSelection || !document.createRange) return false;
    const blocks = (typeof mdParseBlocks === 'function') ? mdParseBlocks(source) : [];
    if (!blocks.length) return false;
    const startBlock = _mfFindBlockForOffset(blocks, from, false);
    const endBlock = _mfFindBlockForOffset(blocks, to, true);
    if (!startBlock || !endBlock) return false;
    const getWrap = function (b) {
        return el.querySelector('.md-block[data-md-block-start="' + b.start + '"]');
    };
    const startWrap = getWrap(startBlock);
    const endWrap = getWrap(endBlock);
    if (!startWrap || !endWrap) return false;
    const sIdx = _mfSourceOffsetToVisible(startBlock, from);
    const eIdx = _mfSourceOffsetToVisible(endBlock, to);
    if (sIdx == null || eIdx == null) return false;
    const sp = _mfVisiblePointToDom(startWrap, sIdx);
    const ep = _mfVisiblePointToDom(endWrap, eIdx);
    try {
        const range = document.createRange();
        range.setStart(sp.node, sp.offset);
        range.setEnd(ep.node, ep.offset);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        return true;
    } catch (e) {
        return false;
    }
}

/* ==================== 工具条状态与 DOM ==================== */

const _mfState = {
    inited: false,
    visible: false,
    mode: 'rendered',        // 'rendered' | 'textarea'
    from: 0,
    to: 0,
    rect: null,
    marks: 0,
    hasTarget: false,
    blockStyle: null,
    targetKey: '',
    menuOpen: false,
    menuPinned: false,
    menuActive: 0,
    menuOpenTimer: null,
    menuCloseTimer: null,
    popoverOpen: false,
    popoverCtx: null,
    history: [],
    redo: [],
    touchActive: false,
    refreshRaf: 0,
    scrollRaf: 0,
    mirror: null,
    globalBound: false
};

const MF_HISTORY_MAX = 100;

const MF_MARK_BUTTONS = [
    { action: 'bold', bit: MF_BOLD, icon: 'fa-bold', title: '加粗 (Ctrl+B)' },
    { action: 'italic', bit: MF_ITALIC, icon: 'fa-italic', title: '斜体 (Ctrl+I)' },
    { action: 'strike', bit: MF_STRIKE, icon: 'fa-strikethrough', title: '删除线 (Ctrl+Shift+X)' },
    { action: 'underline', bit: MF_UNDERLINE, icon: 'fa-underline', title: '下划线' },
    { action: 'highlight', bit: MF_HIGHLIGHT, icon: 'fa-highlighter', title: '高亮' }
];

function _mfEnsureCss() {
    if (document.getElementById('md-format-css')) return;
    const style = document.createElement('style');
    style.id = 'md-format-css';
    style.textContent = `
        #md-format-toolbar {
            position: fixed; z-index: 46; display: flex; align-items: center; gap: 1px;
            padding: 4px 5px; border-radius: 10px; background: var(--bg-secondary);
            border: 1px solid var(--border-color);
            box-shadow: 0 8px 24px rgba(15, 23, 42, .18), 0 2px 6px rgba(15, 23, 42, .10);
            color: var(--text-primary); user-select: none; -webkit-user-select: none;
            font-family: inherit;
        }
        #md-format-toolbar.hidden { display: none !important; }
        .mf-btn {
            width: 30px; height: 30px; padding: 0; border: none; border-radius: 7px;
            background: transparent; color: var(--text-secondary);
            display: inline-flex; align-items: center; justify-content: center;
            cursor: pointer; font-size: 14px; line-height: 1; flex: none;
            transition: background-color .12s ease, color .12s ease;
        }
        .mf-btn:hover { background: var(--bg-tertiary, rgba(127,127,127,.14)); color: var(--text-primary); }
        .mf-btn:active { transform: scale(.95); }
        .mf-btn.is-active { background: var(--accent-bg); color: var(--accent-color); }
        .mf-btn.is-disabled { opacity: .35; cursor: default; pointer-events: none; }
        .mf-style-btn { width: auto; min-width: 38px; padding: 0 6px; gap: 3px; font-weight: 700; font-size: 14px; }
        .mf-style-t { font-family: Georgia, "Times New Roman", serif; font-size: 15px; line-height: 1; }
        .mf-caret { font-size: 9px; opacity: .6; margin-left: 1px; }
        .mf-sep { width: 1px; height: 18px; background: var(--border-color); margin: 0 3px; flex: none; }
        .mf-menu {
            position: fixed; z-index: 47; min-width: 168px; padding: 5px; border-radius: 12px;
            background: var(--bg-secondary); border: 1px solid var(--border-color);
            box-shadow: 0 10px 28px rgba(15, 23, 42, .20), 0 2px 8px rgba(15, 23, 42, .10);
            user-select: none; -webkit-user-select: none;
        }
        .mf-menu.hidden { display: none !important; }
        .mf-menu-item {
            display: flex; align-items: center; gap: 10px; width: 100%; padding: 7px 10px;
            border: none; background: transparent; color: var(--text-primary);
            border-radius: 8px; cursor: pointer; font-size: 13px; text-align: left;
            font-family: inherit; line-height: 1.2;
        }
        .mf-menu-item:hover, .mf-menu-item.is-kbd { background: var(--bg-tertiary, rgba(127,127,127,.14)); }
        .mf-menu-item.is-current { background: var(--accent-bg); color: var(--accent-color); }
        .mf-mi-icon { width: 18px; flex: none; display: inline-flex; align-items: center; justify-content: center; color: var(--text-secondary); font-size: 13px; }
        .mf-menu-item.is-current .mf-mi-icon { color: inherit; }
        .mf-h-glyph { font-size: 13px; font-weight: 600; line-height: 1; display: inline-flex; align-items: baseline; }
        .mf-h-glyph sub { position: relative; top: 2px; font-size: 9px; font-weight: 500; margin-left: .5px; }
        .mf-mi-label { flex: 1 1 auto; white-space: nowrap; }
        .mf-mi-check { font-size: 11px; opacity: 0; flex: none; }
        .mf-menu-item.is-current .mf-mi-check { opacity: 1; }
        #md-format-link-pop {
            position: fixed; z-index: 47; width: 286px; max-width: calc(100vw - 16px);
            padding: 8px; border-radius: 12px; background: var(--bg-secondary);
            border: 1px solid var(--border-color);
            box-shadow: 0 10px 28px rgba(15, 23, 42, .20), 0 2px 8px rgba(15, 23, 42, .10);
        }
        #md-format-link-pop.hidden { display: none !important; }
        #mf-link-url {
            width: 100%; box-sizing: border-box; padding: 6px 8px; border-radius: 7px;
            border: 1px solid var(--border-color); background: var(--bg-primary, transparent);
            color: var(--text-primary); font-size: 13px; outline: none; font-family: inherit;
        }
        #mf-link-url:focus { border-color: var(--accent-color); box-shadow: 0 0 0 2px var(--accent-bg); }
        .mf-link-actions { display: flex; align-items: center; gap: 6px; margin-top: 7px; }
        .mf-link-actions button {
            padding: 5px 10px; border-radius: 7px; border: 1px solid var(--border-color);
            background: transparent; color: var(--text-primary); font-size: 12px; cursor: pointer;
            font-family: inherit;
        }
        .mf-link-actions button:hover { background: var(--bg-tertiary, rgba(127,127,127,.14)); }
        .mf-link-actions .mf-link-apply { background: var(--accent-color); border-color: var(--accent-color); color: #fff; }
        .mf-link-actions .mf-link-apply:hover { background: var(--accent-hover); border-color: var(--accent-hover); }
        .mf-link-actions .mf-link-remove { color: #ef4444; border-color: rgba(239, 68, 68, .35); }
        .mf-link-actions .mf-link-spacer { flex: 1 1 auto; }
        .mf-link-actions button.hidden { display: none !important; }
        .md-editor u { text-decoration: underline; text-underline-offset: 2px; }
        .md-mark { background: rgba(250, 204, 21, .38); color: inherit; border-radius: 2px; padding: 0 1px; }
        [data-theme="dark"] .md-mark { background: rgba(250, 204, 21, .28); }
    `;
    document.head.appendChild(style);
}

function _mfEnsureDom() {
    _mfEnsureCss();
    let bar = document.getElementById('md-format-toolbar');
    if (!bar) {
        bar = document.createElement('div');
        bar.id = 'md-format-toolbar';
        bar.className = 'hidden';
        bar.setAttribute('role', 'toolbar');
        bar.setAttribute('aria-label', '文本样式');
        let html = '<button type="button" class="mf-btn mf-style-btn" data-mf-action="style-menu" title="段落样式" aria-haspopup="menu" aria-expanded="false">'
            + '<span class="mf-style-t">T</span><i class="fas fa-chevron-down mf-caret"></i></button>'
            + '<span class="mf-sep"></span>';
        MF_MARK_BUTTONS.forEach(function (b) {
            html += '<button type="button" class="mf-btn" data-mf-mark="' + b.action + '" title="' + b.title + '"><i class="fas ' + b.icon + '"></i></button>';
        });
        html += '<button type="button" class="mf-btn" data-mf-action="code" title="行内代码 (Ctrl+E)"><i class="fas fa-code"></i></button>'
            + '<button type="button" class="mf-btn" data-mf-action="link" title="链接 (Ctrl+K)"><i class="fas fa-link"></i></button>';
        bar.innerHTML = html;
        document.body.appendChild(bar);
    }
    if (!document.getElementById('md-format-style-menu')) {
        const menu = document.createElement('div');
        menu.id = 'md-format-style-menu';
        menu.className = 'mf-menu hidden';
        menu.setAttribute('role', 'menu');
        menu.setAttribute('aria-label', '段落样式');
        document.body.appendChild(menu);
    }
    if (!document.getElementById('md-format-link-pop')) {
        const pop = document.createElement('div');
        pop.id = 'md-format-link-pop';
        pop.className = 'hidden';
        pop.innerHTML = '<input id="mf-link-url" type="text" placeholder="输入链接地址（https://… 或站内路径）" autocomplete="off" spellcheck="false">'
            + '<div class="mf-link-actions">'
            + '<button type="button" class="mf-link-apply" data-mf-link="apply">确定</button>'
            + '<button type="button" class="mf-link-remove hidden" data-mf-link="remove">移除链接</button>'
            + '<span class="mf-link-spacer"></span>'
            + '<button type="button" class="mf-link-cancel" data-mf-link="cancel">取消</button>'
            + '</div>';
        document.body.appendChild(pop);
    }
    _mfBindDomEvents();
}

function _mfGetBar() { return document.getElementById('md-format-toolbar'); }
function _mfGetMenu() { return document.getElementById('md-format-style-menu'); }
function _mfGetLinkPop() { return document.getElementById('md-format-link-pop'); }

function _mfUpdateToolbarUI() {
    const bar = _mfGetBar();
    if (!bar) return;
    bar.querySelectorAll('[data-mf-mark]').forEach(function (btn) {
        const action = btn.dataset.mfMark;
        const def = MF_MARK_BUTTONS.find(function (b) { return b.action === action; });
        if (!def) return;
        btn.classList.toggle('is-disabled', !_mfState.hasTarget);
        btn.classList.toggle('is-active', !!_mfState.hasTarget && !!(_mfState.marks & def.bit));
        btn.setAttribute('aria-pressed', (_mfState.hasTarget && (_mfState.marks & def.bit)) ? 'true' : 'false');
    });
    const linkBtn = bar.querySelector('[data-mf-action="link"]');
    if (linkBtn) linkBtn.classList.toggle('is-disabled', !_mfState.hasTarget);
    _mfRenderStyleMenu();
}

function _mfRenderStyleMenu() {
    const menu = _mfGetMenu();
    if (!menu) return;
    let html = '';
    MF_STYLE_ITEMS.forEach(function (it, i) {
        const cur = _mfState.blockStyle === it.key;
        const kbd = _mfState.menuActive === i;
        html += '<button type="button" class="mf-menu-item' + (cur ? ' is-current' : '') + (kbd ? ' is-kbd' : '')
            + '" role="menuitemradio" aria-checked="' + (cur ? 'true' : 'false') + '" data-mf-style="' + it.key + '">'
            + '<span class="mf-mi-icon">' + it.icon + '</span>'
            + '<span class="mf-mi-label">' + it.label + '</span>'
            + '<i class="fas fa-check mf-mi-check"></i>'
            + '</button>';
    });
    menu.innerHTML = html;
}

function _mfPositionToolbar() {
    const bar = _mfGetBar();
    const rect = _mfState.rect;
    if (!bar || !rect) return;
    bar.classList.remove('hidden');
    const w = bar.offsetWidth || 260;
    const h = bar.offsetHeight || 38;
    const gap = 8;
    let left = rect.left + rect.width / 2 - w / 2;
    left = Math.max(8, Math.min(window.innerWidth - w - 8, left));
    let top = rect.top - h - gap;
    if (top < 8) top = rect.bottom + gap;
    if (top + h > window.innerHeight - 8) top = Math.max(8, window.innerHeight - h - 8);
    bar.style.left = Math.round(left) + 'px';
    bar.style.top = Math.round(top) + 'px';
}

function _mfPositionStyleMenu() {
    const menu = _mfGetMenu();
    const bar = _mfGetBar();
    if (!menu || !bar || !_mfState.menuOpen) return;
    const btn = bar.querySelector('[data-mf-action="style-menu"]');
    if (!btn) return;
    const br = btn.getBoundingClientRect();
    const mw = menu.offsetWidth || 180;
    const mh = menu.offsetHeight || 280;
    let left = br.left;
    left = Math.max(8, Math.min(window.innerWidth - mw - 8, left));
    let top = br.bottom + 4;
    if (top + mh > window.innerHeight - 8) top = Math.max(8, br.top - mh - 4);
    menu.style.left = Math.round(left) + 'px';
    menu.style.top = Math.round(top) + 'px';
}

function _mfPositionLinkPopover() {
    const pop = _mfGetLinkPop();
    const bar = _mfGetBar();
    if (!pop || !bar) return;
    const w = pop.offsetWidth || 286;
    const h = pop.offsetHeight || 78;
    const br = bar.getBoundingClientRect();
    let left = Math.max(8, Math.min(window.innerWidth - w - 8, br.left));
    let top = br.bottom + 6;
    if (top + h > window.innerHeight - 8) top = Math.max(8, br.top - h - 6);
    pop.style.left = Math.round(left) + 'px';
    pop.style.top = Math.round(top) + 'px';
}

function _mfOpenStyleMenu(pinned) {
    if (!_mfState.visible) return;
    if (_mfState.menuCloseTimer) { clearTimeout(_mfState.menuCloseTimer); _mfState.menuCloseTimer = null; }
    const menu = _mfGetMenu();
    const bar = _mfGetBar();
    if (!menu || !bar) return;
    if (!_mfState.menuOpen) {
        _mfState.menuOpen = true;
        _mfState.menuActive = -1;
        _mfState.menuPinned = !!pinned;
        _mfRenderStyleMenu();
        menu.classList.remove('hidden');
        const btn = bar.querySelector('[data-mf-action="style-menu"]');
        if (btn) btn.setAttribute('aria-expanded', 'true');
    } else if (pinned) {
        _mfState.menuPinned = true;
    }
    _mfPositionStyleMenu();
}

function _mfCloseStyleMenu() {
    if (_mfState.menuOpenTimer) { clearTimeout(_mfState.menuOpenTimer); _mfState.menuOpenTimer = null; }
    if (_mfState.menuCloseTimer) { clearTimeout(_mfState.menuCloseTimer); _mfState.menuCloseTimer = null; }
    _mfState.menuOpen = false;
    _mfState.menuPinned = false;
    _mfState.menuActive = -1;
    const menu = _mfGetMenu();
    if (menu) menu.classList.add('hidden');
    const bar = _mfGetBar();
    if (bar) {
        const btn = bar.querySelector('[data-mf-action="style-menu"]');
        if (btn) btn.setAttribute('aria-expanded', 'false');
    }
}

function _mfScheduleCloseStyleMenu(delay) {
    if (_mfState.menuOpenTimer) { clearTimeout(_mfState.menuOpenTimer); _mfState.menuOpenTimer = null; }
    if (_mfState.menuCloseTimer) clearTimeout(_mfState.menuCloseTimer);
    _mfState.menuCloseTimer = setTimeout(function () {
        _mfState.menuCloseTimer = null;
        if (!_mfState.menuOpen) return;
        if (_mfState.menuPinned) return;
        _mfCloseStyleMenu();
    }, delay == null ? 180 : delay);
}

function _mfCancelCloseStyleMenu() {
    if (_mfState.menuCloseTimer) { clearTimeout(_mfState.menuCloseTimer); _mfState.menuCloseTimer = null; }
}

function _mfHideToolbar() {
    _mfCloseStyleMenu();
    _mfCloseLinkPopover(false);
    _mfState.visible = false;
    _mfState.rect = null;
    _mfState.mode = 'rendered';
    const bar = _mfGetBar();
    if (bar) bar.classList.add('hidden');
}

function _mfIsDesktopPointer() {
    if (_mfState.touchActive) return false;
    if (window.matchMedia) {
        try {
            if (!window.matchMedia('(hover: hover) and (pointer: fine)').matches) return false;
        } catch (e) { /* 忽略 */ }
    }
    return true;
}

/* ==================== 选区矩形测量 ==================== */

function _mfRenderedSelectionRect() {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return null;
    const range = sel.getRangeAt(0);
    const rects = range.getClientRects();
    let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
    for (let i = 0; i < rects.length; i++) {
        const r = rects[i];
        if (r.height <= 0) continue;
        if (r.width <= 0 && r.left === 0 && r.top === 0) continue;
        left = Math.min(left, r.left);
        right = Math.max(right, r.right);
        top = Math.min(top, r.top);
        bottom = Math.max(bottom, r.bottom);
    }
    if (!isFinite(left)) {
        const br = range.getBoundingClientRect();
        if (!br || (br.width === 0 && br.height === 0)) return null;
        return { left: br.left, right: br.right, top: br.top, bottom: br.bottom, width: br.width, height: br.height };
    }
    return { left: left, right: right, top: top, bottom: bottom, width: Math.max(1, right - left), height: Math.max(1, bottom - top) };
}

function _mfEnsureMirror() {
    if (_mfState.mirror && _mfState.mirror.isConnected) return _mfState.mirror;
    const div = document.createElement('div');
    div.id = 'md-format-mirror';
    div.setAttribute('aria-hidden', 'true');
    div.style.position = 'absolute';
    div.style.visibility = 'hidden';
    div.style.left = '-9999px';
    div.style.top = '0';
    div.style.pointerEvents = 'none';
    div.style.zIndex = '-1';
    document.body.appendChild(div);
    _mfState.mirror = div;
    return div;
}

function _mfTextareaSelectionRect(ta, start, end) {
    if (!ta || !ta.isConnected) return null;
    const cs = getComputedStyle(ta);
    const mirror = _mfEnsureMirror();
    ['fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'letterSpacing', 'lineHeight', 'tabSize',
        'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
        'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth', 'boxSizing',
        'textIndent', 'textTransform', 'wordSpacing', 'textAlign'].forEach(function (k) {
        mirror.style[k] = cs[k];
    });
    mirror.style.whiteSpace = 'pre-wrap';
    mirror.style.wordWrap = 'break-word';
    mirror.style.overflowWrap = 'break-word';
    mirror.style.overflow = 'hidden';
    mirror.style.width = cs.width;
    mirror.style.height = 'auto';
    mirror.style.margin = '0';
    const value = ta.value || '';
    const s = Math.max(0, Math.min(value.length, start));
    const e = Math.max(s, Math.min(value.length, end));
    mirror.textContent = '';
    mirror.appendChild(document.createTextNode(value.slice(0, s)));
    const mStart = document.createElement('span');
    mStart.textContent = '\u200b';
    mirror.appendChild(mStart);
    mirror.appendChild(document.createTextNode(value.slice(s, e)));
    const mEnd = document.createElement('span');
    mEnd.textContent = '\u200b';
    mirror.appendChild(mEnd);
    const taRect = ta.getBoundingClientRect();
    const mr = mirror.getBoundingClientRect();
    const sr = mStart.getBoundingClientRect();
    const er = mEnd.getBoundingClientRect();
    const lineH = sr.height || parseFloat(cs.lineHeight) || (parseFloat(cs.fontSize) || 14) * 1.4;
    const sx = taRect.left + (sr.left - mr.left) - ta.scrollLeft;
    const sy = taRect.top + (sr.top - mr.top) - ta.scrollTop;
    const ex = taRect.left + (er.left - mr.left) - ta.scrollLeft;
    const ey = taRect.top + (er.top - mr.top) - ta.scrollTop;
    const left = Math.min(sx, ex);
    const right = Math.max(sx, ex) + 1;
    const top = Math.min(sy, ey);
    const bottom = Math.max(sy + lineH, ey + lineH);
    if (bottom < taRect.top || top > taRect.bottom) return null;
    return { left: left, right: right, top: top, bottom: bottom, width: Math.max(1, right - left), height: Math.max(1, bottom - top) };
}

/* ==================== 选区获取与刷新 ==================== */

function _mfTargetEnabled() {
    if (typeof _mdEditor === 'undefined' || !_mdEditor.target) return false;
    const t = _mdEditor.target;
    if (t.kind !== 'notes' && t.kind !== 'description') return false;
    if (t.enableFormatBar === false) return false;
    if (typeof _mdIsMarkdownOn === 'function' && !_mdIsMarkdownOn()) return false;
    if (_mdEditor.readOnly) return false;
    return true;
}

function _mfGetTargetKey() {
    if (typeof _mdEditor === 'undefined' || !_mdEditor.target) return '';
    const t = _mdEditor.target;
    const taskId = (typeof currentDetailTaskId !== 'undefined' && currentDetailTaskId != null) ? currentDetailTaskId : '';
    return t.kind + '|' + t.textareaId + '|' + taskId;
}

function _mfClearHistory() {
    _mfState.history = [];
    _mfState.redo = [];
}

// 外部路径（渲染态粘贴替换 / 键入替换）整篇源码变更后同步 lastSource：
// 保持 _mfOnKeydown 撤销守卫（source !== lastSource 视为手工输入改写）不误清撤销栈，
// 使粘贴/键入替换与格式操作共用同一套 Ctrl+Z / Ctrl+Y 撤销栈
function _mfNoteExternalSourceChange() {
    if (typeof _mdEditor === 'undefined' || !_mdEditor.target) return;
    _mfState.lastSource = _mdEditor.source;
}

function _mfPushHistory(from, to, mode) {
    if (typeof _mdEditor === 'undefined' || !_mdEditor.source) return;
    const snap = {
        source: _mdEditor.source,
        from: from,
        to: to,
        mode: mode || _mfState.mode,
        targetKey: _mfGetTargetKey()
    };
    _mfState.history.push(snap);
    if (_mfState.history.length > MF_HISTORY_MAX) _mfState.history.shift();
    _mfState.redo = [];
    _mfState.lastSource = _mdEditor.source;
}

function _mfAcquireSelection() {
    if (!_mfTargetEnabled()) return null;
    if (typeof _mdEditor === 'undefined' || _mdEditor.composing) return null;
    const el = (typeof _mdEditorEl === 'function') ? _mdEditorEl() : null;
    if (!el || el.classList.contains('hidden') || !el.getClientRects().length) return null;

    const ta = _mdEditor.activeTextarea;
    if (ta && ta.isConnected) {
        const block = (typeof _mdActiveBlock === 'function') ? _mdActiveBlock() : null;
        if (!block || block.type === 'code') return null;
        let s = ta.selectionStart;
        let e = ta.selectionEnd;
        if (s == null || e == null) return null;
        if (s > e) { const t = s; s = e; e = t; }
        if (s === e) return null;
        if (!String(ta.value || '').slice(s, e).trim()) return null;
        const rect = _mfTextareaSelectionRect(ta, s, e);
        if (!rect) return null;
        return {
            mode: 'textarea',
            from: block.start + s,
            to: block.start + e,
            rect: rect,
            blockStart: block.start,
            selStart: s,
            selEnd: e
        };
    }

    const sel = window.getSelection();
    if (!sel || !sel.rangeCount || sel.isCollapsed) return null;
    const range = sel.getRangeAt(0);
    if (!el.contains(range.startContainer) || !el.contains(range.endContainer)) return null;
    if (!String(range.toString() || '').trim()) return null;
    let a = (typeof _mdSourceOffsetFromSelectionPoint === 'function')
        ? _mdSourceOffsetFromSelectionPoint(range.startContainer, range.startOffset) : null;
    let b = (typeof _mdSourceOffsetFromSelectionPoint === 'function')
        ? _mdSourceOffsetFromSelectionPoint(range.endContainer, range.endOffset) : null;
    if (a == null || b == null) return null;
    if (a > b) { const t = a; a = b; b = t; }
    if (a === b) return null;
    // 选区完全落在代码块 / 分割线 / 空行内：不显示样式工具条
    const blocks = (typeof mdParseBlocks === 'function') ? mdParseBlocks(_mdEditor.source) : [];
    const hit = blocks.filter(function (blk) { return blk.start < b && blk.end > a; });
    if (hit.length && hit.every(function (blk) { return blk.type === 'code' || blk.type === 'hr' || blk.type === 'blank'; })) return null;
    const rect = _mfRenderedSelectionRect();
    if (!rect) return null;
    return { mode: 'rendered', from: a, to: b, rect: rect };
}

function _mfScheduleRefresh() {
    if (_mfState.refreshRaf) return;
    _mfState.refreshRaf = requestAnimationFrame(function () {
        _mfState.refreshRaf = 0;
        _mfRefresh(false);
    });
}

function _mfRefresh(force) {
    if (!_mfState.inited) return;
    if (_mfState.popoverOpen) return;
    if (typeof _mdEditor === 'undefined') return;
    // 用户手工输入/其它路径改写源码后，旧的格式撤销栈失效（避免 Ctrl+Z 覆盖新输入）
    if (_mdEditor.target && _mfState.lastSource !== undefined && _mdEditor.source !== _mfState.lastSource) {
        _mfClearHistory();
        _mfState.lastSource = _mdEditor.source;
    }
    if (!_mfIsDesktopPointer() || !_mfTargetEnabled()) {
        _mfHideToolbar();
        return;
    }
    const info = _mfAcquireSelection();
    if (!info) {
        _mfHideToolbar();
        return;
    }
    const prevMode = _mfState.mode;
    const prevFrom = _mfState.from;
    const prevTo = _mfState.to;
    const selectionChanged = !_mfState.visible || prevMode !== info.mode || prevFrom !== info.from || prevTo !== info.to;
    if (selectionChanged && _mfState.menuOpen) _mfCloseStyleMenu();

    const source = _mdEditor.source;
    const fmt = mfGetFormatState(source, info.from, info.to);
    _mfState.mode = info.mode;
    _mfState.from = info.from;
    _mfState.to = info.to;
    _mfState.rect = info.rect;
    _mfState.marks = fmt.marks;
    _mfState.hasTarget = !!fmt.hasTarget;
    _mfState.blockStyle = fmt.blockStyle;
    _mfState.visible = true;
    _mfState.lastSource = source;

    _mfEnsureDom();
    _mfUpdateToolbarUI();
    _mfPositionToolbar();
    if (_mfState.menuOpen) {
        _mfPositionStyleMenu();
    }
}

function _mfRepositionOnScroll() {
    if (!_mfState.visible || _mfState.popoverOpen) return;
    const info = _mfAcquireSelection();
    if (!info) { _mfHideToolbar(); return; }
    _mfState.mode = info.mode;
    _mfState.from = info.from;
    _mfState.to = info.to;
    _mfState.rect = info.rect;
    _mfPositionToolbar();
    if (_mfState.menuOpen) _mfPositionStyleMenu();
}

/* ==================== 源文提交与撤销 ==================== */

function _mfApplySourceRendered(newSource, newFrom, newTo, opts) {
    opts = opts || {};
    const target = _mdEditor.target;
    if (!target) return false;
    _mdEditor.source = newSource;
    _mdEditor.composing = false;
    _mdEditor.emptyPad = 0;
    if (typeof _mdSyncHiddenTextarea === 'function') _mdSyncHiddenTextarea();
    if (opts.toggleTodo && typeof target.onTaskToggle === 'function') {
        try { target.onTaskToggle(newSource); } catch (e) { /* 忽略 */ }
    }
    if (typeof _mdScheduleSave === 'function') _mdScheduleSave();
    if (typeof _mdRenderAll === 'function') _mdRenderAll();
    if (typeof _mdRerenderGlass === 'function') _mdRerenderGlass();
    if (newFrom != null && newTo != null) {
        _mfRestoreRenderedSelection(newSource, newFrom, newTo);
    }
    _mfState.lastSource = newSource;
    _mfRefresh(true);
    return true;
}

function _mfCommitTextareaResult(newRaw, newFrom, newTo, opts) {
    opts = opts || {};
    const ta = _mdEditor.activeTextarea;
    const target = _mdEditor.target;
    if (!ta || !ta.isConnected || !target) return false;
    ta.value = newRaw;
    const s = Math.max(0, Math.min(newRaw.length, newFrom));
    const e = Math.max(s, Math.min(newRaw.length, newTo));
    ta.setSelectionRange(s, e);
    if (typeof _mdUpdateActiveSource === 'function') _mdUpdateActiveSource();
    if (typeof _mdAutoGrow === 'function') _mdAutoGrow(ta);
    if (opts.toggleTodo && typeof target.onTaskToggle === 'function') {
        try { target.onTaskToggle(_mdEditor.source); } catch (err) { /* 忽略 */ }
    }
    if (typeof _mdScheduleSave === 'function') _mdScheduleSave();
    if (typeof _mdRerenderGlass === 'function') _mdRerenderGlass();
    _mfState.lastSource = _mdEditor.source;
    _mfRefresh(true);
    return true;
}

function _mfRestoreSnapshot(snap) {
    if (!snap || typeof _mdEditor === 'undefined') return;
    if (_mdGetTargetKey() !== snap.targetKey) return;
    if (typeof closePeopleMentionPicker === 'function') closePeopleMentionPicker();
    if (typeof closeSlashCommandPicker === 'function') closeSlashCommandPicker();
    _mdEditor.composing = false;
    _mdEditor.emptyPad = 0;
    _mdEditor.activeStart = null;
    _mdEditor.activeTextarea = null;
    _mdEditor.source = snap.source;
    if (typeof _mdSyncHiddenTextarea === 'function') _mdSyncHiddenTextarea();
    if (typeof _mdScheduleSave === 'function') _mdScheduleSave();
    if (typeof _mdRenderAll === 'function') _mdRenderAll();
    if (typeof _mdRerenderGlass === 'function') _mdRerenderGlass();
    if (snap.from != null && snap.to != null) {
        _mfRestoreRenderedSelection(snap.source, snap.from, snap.to);
    }
    _mfState.lastSource = snap.source;
    _mfRefresh(true);
}

function _mfUndo() {
    if (!_mfState.history.length) return false;
    const cur = {
        source: _mdEditor.source,
        from: _mfState.from,
        to: _mfState.to,
        mode: _mfState.mode,
        targetKey: _mfGetTargetKey()
    };
    const snap = _mfState.history.pop();
    _mfState.redo.push(cur);
    _mfRestoreSnapshot(snap);
    return true;
}

function _mfRedo() {
    if (!_mfState.redo.length) return false;
    const cur = {
        source: _mdEditor.source,
        from: _mfState.from,
        to: _mfState.to,
        mode: _mfState.mode,
        targetKey: _mfGetTargetKey()
    };
    const snap = _mfState.redo.pop();
    _mfState.history.push(cur);
    _mfRestoreSnapshot(snap);
    return true;
}

/* ==================== 行内代码引擎 ==================== */

function _mfToggleCodeInLine(lineText, s, e) {
    const trimmed = _mfTrimRange(lineText, s, e);
    if (!trimmed) return null;
    const atoms = _mfScanLineAtoms(lineText);
    const hitCode = [];
    for (let i = 0; i < atoms.length; i++) {
        const a = atoms[i];
        if (a.type === 'code' && a.end > trimmed.from && a.start < trimmed.to) hitCode.push(i);
    }
    if (hitCode.length) {
        // 选区落在行内代码内：去掉反引号（整段代码解包）
        const newAtoms = [];
        const targets = [];
        atoms.forEach(function (a, i) {
            if (hitCode.indexOf(i) === -1) { newAtoms.push(a); return; }
            const text = a.text || '';
            if (!text.length) return;
            for (let k = 0; k < text.length; k++) {
                const na = {
                    start: a.start, end: a.end, type: 'text', raw: text[k], text: text[k],
                    markable: true, atomic: false, marks: a.marks & MF_MARKS_ALL
                };
                newAtoms.push(na);
                targets.push(na);
            }
        });
        if (!targets.length) return null;
        const newText = _mfSerializeAtoms(newAtoms);
        return {
            text: newText,
            from: targets[0]._newStart,
            to: targets[targets.length - 1]._newEnd,
            changed: newText !== lineText
        };
    }
    const label = lineText.slice(trimmed.from, trimmed.to);
    if (label.indexOf('`') !== -1) return { error: '所选文字包含反引号，无法转为行内代码' };
    const newText = lineText.slice(0, trimmed.from) + '`' + label + '`' + lineText.slice(trimmed.to);
    return {
        text: newText,
        from: trimmed.from + 1,
        to: trimmed.from + 1 + label.length,
        changed: true
    };
}

function _mfToggleCodeInContent(content, s, e) {
    content = String(content == null ? '' : content);
    s = Math.max(0, Math.min(content.length, s));
    e = Math.max(0, Math.min(content.length, e));
    if (s > e) { const t = s; s = e; e = t; }
    if (s === e) return { error: '请先选中文字' };
    if (content.slice(s, e).indexOf('\n') !== -1) return { error: '行内代码仅支持单行文本' };
    const lineStart = content.lastIndexOf('\n', s - 1) + 1;
    let lineEnd = content.indexOf('\n', e);
    if (lineEnd === -1) lineEnd = content.length;
    const line = content.slice(lineStart, lineEnd);
    const res = _mfToggleCodeInLine(line, s - lineStart, e - lineStart);
    if (!res || res.error) return res || { changed: false };
    const newContent = content.slice(0, lineStart) + res.text + content.slice(lineEnd);
    return {
        content: newContent,
        from: lineStart + res.from,
        to: lineStart + res.to,
        changed: res.changed
    };
}

function mfToggleInlineCode(source, from, to) {
    source = (typeof mdNormalizeSource === 'function') ? mdNormalizeSource(source) : String(source == null ? '' : source);
    from = Math.max(0, Math.min(source.length, from));
    to = Math.max(0, Math.min(source.length, to));
    if (from > to) { const t = from; from = to; to = t; }
    const blocks = (typeof mdParseBlocks === 'function') ? mdParseBlocks(source) : [];
    const hitBlocks = blocks.filter(function (b) { return b.start < to && b.end > from; });
    const contentBlocks = hitBlocks.filter(function (b) { return _mfBlockContentRange(b) != null; });
    if (contentBlocks.length !== 1 || hitBlocks.some(function (b) { return b.type === 'code'; })) {
        return { error: '行内代码仅支持单行文本' };
    }
    const block = contentBlocks[0];
    const range = _mfBlockContentRange(block);
    const localFrom = Math.max(0, from - range.start);
    const localTo = Math.min(range.text.length, to - range.start);
    if (localTo <= localFrom) return { error: '请先选中文字' };
    const res = _mfToggleCodeInContent(range.text, localFrom, localTo);
    if (!res || res.error) return res || { changed: false };
    if (!res.changed) return { changed: false };
    const newRawBlock = source.slice(block.start, range.start) + res.content + source.slice(range.end, block.end);
    const newSource = source.slice(0, block.start) + newRawBlock + source.slice(block.end);
    return {
        source: newSource,
        from: range.start + res.from,
        to: range.start + res.to,
        changed: true
    };
}

/* ==================== 工具条动作 ==================== */

function _mfActionMark(bit) {
    if (!_mfState.visible) return;
    const mode = _mfState.mode;
    const from = _mfState.from;
    const to = _mfState.to;
    if (mode === 'textarea') {
        const ta = _mdEditor.activeTextarea;
        const block = (typeof _mdActiveBlock === 'function') ? _mdActiveBlock() : null;
        if (!ta || !ta.isConnected || !block) return;
        let s = Math.max(0, Math.min(block.raw.length, from - block.start));
        let e = Math.max(0, Math.min(block.raw.length, to - block.start));
        if (s > e) { const t = s; s = e; e = t; }
        const res = mfApplyInlineMark(block.raw, s, e, bit);
        if (!res || !res.changed) return;
        _mfPushHistory(from, to, mode);
        _mfCommitTextareaResult(res.source, res.from, res.to, {});
    } else {
        const res = mfApplyInlineMark(_mdEditor.source, from, to, bit);
        if (!res || !res.changed) return;
        _mfPushHistory(from, to, mode);
        _mfApplySourceRendered(res.source, res.from, res.to, {});
    }
}

function _mfActionCode() {
    if (!_mfState.visible) return;
    const mode = _mfState.mode;
    const from = _mfState.from;
    const to = _mfState.to;
    if (mode === 'textarea') {
        const ta = _mdEditor.activeTextarea;
        const block = (typeof _mdActiveBlock === 'function') ? _mdActiveBlock() : null;
        if (!ta || !ta.isConnected || !block) return;
        let s = Math.max(0, Math.min(block.raw.length, from - block.start));
        let e = Math.max(0, Math.min(block.raw.length, to - block.start));
        if (s > e) { const t = s; s = e; e = t; }
        const res = _mfToggleCodeInContent(block.raw, s, e);
        if (res && res.error) { if (typeof showToast === 'function') showToast(res.error, 'error'); return; }
        if (!res || !res.changed) return;
        _mfPushHistory(from, to, mode);
        _mfCommitTextareaResult(res.content, res.from, res.to, {});
    } else {
        const res = mfToggleInlineCode(_mdEditor.source, from, to);
        if (res && res.error) { if (typeof showToast === 'function') showToast(res.error, 'error'); return; }
        if (!res || !res.changed) return;
        _mfPushHistory(from, to, mode);
        _mfApplySourceRendered(res.source, res.from, res.to, {});
    }
}

function _mfActionBlockStyle(style) {
    if (!_mfState.visible) return;
    const mode = _mfState.mode;
    const from = _mfState.from;
    const to = _mfState.to;
    if (mode === 'textarea') {
        const ta = _mdEditor.activeTextarea;
        const block = (typeof _mdActiveBlock === 'function') ? _mdActiveBlock() : null;
        if (!ta || !ta.isConnected || !block || block.type === 'code') return;
        let s = Math.max(0, Math.min(block.raw.length, from - block.start));
        let e = Math.max(0, Math.min(block.raw.length, to - block.start));
        if (s > e) { const t = s; s = e; e = t; }
        const res = mfApplyBlockStyle(block.raw, s, e, style);
        if (!res.changed) { _mfCloseStyleMenu(); return; }
        _mfPushHistory(from, to, mode);
        _mfCommitTextareaResult(res.source, res.from, res.to, { toggleTodo: true });
    } else {
        const res = mfApplyBlockStyle(_mdEditor.source, from, to, style);
        if (!res.changed) { _mfCloseStyleMenu(); return; }
        _mfPushHistory(from, to, mode);
        _mfApplySourceRendered(res.source, res.from, res.to, { toggleTodo: true });
    }
    _mfCloseStyleMenu();
}

/* ==================== 链接气泡 ==================== */

function _mfOpenLinkPopover() {
    if (!_mfState.visible) return;
    const ctx = {
        mode: _mfState.mode,
        from: _mfState.from,
        to: _mfState.to,
        targetKey: _mfGetTargetKey(),
        range: null
    };
    if (ctx.mode === 'rendered' && window.getSelection && window.getSelection().rangeCount) {
        try { ctx.range = window.getSelection().getRangeAt(0).cloneRange(); } catch (e) { ctx.range = null; }
    }
    const info = mfGetLinkInfoAt(_mdEditor.source, ctx.from, ctx.to);
    _mfEnsureDom();
    const pop = _mfGetLinkPop();
    const input = document.getElementById('mf-link-url');
    const removeBtn = pop ? pop.querySelector('[data-mf-link="remove"]') : null;
    if (!pop || !input) return;
    input.value = info ? info.url : '';
    if (removeBtn) removeBtn.classList.toggle('hidden', !info);
    _mfState.popoverCtx = ctx;
    _mfState.popoverOpen = true;
    _mfCloseStyleMenu();
    pop.classList.remove('hidden');
    _mfPositionLinkPopover();
    setTimeout(function () {
        if (!_mfState.popoverOpen) return;
        try { input.focus(); input.select(); } catch (e) { /* 忽略 */ }
    }, 0);
}

function _mfCloseLinkPopover(restoreFocus) {
    if (!_mfState.popoverOpen) return;
    const ctx = _mfState.popoverCtx;
    _mfState.popoverOpen = false;
    _mfState.popoverCtx = null;
    const pop = _mfGetLinkPop();
    if (pop) {
        if (document.activeElement && pop.contains(document.activeElement)) {
            try { document.activeElement.blur(); } catch (e) { /* 忽略 */ }
        }
        pop.classList.add('hidden');
    }
    if (restoreFocus && ctx && ctx.targetKey === _mfGetTargetKey()) {
        if (ctx.mode === 'textarea') {
            const ta = _mdEditor.activeTextarea;
            const block = (typeof _mdActiveBlock === 'function') ? _mdActiveBlock() : null;
            if (ta && ta.isConnected && block) {
                let s = Math.max(0, Math.min(ta.value.length, ctx.from - block.start));
                let e = Math.max(0, Math.min(ta.value.length, ctx.to - block.start));
                if (s > e) { const t = s; s = e; e = t; }
                try { ta.focus({ preventScroll: true }); } catch (err) { ta.focus(); }
                ta.setSelectionRange(s, e);
            }
        } else if (ctx.range && ctx.range.startContainer && ctx.range.startContainer.isConnected) {
            try {
                const sel = window.getSelection();
                sel.removeAllRanges();
                sel.addRange(ctx.range);
            } catch (e) { /* 忽略 */ }
        }
        _mfScheduleRefresh();
    }
}

function _mfApplyLinkFromPopover(remove) {
    const ctx = _mfState.popoverCtx;
    if (!ctx || !_mfState.popoverOpen) return;
    if (ctx.targetKey !== _mfGetTargetKey()) { _mfCloseLinkPopover(false); return; }
    const input = document.getElementById('mf-link-url');
    const oldSource = _mdEditor.source;
    const res = mfApplyLink(oldSource, ctx.from, ctx.to, input ? input.value : '', '', !!remove);
    if (res && res.error) {
        if (typeof showToast === 'function') showToast(res.error, 'error');
        if (input) { try { input.focus(); } catch (e) { /* 忽略 */ } }
        return;
    }
    if (!res || !res.changed) { _mfCloseLinkPopover(true); return; }
    _mfPushHistory(ctx.from, ctx.to, ctx.mode);
    // 先关闭气泡（不恢复焦点），再落盘
    _mfState.popoverOpen = false;
    _mfState.popoverCtx = null;
    const pop = _mfGetLinkPop();
    if (pop) {
        if (document.activeElement && pop.contains(document.activeElement)) {
            try { document.activeElement.blur(); } catch (e) { /* 忽略 */ }
        }
        pop.classList.add('hidden');
    }
    const ta = _mdEditor.activeTextarea;
    if (ctx.mode === 'textarea' && ta && ta.isConnected) {
        const block = (typeof _mdActiveBlock === 'function') ? _mdActiveBlock() : null;
        if (block) {
            const delta = res.source.length - oldSource.length;
            const newRaw = res.source.slice(block.start, block.start + block.raw.length + delta);
            const localFrom = res.from - block.start;
            const localTo = res.to - block.start;
            _mfCommitTextareaResult(newRaw, localFrom, localTo, {});
            try { ta.focus({ preventScroll: true }); } catch (e) { ta.focus(); }
            return;
        }
    }
    _mfApplySourceRendered(res.source, res.from, res.to, {});
}

/* ==================== DOM / 全局事件 ==================== */

function _mfHasEditorContext() {
    if (!_mfTargetEnabled()) return false;
    const el = (typeof _mdEditorEl === 'function') ? _mdEditorEl() : null;
    if (!el || el.classList.contains('hidden') || !el.getClientRects().length) return false;
    const ta = _mdEditor.activeTextarea;
    if (ta && ta.isConnected && document.activeElement === ta) return true;
    if (_mfState.visible) return true;
    const sel = window.getSelection();
    if (sel && sel.rangeCount) {
        const r = sel.getRangeAt(0);
        if (el.contains(r.startContainer) || el.contains(r.endContainer)) return true;
    }
    return false;
}

function _mfBindDomEvents() {
    if (_mfState.domBound) return;
    _mfState.domBound = true;
    const bar = _mfGetBar();
    const menu = _mfGetMenu();
    const pop = _mfGetLinkPop();
    if (bar) {
        bar.addEventListener('mousedown', function (e) {
            // 保留编辑器选区与焦点，避免触发 textarea blur / 外部 pointerdown 落定
            e.preventDefault();
            e.stopPropagation();
        });
        bar.addEventListener('click', function (e) {
            if (_mfState.popoverOpen) {
                const isLinkBtn = e.target.closest && e.target.closest('[data-mf-action="link"]');
                if (!isLinkBtn) {
                    _mfCloseLinkPopover(true);
                    _mfRefresh(true);
                }
            }
            const markBtn = e.target.closest ? e.target.closest('[data-mf-mark]') : null;
            if (markBtn) {
                const def = MF_MARK_BUTTONS.find(function (b) { return b.action === markBtn.dataset.mfMark; });
                if (def) _mfActionMark(def.bit);
                return;
            }
            const actBtn = e.target.closest ? e.target.closest('[data-mf-action]') : null;
            if (!actBtn) return;
            const action = actBtn.dataset.mfAction;
            if (action === 'style-menu') {
                if (_mfState.menuOpen && _mfState.menuPinned) _mfCloseStyleMenu();
                else _mfOpenStyleMenu(true);
            } else if (action === 'code') {
                _mfActionCode();
            } else if (action === 'link') {
                _mfOpenLinkPopover();
            }
        });
        const styleBtn = bar.querySelector('[data-mf-action="style-menu"]');
        if (styleBtn) {
            styleBtn.addEventListener('mouseenter', function () {
                if (!_mfState.visible) return;
                _mfCancelCloseStyleMenu();
                if (_mfState.menuOpen) { _mfPositionStyleMenu(); return; }
                if (_mfState.menuOpenTimer) clearTimeout(_mfState.menuOpenTimer);
                _mfState.menuOpenTimer = setTimeout(function () {
                    _mfState.menuOpenTimer = null;
                    if (_mfState.visible && _mfIsDesktopPointer()) _mfOpenStyleMenu(false);
                }, 120);
            });
            styleBtn.addEventListener('mouseleave', function () {
                if (_mfState.menuOpenTimer) { clearTimeout(_mfState.menuOpenTimer); _mfState.menuOpenTimer = null; }
                if (_mfState.menuOpen && !_mfState.menuPinned) _mfScheduleCloseStyleMenu(180);
            });
        }
    }
    if (menu) {
        menu.addEventListener('mousedown', function (e) {
            e.preventDefault();
            e.stopPropagation();
        });
        menu.addEventListener('mouseenter', function () { _mfCancelCloseStyleMenu(); });
        menu.addEventListener('mouseleave', function () {
            if (_mfState.menuOpen && !_mfState.menuPinned) _mfScheduleCloseStyleMenu(180);
        });
        menu.addEventListener('click', function (e) {
            const item = e.target.closest ? e.target.closest('[data-mf-style]') : null;
            if (!item) return;
            _mfActionBlockStyle(item.dataset.mfStyle);
        });
    }
    if (pop) {
        pop.addEventListener('click', function (e) {
            const btn = e.target.closest ? e.target.closest('[data-mf-link]') : null;
            if (!btn) return;
            const action = btn.dataset.mfLink;
            if (action === 'apply') _mfApplyLinkFromPopover(false);
            else if (action === 'remove') _mfApplyLinkFromPopover(true);
            else if (action === 'cancel') _mfCloseLinkPopover(true);
        });
        const input = document.getElementById('mf-link-url');
        if (input) {
            input.addEventListener('keydown', function (e) {
                if (e.isComposing) return;
                if (e.key === 'Enter') {
                    e.preventDefault();
                    e.stopPropagation();
                    _mfApplyLinkFromPopover(false);
                } else if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    _mfCloseLinkPopover(true);
                }
            });
        }
    }
}

function _mfOnGlobalPointerDown(e) {
    if (e.pointerType === 'touch') _mfState.touchActive = true;
    else if (e.pointerType === 'mouse' || e.pointerType === 'pen') _mfState.touchActive = false;
    const t = e.target;
    const interactive = t && t.closest && (
        t.closest('#md-format-toolbar') || t.closest('#md-format-style-menu') || t.closest('#md-format-link-pop')
    );
    if (interactive) return;
    _mfState.mouseDown = (e.button === 0 || e.pointerType === 'touch');
    if (_mfState.menuOpen) _mfCloseStyleMenu();
    if (_mfState.popoverOpen) _mfCloseLinkPopover(false);
    if (_mfState.visible) _mfHideToolbar();
}

function _mfOnGlobalPointerUp(e) {
    _mfState.mouseDown = false;
    const t = e.target;
    if (t && t.closest && (
        t.closest('#md-format-toolbar') || t.closest('#md-format-style-menu') || t.closest('#md-format-link-pop')
    )) return;
    setTimeout(function () { _mfRefresh(false); }, 0);
}

function _mfOnKeydown(e) {
    if (e.isComposing) return;
    // 链接气泡输入框优先处理 Enter / Esc（capture 阶段早于 input 自身监听）
    const tgt = e.target;
    if (_mfState.popoverOpen && tgt && tgt.id === 'mf-link-url') {
        if (e.key === 'Escape') {
            e.preventDefault(); e.stopPropagation();
            _mfCloseLinkPopover(true);
            return;
        }
        if (e.key === 'Enter') {
            e.preventDefault(); e.stopPropagation();
            _mfApplyLinkFromPopover(false);
            return;
        }
        return;
    }
    if (_mfState.menuOpen) {
        if (e.key === 'Escape') {
            e.preventDefault(); e.stopPropagation();
            _mfCloseStyleMenu();
            return;
        }
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault(); e.stopPropagation();
            const n = MF_STYLE_ITEMS.length;
            let idx = _mfState.menuActive;
            if (idx < 0) idx = (e.key === 'ArrowDown') ? 0 : n - 1;
            else idx = (idx + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
            _mfState.menuActive = idx;
            _mfRenderStyleMenu();
            _mfPositionStyleMenu();
            return;
        }
        if (e.key === 'Enter' && _mfState.menuActive >= 0) {
            e.preventDefault(); e.stopPropagation();
            const it = MF_STYLE_ITEMS[_mfState.menuActive];
            if (it) _mfActionBlockStyle(it.key);
            return;
        }
    }
    if (_mfState.popoverOpen) {
        if (e.key === 'Escape') {
            e.preventDefault(); e.stopPropagation();
            _mfCloseLinkPopover(true);
        }
        return;
    }
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    const key = (e.key || '').toLowerCase();
    if (key === 'z' || key === 'y') {
        if (!_mfHasEditorContext()) return;
        if (_mfState.lastSource !== undefined && _mdEditor.source !== _mfState.lastSource) {
            // 源文已被手工输入改写：局部格式撤销栈失效，交还原生/全局撤销
            _mfClearHistory();
            _mfState.lastSource = _mdEditor.source;
            return;
        }
        if (key === 'y' || (key === 'z' && e.shiftKey)) {
            if (_mfState.redo.length) {
                e.preventDefault(); e.stopPropagation();
                _mfRedo();
            }
        } else if (_mfState.history.length) {
            e.preventDefault(); e.stopPropagation();
            _mfUndo();
        }
        return;
    }
    let action = null;
    if (key === 'b' && !e.shiftKey) action = function () { _mfActionMark(MF_BOLD); };
    else if (key === 'i' && !e.shiftKey) action = function () { _mfActionMark(MF_ITALIC); };
    else if (key === 'x' && e.shiftKey) action = function () { _mfActionMark(MF_STRIKE); };
    else if (key === 'e' && !e.shiftKey) action = _mfActionCode;
    else if (key === 'k' && !e.shiftKey) action = _mfOpenLinkPopover;
    if (!action) return;
    if (!_mfHasEditorContext()) return;
    _mfRefresh(true);
    if (!_mfState.visible) return;
    e.preventDefault();
    e.stopPropagation();
    action();
}

function _mfBindGlobalEvents() {
    if (_mfState.globalBound) return;
    _mfState.globalBound = true;
    document.addEventListener('pointerdown', _mfOnGlobalPointerDown, true);
    document.addEventListener('touchstart', function () { _mfState.touchActive = true; }, true);
    document.addEventListener('pointerup', _mfOnGlobalPointerUp, true);
    document.addEventListener('mouseup', function () {
        // pointerup 未触发的环境兜底
        if (_mfState.mouseDown) {
            _mfState.mouseDown = false;
            setTimeout(function () { _mfRefresh(false); }, 0);
        }
    }, true);
    document.addEventListener('selectionchange', function () {
        if (_mfState.popoverOpen || _mfState.mouseDown) return;
        if (typeof _mdEditor === 'undefined' || !_mdEditor.target) return;
        _mfScheduleRefresh();
    }, true);
    document.addEventListener('input', function (e) {
        if (_mfState.popoverOpen) return;
        if (typeof _mdEditor === 'undefined') return;
        const ta = _mdEditor.activeTextarea;
        if (ta && e.target === ta) _mfScheduleRefresh();
    }, true);
    document.addEventListener('keyup', function (e) {
        if (_mfState.popoverOpen) return;
        if (e.key === 'Escape') return;
        if (typeof _mdEditor !== 'undefined' && _mdEditor.target) _mfScheduleRefresh();
    }, true);
    document.addEventListener('scroll', function () {
        if (!_mfState.visible || _mfState.popoverOpen) return;
        if (_mfState.scrollRaf) return;
        _mfState.scrollRaf = requestAnimationFrame(function () {
            _mfState.scrollRaf = 0;
            _mfRepositionOnScroll();
        });
    }, true);
    window.addEventListener('resize', function () {
        if (!_mfState.visible || _mfState.popoverOpen) return;
        if (_mfState.scrollRaf) return;
        _mfState.scrollRaf = requestAnimationFrame(function () {
            _mfState.scrollRaf = 0;
            _mfRepositionOnScroll();
        });
    });
    document.addEventListener('keydown', _mfOnKeydown, true);
}

function _mfInit() {
    if (_mfState.inited) return;
    if (!document.body) return;
    _mfState.inited = true;
    _mfEnsureDom();
    _mfBindGlobalEvents();
}

/* ==================== 对外钩子（由 markdown.js 调用） ==================== */

function mdFormatBindTextarea(ta) {
    if (!ta) return;
    if (!_mfState.inited) _mfInit();
    if (ta._mfFormatBound) return;
    ta._mfFormatBound = true;
    const h = function () { _mfScheduleRefresh(); };
    ['select', 'mouseup', 'keyup', 'input'].forEach(function (ev) {
        ta.addEventListener(ev, h);
    });
}

function mdFormatIsInteracting() {
    if (_mfState.popoverOpen) return true;
    const ae = document.activeElement;
    if (ae && ae.closest) {
        if (ae.closest('#md-format-toolbar') || ae.closest('#md-format-style-menu') || ae.closest('#md-format-link-pop')) return true;
    }
    return false;
}

function mdFormatOnEditorActivate(cfg, prev) {
    if (!_mfState.inited) _mfInit();
    const key = _mfGetTargetKey();
    if (key !== _mfState.targetKey) {
        _mfClearHistory();
        _mfState.targetKey = key;
    }
    _mfState.lastSource = (typeof _mdEditor !== 'undefined' && _mdEditor.source) ? _mdEditor.source : '';
    _mfHideToolbar();
}

function mdFormatOnDeactivate() {
    _mfClearHistory();
    _mfState.targetKey = '';
    _mfState.lastSource = undefined;
    _mfHideToolbar();
}

function mdFormatOnEditorRebuild() {
    _mfHideToolbar();
}

/* ==================== 初始化 ==================== */

try {
    if (document.head) _mfEnsureCss();
} catch (e) { /* 忽略 */ }

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _mfInit);
} else {
    _mfInit();
}

