// References written as plain text in a PDF (SFM-431, document_desk plugin): many PDFs (standards, customer documents
// exported without links) name a clause, table, figure, annex or another document only in their text -- "see 7.4.3",
// "Table 3", "ISO 26262-8:2018, Clause 9", "www.example.com". The Desk lays a link over each such reference that the
// PDF itself does not link (its own /Link annotations, SFM-319, always win):
//   web / mail      a web address (http, https, www.) or an e-mail address -- opens in a new tab / the mail program
//   internal        Clause / Section / Chapter / Table / Figure / Annex + number, § 4.2, and bare clause numbers
//                   (7.4.3; 4.2 after "see", "in", ...) -- goes to that heading / caption in the same PDF. A bare number
//                   is only linked when the PDF's bookmarks have that heading (a number alone may be a value).
//   doc             another document by its standard number (ISO / IEC / SAE / ARP / DO / EN / DIN / ED / VDA + number
//                   + part), optionally with ", Clause 9" / ", 7.4.3" / ", Table 10" -- opens that document (the caller
//                   decides where from, the Desk: from the Library) and goes to the place.
// Nothing here talks to a server or changes the PDF; only the text the page shows is read.
import {selectThrough} from './pdf_links.js';

const KEYWORDS = {
    clause: 'Clauses?|clauses?|Subclauses?|subclauses?|Sections?|sections?|Chapters?|chapters?|Kapitel|Abschnitte?|Unterabschnitt|§',
    table: 'Tables?|tables?|Tabellen?|Tab\\.',
    figure: 'Figures?|figures?|Fig\\.|Abbildungen?|Abb\\.|Bild',
    annex: 'Annex|annex|Anhang|Appendix|appendix',
};
const NUM = '(?:[A-Z](?:\\.\\d+)+|\\d+(?:\\.\\d+)*)';            // 7.4.3, 6, B.2.1
const ANNEX_NUM = '[A-Z](?:\\.\\d+)*';                          // B, B.2.1
const BARE_WORDS = /(?:^|[\s(])(?:see|in|of|to|under|per|and|or|with|from|siehe|in|gemäß|nach|laut|und|oder)\s+$/i;
const ORGS = 'ISO(?:\\/(?:IEC|SAE|PAS|TR|TS))?|IEC|SAE|ARP|DO|EN|DIN|ED|VDA';
const DOC = new RegExp(`\\b(${ORGS})[ \\u00a0]?-?[ \\u00a0]?(\\d{2,6})(?:-(\\d{1,3}))?(?::(\\d{4}))?`, 'g');
// the place after a document number, also across a line end: "ISO 26262-5:2018,\nClause 6"
const DOC_TAIL = new RegExp(`^[ \\u00a0]*(,?)\\s*(?:(${Object.values(KEYWORDS).join('|')})\\s*)?(${NUM})`);
const INTERNAL = new RegExp(Object.entries(KEYWORDS).map(([kind, words]) =>
    `(?<${kind}>(?<![A-Za-z])(?:${words})[ \\u00a0]*(?:${kind === 'annex' ? ANNEX_NUM : NUM}))`).join('|'), 'g');
const BARE = /(?<![\w.\-/:,])(\d+\.\d+(?:\.\d+)*|[A-Z]\.\d+(?:\.\d+)*)(?![\w-]|\.\d)/g;
const WEB = /\b(?:https?:\/\/|www\.)[^\s<>"'`{}|\\^]+/gi;
const MAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g;
const SAFE_WEB = /^(https?:|mailto:)/i;

// The kind a keyword stands for ("Table" -> table)
function kindOfWord(word) {
    for (const [kind, words] of Object.entries(KEYWORDS)) if (new RegExp(`^(?:${words})$`).test(word)) return kind;
    return 'clause';
}

// The number after a keyword: "Table 3" -> "3", "Annex B" -> "B"
function numberIn(s) {
    const m = s.match(new RegExp(`(${NUM}|${ANNEX_NUM})$`));
    return m ? m[1] : '';
}

// A document key from a standard number: {org, num, part, year} -> "iso-26262-5"; null when the text has none
export function docOf(text) {
    DOC.lastIndex = 0;
    const m = DOC.exec(text || '');
    if (!m) return null;
    const org = m[1].toUpperCase().split('/')[0];
    const year = m[4] || ((text.slice(m.index + m[0].length).match(/^[^0-9]{0,3}((?:19|20)\d{2})(?!\d)/) || [])[1]) || '';
    return {org, num: m[2], part: m[3] || '', year, key: `${org}-${m[2]}-${m[3] || ''}`.toLowerCase()};
}

// Is the heading / caption at the start of this line, or a reference inside the text? ("Table 3 — Title" at the start
// of a line is the caption itself; "4.5.4.3 Safety requirements" the heading)
function startsLine(text, at) {
    return at === 0 || /[\n]\s*$/.test(text.slice(Math.max(0, at - 3), at));
}

// The references in a page's text: [{start, end, kind: 'web' | 'internal' | 'doc', url | ref: {what, n}, doc}]
// (`text`: the page's text, lines separated by \n). Overlapping finds: the first rule wins (web, mail, doc, internal,
// bare). Bare numbers carry `bare: true` -- the caller keeps them only when the PDF has that heading.
export function findRefs(text) {
    const out = [], taken = [];
    const free = (s, e) => !taken.some(([a, b]) => s < b && e > a);
    const add = (s, e, item) => { if (e > s && free(s, e)) { taken.push([s, e]); out.push({start: s, end: e, ...item}); } };
    for (const m of text.matchAll(WEB)) {
        const url = m[0].replace(/[.,;:!?)\]}'"]+$/, '');
        add(m.index, m.index + url.length, {kind: 'web', url: /^www\./i.test(url) ? 'https://' + url : url});
    }
    for (const m of text.matchAll(MAIL)) add(m.index, m.index + m[0].length, {kind: 'web', url: 'mailto:' + m[0]});
    DOC.lastIndex = 0;
    for (const m of text.matchAll(DOC)) {
        const doc = docOf(m[0]);
        let end = m.index + m[0].length, ref = null;
        const tail = text.slice(end).match(DOC_TAIL);
        if (tail && (tail[2] || (tail[1] && /\./.test(tail[3])))) {      // ", Clause 9" / " Table 10" / ", 7.4.3"
            ref = {what: tail[2] ? kindOfWord(tail[2]) : 'clause', n: tail[3]};
            end += tail[0].length;
        }
        add(m.index, end, {kind: 'doc', doc, ref});
    }
    for (const m of text.matchAll(INTERNAL)) {
        const what = Object.keys(KEYWORDS).find(k => m.groups[k]);
        if (startsLine(text, m.index) && /^[  ]*(?:[—–:\-(]|\n|$)/.test(text.slice(m.index + m[0].length))) continue;   // a caption / heading
        add(m.index, m.index + m[0].length, {kind: 'internal', ref: {what, n: numberIn(m[0])}});
    }
    for (const m of text.matchAll(BARE)) {
        const n = m[1], dots = (n.match(/\./g) || []).length;
        if (startsLine(text, m.index)) continue;                                           // a heading's own number
        if (/^\d/.test(n) && dots < 2 && !BARE_WORDS.test(text.slice(Math.max(0, m.index - 12), m.index))) continue;
        add(m.index, m.index + n.length, {kind: 'internal', ref: {what: 'clause', n}, bare: true});
    }
    return out.sort((a, b) => a.start - b.start);
}

// ---- headings: the PDF's bookmarks by number ("7.4.3 Specification ..." -> 7.4.3, "Annex B (informative)" -> annex B)

const outlines = new WeakMap();

// {clause: Map(number -> dest), annex: Map(letter -> dest)} of a pdf.js document, read once
export function headings(pdf) {
    if (!outlines.has(pdf)) outlines.set(pdf, (async () => {
        const clause = new Map(), annex = new Map();
        let items = [];
        try { items = (await pdf.getOutline()) || []; } catch { items = []; }
        const walk = list => list.forEach(it => {
            const title = (it.title || '').trim();
            if (it.dest) {
                let m = title.match(/^(?:Annex|Anhang|Appendix)\s+([A-Z])\b/i);
                if (m && !annex.has(m[1].toUpperCase())) annex.set(m[1].toUpperCase(), it.dest);
                m = title.match(/^(?:(?:Clause|Section|Chapter|Kapitel|Abschnitt)\s+)?((?:[A-Z]|\d+)(?:\.\d+)*)(?=\s|$|[:)]|\.(?!\d))/);
                if (m && !clause.has(m[1]) && !/^[A-Z]$/.test(m[1])) clause.set(m[1], it.dest);
            }
            if (it.items && it.items.length) walk(it.items);
        });
        walk(items);
        return {clause, annex};
    })());
    return outlines.get(pdf);
}

// Where a reference {what, n} goes in a PDF: {dest} (a bookmark) or {page, frac} (a line found in the text: page
// 1-based, frac = its height on the page from the top, 0..1), or null. `pagesText()` resolves to the page texts as the
// Desk's search reads them ([, {text, starts, ys}] per page; only asked when the bookmarks don't have it).
export async function findTarget(pdf, ref, pagesText) {
    const n = ref.n;
    const marks = await headings(pdf);
    if (ref.what === 'annex' && /^[A-Z]$/.test(n) && marks.annex.has(n)) return {dest: marks.annex.get(n)};
    if ((ref.what === 'clause' || ref.what === 'annex') && marks.clause.has(n)) return {dest: marks.clause.get(n)};
    if (ref.bare) return null;
    const esc = n.replace(/\./g, '\\.');
    const line = ref.what === 'table' ? new RegExp(`^(?:Table|Tabelle|Tab\\.)[ \\u00a0]*${esc}(?![\\d.]\\d|\\d)(.*)`)
        : ref.what === 'figure' ? new RegExp(`^(?:Figure|Fig\\.|Abbildung|Abb\\.|Bild)[ \\u00a0]*${esc}(?![\\d.]\\d|\\d)(.*)`)
        : ref.what === 'annex' && /^[A-Z]$/.test(n) ? new RegExp(`^(?:Annex|Anhang|Appendix)[ \\u00a0]+${esc}\\b(.*)`)
        : new RegExp(`^${esc}(?![\\d.]\\d|\\d)[ \\u00a0]+(\\p{Lu}.*)`, 'u');
    const pages = await pagesText();
    if (!pages) return null;
    let fallback = null;
    for (let p = 1; p < pages.length; p++) {
        const pg = pages[p];
        if (!pg) continue;
        let at = 0;
        for (const text of pg.text.split('\n')) {
            const m = text.trim().match(line);
            if (m && !/\.{4,}|…|(?:\s\.){3,}/.test(text)) {           // not a line of a table of contents
                const next = pg.starts.findIndex(s => s > at);
                const item = next === -1 ? pg.starts.length - 1 : Math.max(0, next - 1);
                const hit = {page: p, frac: pg.ys[item] || 0};
                // a caption: "Table 3 — Title"; a heading: "7.4.3 Title" -- the first one wins; else the first mention
                if (ref.what === 'clause' || /^[  ]*[—–:\-.]/.test(m[1] || '')) return hit;
                if (!fallback) fallback = hit;
            }
            at += text.length + 1;
        }
    }
    return fallback;
}

// The words a link's tooltip names: "Table 3", "Clause 7.4.3", "Annex B"
export function refLabel(ref) {
    if (!ref) return '';
    return {clause: 'Clause', table: 'Table', figure: 'Figure', annex: 'Annex'}[ref.what] + ' ' + ref.n;
}

// ---- drawing

// The text of a pdf.js text layer and where each character sits: {text, at: [[node, offset]] per character}. A line
// end (the layer's <br>) is a \n.
function layerText(container) {
    let text = '';
    const at = [];
    const walk = document.createTreeWalker(container, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    for (let node = walk.nextNode(); node; node = walk.nextNode()) {
        if (node.nodeType === Node.ELEMENT_NODE) {
            if (node.tagName === 'BR') { text += '\n'; at.push(null); }
            continue;
        }
        const s = node.nodeValue || '';
        for (let i = 0; i < s.length; i++) at.push([node, i]);
        text += s;
    }
    return {text, at};
}

// The boxes (in the page's own pixels) a stretch of the text layer covers -- one per line it runs over
function boxesOf(page, at, start, end) {
    const out = [], base = page.getBoundingClientRect(), k = page.offsetWidth / (base.width || 1);
    let i = start;
    while (i < end) {
        while (i < end && !at[i]) i++;
        let j = i;
        while (j < end && at[j] && at[j][0] === at[i][0]) j++;       // one text node at a time
        if (i >= end) break;
        const range = document.createRange();
        range.setStart(at[i][0], at[i][1]);
        range.setEnd(at[j - 1][0], at[j - 1][1] + 1);
        for (const r of range.getClientRects()) {
            if (r.width < 1 || r.height < 1) continue;
            out.push({left: (r.left - base.left) * k, top: (r.top - base.top) * k, width: r.width * k, height: r.height * k});
        }
        i = j;
    }
    // pieces of one line next to each other -> one box
    const merged = [];
    for (const b of out) {
        const last = merged[merged.length - 1];
        if (last && Math.abs(last.top - b.top) < 2 && b.left - (last.left + last.width) < 4) {
            const right = Math.max(last.left + last.width, b.left + b.width);
            last.top = Math.min(last.top, b.top);
            last.height = Math.max(last.height, b.height);
            last.width = right - last.left;
        } else merged.push({...b});
    }
    return merged;
}

// Lay links over the references in a drawn page's text. `page`: the page's element (position parent of `layer`),
// `textLayer`: pdf.js's text layer in it, `layer`: the links layer (the PDF's own links are in it already and win).
// `opts`: {pdf, docLink(ref) -> {title} | null (a document the caller can open; null = no link), go(ref, event)}.
// Returns the number of links laid.
export async function drawTextRefs(page, textLayer, layer, opts) {
    const {text, at} = layerText(textLayer);
    const refs = findRefs(text);
    if (!refs.length) return 0;
    const own = [...layer.querySelectorAll('.pdf-link:not(.text-ref)')].map(a => ({
        left: parseFloat(a.style.left), top: parseFloat(a.style.top),
        right: parseFloat(a.style.left) + parseFloat(a.style.width), bottom: parseFloat(a.style.top) + parseFloat(a.style.height)}));
    const covered = b => own.some(o => b.left + b.width / 2 > o.left && b.left + b.width / 2 < o.right
                                       && b.top + b.height / 2 > o.top && b.top + b.height / 2 < o.bottom);
    const marks = refs.some(r => r.bare) ? await headings(opts.pdf) : null;
    let count = 0;
    for (const ref of refs) {
        if (ref.bare && !(marks.clause.has(ref.ref.n))) continue;
        let title, href = '#';
        if (ref.kind === 'web') {
            if (!SAFE_WEB.test(ref.url)) continue;
            href = ref.url;
            title = ref.url;
        } else if (ref.kind === 'doc') {
            const known = opts.docLink ? opts.docLink(ref) : null;
            if (!known) continue;
            title = known.title;
        } else title = `Go to ${refLabel(ref.ref)}`;
        const boxes = boxesOf(page, at, ref.start, ref.end).filter(b => !covered(b));
        if (!boxes.length) continue;
        for (const b of boxes) {
            const a = document.createElement('a');
            a.className = 'pdf-link text-ref';
            a.dataset.ref = text.slice(ref.start, ref.end).replace(/\s+/g, ' ');
            Object.assign(a.style, {left: b.left + 'px', top: b.top + 'px', width: Math.max(4, b.width) + 'px',
                                    height: Math.max(4, b.height) + 'px'});
            a.href = href;
            a.title = title;
            if (ref.kind === 'web') {
                a.target = '_blank';
                a.rel = 'noopener noreferrer';
            } else a.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); opts.go(ref, e); });
            selectThrough(a);                                              // a drag selects the text (SFM-433)
            layer.appendChild(a);
        }
        count++;
    }
    return count;
}
