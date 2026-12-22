// Document Desk (SFM-254, Mini Tools plugin): PDFs, Excel workbooks, CSV files and images shown as windows on one
// stage, for screen sharing. Each window keeps its own place -- stored as fractions of the stage, so the arrangement
// holds when the browser window changes or goes full screen -- and its own zoom; nothing re-fits by itself. Arrange
// leaves locked windows where they are and fills the largest free part of the stage. Files are read in this browser
// (pdf.js for PDFs, readXlsx() below for workbooks) and kept with the desk in IndexedDB, so the desk comes back after
// a reload; they are never uploaded. Exception: a note or highlight put into a PDF (SFM-271) -- the app on this PC
// writes it into the PDF (the desk's copy is sent to it and comes back; a Library document is written in its folder).
import * as pdfjsLib from '../vendor/pdfjs/pdf.min.js';
// the PDF's own links (SFM-319, from the library plugin like pdf.js), relative to this script as well
import {drawLinks, resolveDest, namedPage} from './pdf_links.js';
import {drawTextRefs, findTarget, refLabel, docOf} from './pdf_text_refs.js';     // SFM-431
// password-protected PDFs (SFM-321): the dialog, the password only in this tab's memory
import {openPdf, PasswordCancelled, passwordFor} from './pdf_password.js';
// how a sheet looks as in Excel: fills, borders, table styles, conditional formats (SFM-320)
import {KEY, tint, fillOf, fontOf, borderOf, dxfOf, readTableStyles, readConditionalFormats, indexRules, cellFacts,
        edgeCss, backgroundCss, fontCss, rotationCss} from './sheet_look.js';

// pdf.js files relative to this script, so the same file works in the app (/static/js/) and in the standalone
// Document Desk (SFM-262, js/ next to vendor/)
const PDFJS = new URL('../vendor/pdfjs/', import.meta.url).href;
// Word (SFM-314): docx-preview + JSZip, vendored (vendor/docx/README.md), loaded when the first Word window opens
const DOCX = new URL('../vendor/docx/', import.meta.url).href;
pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS + 'pdf.worker.min.js';

const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'}[c]));
const ZOOMS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4];
const PT = 4 / 3;                      // CSS px per PDF point: 100 % = the size Acrobat shows at 100 %
const SNAP = 8, GAP = 6, MIN_W = 180, MIN_H = 110;
// Edge draws canvases in graphics memory; when that runs out the whole page goes black (user, 2026-11-06, two PDFs
// and a sheet). So a PDF page gets at most this many pixels and only pages near the view are kept.
const MAX_CANVAS_PIXELS = 8e6;
const ON_TOP = 100000;                 // z-index offset of "always on top" windows
const DIRS = ['n', 's', 'e', 'w', 'nw', 'ne', 'sw', 'se'];
const KIND_LABEL = {pdf: 'PDF', sheet: 'XLSX', csv: 'CSV', image: 'IMG', word: 'DOCX', app: 'TOOL'};

const stage = $('dd-stage');
// Notes in PDFs (SFM-271): shown everywhere (read from the PDF by pdf.js); written only in the workbench, which has the
// app to write PDF annotations (data-notes on the stage); the standalone Desk shows them read-only
const NOTES_ON = stage.dataset.notes === '1';
// SFM-470: Reword with AI in the note editors -- only in the workbench with the "ai" plugin (never in the standalone)
const AI_ON = stage.dataset.ai === '1';
const NOTE_COLORS = {yellow: '#ffdb33', green: '#8ce673', blue: '#80bfff', pink: '#ff99cc', red: '#ff7366'};
// Tools as windows (SFM-272): a page of the workbench in a frame -- only in the workbench, the tools its plugins allow
// (data-apps on the stage); the standalone Desk has none
const APPS = {ocr: {name: 'Text from screenshot', url: '/mini-tools?tool=ocr'}, 'manual-fta': {name: 'Manual FTA', url: '/manual-fta'}};
const APP_IDS = (stage.dataset.apps || '').split(/\s+/).filter(id => APPS[id]);
// Folders of this PC in place of the Library (SFM-485): the standalone Desk only (data-folders on the stage), which has
// no Library -- the same list beside the desk and the same dialog, read in this browser, nothing uploaded
const FOLDERS = stage.dataset.folders === '1';
const SRC = FOLDERS ? 'your folders' : 'the Library';
const FROM_SRC = FOLDERS ? 'From folders…' : 'From Library…';
// the document a window shows from the Library (libId) or from a folder of this PC (srcId)
const docKey = w => w.libId || w.srcId || null;
const MARKUP = new Set(['Text', 'FreeText', 'Highlight', 'Underline', 'StrikeOut', 'Squiggly', 'Square', 'Circle', 'Ink',
    'Line', 'Polygon', 'PolyLine', 'Stamp', 'Caret', 'FileAttachment']);
const desk = {windows: [], arrange: '', layouts: {}, slim: false, clean: false, nextId: 1, z: 1};
const live = new Map();                // window id -> runtime state (DOM, open document); never saved
const files = new Map();               // file id -> {id, name, type, blob}
let activeId = null;

// ---------------------------------------------------------------- storage (IndexedDB: the files and the desk)

const db = (() => {
    let opening = null;
    const open = () => opening || (opening = new Promise((resolve, reject) => {
        const req = indexedDB.open('documentDesk', 1);
        req.onupgradeneeded = () => {
            req.result.createObjectStore('files', {keyPath: 'id'});
            req.result.createObjectStore('state');
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    }));
    const run = (name, mode, fn) => open().then(base => new Promise((resolve, reject) => {
        const tx = base.transaction(name, mode);
        const req = fn(tx.objectStore(name));
        tx.oncomplete = () => resolve(req ? req.result : undefined);
        tx.onerror = tx.onabort = () => reject(tx.error);
    }));
    return {
        getFile: id => run('files', 'readonly', s => s.get(id)),
        putFile: file => run('files', 'readwrite', s => s.put(file)),
        deleteFile: id => run('files', 'readwrite', s => s.delete(id)),
        getState: () => run('state', 'readonly', s => s.get('desk')),
        putState: value => run('state', 'readwrite', s => s.put(value, 'desk')),
        getFolders: () => run('state', 'readonly', s => s.get('folders')),                      // SFM-485
        putFolders: value => run('state', 'readwrite', s => s.put(value, 'folders')),
    };
})();

let storageWarned = false;
function storageFailed(e) {
    console.warn('Document Desk storage', e);
    if (storageWarned) return;
    storageWarned = true;
    status('This browser does not keep the desk (storage blocked) -- it is gone after a reload.', true);
}

// A change is saved 250 ms after the last one, but never later than 1 s after the first unsaved one: steady
// scrolling / zooming / typing must not keep postponing it (a reload then would lose the desk)
let saveTimer = 0, unsavedSince = 0;
let handedOver = false;                       // SFM-483: this tab gave the desk to a newer one -- it saves nothing more
const saveNow = () => {
    clearTimeout(saveTimer);
    saveTimer = 0;
    unsavedSince = 0;
    if (handedOver) return Promise.resolve();
    return db.putState(JSON.parse(JSON.stringify(desk))).catch(storageFailed);
};
const saveSoon = () => {
    if (handedOver) return;
    clearTimeout(saveTimer);
    if (!unsavedSince) unsavedSince = Date.now();
    saveTimer = setTimeout(saveNow, Math.max(0, Math.min(250, unsavedSince + 1000 - Date.now())));
};
window.addEventListener('pagehide', () => { if (saveTimer) saveNow(); });

// whole: the text wraps instead of being cut at the end of the line (SFM-486: a warning cut off was not read)
function status(msg, warn = false, whole = warn) {
    const bar = $('dd-status');
    bar.textContent = msg;
    bar.title = msg;
    bar.classList.toggle('warn', warn);
    bar.classList.toggle('whole', whole);
}

// ---------------------------------------------------------------- files

function kindOf(file) {
    const ext = (/\.([^.]+)$/.exec(file.name) || [, ''])[1].toLowerCase();
    if (ext === 'pdf' || file.type === 'application/pdf') return 'pdf';
    if (['xlsx', 'xlsm', 'xltx', 'xltm'].includes(ext)) return 'sheet';
    if (['docx', 'docm', 'dotx', 'dotm'].includes(ext)) return 'word';                  // SFM-314 (macros never run)
    if (ext === 'csv' || ext === 'tsv') return 'csv';
    if (/^(png|jpe?g|gif|webp|bmp|svg)$/.test(ext) || (file.type || '').startsWith('image/')) return 'image';
    return null;
}

// The record keeps the file's handle where the browser gives one (Edge / Chrome: drop, Add files…), so Save can write
// the changes back into that file.
async function keepFile(file, handle = null) {
    const id = 'f' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    const rec = {id, name: file.name, type: file.type, handle, blob: new Blob([await file.arrayBuffer()], {type: file.type})};
    files.set(id, rec);
    await putRecord(rec);
    return id;
}

const putRecord = rec => db.putFile(rec)
    .catch(e => e && e.name === 'DataCloneError' ? db.putFile({...rec, handle: null}) : Promise.reject(e))
    .catch(storageFailed);

function forgetFileIfUnused(id) {
    if (!id || desk.windows.some(w => w.fileId === id) || layoutFiles().has(id)) return;     // a saved layout keeps it (SFM-317)
    files.delete(id);
    db.deleteFile(id).catch(() => {});
}

async function addFiles(list, replaceId = null, handles = []) {
    const accepted = [], refused = [];
    const handleOf = f => f.fsHandle || handles.find(h => h && h.name === f.name) || null;
    for (const f of list) {
        const kind = kindOf(f);
        if (kind) accepted.push([f, kind]); else refused.push(f.name);
    }
    if (refused.length) status(`Not shown: ${refused.join(', ')} -- PDF, Word (.docx), Excel (.xlsx / .xlsm), CSV and images only `
        + '(an old .doc / .xls: save it as .docx / .xlsx in Word / Excel).', true);
    else status('');
    const target = replaceId != null ? desk.windows.find(w => w.id === replaceId) : null;
    let replaced = true;
    if (target && accepted.length) {
        const [f, kind] = accepted.shift();
        replaced = await replaceDocument(target, f, kind, handleOf(f));
    }
    if (!accepted.length) { saveNow(); return replaced; }
    const added = [];
    for (const [f, kind] of accepted) {
        added.push({id: desk.nextId++, fileId: await keepFile(f, handleOf(f)), name: f.name, kind, x: 0, y: 0, w: 0.5, h: 0.6,
                    zoom: 0, locked: false, onTop: false, z: desk.z++, view: f.view || null, max: null, dirty: false,
                    libId: f.libId || null, libStamp: f.libStamp || null, srcId: f.srcId || null});
    }
    place(added);
    desk.windows.push(...added);
    added.forEach(mount);
    if (desk.arrange) arrange(desk.arrange, added);
    activate(added[added.length - 1]);
    refreshEmpty();
    saveNow();                                // new windows are kept at once (a reload right after keeps them)
    return replaced;
}

// New windows when no arrangement is active: cascaded in the largest free part of the stage.
function place(added) {
    const r = freeRect() || {x: 0, y: 0, w: 1, h: 1};
    const w = Math.min(r.w, 0.55), h = Math.min(r.h, 0.8);
    added.forEach((win, i) => {
        const step = (desk.windows.length + i) % 6 * 0.03;
        Object.assign(win, {w, h, x: Math.min(r.x + step, r.x + r.w - w), y: Math.min(r.y + step, r.y + r.h - h)});
    });
}

// false: the window has unsaved changes and the user kept them
async function replaceDocument(w, file, kind, handle = null) {
    if (w.dirty && !confirm(`"${w.name}" has changes that are not saved into its file. Replace it anyway?`)) return false;
    const rt = live.get(w.id);
    VIEWERS[w.kind].close(rt);
    const old = w.fileId;
    w.fileId = await keepFile(file, handle);
    if (kind !== w.kind) w.zoom = 0;          // same kind of document: the zoom stays
    w.name = file.name;
    w.kind = kind;
    w.view = null;
    w.dirty = false;
    w.libId = file.libId || null;                 // from the Library: its notes go into the Library's file (SFM-271)
    w.libStamp = file.libStamp || null;           // SFM-512
    w.srcId = file.srcId || null;                 // from a folder of this PC (SFM-485)
    Object.assign(rt, {notes: [], noteTool: null, activeNote: null});
    labelWindow(w);
    forgetFileIfUnused(old);
    paint(w);
    openDocument(w);
    markSideOpen();
    return true;
}

// ---------------------------------------------------------------- windows

const EDITABLE = {sheet: true, csv: true, pdf: NOTES_ON};
// Show in Explorer (SFM-301): only in the workbench on this Windows PC (data-reveal on the stage), for Library files
const REVEAL = stage.dataset.reveal === '1';

function mount(w) {
    const el = document.createElement('div');
    el.className = 'dd-win';
    el.dataset.id = w.id;
    el.innerHTML = `<div class="dd-head"><span class="dd-kind"></span><span class="dd-name"></span><button type="button" class="dd-pageno" hidden title="Go to a page: click, type the number, Enter"></button><span class="dd-info"></span>
        <span class="dd-tools">
        <button type="button" data-act="back" hidden>←</button>
        <button type="button" data-act="lib" title="Show a document of ${SRC} in this window instead">${FOLDERS ? '📁' : '📚'}</button>
        <button type="button" data-act="app" title="Show a tool in this window instead: Text from screenshot, Manual FTA">🧰</button>
        <button type="button" data-act="save" title="Save the changes into the file (Ctrl+S)">💾</button>
        <button type="button" data-act="reword" title="Reword the selected cell's text with AI -- checked by the program; nothing changes until you accept (SFM-489)">AI…</button>
        <button type="button" data-act="reveal" title="Show the file in Windows Explorer (its folder opens with the file selected)">📂</button>
        <button type="button" data-act="markup" hidden>✎</button>
        <button type="button" data-act="hl" title="Highlight: select text on the page (a comment is optional) -- written into the PDF">🖍</button><button type="button" data-act="note" title="Note: click on the page where it goes -- written into the PDF">📝</button><button type="button" data-act="link" title="Link to a page of another PDF on the desk: click on the page or select text, then choose the window and the page -- written into the PDF (Acrobat follows it too)">🔗</button><button type="button" data-act="notes" title="The notes, highlights and links of this PDF: list, edit, delete">💬</button><button type="button" data-act="ask" title="Ask the AI about this PDF -- the answer names the pages and quotes the words it comes from; a click on a reference shows the place (SFM-490)">AI?</button>
        <button type="button" data-act="out" title="Zoom out (Ctrl + mouse wheel, Ctrl + −)">−</button><button type="button" data-act="zoom" class="dd-zoom" title="Zoom: a level, fit width or fit page"></button><button type="button" data-act="in" title="Zoom in (Ctrl + mouse wheel, Ctrl + +)">+</button>
        <button type="button" data-act="fit" title="Fit the width once (the zoom then stays as it is)">↔</button>
        <button type="button" data-act="top" title="Always on top of the other windows">📌</button>
        <button type="button" data-act="lock" title="Lock place and size -- Arrange leaves the window where it is">🔓</button>
        <button type="button" data-act="min" title="Minimize: into the tray below the bar -- the other windows are arranged again; click it there to bring it back">▁</button>
        <button type="button" data-act="others" title="Close all other PDFs on the desk -- this one stays (SFM-480)">⊠</button>
        <button type="button" data-act="max" title="Fill the desk / back (or double-click the title bar)">▢</button>
        <button type="button" data-act="close" title="Close">✕</button></span></div>
        <div class="dd-body" tabindex="-1"></div><div class="dd-tabs" hidden></div><div class="dd-notes" hidden></div><div class="dd-ask" hidden></div>`
        + DIRS.map(d => `<i class="dd-rs" data-dir="${d}"></i>`).join('');
    stage.appendChild(el);
    const rt = {el, head: el.querySelector('.dd-head'), body: el.querySelector('.dd-body'), info: el.querySelector('.dd-info'),
                tabs: el.querySelector('.dd-tabs'), notesBox: el.querySelector('.dd-notes'), askBox: el.querySelector('.dd-ask'),
                gen: 0, notes: [],
                noteTool: null, activeNote: null};
    live.set(w.id, rt);
    wireNotes(w, rt);
    rt.head.querySelector('[data-act="lib"]').hidden = !$('dd-lib');
    rt.head.querySelector('[data-act="app"]').hidden = !APP_IDS.length;
    const shield = document.createElement('div');  // a tool's frame takes the clicks: the first one brings the window up
    shield.className = 'dd-shield';
    el.appendChild(shield);
    rt.head.title = 'Drag to move -- Ctrl + drag onto another window to swap the two';
    labelWindow(w);

    el.addEventListener('pointerdown', () => activate(w), true);
    // the page number (SFM-319) is part of the title bar to drag by: a click without moving opens its page box
    rt.head.addEventListener('pointerdown', e => {
        if (e.target.closest('.dd-pageno')) rt.pageDown = [e.clientX, e.clientY];
        if (!e.target.closest('button:not(.dd-pageno), input')) startDrag(e, w, 'move');
    });
    rt.head.addEventListener('dblclick', e => { if (!e.target.closest('button, input')) toggleMax(w); });
    rt.head.querySelector('.dd-pageno').addEventListener('click', e => {
        const d = rt.pageDown;
        rt.pageDown = null;
        if (d && Math.hypot(e.clientX - d[0], e.clientY - d[1]) > 4) return;      // it was a drag
        pageJump(w);
    });
    el.querySelectorAll('.dd-rs').forEach(h => h.addEventListener('pointerdown', e => startDrag(e, w, h.dataset.dir)));
    rt.head.querySelector('.dd-tools').addEventListener('click', e => {
        const act = e.target.closest('button')?.dataset.act;
        if (act) ACTIONS[act](w);
    });
    // scroll together (SFM-434): only a scroll the user makes in this window leads the others
    rt.body.addEventListener('wheel', e => { if (e.ctrlKey) syncLead = null; else leadScroll(w); }, {passive: true});
    rt.body.addEventListener('keydown', e => { if (SCROLL_KEYS.has(e.key)) leadScroll(w); });
    rt.body.addEventListener('pointerdown', e => { if (e.target === rt.body) leadScroll(w, true); });   // its scroll bar
    rt.body.addEventListener('scroll', () => {
        syncScroll(w, rt);
        if (rt.tracking) return;
        rt.tracking = true;
        requestAnimationFrame(() => { rt.tracking = false; if (VIEWERS[w.kind].ready(rt)) VIEWERS[w.kind].track(w, rt); });
    });
    // Ctrl + wheel (and a touchpad pinch, which the browser sends as one) zooms this window around the mouse; the
    // small steps of a pinch are added up, so it zooms smoothly instead of not at all
    el.addEventListener('wheel', e => {
        if (!e.ctrlKey) return;
        e.preventDefault();
        const box = rt.body.getBoundingClientRect();
        const step = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY;
        rt.wheelZoom = (rt.wheelZoom || w.zoom || 1) * Math.exp(-step * 0.0015);
        clearTimeout(rt.wheelTimer);
        rt.wheelTimer = setTimeout(() => { rt.wheelZoom = 0; }, 300);
        setZoom(w, rt.wheelZoom, {x: Math.max(0, e.clientX - box.left), y: Math.max(0, e.clientY - box.top)});
    }, {passive: false});
    paint(w);
    headFit.observe(el);
    openDocument(w);
}

// A title bar whose buttons don't fit (a narrow window, e.g. three PDFs side by side) gets compact buttons, then loses
// − / + / ↔ (zoom levels and Fit width stay in the zoom button's menu, Ctrl + wheel zooms), so ▁ / ▢ / ✕ stay inside the window (SFM-490: the AI? button made the PDF bar too wide at a third of 1600 px)
const headFit = new ResizeObserver(entries => entries.forEach(e => { const rt = live.get(+e.target.dataset.id); if (rt) fitHead(rt); }));
function fitHead(rt) {
    const h = rt.head;
    h.classList.remove('tight', 'tighter');
    if (h.scrollWidth > h.clientWidth + 1) h.classList.add('tight');
    if (h.scrollWidth > h.clientWidth + 1) h.classList.add('tighter');     // − + ↔ go: the zoom button's menu has them
}

function labelWindow(w) {
    const rt = live.get(w.id);
    rt.el.dataset.kind = w.kind;
    rt.head.querySelector('.dd-kind').textContent = KIND_LABEL[w.kind];
    // a PDF's 💾 saves its notes into the file; a Library PDF's notes are already in the Library's file
    rt.head.querySelector('[data-act="save"]').hidden = !EDITABLE[w.kind] || (w.kind === 'pdf' && !!w.libId);
    rt.head.querySelector('[data-act="notes"]').hidden = w.kind !== 'pdf';
    rt.head.querySelector('[data-act="others"]').hidden = w.kind !== 'pdf';     // SFM-480
    rt.head.querySelector('[data-act="reword"]').hidden = !AI_ON || (w.kind !== 'sheet' && w.kind !== 'csv');   // SFM-489
    rt.head.querySelector('[data-act="ask"]').hidden = !AI_ON || w.kind !== 'pdf';                              // SFM-490
    closeAsk(rt, true);
    // SFM-301: only a file of the Library has a known place on this PC (the browser never tells where a dropped file is)
    rt.head.querySelector('[data-act="reveal"]').hidden = !REVEAL || !w.libId;
    rt.head.querySelector('[data-act="hl"]').hidden = rt.head.querySelector('[data-act="note"]').hidden =
        rt.head.querySelector('[data-act="link"]').hidden = w.kind !== 'pdf' || !NOTES_ON;
    if (w.kind !== 'pdf') { rt.notes = []; rt.noteTool = null; }
    rt.head.querySelector('[data-act="markup"]').hidden = true;     // shown by applyMarkup() for a Word file with markup
    rt.info.textContent = '';
    rt.tabs.hidden = true;
    rt.back = [];                                  // where ← goes back to after a link (SFM-319)
    showBack(w, rt);
    showPageNo(rt, 0, 0);
}

function paint(w) {
    const rt = live.get(w.id);
    if (!rt) return;
    const s = rt.el.style;
    s.left = w.x * 100 + '%';
    s.top = w.y * 100 + '%';
    s.width = w.w * 100 + '%';
    s.height = w.h * 100 + '%';
    s.zIndex = (w.onTop ? ON_TOP : 0) + w.z;
    rt.el.classList.toggle('locked', !!w.locked);
    rt.el.classList.toggle('minimized', !!w.min);
    rt.el.classList.toggle('active', activeId === w.id);
    rt.el.classList.toggle('dirty', !!w.dirty);
    const name = rt.head.querySelector('.dd-name');
    name.textContent = w.name;
    name.title = w.dirty ? `${w.name} -- changed, not saved into the file yet (💾 / Ctrl+S)` : w.name;
    const btn = act => rt.head.querySelector(`[data-act="${act}"]`);
    btn('save').classList.toggle('on', !!w.dirty);
    btn('top').classList.toggle('on', !!w.onTop);
    btn('lock').classList.toggle('on', !!w.locked);
    btn('lock').textContent = w.locked ? '🔒' : '🔓';
    btn('max').classList.toggle('on', !!w.max);
    btn('zoom').textContent = w.zoom ? Math.round(w.zoom * 100) + '%' : '…';
    const wordComments = w.kind === 'word' && rt.word ? rt.word.comments : 0;            // SFM-387
    const notesOpen = (w.kind === 'pdf' || wordComments > 0) && !!w.notesOpen && !rt.askOpen;
    btn('notes').classList.toggle('on', notesOpen);
    btn('notes').hidden = !(w.kind === 'pdf' || wordComments > 0);
    btn('notes').title = w.kind === 'word' ? "The document's comments: author, date, text, the commented passage, replies"
                                           : 'The notes, highlights and links of this PDF: list, edit, delete';
    const count = w.kind === 'word' ? wordComments : rt.notes.length;
    btn('notes').textContent = count ? `💬${count}` : '💬';
    btn('hl').classList.toggle('on', rt.noteTool === 'highlight');
    btn('note').classList.toggle('on', rt.noteTool === 'note');
    btn('link').classList.toggle('on', rt.noteTool === 'link');
    btn('hl').hidden = btn('note').hidden = btn('link').hidden = w.kind !== 'pdf' || !NOTES_ON || !!rt.locked;    // SFM-321
    rt.el.classList.toggle('notes-open', notesOpen);
    rt.notesBox.hidden = !notesOpen;
    rt.el.classList.toggle('ask-open', !!rt.askOpen);                // SFM-490
    rt.askBox.hidden = !rt.askOpen;
    btn('ask').classList.toggle('on', !!rt.askOpen);
    fitHead(rt);                                              // buttons shown / hidden may change what fits
    rt.body.classList.toggle('tool-note', rt.noteTool === 'note');
    rt.body.classList.toggle('tool-any', !!rt.noteTool);        // the PDF's own links rest while a tool is on (SFM-319)
}

function activate(w) {
    if (desk.z > 90000) {                     // keep the z-indexes small
        [...desk.windows].sort((a, b) => a.z - b.z).forEach((o, i) => { o.z = i + 1; });
        desk.z = desk.windows.length + 1;
    }
    const before = activeId;
    activeId = w.id;
    if (w.z !== desk.z - 1) w.z = desk.z++;
    desk.windows.forEach(o => { if (o === w || o.id === before) paint(o); else live.get(o.id).el.style.zIndex = (o.onTop ? ON_TOP : 0) + o.z; });
    saveSoon();
    if (before !== w.id && find.re) scheduleFind(0, false);     // the search follows the selected window (SFM-359)
}

function closeWindow(w, force = false) {
    if (w.dirty && !force && !confirm(`"${w.name}" has changes that are not saved into its file. Close it anyway?`)) return;
    const rt = live.get(w.id);
    VIEWERS[w.kind].close(rt);
    rt.gen++;
    headFit.unobserve(rt.el);
    rt.el.remove();
    live.delete(w.id);
    desk.windows = desk.windows.filter(o => o !== w);
    forgetFileIfUnused(w.fileId);
    if (activeId === w.id) activeId = null;
    refreshEmpty();
    renderTray();
    saveNow();
    findDocsChanged();
}

// SFM-480 (user 2026-12-11: "in the document desk add a function in close all other pdfs in the top bar of a pdf"):
// every other PDF window goes, minimized ones too; other kinds of window stay. PDFs with notes not saved into their
// file are named and asked about once (one question for all, not one per window).
function closeOtherPdfs(w) {
    const others = desk.windows.filter(o => o !== w && o.kind === 'pdf');
    if (!others.length) { status('There is no other PDF on the desk.'); return; }
    const dirty = others.filter(o => o.dirty);
    if (dirty.length && !confirm(`${dirty.length === 1 ? 'This PDF has' : 'These PDFs have'} notes that are not saved into the file: `
            + `${dirty.map(o => `"${o.name}"`).join(', ')}. Close ${others.length === 1 ? 'it' : 'all other PDFs'} anyway?`)) return;
    others.forEach(o => closeWindow(o, true));
    if (w.min) restore(w); else activate(w);
    status(`Closed ${others.length} other PDF${others.length === 1 ? '' : 's'}.`);
}

// ---- minimized windows (SFM-315): hidden, a button each in the tray; arranging leaves them out

function renderTray() {
    const tray = $('dd-tray'), mins = desk.windows.filter(w => w.min).sort((a, b) => a.id - b.id);
    tray.hidden = !mins.length;
    tray.innerHTML = mins.length ? '<span class="dd-label">Minimized</span>' + mins.map(w => `<button type="button" class="dd-tray-item" data-id="${w.id}" title="Bring back: ${esc(w.name)}">`
        + `<span class="dd-kind" data-kind="${w.kind}">${KIND_LABEL[w.kind]}</span>${esc(w.name)}</button>`).join('')
        + (mins.length > 1 ? '<button type="button" class="secondary dd-tray-all" title="Bring all minimized windows back">Show all</button>' : '') : '';
}

function minimize(w) {
    if (w.min) return;
    w.min = true;
    if (activeId === w.id) activeId = null;
    paint(w);
    if (desk.arrange) arrange(desk.arrange); else saveSoon();
    const next = [...desk.windows].filter(o => !o.min).sort((a, b) => b.z - a.z)[0];
    if (next) activate(next);
    renderTray();
    findDocsChanged();
}

function restore(w, rearrange = true) {
    if (!w.min) return;
    w.min = false;
    paint(w);
    if (rearrange && desk.arrange) arrange(desk.arrange);
    activate(w);
    const rt = live.get(w.id), viewer = VIEWERS[w.kind];
    if (rt && viewer.ready(rt)) requestAnimationFrame(() => viewer.rezoom(w, rt));     // drawn again at its size
    renderTray();
    saveSoon();
}

$('dd-tray').addEventListener('click', e => {
    if (e.target.closest('.dd-tray-all')) {
        desk.windows.filter(w => w.min).forEach(w => restore(w, false));
        if (desk.arrange) arrange(desk.arrange);
        return;
    }
    const b = e.target.closest('.dd-tray-item');
    const w = b && desk.windows.find(o => o.id === +b.dataset.id);
    if (w) restore(w);
});

function toggleMax(w) {
    if (w.locked) return;
    if (w.max) { Object.assign(w, w.max); w.max = null; }
    else { w.max = {x: w.x, y: w.y, w: w.w, h: w.h}; Object.assign(w, {x: 0, y: 0, w: 1, h: 1}); }
    desk.arrange = '';
    markArrange();
    paint(w);
    saveSoon();
}

// ---- scroll together (SFM-434, user 2026-12-06: "add function side by side ... i mean scroll synschronized")
// A scroll the user makes in one window (wheel, scroll keys, its scroll bar) moves every other shown document window by
// the same amount, scaled by the zoom ratio (the same length of document). Each window keeps its own place, so two
// versions lined up by hand stay lined up. Scrolls the app makes (opening, zoom, a link, a search hit) lead nothing.
const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End', ' ']);
let syncLead = null;                   // {id, until, held}: the window the user is scrolling
function leadScroll(w, held = false) {
    if (desk.sync) syncLead = {id: w.id, until: performance.now() + 600, held};
}
const endHeld = () => { if (syncLead && syncLead.held) syncLead = null; };
addEventListener('pointerup', endHeld, true);
addEventListener('pointercancel', endHeld, true);
addEventListener('blur', endHeld);

function syncScroll(w, rt) {
    const top = rt.body.scrollTop, left = rt.body.scrollLeft;
    const dy = top - (rt.syncTop || 0), dx = left - (rt.syncLeft || 0);       // a body starts at 0 without an event
    rt.syncTop = top;
    rt.syncLeft = left;
    const lead = syncLead;
    if (!desk.sync || !lead || lead.id !== w.id || (!lead.held && performance.now() > lead.until) || (!dy && !dx)) return;
    if (!lead.held) lead.until = performance.now() + 600;          // a smooth scroll still running
    for (const o of desk.windows) {
        const ort = o !== w && !o.min && o.kind !== 'app' && live.get(o.id);
        if (!ort || !VIEWERS[o.kind].ready(ort)) continue;
        const k = (o.zoom || 1) / (w.zoom || 1), b = ort.body;
        // fractions are kept (a scroll offset is whole pixels): zoom ratios don't let the windows drift apart
        const baseY = Math.abs(b.scrollTop - (ort.syncWantY ?? -9)) < 1.5 ? ort.syncWantY : b.scrollTop;
        const baseX = Math.abs(b.scrollLeft - (ort.syncWantX ?? -9)) < 1.5 ? ort.syncWantX : b.scrollLeft;
        ort.syncWantY = Math.max(0, Math.min(b.scrollHeight - b.clientHeight, baseY + dy * k));
        ort.syncWantX = Math.max(0, Math.min(b.scrollWidth - b.clientWidth, baseX + dx * k));
        b.scrollTop = ort.syncWantY;
        b.scrollLeft = ort.syncWantX;
        ort.syncTop = b.scrollTop;                                 // its own scroll event leads nothing
        ort.syncLeft = b.scrollLeft;
    }
}

function setSync(on) { desk.sync = on; $('dd-sync').classList.toggle('on', on); if (!on) syncLead = null; }

const ACTIONS = {
    save: w => saveFile(w),
    reveal: w => revealInExplorer(w),
    markup: w => toggleMarkup(w),
    back: w => goBackIn(w),
    hl: w => setNoteTool(w, 'highlight'),
    note: w => setNoteTool(w, 'note'),
    link: w => setNoteTool(w, 'link'),
    notes: w => { const rt = live.get(w.id); w.notesOpen = rt.askOpen || !w.notesOpen; closeAsk(rt); paint(w); renderNotes(w, rt); saveSoon(); },
    reword: w => rewordCell(w),
    ask: w => toggleAsk(w),
    lib: w => openLibrary(w),
    app: w => appMenu(w),
    out: w => stepZoom(w, -1),
    in: w => stepZoom(w, 1),
    zoom: w => zoomMenu(w),
    fit: w => { const rt = live.get(w.id); if (VIEWERS[w.kind].ready(rt)) setZoom(w, VIEWERS[w.kind].fit(w, rt)); },
    top: w => { w.onTop = !w.onTop; paint(w); saveSoon(); },
    lock: w => { w.locked = !w.locked; paint(w); saveSoon(); },
    max: toggleMax,
    min: w => minimize(w),
    close: w => closeWindow(w),
    others: w => closeOtherPdfs(w),
};

const clampZoom = z => Math.min(4, Math.max(0.1, Math.round(z * 100) / 100));

// A new zoom for one window. `anchor` (px in the window's body) stays where it is, e.g. the point under the mouse.
// PDF pages are drawn again only when the zooming has paused for a moment.
function setZoom(w, z, anchor = null) {
    z = clampZoom(z);
    const rt = live.get(w.id), viewer = VIEWERS[w.kind];
    if (Math.abs(z - w.zoom) < 0.001) return;
    if (!viewer.ready(rt)) { w.zoom = z; paint(w); saveSoon(); return; }
    if (!rt.zoomFrom) { viewer.track(w, rt, false); rt.zoomFrom = w.zoom; }
    w.zoom = z;
    rt.zoomAnchor = anchor;
    paint(w);
    clearTimeout(rt.zoomTimer);
    const apply = () => {
        const k = w.zoom / rt.zoomFrom, a = rt.zoomAnchor;
        rt.zoomFrom = 0;
        viewer.rezoom(w, rt);
        if (a) {
            rt.body.scrollTop += a.y * (k - 1);
            rt.body.scrollLeft += a.x * (k - 1);
        }
        viewer.track(w, rt);
    };
    if (viewer.slowZoom) rt.zoomTimer = setTimeout(apply, 150); else apply();
    saveSoon();
}

function stepZoom(w, dir) {
    const z = w.zoom || 1;
    const next = dir > 0 ? ZOOMS.find(s => s > z + 0.001) : [...ZOOMS].reverse().find(s => s < z - 0.001);
    if (next) setZoom(w, next);
}

function closeMenus() { document.querySelectorAll('.dd-menu').forEach(m => m.remove()); }
document.addEventListener('pointerdown', e => { if (!e.target.closest('.dd-menu, [data-act="zoom"], [data-act="app"], #dd-app-add')) closeMenus(); }, true);

function zoomMenu(w) {
    const rt = live.get(w.id), viewer = VIEWERS[w.kind];
    if (rt.el.querySelector('.dd-menu:not(.dd-ctx)')) { closeMenus(); return; }
    closeMenus();
    const menu = document.createElement('div');
    menu.className = 'dd-menu';
    menu.innerHTML = [0.5, 0.75, 1, 1.25, 1.5, 2, 3].map(z => `<button type="button" data-z="${z}">${z * 100} %</button>`).join('')
        + '<button type="button" data-fit="width">Fit width</button>'
        + (viewer.fitPage ? '<button type="button" data-fit="page">Fit page</button>' : '');
    menu.addEventListener('click', e => {
        const b = e.target.closest('button');
        if (!b) return;
        closeMenus();
        if (b.dataset.z) setZoom(w, +b.dataset.z);
        else if (viewer.ready(rt)) setZoom(w, b.dataset.fit === 'page' ? viewer.fitPage(w, rt) : viewer.fit(w, rt));
    });
    menu.style.left = Math.max(0, rt.head.querySelector('.dd-zoom').offsetLeft - 20) + 'px';
    rt.el.appendChild(menu);
}

// The windows along one border of `w` (edge 'l' / 'r' / 't' / 'b'): those whose same edge lies on it and those on the
// other side of it (up to one gap away), next to each other along the border. Dragging the border moves all of them.
function borderGroup(w, edge, start) {
    const TOL = 3, vertical = edge === 'l' || edge === 'r', a = start.get(w), X = a[edge];
    const opp = {l: 'r', r: 'l', t: 'b', b: 't'}[edge], facing = edge === 'r' || edge === 'b' ? 1 : -1;
    const lo = vertical ? 't' : 'l', hi = vertical ? 'b' : 'r';
    let span = [a[lo], a[hi]];
    const group = [[w, edge]], seen = new Set([w]);
    for (let grew = true; grew;) {
        grew = false;
        for (const o of desk.windows) {
            if (seen.has(o)) continue;
            const b = start.get(o);
            if (b[lo] >= span[1] + GAP + TOL || b[hi] <= span[0] - GAP - TOL) continue;
            let side = null;
            if (Math.abs(b[edge] - X) <= TOL) side = edge;
            else { const d = (b[opp] - X) * facing; if (d >= -TOL && d <= GAP + TOL) side = opp; }
            if (!side) continue;
            group.push([o, side]);
            seen.add(o);
            span = [Math.min(span[0], b[lo]), Math.max(span[1], b[hi])];
            grew = true;
        }
    }
    return group;
}

// Move (dir 'move') or resize (dir = edges, e.g. 'se') by mouse. A resized edge takes the windows sharing that border
// along (Alt: this window alone); a window alone snaps to the stage and to the other windows.
function startDrag(e, w, dir) {
    if (e.button === 0 && dir === 'move' && (e.ctrlKey || e.metaKey) && desk.windows.length > 1) return startSwap(e, w);
    if (e.button !== 0 || w.locked) return;
    e.preventDefault();
    const box = stage.getBoundingClientRect(), W = box.width, H = box.height;
    const start = new Map(desk.windows.map(o => [o, {l: o.x * W, t: o.y * H, r: (o.x + o.w) * W, b: (o.y + o.h) * H}]));
    const r0 = start.get(w);
    const xs = [0, W], ys = [0, H];
    for (const o of desk.windows) {
        if (o === w) continue;
        const {l, r, t, b} = start.get(o);
        xs.push(l, r, l - GAP, r + GAP);
        ys.push(t, b, t - GAP, b + GAP);
    }
    const near = (v, list) => list.reduce((best, s) => Math.abs(s - v) < Math.abs(best - v) ? s : best, Infinity);
    const snap = (v, list) => { const s = near(v, list); return Math.abs(s - v) <= SNAP ? s : v; };
    const snapMove = (from, size, list) => {
        const a = near(from, list) - from, b = near(from + size, list) - (from + size);
        const d = Math.abs(a) <= Math.abs(b) ? a : b;
        return Math.abs(d) <= SNAP ? from + d : from;
    };
    const movers = [];
    if (dir !== 'move') {
        for (const side of dir) {
            const edge = {e: 'r', w: 'l', s: 'b', n: 't'}[side];
            const group = e.altKey ? [[w, edge]] : borderGroup(w, edge, start);
            if (group.some(([o]) => o.locked)) status('A locked window shares this border -- unlock it (🔒), or hold Alt to resize this window alone.', true);
            else movers.push(...group);
        }
    }
    // how far the movers' edges may go: no window below its smallest size, none out of the stage
    const solve = (list, d, size, snapList) => {
        if (!list.length) return 0;
        if (list.length === 1) { const [o, s] = list[0], v = start.get(o)[s]; d = snap(v + d, snapList) - v; }
        let lo = -Infinity, hi = Infinity;
        for (const [o, s] of list) {
            const b = start.get(o), min = s === 'l' || s === 'r' ? MIN_W : MIN_H;
            if (s === 'r' || s === 'b') { lo = Math.max(lo, (s === 'r' ? b.l : b.t) + min - b[s]); hi = Math.min(hi, size - b[s]); }
            else { hi = Math.min(hi, (s === 'l' ? b.r : b.b) - min - b[s]); lo = Math.max(lo, -b[s]); }
        }
        return Math.max(lo, Math.min(hi, d));
    };
    const x0 = e.clientX, y0 = e.clientY, handle = e.target;
    handle.setPointerCapture(e.pointerId);
    stage.classList.add('moving');
    const put = (o, b) => { Object.assign(o, {x: b.l / W, y: b.t / H, w: (b.r - b.l) / W, h: (b.b - b.t) / H}); paint(o); };
    const move = ev => {
        const dx = ev.clientX - x0, dy = ev.clientY - y0;
        if (dir === 'move') {
            const ww = r0.r - r0.l, hh = r0.b - r0.t;
            const l = Math.max(0, Math.min(W - ww, snapMove(r0.l + dx, ww, xs)));
            const t = Math.max(0, Math.min(H - hh, snapMove(r0.t + dy, hh, ys)));
            put(w, {l, t, r: l + ww, b: t + hh});
            return;
        }
        const across = movers.filter(([, s]) => s === 'l' || s === 'r'), along = movers.filter(([, s]) => s === 't' || s === 'b');
        const ddx = solve(across, dx, W, xs), ddy = solve(along, dy, H, ys);
        for (const o of new Set(movers.map(([o]) => o))) {
            const b = {...start.get(o)};
            for (const [m, s] of movers) if (m === o) b[s] += s === 'l' || s === 'r' ? ddx : ddy;
            put(o, b);
        }
    };
    const up = () => {
        handle.removeEventListener('pointermove', move);
        handle.removeEventListener('pointerup', up);
        handle.removeEventListener('pointercancel', up);
        stage.classList.remove('moving');
        for (const o of new Set([w, ...movers.map(([o]) => o)])) { o.max = null; paint(o); }
        desk.arrange = '';
        markArrange();
        saveSoon();
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', up);
}

// Ctrl + drag by the title bar onto another window (SFM-260): the two swap places. Place, size, lock and the
// "fill the desk" state belong to the place; document, zoom, scroll position and "on top" stay with the window.
// Released anywhere else (or Esc), the window goes back. Works for locked windows too -- the lock stays in its place.
function startSwap(e, w) {
    e.preventDefault();
    const box = stage.getBoundingClientRect(), rt = live.get(w.id);
    const x0 = e.clientX, y0 = e.clientY, handle = e.target;
    handle.setPointerCapture(e.pointerId);
    stage.classList.add('moving', 'swapping');
    rt.el.classList.add('dd-swap-src');
    status('Release over another window to swap the two -- elsewhere (or Esc) to leave them.');
    let target = null;
    const stack = o => (o.onTop ? ON_TOP : 0) + o.z;
    const under = ev => {
        const x = (ev.clientX - box.left) / box.width, y = (ev.clientY - box.top) / box.height;
        return desk.windows.filter(o => o !== w && x >= o.x && x <= o.x + o.w && y >= o.y && y <= o.y + o.h)
            .sort((a, b) => stack(b) - stack(a))[0] || null;
    };
    const mark = t => {
        if (t === target) return;
        if (target) live.get(target.id)?.el.classList.remove('dd-swap-target');
        target = t;
        if (target) live.get(target.id).el.classList.add('dd-swap-target');
    };
    // the dragged window shrinks around the grabbed point, so the window under it stays visible
    const own = rt.el.getBoundingClientRect();
    rt.el.style.transformOrigin = `${x0 - own.left}px ${y0 - own.top}px`;
    const move = ev => {
        rt.el.style.transform = `translate(${ev.clientX - x0}px, ${ev.clientY - y0}px) scale(.4)`;
        mark(under(ev));
    };
    const end = () => {
        handle.removeEventListener('pointermove', move);
        handle.removeEventListener('pointerup', up);
        handle.removeEventListener('pointercancel', cancel);
        document.removeEventListener('keydown', key, true);
        if (handle.hasPointerCapture(e.pointerId)) handle.releasePointerCapture(e.pointerId);
        rt.el.style.transform = rt.el.style.transformOrigin = '';
        rt.el.classList.remove('dd-swap-src');
        stage.classList.remove('moving', 'swapping');
        const t = target;
        mark(null);
        if (t) swapPlaces(w, t); else status('');
    };
    const up = ev => { mark(under(ev)); end(); };
    const cancel = () => { mark(null); end(); };
    const key = ev => { if (ev.key === 'Escape') { ev.preventDefault(); cancel(); } };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', cancel);
    document.addEventListener('keydown', key, true);
}

function swapPlaces(a, b) {
    for (const k of ['x', 'y', 'w', 'h', 'locked', 'max']) [a[k], b[k]] = [b[k], a[k]];
    paint(a);
    paint(b);
    status(`Swapped “${a.name}” and “${b.name}”.`);
    saveSoon();
}

// ---------------------------------------------------------------- arranging

// The largest empty rectangle of the stage not covered by a locked window (fractions), or null.
function freeRect() {
    const locked = desk.windows.filter(w => w.locked && !w.min);
    if (!locked.length) return {x: 0, y: 0, w: 1, h: 1};
    const N = 96, eps = 1e-6;
    const blocked = (i, j) => locked.some(w => w.x < (j + 1) / N - eps && w.x + w.w > j / N + eps
                                            && w.y < (i + 1) / N - eps && w.y + w.h > i / N + eps);
    const heights = new Array(N).fill(0);
    let best = null;
    for (let i = 0; i < N; i++) {
        for (let j = 0; j < N; j++) heights[j] = blocked(i, j) ? 0 : heights[j] + 1;
        const stack = [];                     // largest rectangle in the histogram of free cells
        for (let j = 0; j <= N; j++) {
            const h = j < N ? heights[j] : 0;
            let start = j;
            while (stack.length && stack[stack.length - 1][1] >= h) {
                const [s, sh] = stack.pop();
                if (sh && (!best || sh * (j - s) > best.area)) best = {area: sh * (j - s), x0: s, x1: j, y0: i + 1 - sh, y1: i + 1};
                start = s;
            }
            stack.push([start, h]);
        }
    }
    if (!best) return null;
    let x = best.x0 / N, y = best.y0 / N, r = best.x1 / N, b = best.y1 / N;
    // the cell grid leaves up to one cell between the region and a locked window: move the edges onto the window's
    const across = w => w.y < b && w.y + w.h > y, along = w => w.x < r && w.x + w.w > x;
    for (const w of locked) {
        if (across(w) && w.x + w.w <= x + eps && w.x + w.w > x - 1 / N) x = w.x + w.w;
        if (across(w) && w.x >= r - eps && w.x < r + 1 / N) r = w.x;
        if (along(w) && w.y + w.h <= y + eps && w.y + w.h > y - 1 / N) y = w.y + w.h;
        if (along(w) && w.y >= b - eps && w.y < b + 1 / N) b = w.y;
    }
    return {x, y, w: r - x, h: b - y};
}

function cells(r, n, cols, gx, gy) {
    const rows = Math.ceil(n / cols), out = [];
    const h = (r.h - gy * (rows - 1)) / rows;
    for (let row = 0; row < rows; row++) {
        const inRow = Math.min(cols, n - row * cols);   // a shorter last row is widened to the full width
        const w = (r.w - gx * (inRow - 1)) / inRow;
        for (let c = 0; c < inRow; c++) out.push({x: r.x + c * (w + gx), y: r.y + row * (h + gy), w, h});
    }
    return out;
}

const LAYOUTS = {
    columns: (n, r, gx, gy) => cells(r, n, n, gx, gy),
    rows: (n, r, gx, gy) => cells(r, n, 1, gx, gy),
    grid: (n, r, gx, gy) => cells(r, n, Math.ceil(Math.sqrt(n)), gx, gy),
    main: (n, r, gx, gy) => {
        if (n === 1) return [r];
        const mw = (r.w - gx) * 0.62;
        return [{x: r.x, y: r.y, w: mw, h: r.h},
                ...cells({x: r.x + mw + gx, y: r.y, w: r.w - mw - gx, h: r.h}, n - 1, 1, gx, gy)];
    },
};

// Arrange every unlocked window by `kind` in the free part of the stage. Order: the current reading order (new
// windows last); for "main" the active window comes first.
function arrange(kind, fresh = []) {
    const box = stage.getBoundingClientRect();
    const region = freeRect();
    const ws = desk.windows.filter(w => !w.locked && !w.min);
    if (!ws.length) { if (kind) { desk.arrange = kind; markArrange(); saveSoon(); } return; }
    if (!region || region.w * box.width < MIN_W || region.h * box.height < MIN_H) {
        status('No room left: locked windows cover the desk. Unlock one (🔒) to arrange the others.', true);
        return;
    }
    const isNew = w => fresh.includes(w);
    const cx = w => w.x + w.w / 2, cy = w => w.y + w.h / 2;
    const order = {
        columns: (a, b) => cx(a) - cx(b) || cy(a) - cy(b),
        rows: (a, b) => cy(a) - cy(b) || cx(a) - cx(b),
        grid: (a, b) => Math.round(cy(a) * 8) - Math.round(cy(b) * 8) || cx(a) - cx(b),
        main: (a, b) => (b.id === activeId) - (a.id === activeId) || cy(a) - cy(b) || cx(a) - cx(b),
    }[kind];
    ws.sort((a, b) => isNew(a) - isNew(b) || order(a, b) || a.id - b.id);
    const gx = GAP / box.width, gy = GAP / box.height;
    const r = {x: region.x + gx, y: region.y + gy, w: region.w - 2 * gx, h: region.h - 2 * gy};
    LAYOUTS[kind](ws.length, r, gx, gy).forEach((rect, i) => { Object.assign(ws[i], rect); ws[i].max = null; paint(ws[i]); });
    desk.arrange = kind;
    markArrange();
    saveSoon();
}

function markArrange() {
    document.querySelectorAll('[data-arrange]').forEach(b => b.classList.toggle('on', b.dataset.arrange === desk.arrange));
}

// ---------------------------------------------------------------- saved layouts

function fillLayouts(selected = '') {
    const sel = $('dd-layouts');
    sel.innerHTML = '<option value="">Saved layouts…</option>' + Object.keys(desk.layouts).sort()
        .map(n => `<option value="${esc(n)}">${esc(n)}</option>`).join('');
    sel.value = selected in desk.layouts ? selected : '';
}

// A layout keeps the windows as they were (SFM-317): place, size, lock, on top, minimized, zoom, view, Markup -- and the
// document itself (its stored copy stays in the browser while a layout uses it), so applying it opens them again.
const LAYOUT_KEYS = ['fileId', 'name', 'kind', 'app', 'libId', 'libStamp', 'srcId', 'x', 'y', 'w', 'h', 'zoom', 'view', 'markup', 'notesOpen'];
const layoutFiles = () => new Set(Object.values(desk.layouts).flat().map(e => e && e.fileId).filter(Boolean));

function saveLayout() {
    if (!desk.windows.length) { status('Nothing to save: the desk is empty.', true); return; }
    const name = (prompt('Name of the layout (e.g. "Review: plan left, FMEA right"):', $('dd-layouts').value) || '').trim();
    if (!name) return;
    const old = desk.layouts[name] || [];
    desk.layouts[name] = [...desk.windows].sort((a, b) => a.z - b.z).map(w => {
        const e = {};
        for (const k of LAYOUT_KEYS) if (w[k] !== undefined) e[k] = JSON.parse(JSON.stringify(w[k]));
        return Object.assign(e, {locked: !!w.locked, onTop: !!w.onTop, min: !!w.min, keep: true});
    });
    old.forEach(e => forgetFileIfUnused(e.fileId));
    fillLayouts(name);
    saveSoon();
    const dirty = desk.windows.filter(w => w.dirty).length;
    status(`Layout "${name}" saved (${desk.layouts[name].length} windows with their documents).`
        + (dirty ? ` ${dirty} window${dirty === 1 ? ' has' : 's have'} changes not saved into the file -- the layout keeps the file as it was opened.` : ''), !!dirty);
}

async function storedFile(id) {
    if (!id) return null;
    if (files.has(id)) return files.get(id);
    const rec = await db.getFile(id).catch(() => null);
    if (rec) files.set(rec.id, rec);
    return rec;
}

// Puts the layout's windows back. Saved with their documents (SFM-317): a window still on the desk with the same
// document is moved to its place, a closed one is opened again from the kept copy, every other window goes into the
// Minimized tray (nothing is closed). An entry without a kept document (layouts from before) takes a window with the
// same name, else the same kind of document, else the next one left -- as before.
async function applyLayout(name) {
    const entries = desk.layouts[name];
    if (!entries) return;
    const free = [...desk.windows].sort((a, b) => a.z - b.z), pairs = [], reopen = [], rest = [];
    for (const e of entries) {
        const w = e.fileId ? free.find(o => o.fileId === e.fileId) : null;
        if (w) { free.splice(free.indexOf(w), 1); pairs.push([w, e]); } else rest.push(e);
    }
    for (const e of rest) {
        if (e.keep && (e.kind === 'app' ? APPS[e.app] : await storedFile(e.fileId))) reopen.push(e);
        else {
            const w = free.find(o => o.name === e.name) || free.find(o => o.kind === e.kind) || free[0];
            if (w) { free.splice(free.indexOf(w), 1); pairs.push([w, e]); }
        }
    }
    if (!desk.layouts[name]) return;
    for (const [w, e] of pairs) {
        Object.assign(w, {x: e.x, y: e.y, w: e.w, h: e.h, locked: !!e.locked, onTop: !!e.onTop, max: null, z: desk.z++, min: !!e.min});
        if (e.keep && w.fileId === e.fileId && w.kind === 'word' && !!w.markup !== !!e.markup) toggleMarkup(w);
        if (e.zoom) setZoom(w, e.zoom);
        paint(w);
    }
    const added = reopen.map(e => {
        const w = {...JSON.parse(JSON.stringify(e)), id: desk.nextId++, z: desk.z++, max: null, dirty: false};
        delete w.keep;
        if (w.kind === 'app') w.fileId = null;
        return w;
    });
    desk.windows.push(...added);
    added.forEach(mount);
    if (entries.some(e => e.keep)) free.forEach(w => { if (!w.min) { w.min = true; paint(w); } });
    const top = [...desk.windows].filter(w => !w.min).sort((a, b) => b.z - a.z)[0];
    activeId = null;
    if (top) activate(top);
    renderTray();
    refreshEmpty();
    desk.arrange = '';
    markArrange();
    saveSoon();
    findDocsChanged();
    const n = pairs.length + added.length;
    status(`Layout "${name}": ${n} window${n === 1 ? '' : 's'}` + (added.length ? ` (${added.length} opened again)` : '')
        + (entries.some(e => e.keep) && free.length ? `; ${free.length} other${free.length === 1 ? '' : 's'} minimized` : '') + '.');
}

// ---------------------------------------------------------------- opening a document

async function openDocument(w) {
    const rt = live.get(w.id);
    const gen = ++rt.gen;
    rt.el.dataset.state = 'opening';
    rt.body.innerHTML = '<div class="dd-msg">Opening …</div>';
    if (w.kind === 'app') {                       // a tool (SFM-272): no file
        appViewer.open(w, rt);
        rt.el.dataset.state = 'ready';
        paint(w);
        return;
    }
    try {
        let rec = files.get(w.fileId);
        if (!rec) {
            rec = await db.getFile(w.fileId).catch(() => null);
            if (rec) files.set(rec.id, rec);
        }
        if (gen !== rt.gen) return;
        if (!rec) {
            rt.body.innerHTML = '<div class="dd-msg">This browser did not keep the file. Drop it on this window again -- it keeps its place.</div>';
            rt.el.dataset.state = 'missing';
            return;
        }
        await VIEWERS[w.kind].open(w, rt, rec.blob, gen);
        if (gen !== rt.gen) return;
        rt.el.dataset.state = 'ready';
        paint(w);
        findDocsChanged();
    } catch (e) {
        if (gen !== rt.gen) return;
        if (e instanceof PasswordCancelled) {
            rt.body.innerHTML = '<div class="dd-msg">This PDF is password protected. <button type="button" class="dd-password">Enter the password</button></div>';
            rt.body.querySelector('.dd-password').addEventListener('click', () => openDocument(w));
            rt.el.dataset.state = 'locked';
            return;
        }
        rt.body.innerHTML = `<div class="dd-msg">This file can't be shown: ${esc(e.message || e)}</div>`;
        rt.el.dataset.state = 'error';
    }
}

// A canvas set to 0 x 0 gives its graphics memory back now, not when the garbage collector gets to it
const releaseCanvases = el => el.querySelectorAll('canvas').forEach(c => { c.width = 0; c.height = 0; });

// ---------------------------------------------------------------- PDF (pdf.js, pages drawn when near the view)

const pdfViewer = {
    async open(w, rt, blob, gen) {
        const {pdf, locked, encrypted} = await openPdf(pdfjsLib, {
            data: new Uint8Array(await blob.arrayBuffer()), isEvalSupported: false,
            cMapUrl: PDFJS + 'cmaps/', cMapPacked: true,
            standardFontDataUrl: PDFJS + 'standard_fonts/',
        }, {name: w.name, key: w.fileId});
        if (gen !== rt.gen) { pdf.destroy(); return; }
        rt.pdf = pdf;
        rt.locked = encrypted;                        // notes shown, never written (the app can't write into it)
        rt.pwLocked = locked;                         // a copy without the password can be made (SFM-322)
        const n = pdf.numPages;
        const size = async i => { const v = (await pdf.getPage(i)).getViewport({scale: 1}); return [v.width, v.height]; };
        const first = await size(1);
        rt.sizes = [null, first];
        const rest = n <= 500 ? await Promise.all(Array.from({length: n - 1}, (_, i) => size(i + 2)))
                              : Array.from({length: n - 1}, () => first);
        rt.sizes.push(...rest);
        if (gen !== rt.gen) return;
        if (!w.zoom) w.zoom = this.fit(w, rt);
        this.build(w, rt);
        loadNotes(w, rt, pdf);
    },
    ready: rt => !!rt.pages,
    fit(w, rt) {
        const widest = Math.max(...rt.sizes.slice(1).map(s => s[0]));
        return clampZoom((rt.body.clientWidth - 40) / (widest * PT));
    },
    build(w, rt) {
        this.stopAll(rt);
        rt.renderGen = (rt.renderGen || 0) + 1;
        const scale = w.zoom * PT;
        const box = document.createElement('div');
        box.className = 'dd-pages';
        rt.pages = [];
        for (let i = 1; i < rt.sizes.length; i++) {
            const div = document.createElement('div');
            div.className = 'dd-page';
            div.dataset.page = i;
            div.style.width = Math.floor(rt.sizes[i][0] * scale) + 'px';
            div.style.height = Math.floor(rt.sizes[i][1] * scale) + 'px';
            box.appendChild(div);
            rt.pages[i] = {div, shown: false, task: null};
        }
        rt.body.replaceChildren(box);
        rt.observer = new IntersectionObserver(entries => {
            for (const en of entries) {
                const n = +en.target.dataset.page;
                if (en.isIntersecting) this.render(w, rt, n); else this.unrender(rt, n);
            }
        }, {root: rt.body, rootMargin: '600px'});
        rt.pages.forEach(p => rt.observer.observe(p.div));
        const v = w.view;
        if (v && v.page) {
            const p = rt.pages[Math.min(v.page, rt.pages.length - 1)];
            rt.body.scrollTop = p.div.offsetTop + (v.frac || 0) * p.div.offsetHeight;
            rt.body.scrollLeft = (v.left || 0) * rt.body.scrollWidth;
        }
        this.track(w, rt, false);
    },
    rezoom(w, rt) { this.build(w, rt); },
    slowZoom: true,
    fitPage(w, rt) {
        const [pw, ph] = rt.sizes[(w.view && w.view.page) || 1];
        return clampZoom(Math.min((rt.body.clientWidth - 40) / (pw * PT), (rt.body.clientHeight - 24) / (ph * PT)));
    },
    pageAt(rt, y) {
        let lo = 1, hi = rt.pages.length - 1;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (rt.pages[mid].div.offsetTop <= y) lo = mid; else hi = mid - 1;
        }
        return lo;
    },
    track(w, rt, save = true) {
        const top = rt.body.scrollTop, n = this.pageAt(rt, top + 1), div = rt.pages[n].div;
        w.view = {page: n, frac: Math.max(0, (top - div.offsetTop) / div.offsetHeight),
                  left: rt.body.scrollWidth ? rt.body.scrollLeft / rt.body.scrollWidth : 0};
        showPageNo(rt, this.pageAt(rt, top + rt.body.clientHeight / 3), rt.pages.length - 1);
        if (save) saveSoon();
    },
    async render(w, rt, n) {
        const p = rt.pages[n];
        if (!p || p.shown) return;
        p.shown = true;
        const gen = rt.renderGen;
        try {
            const page = await rt.pdf.getPage(n);
            if (gen !== rt.renderGen || !p.shown) return;
            const viewport = page.getViewport({scale: w.zoom * PT});
            const dpr = Math.min(window.devicePixelRatio || 1,
                                 Math.sqrt(MAX_CANVAS_PIXELS / (viewport.width * viewport.height)));
            const canvas = document.createElement('canvas');
            canvas.width = Math.floor(viewport.width * dpr);
            canvas.height = Math.floor(viewport.height * dpr);
            canvas.style.width = Math.floor(viewport.width) + 'px';
            canvas.style.height = Math.floor(viewport.height) + 'px';
            const text = document.createElement('div');
            text.className = 'textLayer';
            const marks = document.createElement('div');   // the PDF's notes and highlights (SFM-271)
            marks.className = 'dd-marks';
            p.div.style.setProperty('--scale-factor', viewport.scale);
            p.div.replaceChildren(canvas, marks, text);
            p.viewport = viewport;
            p.marks = marks;
            drawMarks(rt, n);
            p.task = page.render({canvasContext: canvas.getContext('2d'), viewport,
                                  transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null,
                                  annotationMode: pdfjsLib.AnnotationMode.DISABLE});
            await p.task.promise;
            p.task = null;
            if (gen !== rt.renderGen || !p.shown) return;
            const layer = new pdfjsLib.TextLayer({textContentSource: page.streamTextContent(), container: text, viewport});
            await layer.render();
            if (gen !== rt.renderGen || !p.shown) return;
            p.layer = layer;
            const links = document.createElement('div');   // the PDF's own links (SFM-319)
            links.className = 'dd-links';
            p.div.appendChild(links);
            await drawLinks(page, viewport, links, rt.pdf, link => followPdfLink(w, rt, link));
            if (gen !== rt.renderGen || !p.shown) return;
            const docs = await refDocs();                  // references written as text (SFM-431)
            if (gen !== rt.renderGen || !p.shown) return;
            await drawTextRefs(p.div, text, links, {pdf: rt.pdf, docLink: ref => refDocLink(w, ref, docs),
                                                    go: ref => followTextRef(w, rt, ref)});
            if (gen !== rt.renderGen || !p.shown) return;
            p.div.dataset.drawn = '1';
            markPdfPage(w, rt, n);
            markAsk(rt, n);
        } catch (e) {
            if (!e || e.name !== 'RenderingCancelledException') console.warn('Document Desk: page', n, e);
        }
    },
    unrender(rt, n) {
        const p = rt.pages[n];
        if (!p || !p.shown) return;
        p.shown = false;
        p.layer = p.marks = null;
        if (p.task) { p.task.cancel(); p.task = null; }
        delete p.div.dataset.drawn;
        releaseCanvases(p.div);
        p.div.replaceChildren();
    },
    stopAll(rt) {
        if (rt.observer) rt.observer.disconnect();
        rt.observer = null;
        (rt.pages || []).forEach(p => { if (p && p.task) p.task.cancel(); if (p) releaseCanvases(p.div); });
    },
    close(rt) {
        this.stopAll(rt);
        if (rt.pdf) rt.pdf.destroy();
        rt.pdf = rt.pages = rt.sizes = rt.textCache = null;
        closeAsk(rt, true);
        rt.locked = rt.pwLocked = false;
    },
};

// ---------------------------------------------------------------- tool (SFM-272)
// A page of the workbench in a frame: Text from screenshot (the Mini Tools page showing only that tool) or the Manual
// FTA. The page sees it is in a frame (base.html: "embedded") and leaves its menu out. Zoom scales the frame.

const appViewer = {
    open(w, rt) {
        const app = APPS[w.app];
        if (!app || !APP_IDS.includes(w.app)) {
            rt.frame = null;
            rt.body.innerHTML = `<div class="dd-msg">${esc(app ? app.name : 'This tool')} is not available here`
                + ' (switched off in this project, or the Desk runs without the workbench). Drop a file on this window to use it again.</div>';
            return;
        }
        const frame = document.createElement('iframe');
        frame.className = 'dd-app';
        frame.title = app.name;
        frame.src = app.url;
        rt.frame = frame;
        rt.body.replaceChildren(frame);
        rt.info.textContent = '';
        this.rezoom(w, rt);
    },
    ready: rt => !!rt.frame,
    fit: () => 1,
    fitPage: () => 1,
    rezoom(w, rt) {
        const z = w.zoom || 1;
        Object.assign(rt.frame.style, {transform: z === 1 ? '' : `scale(${z})`, width: 100 / z + '%', height: 100 / z + '%'});
    },
    track() {},
    close(rt) {
        if (rt.frame) rt.frame.src = 'about:blank';
        rt.frame = null;
    },
};

function toolMenu(anchor, parent, pick) {
    closeMenus();
    const menu = document.createElement('div');
    menu.className = 'dd-menu';
    menu.innerHTML = APP_IDS.map(id => `<button type="button" data-app="${id}">${esc(APPS[id].name)}</button>`).join('');
    menu.addEventListener('click', e => {
        const b = e.target.closest('[data-app]');
        if (!b) return;
        closeMenus();
        pick(b.dataset.app);
    });
    menu.style.left = Math.max(0, anchor.offsetLeft - 20) + 'px';
    parent.appendChild(menu);
}

function appMenu(w) {
    const rt = live.get(w.id);
    if (rt.el.querySelector('.dd-menu:not(.dd-ctx)')) { closeMenus(); return; }
    toolMenu(rt.head.querySelector('[data-act="app"]'), rt.el, id => setApp(w, id));
}

// The window shows a tool instead of its document: place, size, lock and on-top stay
function setApp(w, id) {
    if (w.dirty && !confirm(`"${w.name}" has changes that are not saved into its file. Show ${APPS[id].name} instead anyway?`)) return;
    const rt = live.get(w.id);
    VIEWERS[w.kind].close(rt);
    const old = w.fileId;
    Object.assign(w, {kind: 'app', app: id, name: APPS[id].name, fileId: null, libId: null, srcId: null, view: null, dirty: false, zoom: 1,
                      notesOpen: false});
    Object.assign(rt, {notes: [], noteTool: null, activeNote: null});
    labelWindow(w);
    forgetFileIfUnused(old);
    openDocument(w);
    activate(w);
    markSideOpen();
    saveSoon();
    findDocsChanged();
}

function addApp(id) {
    const win = {id: desk.nextId++, fileId: null, app: id, name: APPS[id].name, kind: 'app', x: 0, y: 0, w: 0.5, h: 0.6,
                 zoom: 1, locked: false, onTop: false, z: desk.z++, view: null, max: null, dirty: false, libId: null};
    place([win]);
    desk.windows.push(win);
    mount(win);
    if (desk.arrange) arrange(desk.arrange, [win]);
    activate(win);
    refreshEmpty();
    saveSoon();
}

// A click into a tool's frame doesn't reach this page: when the page loses the focus to a frame, its window comes up
window.addEventListener('blur', () => setTimeout(() => {
    const el = document.activeElement && document.activeElement.tagName === 'IFRAME' && document.activeElement.closest('.dd-win');
    const w = el && desk.windows.find(o => o.id === +el.dataset.id);
    if (w && activeId !== w.id) activate(w);
}, 0));

// ---------------------------------------------------------------- image

const imageViewer = {
    async open(w, rt, blob) {
        rt.url = URL.createObjectURL(blob);
        const img = new Image();
        img.alt = '';
        img.src = rt.url;
        await img.decode();
        rt.img = img;
        rt.natural = [img.naturalWidth || 800, img.naturalHeight || 600];
        rt.info.textContent = `${rt.natural[0]} × ${rt.natural[1]}`;
        if (!w.zoom) w.zoom = Math.min(1, this.fit(w, rt));
        const box = document.createElement('div');
        box.className = 'dd-imgbox';
        box.appendChild(img);
        rt.body.replaceChildren(box);
        this.rezoom(w, rt);
    },
    ready: rt => !!rt.img,
    fit: (w, rt) => clampZoom((rt.body.clientWidth - 40) / rt.natural[0]),
    fitPage: (w, rt) => clampZoom(Math.min((rt.body.clientWidth - 40) / rt.natural[0], (rt.body.clientHeight - 24) / rt.natural[1])),
    rezoom(w, rt) {
        rt.img.style.width = rt.natural[0] * w.zoom + 'px';
        rt.img.style.height = rt.natural[1] * w.zoom + 'px';
        restoreScroll(w, rt);
    },
    track: (w, rt, save = true) => trackScroll(w, rt, {}, save),
    close(rt) {
        if (rt.url) URL.revokeObjectURL(rt.url);
        rt.url = rt.img = null;
    },
};

// Sheets and images remember the scroll position unzoomed, so it holds across zoom changes.
function trackScroll(w, rt, extra, save) {
    w.view = {...extra, top: rt.body.scrollTop / w.zoom, left: rt.body.scrollLeft / w.zoom};
    if (save) saveSoon();
}
function restoreScroll(w, rt) {
    if (!w.view) return;
    rt.body.scrollTop = (w.view.top || 0) * w.zoom;
    rt.body.scrollLeft = (w.view.left || 0) * w.zoom;
}

// ---------------------------------------------------------------- sheet (.xlsx / .csv)

const sheetViewer = {
    async open(w, rt, blob) {
        const buffer = await blob.arrayBuffer();
        rt.book = w.kind === 'csv' ? readCsv(buffer, w.name) : await readXlsx(buffer);
        if (!rt.book.sheets.length) throw new Error('the workbook has no visible sheet');
        if (!w.zoom) w.zoom = 1;
        rt.undo = [];
        rt.sel = rt.area = rt.areaEnd = null;
        rt.tabs.hidden = rt.book.sheets.length < 2;
        rt.tabs.innerHTML = rt.book.sheets.map((s, i) => `<button type="button" data-sheet="${i}">${esc(s.name)}</button>`).join('');
        rt.tabs.onclick = e => {
            const b = e.target.closest('[data-sheet]');
            if (!b) return;
            commitEdit(w, rt);
            w.view = {sheet: +b.dataset.sheet, top: 0, left: 0};
            rt.sel = rt.area = rt.areaEnd = null;
            this.show(w, rt);
            saveSoon();
        };
        rt.body.onpointerdown = e => {
            const td = e.target.closest('td[data-k]');
            if (!td || e.target.closest('.dd-edit')) return;
            commitEdit(w, rt);
            const k = +td.dataset.k;
            if (e.button === 2 && inArea(rt, k)) return;                 // right-click on the block: the menu is for it
            if (e.shiftKey && rt.sel) { setArea(w, rt, k); return; }      // SFM-509: a block from the selected cell
            selectCell(w, rt, k);
            rt.dragArea = e.button === 0;                                 // dragging over cells makes a block
        };
        rt.body.onpointerover = e => {
            if (!rt.dragArea) return;
            if (!(e.buttons & 1)) { rt.dragArea = false; return; }
            const td = e.target.closest('td[data-k]');
            if (td && rt.sel && (+td.dataset.k !== rt.sel.k || rt.area)) setArea(w, rt, +td.dataset.k);
        };
        rt.body.ondblclick = e => { if (e.target.closest('td[data-k]') && !rt.editor) startEdit(w, rt); };
        rt.body.onkeydown = e => sheetKey(w, rt, e);
        rt.onCopy = e => {
            e.clipboardData.setData('text/plain', copiedText(rt));
            e.preventDefault();
        };
        rt.onPaste = e => {           // a block copied from Excel: rows by line, cells by tab
            e.preventDefault();
            const text = e.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n').replace(/\n$/, '');
            const {r, c} = rt.sel;
            writeCells(w, rt, text.split('\n').flatMap((line, i) => line.split('\t').map((v, j) => [r + i, c + j, v])));
        };
        this.show(w, rt);
    },
    ready: rt => !!rt.book,
    show(w, rt) {
        const index = Math.min((w.view && w.view.sheet) || 0, rt.book.sheets.length - 1);
        rt.sheet = index;
        rt.tabs.querySelectorAll('button').forEach((b, i) => b.classList.toggle('on', i === index));
        drawSheet(w, rt, (w.view && w.view.top) || 0);
        showCellInfo(rt);
        restoreScroll(w, rt);
    },
    fit(w, rt) { return clampZoom((rt.body.clientWidth - 24) / rt.book.sheets[rt.sheet].width); },
    rezoom(w, rt) {
        rt.body.firstElementChild.style.zoom = w.zoom;
        restoreScroll(w, rt);
    },
    track(w, rt, save = true) {
        trackScroll(w, rt, {sheet: rt.sheet}, save);
        if (rt.editor || !rt.range) return;
        const sh = sheetOf(rt), L = sh.layout, top = rt.body.scrollTop / w.zoom, viewH = rt.body.clientHeight / w.zoom;
        if ((rt.range.a > sh.freezeR + 1 && top - ROW_MARGIN / 4 < L.yOf[rt.range.a])
            || (rt.range.b < L.lastR && top + viewH + ROW_MARGIN / 4 > L.yOf[rt.range.b + 1])) {
            const st = rt.body.scrollTop, sl = rt.body.scrollLeft;
            drawSheet(w, rt, top);
            rt.body.scrollTop = st;
            rt.body.scrollLeft = sl;
        }
    },
    close(rt) {
        clearTimeout(rt.storeTimer);
        rt.book = rt.editor = rt.sel = rt.area = rt.areaEnd = rt.onCopy = rt.onPaste = null;
        rt.tabs.onclick = rt.body.onpointerdown = rt.body.onpointerover = rt.body.ondblclick = rt.body.onkeydown = null;
    },
};

// ---- editing a sheet: Excel's keys; every change goes into the sheet's XML (or the CSV cells) at once and into the
// browser's storage shortly after; Save (💾 / Ctrl+S) writes the file.

const cellTd = (rt, k) => rt.body.querySelector(`td[data-k="${k}"]`);
const sheetOf = rt => rt.book.sheets[rt.sheet];

// focus false: the search box keeps the keyboard (Enter = next match)
function selectCell(w, rt, k, scroll = false, focus = true) {
    rt.body.querySelectorAll('td.sel').forEach(td => td.classList.remove('sel'));
    rt.area = rt.areaEnd = null;
    markArea(rt);
    showRow(w, rt, Math.floor(k / KEY));
    const td = cellTd(rt, k);
    if (!td) return;
    td.classList.add('sel');
    rt.sel = {k, r: Math.floor(k / KEY), c: k % KEY};
    if (scroll === 'center') bringIntoView(rt, td);
    else if (scroll) td.scrollIntoView({block: 'nearest', inline: 'nearest'});
    showCellInfo(rt);
    if (focus) rt.body.focus({preventScroll: true});
}

function showCellInfo(rt) {
    const sh = sheetOf(rt);
    if (!rt.sel) { rt.info.textContent = sh.note; return; }
    if (rt.area) { const A = rt.area; rt.info.textContent = `${areaRef(A)} (${A.r2 - A.r1 + 1} × ${A.c2 - A.c1 + 1})`; return; }
    const cell = sh.cells.get(rt.sel.k), text = editText(cell, cell && cellStyle(rt.book, cell.s));
    rt.info.textContent = `${colName(rt.sel.c)}${rt.sel.r}${text ? ': ' + (text.length > 40 ? text.slice(0, 40) + '…' : text) : ''}`;
}

function moveSel(w, rt, dr, dc) {
    if (!rt.sel) return;
    const L = sheetOf(rt).layout;
    let {r, c} = rt.sel;
    for (let i = 0; i < 500; i++) {           // over hidden rows / columns and merged cells
        r += dr; c += dc;
        if (r < 1 || c < 1 || r > L.lastR || c > L.lastC) return;
        if (!L.rowH(r) || !L.colW(c) || L.covered.has(r * KEY + c)) continue;
        selectCell(w, rt, r * KEY + c, true);
        return;
    }
}

// Rows around row r drawn (and scrolled to) when it is not among the drawn ones
function showRow(w, rt, r) {
    const sh = sheetOf(rt);
    if (r <= sh.freezeR || (rt.range && r >= rt.range.a && r <= rt.range.b)) return;
    const top = Math.max(0, sh.layout.yOf[r] - rt.body.clientHeight / w.zoom / 2);
    drawSheet(w, rt, top);
    rt.body.scrollTop = top * w.zoom;
}

function sheetKey(w, rt, e) {
    if (rt.editor || !rt.sel) return;
    const ctrl = e.ctrlKey || e.metaKey;
    if (ctrl && !e.altKey && e.key.toLowerCase() === 'z') { e.preventDefault(); undoEdit(w, rt); return; }
    const fmtKey = {b: 'b', i: 'i', u: 'u', 5: 'strike'}[e.key.toLowerCase()];                 // Excel's keys (SFM-511)
    if (ctrl && !e.altKey && !e.shiftKey && fmtKey) { e.preventDefault(); toggleFont(w, rt, fmtKey); return; }
    if (ctrl || e.altKey) return;             // copy / paste / save / zoom: the document's handlers
    const moves = {ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1]};
    if (moves[e.key] && e.shiftKey) { e.preventDefault(); growArea(w, rt, ...moves[e.key]); }      // SFM-509
    else if (moves[e.key]) { e.preventDefault(); moveSel(w, rt, ...moves[e.key]); }
    else if ((e.key === 'Delete' || e.key === 'Backspace') && rt.area) { e.preventDefault(); clearArea(w, rt); }
    else if (e.key === 'Enter') { e.preventDefault(); moveSel(w, rt, e.shiftKey ? -1 : 1, 0); }
    else if (e.key === 'Tab') { e.preventDefault(); moveSel(w, rt, 0, e.shiftKey ? -1 : 1); }
    else if (e.key === 'F2') { e.preventDefault(); startEdit(w, rt); }
    else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); writeCells(w, rt, [[rt.sel.r, rt.sel.c, '']]); }
    else if (e.key.length === 1) { e.preventDefault(); startEdit(w, rt, e.key); }
}

function startEdit(w, rt, typed = null) {
    if (!rt.sel) return;
    const sh = sheetOf(rt), {k} = rt.sel, td = cellTd(rt, k);
    const why = td && lockedReason(sh, k);
    if (!td || why) { if (why) status(why, true); return; }
    const cell = sh.cells.get(k);
    const input = document.createElement('input');
    input.className = 'dd-edit';
    input.value = typed ?? editText(cell, cell && cellStyle(rt.book, cell.s));
    rt.editor = input;
    rt.editK = k;
    rt.editBefore = td.innerHTML;
    td.classList.add('editing');
    td.replaceChildren(input);
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    input.onkeydown = e => {
        e.stopPropagation();
        const ctrl = e.ctrlKey || e.metaKey;
        if (e.key === 'Enter') { e.preventDefault(); commitEdit(w, rt); moveSel(w, rt, e.shiftKey ? -1 : 1, 0); }
        else if (e.key === 'Tab') { e.preventDefault(); commitEdit(w, rt); moveSel(w, rt, 0, e.shiftKey ? -1 : 1); }
        else if (e.key === 'Escape') { e.preventDefault(); cancelEdit(rt); }
        else if (ctrl && e.key.toLowerCase() === 's') { e.preventDefault(); commitEdit(w, rt); saveFile(w); }
    };
    input.onblur = () => { if (rt.editor === input) commitEdit(w, rt); };
}

function cancelEdit(rt) {
    const input = rt.editor;
    if (!input) return null;
    rt.editor = null;
    const td = cellTd(rt, rt.editK);
    if (td) { td.classList.remove('editing'); td.innerHTML = rt.editBefore; }
    rt.body.focus({preventScroll: true});
    return input.value;
}

function commitEdit(w, rt) {
    const k = rt.editK, value = cancelEdit(rt);
    if (value === null) return;
    const cell = sheetOf(rt).cells.get(k);
    if (value !== editText(cell, cell && cellStyle(rt.book, cell.s))) writeCells(w, rt, [[Math.floor(k / KEY), k % KEY, value]]);
}

function lockedReason(sh, k, text = null) {
    const f = sh.cellEls && kid(sh.cellEls.get(k), 'f');
    if (f && (f.getAttribute('t') === 'array' || (f.getAttribute('t') === 'shared' && f.hasAttribute('ref'))))
        return 'This cell holds an array formula or the source of a shared (filled-down) formula -- change it in Excel.';
    if (text !== null && !text.trim() && tableHeader(sh, Math.floor(k / KEY), k % KEY)) return 'A table heading can\'t be empty.';
    return '';
}

const tableHeader = (sh, r, c) => (sh.tables || []).find(t => t.header && r === t.r1 && c >= t.c1 && c <= t.c2);

// ---- a block of cells and merged cells (SFM-509, user 2026-12-22: "also there should be a merge cells
// functionality"): drag over cells, Shift + click or Shift + arrow from the selected cell (rt.sel stays the corner it
// started at) -> rt.area {r1, c1, r2, c2}; a merged cell it touches is taken in whole, as in Excel. Merging writes
// <mergeCells> into the sheet's XML (nothing else of the file changes) and keeps only the upper-left value, after asking
// when others would go; both merge and unmerge are one step to undo. Not in a CSV (no such thing) and not in an
// Excel table (Excel refuses that too).
const overlaps = (m, A) => m.r1 <= A.r2 && m.r2 >= A.r1 && m.c1 <= A.c2 && m.c2 >= A.c1;
const within = (m, A) => m.r1 >= A.r1 && m.r2 <= A.r2 && m.c1 >= A.c1 && m.c2 <= A.c2;
const areaRef = A => A.r1 === A.r2 && A.c1 === A.c2 ? colName(A.c1) + A.r1 : `${colName(A.c1)}${A.r1}:${colName(A.c2)}${A.r2}`;
const keyRef = k => colName(k % KEY) + Math.floor(k / KEY);

function areaOf(sh, a, b) {
    const A = {r1: Math.min(a.r, b.r), c1: Math.min(a.c, b.c), r2: Math.max(a.r, b.r), c2: Math.max(a.c, b.c)};
    for (let grow = true; grow;) {
        grow = false;
        for (const m of sh.merges) if (overlaps(m, A) && !within(m, A)) {
            A.r1 = Math.min(A.r1, m.r1); A.c1 = Math.min(A.c1, m.c1); A.r2 = Math.max(A.r2, m.r2); A.c2 = Math.max(A.c2, m.c2);
            grow = true;
        }
    }
    return A;
}

// the block from the selected cell to (r, c); one cell (or exactly one merged cell) is no block
function setArea(w, rt, k) {
    if (!rt.sel) { selectCell(w, rt, k); return; }
    const sh = sheetOf(rt), end = {r: Math.floor(k / KEY), c: k % KEY}, A = areaOf(sh, rt.sel, end);
    const one = (A.r1 === A.r2 && A.c1 === A.c2) || sh.merges.some(m => m.r1 === A.r1 && m.c1 === A.c1 && m.r2 === A.r2 && m.c2 === A.c2);
    rt.area = one ? null : A;
    rt.areaEnd = end;
    markArea(rt);
    showCellInfo(rt);
}

function growArea(w, rt, dr, dc) {
    if (!rt.sel) return;
    const L = sheetOf(rt).layout;
    let {r, c} = rt.areaEnd || rt.sel;
    for (let i = 0; i < 500; i++) {           // over hidden rows / columns
        r += dr; c += dc;
        if (r < 1 || c < 1 || r > L.lastR || c > L.lastC) return;
        if (L.rowH(r) && L.colW(c)) break;
    }
    setArea(w, rt, r * KEY + c);
    cellTd(rt, r * KEY + c)?.scrollIntoView({block: 'nearest', inline: 'nearest'});
}

const inArea = (rt, k) => !!rt.area && overlaps({r1: Math.floor(k / KEY), c1: k % KEY, r2: Math.floor(k / KEY), c2: k % KEY}, rt.area);

function markArea(rt) {
    rt.body.querySelectorAll('td.inarea').forEach(td => td.classList.remove('inarea'));
    if (!rt.area) return;
    rt.body.querySelectorAll('td[data-k]').forEach(td => { if (inArea(rt, +td.dataset.k)) td.classList.add('inarea'); });
}

// the cells of a block as Excel copies them: rows by line, cells by tab, as shown
function copiedText(rt) {
    if (!rt.sel) return '';
    if (!rt.area) { const td = cellTd(rt, rt.sel.k); return td ? td.innerText : ''; }
    const sh = sheetOf(rt), L = sh.layout, A = rt.area, lines = [];
    for (let r = A.r1; r <= A.r2; r++) {
        if (!L.rowH(r)) continue;
        const row = [];
        for (let c = A.c1; c <= A.c2; c++) {
            if (!L.colW(c)) continue;
            const cell = sh.cells.get(r * KEY + c);
            row.push(cell ? cellText(cell, cellStyle(rt.book, cell.s), rt.book)[0] : '');
        }
        lines.push(row.join('\t'));
    }
    return lines.join('\r\n');
}

const filled = cell => !!cell && ((cell.v !== null && cell.v !== '') || !!cell.f);
const areaCells = (sh, A) => [...sh.cells.keys()].filter(k => inArea({area: A}, k)).sort((a, b) => a - b);

function clearArea(w, rt) {
    const sh = sheetOf(rt), list = areaCells(sh, rt.area).filter(k => filled(sh.cells.get(k)));
    const area = rt.area, end = rt.areaEnd;
    if (list.length) writeCells(w, rt, list.map(k => [Math.floor(k / KEY), k % KEY, '']));
    rt.area = area; rt.areaEnd = end;
    markArea(rt);
}

function mergeProblem(rt) {
    if (rt.book.csv) return 'A CSV file has no merged cells -- save it as .xlsx in Excel to merge cells.';
    if (!rt.area) return 'Select the cells to merge first: drag over them, or Shift + click.';
    const sh = sheetOf(rt), A = rt.area;
    if ((sh.tables || []).some(t => overlaps(t, A))) return 'Cells of an Excel table can\'t be merged -- Excel refuses that too.';
    for (const k of areaCells(sh, A)) { const why = lockedReason(sh, k); if (why) return `${keyRef(k)}: ${why}`; }
    return '';
}

// the merged cells in the block (or at the selected cell)
function mergedHere(rt) {
    if (!rt.sel || rt.book.csv) return [];
    const A = rt.area || {r1: rt.sel.r, c1: rt.sel.c, r2: rt.sel.r, c2: rt.sel.c};
    return sheetOf(rt).merges.filter(m => overlaps(m, A));
}

function mergeArea(w, rt) {
    const why = mergeProblem(rt);
    if (why) { status(why, true); return; }
    const sh = sheetOf(rt), A = {...rt.area}, top = A.r1 * KEY + A.c1;
    const lost = areaCells(sh, A).filter(k => k !== top && filled(sh.cells.get(k)));
    if (lost.length && !confirm(`Merging keeps only the value of the upper-left cell ${keyRef(top)}. `
        + `${lost.length === 1 ? 'The value of 1 other cell is' : `The values of ${lost.length} other cells are`} deleted: `
        + lost.slice(0, 6).map(keyRef).join(', ') + (lost.length > 6 ? ', …' : '') + '.\n\nMerge the cells?')) return;
    const group = lost.map(k => ({sheet: rt.sheet, r: Math.floor(k / KEY), c: k % KEY, cell: {...sh.cells.get(k)}}));
    Object.assign(group, {sheet: rt.sheet, merges: sh.merges.map(m => ({...m})), home: top});
    for (const u of group) setCell(rt.book, sh, u.r, u.c, null);
    sh.merges = sh.merges.filter(m => !within(m, A)).concat([A]);
    writeMerges(sh);
    rt.undo.push(group);
    afterEdit(w, rt, [], true);
    selectCell(w, rt, top, true);
    status(`${areaRef(A)} merged -- 💾 saves it into the file, Ctrl+Z takes it back.`);
}

function unmergeArea(w, rt) {
    const sh = sheetOf(rt), hit = mergedHere(rt);
    if (!hit.length) { status('There is no merged cell here.', true); return; }
    const group = [];
    Object.assign(group, {sheet: rt.sheet, merges: sh.merges.map(m => ({...m})), home: hit[0].r1 * KEY + hit[0].c1});
    sh.merges = sh.merges.filter(m => !hit.includes(m));
    writeMerges(sh);
    rt.undo.push(group);
    afterEdit(w, rt, [], true);
    selectCell(w, rt, group.home, true);
    status(`${hit.map(areaRef).join(', ')} no longer merged -- 💾 saves it into the file, Ctrl+Z takes it back.`);
}

// <mergeCells> in its place of the worksheet's elements (ECMA-376 order: after sheetData ... customSheetViews)
const AFTER_MERGES = ['phoneticPr', 'conditionalFormatting', 'dataValidations', 'hyperlinks', 'printOptions', 'pageMargins',
    'pageSetup', 'headerFooter', 'rowBreaks', 'colBreaks', 'customProperties', 'cellWatches', 'ignoredErrors', 'smartTags',
    'drawing', 'legacyDrawing', 'legacyDrawingHF', 'drawingHF', 'picture', 'oleObjects', 'controls', 'webPublishItems',
    'tableParts', 'extLst'];
function writeMerges(sh) {
    sh.edited = true;
    sh.stale = true;
    if (!sh.doc) return;
    const doc = sh.doc, root = doc.documentElement;
    kids(root, 'mergeCells').forEach(x => x.remove());
    if (!sh.merges.length) return;
    const box = newEl(doc, 'mergeCells');
    box.setAttribute('count', String(sh.merges.length));
    for (const m of sh.merges) {
        const x = newEl(doc, 'mergeCell');
        x.setAttribute('ref', `${colName(m.c1)}${m.r1}:${colName(m.c2)}${m.r2}`);
        box.appendChild(x);
    }
    root.insertBefore(box, Array.from(root.children).find(c => AFTER_MERGES.includes(c.localName)) || null);
}

// ---- formatting cells (SFM-511, user 2026-12-22: "add basic formatting of table text left right center and bold
// underline italic and strikethrough .. and allow add borders to excel"): bold / italic / underline / strike-through,
// left / centre / right and borders on the selected cell or block, from the right-click menu or Excel's keys (Ctrl+B /
// I / U / 5). A cell's format is never changed in place -- it may be shared by many cells: the cell gets the index of a
// copy of its format with the one change (fonts / borders / cell formats only APPENDED to styles.xml, an identical one
// reused), so no other cell changes. One step to undo (the old index); not in a CSV.
const FORMAT_MAX = 20000;
const BORDER_ORDER = ['start', 'end', 'left', 'right', 'top', 'bottom', 'diagonal', 'vertical', 'horizontal'];

function formatProblem(rt) {
    const book = rt.book;
    if (book.csv) return 'A CSV file holds no formatting -- save it as .xlsx in Excel to format cells.';
    const d = book.stylesDoc;
    if (!d || !all(d, 'cellXfs')[0] || !all(d, 'fonts')[0] || !all(d, 'borders')[0])
        return 'This workbook has no cell formats the desk can add to -- format it in Excel.';
    if (!rt.sel) return 'Select the cells first.';
    const A = formatArea(rt);
    if ((A.r2 - A.r1 + 1) * (A.c2 - A.c1 + 1) > FORMAT_MAX) return `Select at most ${FORMAT_MAX} cells to format at once.`;
    return '';
}

// the block, or the selected cell (a merged cell whole)
function formatArea(rt) {
    if (rt.area) return rt.area;
    const {r, c} = rt.sel, m = sheetOf(rt).merges.find(x => x.r1 === r && x.c1 === c);
    return m ? {...m} : {r1: r, c1: c, r2: r, c2: c};
}

const styleIndexAt = (sh, r, c) => { const cell = sh.cells.get(r * KEY + c); return cell ? cell.s : (sh.rowStyle[r] ?? sh.colStyle[c] ?? 0); };
const plainXml = el => new XMLSerializer().serializeToString(el).replace(/\sxmlns(:\w+)?="[^"]*"/g, '');

// el appended to parent's <tag> list unless an identical one is there; its index
function reuseOrAdd(book, parent, tag, el) {
    const cache = book.fmtCache || (book.fmtCache = {});
    const list = cache[tag] || (cache[tag] = kids(parent, tag).map(plainXml));
    const text = plainXml(el), i = list.indexOf(text);
    if (i >= 0) return i;
    parent.appendChild(el);
    list.push(text);
    parent.setAttribute('count', String(list.length));
    book.stylesEdited = true;
    return list.length - 1;
}

// change: {font: {b|i|u|strike: true / false}, h: 'left' | 'center' | 'right', border: {left|right|top|bottom: style | ''}}
function formatWith(book, s, change) {
    const doc = book.stylesDoc, xfsEl = all(doc, 'cellXfs')[0], list = kids(xfsEl, 'xf');
    const xf = (list[s] || list[0]).cloneNode(true);
    if (change.font) {
        const fontsEl = all(doc, 'fonts')[0], fonts = kids(fontsEl, 'font');
        const f = (fonts[+(xf.getAttribute('fontId') || 0)] || fonts[0]).cloneNode(true);
        for (const [name, on] of Object.entries(change.font)) {
            kids(f, name).forEach(x => x.remove());
            if (on) f.insertBefore(newEl(doc, name), f.firstChild);       // CT_Font is a choice: any order
        }
        xf.setAttribute('fontId', String(reuseOrAdd(book, fontsEl, 'font', f)));
        xf.setAttribute('applyFont', '1');
    }
    if (change.h !== undefined) {
        let a = kid(xf, 'alignment');
        if (!a) { a = newEl(doc, 'alignment'); xf.insertBefore(a, xf.firstChild); }    // alignment comes first in an xf
        if (change.h) a.setAttribute('horizontal', change.h); else a.removeAttribute('horizontal');
        if (!a.attributes.length) a.remove();
        xf.setAttribute('applyAlignment', '1');
    }
    if (change.border) {
        const bordersEl = all(doc, 'borders')[0], borders = kids(bordersEl, 'border');
        const b = (borders[+(xf.getAttribute('borderId') || 0)] || borders[0]).cloneNode(true);
        for (const [name, style] of Object.entries(change.border)) {
            const alias = {left: 'start', right: 'end'}[name];
            let e = kid(b, name) || (alias && kid(b, alias));
            if (!e) {
                e = newEl(doc, name);
                const at = BORDER_ORDER.indexOf(name);
                b.insertBefore(e, Array.from(b.children).find(x => BORDER_ORDER.indexOf(x.localName) > at) || null);
            }
            while (e.firstChild) e.firstChild.remove();
            if (style) {
                e.setAttribute('style', style);
                const col = newEl(doc, 'color');
                col.setAttribute('auto', '1');
                e.appendChild(col);
            } else e.removeAttribute('style');
        }
        xf.setAttribute('borderId', String(reuseOrAdd(book, bordersEl, 'border', b)));
        xf.setAttribute('applyBorder', '1');
    }
    return reuseOrAdd(book, xfsEl, 'xf', xf);
}

// the cell's format index in the sheet's XML and on the desk; u: the undo entry (whether the cell / element existed)
function setCellStyle(sh, r, c, s, u = null) {
    const k = r * KEY + c, cell = sh.cells.get(k);
    if (sh.doc) {
        const el = cellEl(sh, r, c);
        if (s) el.setAttribute('s', String(s)); else el.removeAttribute('s');
        if (u && !u.hadEl && !el.firstChild && !el.hasAttribute('s') && !el.hasAttribute('t')) { el.remove(); sh.cellEls.delete(k); }
    }
    if (cell) {
        cell.s = s;
        if (u && !u.hadCell && cell.v === null && !cell.f) sh.cells.delete(k);
    } else if (!u || u.hadCell || s) {
        sh.cells.set(k, {v: null, t: 'n', s, f: null});
        sh.maxR = Math.max(sh.maxR, r);
        sh.maxC = Math.max(sh.maxC, c);
    }
    sh.edited = true;
    sh.stale = true;
}

// changeAt(r, c) -> the change for that cell, or null
function formatCells(w, rt, changeAt, what) {
    const why = formatProblem(rt);
    if (why) { status(why, true); return; }
    commitEdit(w, rt);
    const book = rt.book, sh = sheetOf(rt), A = formatArea(rt), area = rt.area, end = rt.areaEnd, sel = rt.sel;
    const group = [], memo = new Map();
    let rich = false;
    for (let r = A.r1; r <= A.r2; r++) for (let c = A.c1; c <= A.c2; c++) {
        const change = changeAt(r, c, A);
        if (!change) continue;
        const k = r * KEY + c, s = styleIndexAt(sh, r, c), key = s + JSON.stringify(change);
        if (!memo.has(key)) memo.set(key, formatWith(book, s, change));
        const ns = memo.get(key);
        if (ns === s) continue;
        const cell = sh.cells.get(k);
        if (cell && cell.rich && change.font) rich = true;
        group.push({sheet: rt.sheet, r, c, style: s, hadCell: !!cell, hadEl: !!sh.cellEls.get(k)});
        setCellStyle(sh, r, c, ns);
    }
    if (!group.length) { status(`${areaRef(A)}: already so.`); return; }
    Object.assign(book, (({fonts, fills, borders, xfs}) => ({fonts, fills, borders, xfs}))(readStyles(book.stylesDoc, book.theme)));
    Object.assign(group, {sheet: rt.sheet, home: sel.k, styled: true});
    rt.undo.push(group);
    afterEdit(w, rt, [], true);
    rt.area = area; rt.areaEnd = end;
    markArea(rt);
    showCellInfo(rt);
    status(`${areaRef(A)}: ${what}${rich ? ' -- parts of a text with their own font keep it (change those in Excel)' : ''} `
        + '-- 💾 saves it into the file, Ctrl+Z takes it back.');
}

const FONT_NAMES = {b: 'bold', i: 'italic', u: 'underlined', strike: 'struck through'};
const fontAt = (rt, r, c) => { const xf = rt.book.xfs[styleIndexAt(sheetOf(rt), r, c)] || {}; return rt.book.fonts[xf.font] || rt.book.fonts[0] || {}; };

// on / off for the whole block, decided by the selected cell (as Excel)
function toggleFont(w, rt, name) {
    if (!rt.sel) return;
    const on = !fontAt(rt, rt.sel.r, rt.sel.c)[name];
    formatCells(w, rt, () => ({font: {[name]: on}}), `${on ? '' : 'not '}${FONT_NAMES[name]}`);
}

function alignCells(w, rt, h) {
    formatCells(w, rt, () => ({h}), {left: 'left-aligned', center: 'centred', right: 'right-aligned'}[h]);
}

const BORDERS = {
    all: ['All borders', () => ({left: 'thin', right: 'thin', top: 'thin', bottom: 'thin'})],
    outside: ['Outside borders', (r, c, A) => edgesOf(r, c, A, 'thin')],
    thick: ['Thick outside border', (r, c, A) => edgesOf(r, c, A, 'medium')],
    none: ['No borders', () => ({left: '', right: '', top: '', bottom: ''})],
    top: ['Top border', (r, c, A) => r === A.r1 ? {top: 'thin'} : null],
    bottom: ['Bottom border', (r, c, A) => r === A.r2 ? {bottom: 'thin'} : null],
    left: ['Left border', (r, c, A) => c === A.c1 ? {left: 'thin'} : null],
    right: ['Right border', (r, c, A) => c === A.c2 ? {right: 'thin'} : null],
};
function edgesOf(r, c, A, style) {
    const b = {};
    if (r === A.r1) b.top = style;
    if (r === A.r2) b.bottom = style;
    if (c === A.c1) b.left = style;
    if (c === A.c2) b.right = style;
    return Object.keys(b).length ? b : null;
}
function borderCells(w, rt, kind) {
    const [label, at] = BORDERS[kind];
    formatCells(w, rt, (r, c, A) => { const b = at(r, c, A); return b ? {border: b} : null; }, label.toLowerCase());
}

// The two rows of the sheet menu's format buttons (icons: 14 x 12 SVG lines)
const svgIcon = d => `<svg viewBox="0 0 14 12" width="14" height="12" aria-hidden="true"><path d="${d}" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>`;
const FORMAT_ICONS = {
    left: svgIcon('M1 2h12M1 6h7M1 10h10'), center: svgIcon('M1 2h12M3.5 6h7M2 10h10'), right: svgIcon('M1 2h12M6 6h7M3 10h10'),
    all: svgIcon('M1 1h12v10H1zM7 1v10M1 6h12'), outside: svgIcon('M1 1h12v10H1z'),
    thick: '<svg viewBox="0 0 14 12" width="14" height="12" aria-hidden="true"><path d="M1.5 1.5h11v9h-11z" fill="none" stroke="currentColor" stroke-width="2.6"/></svg>',
    none: '<svg viewBox="0 0 14 12" width="14" height="12" aria-hidden="true"><path d="M1 1h12v10H1zM7 1v10M1 6h12" fill="none" stroke="currentColor" stroke-width="1" stroke-dasharray="1.5 1.5"/></svg>',
    top: svgIcon('M1 1h12') + '', bottom: svgIcon('M1 11h12'), left: svgIcon('M1 1v10'), right: svgIcon('M13 1v10'),
};
for (const k of ['top', 'bottom', 'left', 'right'])
    FORMAT_ICONS[k] = FORMAT_ICONS[k].replace('</svg>', '<path d="M1 1h12v10H1z" fill="none" stroke="currentColor" stroke-width=".6" stroke-dasharray="1 1.5"/></svg>');

function formatRows(w, rt) {
    const why = formatProblem(rt), f = rt.sel ? fontAt(rt, rt.sel.r, rt.sel.c) : {};
    const xf = rt.sel ? rt.book.xfs[styleIndexAt(sheetOf(rt), rt.sel.r, rt.sel.c)] || {} : {};
    const btn = (key, html, run, tip, on = false) => ({key, html, run, why, tip, on});
    return [
        {row: [btn('bold', '<b>B</b>', () => toggleFont(w, rt, 'b'), 'Bold (Ctrl+B)', f.b),
               btn('italic', '<i>I</i>', () => toggleFont(w, rt, 'i'), 'Italic (Ctrl+I)', f.i),
               btn('underline', '<u>U</u>', () => toggleFont(w, rt, 'u'), 'Underline (Ctrl+U)', f.u),
               btn('strike', '<s>S</s>', () => toggleFont(w, rt, 'strike'), 'Strike-through (Ctrl+5)', f.strike),
               btn('left', FORMAT_ICONS.left, () => alignCells(w, rt, 'left'), 'Align left', xf.h === 'left'),
               btn('center', FORMAT_ICONS.center, () => alignCells(w, rt, 'center'), 'Centre', xf.h === 'center'),
               btn('right', FORMAT_ICONS.right, () => alignCells(w, rt, 'right'), 'Align right', xf.h === 'right')]},
        {row: Object.entries(BORDERS).map(([k, [label]]) => btn('b-' + k, FORMAT_ICONS[k], () => borderCells(w, rt, k), label))},
    ];
}

// Text typed into a cell -> {v, t, f}: a formula (=…), TRUE / FALSE, a number (the browser's separators, %), a date
// in a date-formatted cell, else text. null = empty.
function parseInput(text, st) {
    if (text.trim() === '') return null;
    if (text[0] === '=' && text.length > 1) return {v: null, t: 'n', f: text.slice(1)};
    if (/^(true|false|wahr|falsch)$/i.test(text.trim())) return {v: /^(true|wahr)$/i.test(text.trim()), t: 'b'};
    const n = parseNumber(text);
    if (n !== null) return {v: n, t: 'n'};
    if (st && isDateCode(st.fmt)) { const d = parseDate(text); if (d !== null) return {v: d, t: 'n'}; }
    return {v: text, t: 'inlineStr'};
}

function parseNumber(text) {
    let s = text.trim().replace(/\s/g, ''), scale = 1;
    if (s.endsWith('%')) { scale = 0.01; s = s.slice(0, -1); }
    const group = DECIMAL === ',' ? '.' : ',', g = `\\${group}`, d = `\\${DECIMAL}`;
    if (new RegExp(`^[-+]?(\\d{1,3}(${g}\\d{3})+|\\d+)(${d}\\d*)?([eE][-+]?\\d+)?$`).test(s)) s = s.split(group).join('').replace(DECIMAL, '.');
    else if (!/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(s)) return null;
    const n = Number(s);
    return Number.isFinite(n) ? n * scale : null;
}

function parseDate(text) {
    let m = /^(\d{1,2})\.(\d{1,2})\.(\d{2}|\d{4})$/.exec(text.trim()), y, mo, d;
    if (m) [d, mo, y] = [+m[1], +m[2], +m[3]];
    else if ((m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text.trim()))) [y, mo, d] = [+m[1], +m[2], +m[3]];
    else if ((m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text.trim()))) [mo, d, y] = [+m[1], +m[2], +m[3]];
    else return null;
    if (y < 100) y += 2000;
    const ms = Date.UTC(y, mo - 1, d);
    return mo >= 1 && mo <= 12 && d >= 1 && d <= 31 ? ms / 86400000 + 25569 : null;
}

// What the cell editor shows: the formula, else the value as it would be typed
function editText(cell, st) {
    if (!cell) return '';
    if (cell.f) return '=' + cell.f;
    if (cell.v === null || cell.v === undefined) return '';
    if (cell.t === 'b') return cell.v ? 'TRUE' : 'FALSE';
    if (typeof cell.v === 'number' && st) {
        if (isDateCode(st.fmt) && cell.v >= 1) return formatDate(Math.floor(cell.v), DECIMAL === ',' ? 'dd.mm.yyyy' : 'yyyy-mm-dd');
        if (/%/.test(st.fmt.replace(/"[^"]*"/g, ''))) return general(cell.v * 100) + '%';
        return general(cell.v);
    }
    return String(cell.v);
}

// [[row, column, typed text], ...] into the open sheet, as one step to undo; asText: never a formula / number / date
// (an accepted AI proposal, SFM-489)
function writeCells(w, rt, list, asText = false) {
    const book = rt.book, sh = sheetOf(rt), undo = [];
    for (const [r, c, text] of list) {
        const k = r * KEY + c, why = lockedReason(sh, k, text);
        if (why) { status(why, true); continue; }
        const old = sh.cells.get(k);
        undo.push({sheet: rt.sheet, r, c, cell: old ? {...old} : null});
        const val = text === '' && (asText || book.csv) ? null : asText ? {v: text, t: book.csv ? 'str' : 'inlineStr'}
            : book.csv ? {v: text, t: 'str'} : parseInput(text, old && cellStyle(book, old.s));
        setCell(book, sh, r, c, val);
    }
    if (!undo.length) return;
    rt.undo.push(undo);
    afterEdit(w, rt, undo.map(u => u.r));
}

// A step to undo = the cells as they were; a merge / unmerge (SFM-509) also carries the sheet's merged cells as they
// were (group.merges) and the cell to select again (group.home -- not "at": every array has at())
function undoEdit(w, rt) {
    const group = rt.undo.pop();
    if (!group) return;
    const sheet = group.sheet ?? group[0].sheet;
    if (sheet !== rt.sheet) { w.view = {sheet, top: 0, left: 0}; rt.sel = rt.area = null; sheetViewer.show(w, rt); }
    const sh = sheetOf(rt);
    for (const u of [...group].reverse()) {
        if ('style' in u) { setCellStyle(sh, u.r, u.c, u.style, u); continue; }       // SFM-511
        const c = u.cell;
        setCell(rt.book, sh, u.r, u.c, c && (c.v !== null || c.f) ? {v: c.v, t: c.t, f: c.f} : null);
    }
    if (group.merges) { sh.merges = group.merges; writeMerges(sh); }
    afterEdit(w, rt, group.map(u => u.r), !!group.merges || !!group.styled);
    selectCell(w, rt, group.home ?? group[0].r * KEY + group[0].c, true);
}

function setCell(book, sh, r, c, val) {
    const k = r * KEY + c, old = sh.cells.get(k), header = tableHeader(sh, r, c);
    if (header && val) {                      // a table's heading is text and names its column
        val = {v: val.f ? '=' + val.f : String(val.v), t: 'inlineStr'};
        header.cols[c - header.c1]?.setAttribute('name', val.v);
        header.edited = true;
    }
    if (sh.doc) writeCellXml(sh, r, c, val);
    const s = old ? old.s : +(sh.cellEls?.get(k)?.getAttribute('s') || 0);
    if (val) {
        sh.cells.set(k, {v: val.v ?? null, t: val.t, s, f: val.f || null, num: book.csv ? NUMERIC.test(val.v) : false});
        sh.maxR = Math.max(sh.maxR, r);
        sh.maxC = Math.max(sh.maxC, c);
    } else if (old && old.s) sh.cells.set(k, {v: null, t: 'n', s: old.s, f: null});
    else sh.cells.delete(k);
    sh.edited = true;
    sh.stale = true;                        // extents may have grown: laid out again at the next drawing
}

function newEl(doc, name) {
    const root = doc.documentElement;
    return doc.createElementNS(root.namespaceURI, root.prefix ? `${root.prefix}:${name}` : name);
}

// The <c> element of a cell, made (in its row, in column order) when the sheet has none yet
function cellEl(sh, r, c) {
    const doc = sh.doc, k = r * KEY + c;
    let el = sh.cellEls.get(k);
    if (!el) {
        let row = sh.rowEls.get(r);
        if (!row) {
            row = newEl(doc, 'row');
            row.setAttribute('r', r);
            const next = [...sh.rowEls].filter(([rr]) => rr > r).sort((a, b) => a[0] - b[0])[0];
            all(doc, 'sheetData')[0].insertBefore(row, next ? next[1] : null);
            sh.rowEls.set(r, row);
        }
        el = newEl(doc, 'c');
        el.setAttribute('r', colName(c) + r);
        el.ddCol = c;
        row.insertBefore(el, kids(row, 'c').find(x => x.ddCol > c) || null);
        sh.cellEls.set(k, el);
    }
    return el;
}

function writeCellXml(sh, r, c, val) {
    const doc = sh.doc, k = r * KEY + c;
    if (!sh.cellEls.get(k) && !val) return;
    const el = cellEl(sh, r, c);
    while (el.firstChild) el.firstChild.remove();
    el.removeAttribute('t');
    if (!val) {
        if (!el.hasAttribute('s')) { el.remove(); sh.cellEls.delete(k); }
        return;
    }
    const add = (name, text) => { const x = newEl(doc, name); x.textContent = text; el.appendChild(x); return x; };
    if (val.f) {
        add('f', val.f);
        if (val.v === null || val.v === undefined) return;      // Excel calculates it when it opens the file
    }
    if (val.t === 'b') { el.setAttribute('t', 'b'); add('v', val.v ? '1' : '0'); }
    else if (val.t === 'e' || val.t === 'd') { el.setAttribute('t', val.t); add('v', String(val.v)); }
    else if (typeof val.v === 'number') add('v', String(val.v));
    else if (val.f) { el.setAttribute('t', 'str'); add('v', String(val.v)); }
    else {
        el.setAttribute('t', 'inlineStr');
        const is = newEl(doc, 'is');
        el.appendChild(is);
        const tx = newEl(doc, 't');
        tx.setAttributeNS('http://www.w3.org/XML/1998/namespace', 'xml:space', 'preserve');
        tx.textContent = String(val.v);
        is.appendChild(tx);
    }
}

// whole: everything drawn again (merged cells changed, SFM-509)
function afterEdit(w, rt, rows, whole = false) {
    const sh = sheetOf(rt);
    if (whole || sh.cf.length) {              // a conditional format may look at other cells: everything drawn again
        const st = rt.body.scrollTop, sl = rt.body.scrollLeft;
        drawSheet(w, rt, st / w.zoom);
        rt.body.scrollTop = st;
        rt.body.scrollLeft = sl;
    } else for (const r of new Set(rows)) {
        const tr = rt.body.querySelector(`tr[data-r="${r}"]`);
        if (tr) tr.outerHTML = rowHtml(sh, rt.book, r, r <= sh.freezeR ? sh.freezeR : rt.range.b);
    }
    if (rt.sel) cellTd(rt, rt.sel.k)?.classList.add('sel');
    markArea(rt);
    showCellInfo(rt);
    w.dirty = true;
    paint(w);
    saveSoon();
    findDocsChanged();
    clearTimeout(rt.storeTimer);
    rt.storeTimer = setTimeout(() => keepEdits(w, rt), 800);
}

// The changed workbook replaces the desk's copy, so a reload shows the changes (still marked as not saved)
async function keepEdits(w, rt) {
    const rec = files.get(w.fileId);
    if (!rt.book || !rec) return null;
    try {
        rec.blob = await exportBook(rt.book, w.name);
        await putRecord(rec);
        return rec;
    } catch (e) {
        status('Changes not kept: ' + e.message, true);
        return null;
    }
}

// SFM-301: Explorer opens the Library file's folder with the file selected; the header tells the app it's this page asking
async function revealInExplorer(w) {
    if (!w.libId) return;
    try {
        const res = await fetch(`/api/library/documents/${encodeURIComponent(w.libId)}/reveal`, {method: 'POST', headers: {'X-Safety-Model': 'reveal'}});
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.detail || `${res.status} ${res.statusText}`);
        status(`${w.name}: shown in Explorer.`);
    } catch (e) { status(e.message, true); }
}

// SFM-512 (user 2026-12-22: "why i cannot direct over write the file by safe button?" -> "Overwrite, no backup"): a
// workbook from the Library is written into the Library's file by the app (no backup). The stamp from opening it
// (size + time, X-File-Stamp) goes along: a file changed meanwhile (saved in Excel) is overwritten only after asking.
async function saveIntoLibrary(w, rec, force = false) {
    if (handedOver) return;
    const fd = new FormData();
    fd.append('file', rec.blob, w.name);
    fd.append('stamp', w.libStamp || '');
    if (force) fd.append('force', '1');
    let res, data;
    try {
        res = await fetch(`/document-desk/api/library-save/${encodeURIComponent(w.libId)}`,
                          {method: 'POST', body: fd, headers: {'X-Safety-Model': 'desk-save'}});
        data = await res.json().catch(() => ({}));
    } catch (e) {
        status(`Not saved into the file: ${e.message}. The changes stay on the desk.`, true);
        return;
    }
    if (res.status === 409 && data.changed) {
        if (!confirm(`${data.error}\n\nOverwrite it with the desk's version? What was changed there would be lost.`)) {
            status(`Not saved -- ${w.name} in ${SRC} stays as it is; the changes stay on the desk.`, true);
            return;
        }
        return saveIntoLibrary(w, rec, true);
    }
    if (!res.ok) {
        status(`Not saved into the file: ${data.error || data.detail || res.status + ' ' + res.statusText}. The changes stay on the desk.`, true);
        return;
    }
    w.libStamp = data.stamp;
    w.dirty = false;
    paint(w);
    saveSoon();
    status(`Saved into ${data.name || w.name} (${w.libId}).`);
}

async function saveFile(w) {
    const rt = live.get(w.id);
    if (!EDITABLE[w.kind] || !rt) return;
    let rec;
    if (w.kind === 'pdf') {                       // the desk's copy with its notes (SFM-271)
        if (w.libId) { status(`The notes are already in the Library's file (${w.libId}).`); return; }
        rec = files.get(w.fileId);
        if (!rec) return;
    } else {
        if (!rt.book) return;
        commitEdit(w, rt);
        clearTimeout(rt.storeTimer);
        rec = files.get(w.fileId);
        if (!rec) return;
        if (w.libId) {                            // SFM-512: into the Library's file, no dialog
            rec = await keepEdits(w, rt);
            if (rec) await saveIntoLibrary(w, rec);
            return;
        }
    }
    // SFM-510: the browser shows its save dialog and asks for write permission only shortly after the click (a few
    // seconds) -- so both come FIRST and the workbook is built after them. Building a big workbook first made the
    // browser refuse the dialog ("not allowed by the user agent or the platform in the current context").
    let handle = rec.handle, refused = false;
    if (!handle && window.showSaveFilePicker) {
        try { handle = await window.showSaveFilePicker({suggestedName: w.name}); }
        catch (e) {
            if (e.name === 'AbortError') return;
            if (e.name !== 'NotAllowedError' && e.name !== 'SecurityError') { status('Not saved: ' + e.message, true); return; }
            refused = true;                       // still no dialog allowed here (e.g. a frame): a download instead
        }
        if (handle) { rec.handle = handle; w.name = handle.name; }
    }
    try {
        if (handle) {
            const opts = {mode: 'readwrite'};
            if ((await handle.queryPermission(opts)) !== 'granted' && (await handle.requestPermission(opts)) !== 'granted')
                throw new Error('the browser was not allowed to write the file');
        }
    } catch (e) {
        status(`Not saved into the file: ${e.message}. Click 💾 again -- the changes stay on the desk.`, true);
        return;
    }
    if (w.kind !== 'pdf') {                       // the edited workbook, now that the browser has said yes
        rec = await keepEdits(w, rt);
        if (!rec) return;
    }
    try {
        if (handle) {
            const out = await handle.createWritable();
            await out.write(rec.blob);
            await out.close();
        } else {                              // no file access in this browser: a download instead
            const a = document.createElement('a');
            a.href = URL.createObjectURL(rec.blob);
            a.download = w.name;
            a.click();
            setTimeout(() => URL.revokeObjectURL(a.href), 10000);
        }
    } catch (e) {
        const busy = /NoModificationAllowed|InvalidState|InvalidModification|NotReadable/.test(e.name || '');
        status(`Not saved into the file: ${busy ? 'it is open in another program (Excel, Acrobat) or read-only -- close it there and save again' : e.message}. `
            + 'The changes stay on the desk.', true);
        return;
    }
    await putRecord(rec);
    w.dirty = false;
    paint(w);
    saveSoon();
    status(handle ? `Saved into ${handle.name}.`
        : `Downloaded ${w.name}${refused ? ' -- the browser allowed no save dialog here' : ''}.`);
}

// ---------------------------------------------------------------- Word (.docx, SFM-314)
// docx-preview draws the document as pages (styles, numbering, tables, pictures, headers / footers, footnotes) into a
// detached element; cleanWord() removes what could reach the network or run code before it goes on the page. Read only.

let docxLib = null;
function loadDocx() {
    if (!docxLib) docxLib = (async () => {
        for (const f of ['jszip.min.js', 'docx-preview.min.js']) await new Promise((ok, fail) => {
            const s = document.createElement('script');
            s.src = DOCX + f;
            s.onload = ok;
            s.onerror = () => fail(new Error(`the Word viewer (${f}) could not be loaded`));
            document.head.append(s);
        });
        if (!window.docx || !window.JSZip) throw new Error('the Word viewer did not load');
        return window.docx;
    })().catch(e => { docxLib = null; throw e; });
    return docxLib;
}

const SAFE_URL = /^\s*(?:data:|blob:)/i;
// Links: web and mail links open in a new tab, bookmarks inside the document stay; any other target (file:,
// javascript:, ...) is taken off. Styles: no url() except data: / blob:, no @import. Pictures: data: / blob: only.
function cleanWord(...roots) {
    const strip = css => css.replace(/@import[^;]*;?/gi, '').replace(/url\(\s*(['"]?)(.*?)\1\s*\)/gi, (m, q, u) => (SAFE_URL.test(u) ? m : 'none'));
    for (const root of roots) {
        root.querySelectorAll('a').forEach(a => {
            const href = (a.getAttribute('href') || '').trim();
            if (/^(https?:|mailto:)/i.test(href)) { a.target = '_blank'; a.rel = 'noopener noreferrer'; a.title = href; }
            else if (!href.startsWith('#')) a.removeAttribute('href');
        });
        root.querySelectorAll('style').forEach(s => { s.textContent = strip(s.textContent); });
        root.querySelectorAll('[style]').forEach(el => {
            const v = el.getAttribute('style');
            if (/url\(|@import|expression\(/i.test(v)) el.setAttribute('style', strip(v).replace(/expression\(/gi, ''));
        });
        root.querySelectorAll('img, image, use, iframe, object, embed, script, link, video, audio, source').forEach(el => {
            if (['IFRAME', 'OBJECT', 'EMBED', 'SCRIPT', 'LINK'].includes(el.tagName.toUpperCase())) { el.remove(); return; }
            for (const a of ['src', 'href', 'xlink:href', 'srcset', 'poster'])
                if (el.hasAttribute(a) && !SAFE_URL.test(el.getAttribute(a)) && !(a !== 'src' && el.getAttribute(a).startsWith('#'))) el.removeAttribute(a);
        });
        root.querySelectorAll('*').forEach(el => {
            for (const at of [...el.attributes]) if (/^on/i.test(at.name)) el.removeAttribute(at.name);
        });
    }
}

// Moved text (w:moveFrom / w:moveTo) is not read by docx-preview: it would be missing at both places. As a deletion
// (old place) / insertion (new place) Markup shows the move and Final shows the text once, at its new place (SFM-316).
const MOVE = /<(\/?)w:move(From|To)(?=[\s>/])/g;
async function movesAsChanges(blob) {
    const zip = await window.JSZip.loadAsync(blob);
    let changed = false;
    for (const f of Object.values(zip.files).filter(f => !f.dir && /^word\/[^/]+\.xml$/i.test(f.name))) {
        const xml = await f.async('string');
        if (!MOVE.test(xml)) continue;
        MOVE.lastIndex = 0;
        zip.file(f.name, xml.replace(MOVE, (m, end, k) => `<${end}w:${k === 'From' ? 'del' : 'ins'}`));
        changed = true;
    }
    MOVE.lastIndex = 0;
    return changed ? zip.generateAsync({type: 'arraybuffer', compression: 'STORE'}) : blob.arrayBuffer();
}

// Tracked changes (SFM-316): the renderer writes only the date of a change into its <ins> / <del>; each change's
// date is replaced by a numbered mark here and put back with author and date after drawing
function tagChanges(doc) {
    const list = [], seen = new Set();
    const walk = el => {
        if (!el || typeof el !== 'object' || seen.has(el)) return;
        seen.add(el);
        if (Array.isArray(el)) { el.forEach(walk); return; }
        if (el.type === 'inserted' || el.type === 'deleted') {
            list.push({author: el.author || '', date: el.date || '', kind: el.type});
            el.date = `#ddc${list.length - 1}`;
        }
        walk(el.children);
    };
    for (const part of doc.parts || []) for (const k of ['body', 'rootElement', 'notes', 'comments']) walk(part[k]);
    return list;
}

const AUTHOR_COLOURS = ['#b42318', '#1d4ed8', '#047857', '#7c3aed', '#b45309', '#be185d'];
const wordDate = d => { const t = d ? new Date(d) : null; return t && !isNaN(t) ? t.toLocaleString() : ''; };

function showChanges(body, changes) {
    const authors = [...new Set(changes.map(c => c.author))];
    body.querySelectorAll('ins, del').forEach(el => {
        const m = /^#ddc(\d+)$/.exec(el.getAttribute('datetime') || el.dateTime || '');
        const c = m && changes[+m[1]];
        if (!c) return;
        el.removeAttribute('datetime');
        if (c.date) el.setAttribute('datetime', c.date);
        el.classList.add('dd-change');
        el.style.setProperty('--dd-author', AUTHOR_COLOURS[authors.indexOf(c.author) % AUTHOR_COLOURS.length]);
        el.title = `${c.kind === 'inserted' ? 'Inserted' : 'Deleted'}${c.author ? ` by ${c.author}` : ''}${c.date ? `, ${wordDate(c.date)}` : ''}`;
    });
    body.querySelectorAll('[class$="-comment-date"]').forEach(el => { if (el.textContent === 'Invalid Date') el.textContent = ''; });
    body.querySelectorAll('[class$="-comment-ref"]').forEach(el => el.classList.add('dd-cref'));          // own names: the
    body.querySelectorAll('[class$="-comment-popover"]').forEach(el => el.classList.add('dd-cpop'));      // library's carry the window
}

// SFM-387 (user 2026-11-29: "the word viewer in document desk does not contain the comments the people made in the
// word"): the comments as a list -- author, date, text, the commented passage, replies under their comment (Word 2013+
// keeps the thread in commentsExtended.xml: a reply's last paragraph names its parent's paragraph), resolved ones marked.
async function wordThreads(blob) {
    const out = {};
    try {
        const zip = await window.JSZip.loadAsync(blob);
        const read = async name => { const f = zip.file(name); return f ? new DOMParser().parseFromString(await f.async('string'), 'application/xml') : null; };
        const comments = await read('word/comments.xml'), ext = await read('word/commentsExtended.xml');
        if (!comments) return out;
        const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main', W14 = 'http://schemas.microsoft.com/office/word/2010/wordml';
        const W15 = 'http://schemas.microsoft.com/office/word/2012/wordml';
        const byPara = {};
        for (const c of comments.getElementsByTagNameNS(W, 'comment')) {
            const paras = c.getElementsByTagNameNS(W, 'p'), last = paras[paras.length - 1];
            const para = last ? last.getAttributeNS(W14, 'paraId') : '';
            const id = c.getAttributeNS(W, 'id');
            out[id] = {para, parent: null, done: false};
            if (para) byPara[para] = id;
        }
        if (ext) for (const e of ext.getElementsByTagNameNS(W15, 'commentEx')) {
            const id = byPara[e.getAttributeNS(W15, 'paraId')];
            if (id === undefined) continue;
            const parent = byPara[e.getAttributeNS(W15, 'paraIdParent') || ''];
            out[id].parent = parent !== undefined ? parent : null;
            out[id].done = e.getAttributeNS(W15, 'done') === '1';
        }
    } catch (e) { /* a damaged comments part: the comments are listed without threads */ }
    return out;
}

function wordPlain(el) {
    if (!el || typeof el !== 'object') return '';
    if (Array.isArray(el)) return el.map(wordPlain).join('');
    if (typeof el.text === 'string') return el.text;
    const inner = wordPlain(el.children);
    return el.type === 'paragraph' ? inner + '\n' : inner;
}

// the commented passages: the renderer marks each with <!--start of comment #id--> ... <!--end of comment #id-->
function commentPassages(body) {
    const marks = {}, walk = document.createTreeWalker(body, NodeFilter.SHOW_COMMENT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
        const m = /^(start|end) of comment #(.+)$/.exec(n.nodeValue.trim());
        if (m) (marks[m[2]] = marks[m[2]] || {})[m[1]] = n;
    }
    const out = {};
    for (const [id, {start, end}] of Object.entries(marks)) {
        if (!start) continue;
        let text = '';
        if (end) { const r = document.createRange(); r.setStartAfter(start); r.setEndBefore(end); text = r.toString(); }
        out[id] = {node: start, text: text.replace(/\s+/g, ' ').trim()};
    }
    return out;
}

function wordComments(doc, body, threads) {
    const passages = commentPassages(body);
    const list = (doc.commentsPart && doc.commentsPart.comments || []).map(c => {
        const id = String(c.id), t = threads[id] || {}, at = passages[id] || {};
        return {id, author: c.author || '', initials: c.initials || '', date: c.date || '', text: wordPlain(c.children).trim(),
                passage: at.text || '', node: at.node || null, parent: t.parent || null, done: !!t.done};
    });
    // document order, each reply right under its thread (replies in the order written)
    const before = (a, b) => (a.node && b.node ? (a.node.compareDocumentPosition(b.node) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1)
                                                : a.node ? -1 : b.node ? 1 : 0);
    const roots = list.filter(c => !c.parent || !list.some(o => o.id === c.parent)).sort(before);
    const out = [];
    const add = (c, depth) => { out.push({...c, depth}); list.filter(r => r.parent === c.id).sort((a, b) => (a.date || '').localeCompare(b.date || '')).forEach(r => add(r, depth + 1)); };
    roots.forEach(c => add(c, 0));
    return out;
}

const wordViewer = {
    async open(w, rt, blob, gen) {
        const docx = await loadDocx();
        const body = document.createElement('div'), styles = document.createElement('div');
        const options = {
            className: `ddw${w.id}`,              // the document's styles apply to this window only
            inWrapper: true, ignoreWidth: false, ignoreHeight: false, ignoreFonts: false, breakPages: true,
            ignoreLastRenderedPageBreak: true, renderHeaders: true, renderFooters: true, renderFootnotes: true,
            // always drawn; Final (the default) hides them with CSS, so the switch needs no new drawing (SFM-316)
            renderEndnotes: true, renderComments: true, renderChanges: true, useBase64URL: true,
            renderAltChunks: false,               // embedded HTML would run in a frame of this page (vendor/docx/README.md)
            experimental: false, debug: false,
        };
        const threads = await wordThreads(blob);            // SFM-387
        const doc = await docx.parseAsync(await movesAsChanges(blob), options);
        const changes = tagChanges(doc);
        fieldLinks(doc);                          // cross-references as links (SFM-319)
        for (const n of await docx.renderDocument(doc, options)) (n.nodeName === 'STYLE' ? styles : body).append(n);
        if (gen !== rt.gen) return;
        cleanWord(styles, body);
        showChanges(body, changes);
        const box = document.createElement('div');
        box.className = 'dd-wordbox';
        const hlName = `ddw${w.id}-comments`, hl = window.CSS && CSS.highlights ? CSS.highlights.get(hlName) || null : null;
        const hlStyle = document.createElement('style');       // the commented text (CSS Custom Highlight)
        hlStyle.textContent = `::highlight(${hlName}) { background-color: #fde68a; }`;
        box.append(hlStyle, styles, body);
        // a click on 💬 keeps the comment open (hover shows it for a moment) -- for screen sharing
        box.addEventListener('click', e => {
            const ref = e.target.closest('.dd-cref');
            if (ref) ref.classList.toggle('pinned');
            const a = e.target.closest('a[href^="#"]');        // contents, cross-references (SFM-319)
            if (a) { e.preventDefault(); followWordLink(w, rt, decodeURIComponent(a.getAttribute('href').slice(1))); }
        });
        rt.body.replaceChildren(box);
        const commentList = wordComments(doc, body, threads);                 // SFM-387
        const comments = commentList.length;
        rt.word = {box, body, hl, hlName, changes: changes.length, comments, commentList};
        // a file with comments opens with them shown (Markup + the list) -- once per file; the user's choice stays after
        if (comments && w.wordShown !== w.fileId) { w.wordShown = w.fileId; w.markup = true; w.notesOpen = true; saveSoon(); }
        rt.wordText = null;
        const pages = body.querySelectorAll('section').length;
        const plural = (n, s) => `${n} ${s}${n === 1 ? '' : 's'}`;
        rt.info.textContent = [changes.length && plural(changes.length, 'change'),
                               comments && plural(comments, 'comment')].filter(Boolean).join(' · ');
        rt.word.pages = pages;
        body.querySelectorAll('a[href^="#"]').forEach(a => {
            a.title = a.title || 'Go to this place of the document (← returns)';
        });
        applyMarkup(w, rt);
        paint(w);
        renderNotes(w, rt);
        body.style.zoom = 1;
        const first = body.querySelector('section');
        rt.natural = [Math.max(200, body.scrollWidth || 0, first ? first.offsetWidth + 60 : 0) || 860,
                      first ? first.offsetHeight + 60 : 1150];
        if (!w.zoom) w.zoom = Math.min(1, this.fit(w, rt));
        this.rezoom(w, rt);
        this.track(w, rt, false);
    },
    ready: rt => !!rt.word,
    fit: (w, rt) => clampZoom((rt.body.clientWidth - 20) / rt.natural[0]),
    fitPage: (w, rt) => clampZoom(Math.min((rt.body.clientWidth - 20) / rt.natural[0], (rt.body.clientHeight - 10) / rt.natural[1])),
    rezoom(w, rt) {
        rt.word.body.style.zoom = w.zoom;
        restoreScroll(w, rt);
    },
    track(w, rt, save = true) {
        trackScroll(w, rt, {}, save);
        const secs = rt.word.body.querySelectorAll('section'), mark = rt.body.getBoundingClientRect().top + rt.body.clientHeight / 3;
        let n = 1;
        for (let i = 0; i < secs.length; i++) if (secs[i].getBoundingClientRect().top <= mark) n = i + 1; else break;
        showPageNo(rt, n, secs.length);
    },
    close(rt) {
        if (rt.word && rt.word.hl && CSS.highlights.get(rt.word.hlName) === rt.word.hl) CSS.highlights.delete(rt.word.hlName);
        rt.word = rt.wordText = null;
    },
};

// ---- pages and links (SFM-319): the page number in the title bar is a button -- click, type a page, Enter. A link of
// the document itself (PDF: contents, cross-references, footnote marks; Word: contents, cross-references, links to
// bookmarks) goes to its place in the same window; ← in the title bar (or Backspace) goes back to where it was.

function showPageNo(rt, n, total) {
    const b = rt.head.querySelector('.dd-pageno');
    if (!b) return;
    b.hidden = !total || !!rt.head.querySelector('.dd-pagebox');
    b.textContent = total ? `p. ${n} / ${total}` : '';
    b.dataset.page = n;
    b.dataset.total = total;
}

function pageJump(w) {
    const rt = live.get(w.id), b = rt && rt.head.querySelector('.dd-pageno');
    if (!b || b.hidden || rt.head.querySelector('.dd-pagebox')) return;
    activate(w);
    const total = +b.dataset.total;
    const input = document.createElement('input');
    input.type = 'number';
    input.min = 1;
    input.max = total;
    input.value = b.dataset.page;
    input.className = 'dd-pagebox';
    input.title = `Page 1 to ${total}: Enter goes there, Esc cancels`;
    b.hidden = true;
    b.after(input);
    input.focus();
    input.select();
    let done = false;
    const end = go => {
        if (done) return;
        done = true;
        const n = Math.round(+input.value);
        input.remove();
        b.hidden = false;
        if (go && n >= 1) { remember(w, rt); goToPage(w, rt, Math.min(n, total)); }
    };
    input.addEventListener('keydown', e => {
        e.stopPropagation();
        if (e.key === 'Enter') { e.preventDefault(); end(true); }
        else if (e.key === 'Escape') { e.preventDefault(); end(false); }
    });
    input.addEventListener('blur', () => end(false));
    input.addEventListener('pointerdown', e => e.stopPropagation());
}

// Page n (1-based) at the top of the window, `y` px further down
function goToPage(w, rt, n, y = 0) {
    if (w.kind === 'pdf' && pdfViewer.ready(rt)) {
        const p = rt.pages[Math.max(1, Math.min(n, rt.pages.length - 1))];
        rt.body.scrollTop = p.div.offsetTop + y - 6;
    } else if (w.kind === 'word' && rt.word) {
        const secs = rt.word.body.querySelectorAll('section'), sec = secs[Math.max(0, Math.min(n, secs.length) - 1)];
        if (sec) scrollToEl(rt, sec, 6);
    } else return;
    VIEWERS[w.kind].track(w, rt);
}

function scrollToEl(rt, el, margin) {
    rt.body.scrollTop += el.getBoundingClientRect().top - rt.body.getBoundingClientRect().top - margin;
}

// The place before a jump, for ←
function remember(w, rt) {
    rt.back = rt.back || [];
    const b = rt.head.querySelector('.dd-pageno');
    rt.back.push({top: rt.body.scrollTop, left: rt.body.scrollLeft, page: +(b && b.dataset.page) || 0});
    if (rt.back.length > 50) rt.back.shift();
    showBack(w, rt);
}

function showBack(w, rt) {
    const btn = rt.head.querySelector('[data-act="back"]'), last = rt.back && rt.back[rt.back.length - 1];
    btn.hidden = !last;
    if (last) {
        btn.textContent = last.page ? `← p. ${last.page}` : '←';
        btn.title = `Back to where you were before the link / page jump${last.page ? ' (p. ' + last.page + ')' : ''} -- Backspace`;
    }
}

function goBackIn(w) {
    const rt = live.get(w.id), last = rt && rt.back && rt.back.pop();
    if (!last) return;
    rt.body.scrollTop = last.top;
    rt.body.scrollLeft = last.left;
    showBack(w, rt);
    if (VIEWERS[w.kind].ready(rt)) VIEWERS[w.kind].track(w, rt);
}

async function followPdfLink(w, rt, link) {
    const pdf = rt.pdf;
    if (!pdf || !rt.pages) return;
    const target = link.named ? {page: namedPage(link.named, pdfViewer.pageAt(rt, rt.body.scrollTop + 1), pdf.numPages), x: null, y: null}
                              : await resolveDest(pdf, link.dest);
    if (pdf !== rt.pdf) return;
    if (!target) { status('The link\'s target is not in this PDF.', true); return; }
    let y = 0;
    if (target.y != null) {
        const vp = (await pdf.getPage(target.page)).getViewport({scale: w.zoom * PT});
        y = Math.max(0, vp.convertToViewportPoint(target.x || 0, target.y)[1] - 6);
    }
    if (pdf !== rt.pdf) return;
    remember(w, rt);
    goToPage(w, rt, target.page, y);
}

// ---- references written as text (SFM-431): "Table 3", "see 7.4.3", "ISO 26262-8:2018, Clause 9" (pdf_text_refs.js)

// The Library's PDFs that carry a standard number ({doc, key, year}), read at most once a minute; none without the
// Library (the standalone desk asks no server)
let refDocsCache = null;
function refDocs() {
    if (!$('dd-lib')) return Promise.resolve([]);
    if (refDocsCache && Date.now() - refDocsCache.at < 60000) return refDocsCache.list;
    const list = readLibrary().then(docs => docs.filter(d => d.kind === 'pdf').map(d => {
        const id = [d.name, d.title, ...(d.aliases || [])].map(s => docOf(s || '')).find(Boolean);
        return id ? {doc: d, key: id.key, year: id.year} : null;
    }).filter(Boolean)).catch(() => []);
    refDocsCache = {at: Date.now(), list};
    return list;
}

// A reference to another document: the Library PDF it names (same year if the reference gives one, else the newest);
// one that names this window's own document is a reference inside it. Null = no link.
function refDocLink(w, ref, docs) {
    let found = docs.filter(c => c.key === ref.doc.key);
    if (ref.doc.year && found.some(c => c.year === ref.doc.year)) found = found.filter(c => c.year === ref.doc.year);
    found.sort((a, b) => (b.year || '').localeCompare(a.year || ''));
    const own = docKey(w) ? found.find(c => c.doc.id === docKey(w)) : (docOf(w.name) || {}).key === ref.doc.key ? {self: true} : null;
    if (own) {
        if (!ref.ref) return null;
        ref.self = true;
        return {title: `Go to ${refLabel(ref.ref)}`};
    }
    if (!found.length) return null;
    ref.lib = found[0].doc;
    const there = desk.windows.some(o => docKey(o) === ref.lib.id);
    return {title: `${there ? 'Go to' : `Open from ${SRC}:`} ${ref.lib.title || ref.lib.name}${ref.ref ? ', ' + refLabel(ref.ref) : ''}`};
}

async function followTextRef(w, rt, ref) {
    if (ref.kind === 'internal' || ref.self) { await goToRef(w, rt, {...ref.ref, bare: !!ref.bare}); return; }
    if (ref.kind !== 'doc' || !ref.lib) return;
    let other = [...desk.windows].sort((a, b) => b.z - a.z).find(o => o.kind === 'pdf' && docKey(o) === ref.lib.id);
    if (!other) {
        await loadFromLibrary([ref.lib]);
        other = [...desk.windows].sort((a, b) => b.z - a.z).find(o => o.kind === 'pdf' && docKey(o) === ref.lib.id);
        if (!other) return;
    }
    activate(other);
    const ort = await readyPdf(other);
    if (!ort) { status(`${other.name} did not open.`, true); return; }
    ort.el.classList.remove('dd-flash');
    void ort.el.offsetWidth;
    ort.el.classList.add('dd-flash');
    if (ref.ref) await goToRef(other, ort, ref.ref);
    else status(`${other.name}.`);
}

// The window's viewer once its PDF is drawn (a new window, or one asking for its password), or null after 60 s
async function readyPdf(w) {
    for (let i = 0; i < 600; i++) {
        const rt = live.get(w.id);
        if (!desk.windows.includes(w)) return null;
        if (rt && rt.pdf && pdfViewer.ready(rt)) return rt;
        await new Promise(r => setTimeout(r, 100));
    }
    return null;
}

// Go to a clause / table / figure / annex of the PDF in window w: by its bookmark, else by the line in its text
async function goToRef(w, rt, r) {
    const pdf = rt.pdf, label = refLabel(r);
    if (!pdf) return;
    status(`Looking for ${label} in ${w.name}…`);
    const t = await findTarget(pdf, r, () => pdfText(rt, () => pdf === rt.pdf));
    if (pdf !== rt.pdf) return;
    if (!t) { status(`${label} is not found in ${w.name}.`, true); return; }
    if (t.dest) {
        const at = await resolveDest(pdf, t.dest);
        await followPdfLink(w, rt, {dest: t.dest});
        status(`${w.name}: ${label}${at ? ' (p. ' + at.page + ')' : ''}.`);
        return;
    }
    remember(w, rt);
    const p = rt.pages[t.page];
    goToPage(w, rt, t.page, Math.max(0, t.frac * p.div.offsetHeight - 28));
    status(`${w.name}: ${label} (p. ${t.page}).`);
}

function followWordLink(w, rt, name) {
    const body = rt.word && rt.word.body;
    if (!body || !name) return;
    let el = null;
    try { el = body.querySelector('#' + CSS.escape(name)); } catch { el = null; }
    if (!el) { status(`The link's target ("${name}") is not in this document.`, true); return; }
    remember(w, rt);
    // a bookmark is an empty <span>: its paragraph is what is seen
    scrollToEl(rt, el.closest('p, td, h1, h2, h3, h4, h5, h6') || el, 12);
    VIEWERS[w.kind].track(w, rt);
}

// Word cross-references (REF / PAGEREF / NOTEREF fields: "see section 4.2", "on page 7") become links to their
// bookmark: the field's shown result (the runs between its separate and end marks) is put into a hyperlink element of
// the parsed document, so docx-preview draws it as <a href="#bookmark"> like the links of a table of contents. A field
// inside a hyperlink (the page numbers of a table of contents) is already a link and stays as it is.
function fieldLinks(doc) {
    const isLink = el => !!el && el.type === 'hyperlink';
    const visit = parent => {
        const list = parent && parent.children;
        if (!Array.isArray(list)) return;
        const out = [], stack = [];               // the fields being read: {instr, sep, anchor}
        let group = null;                         // the hyperlink taking the runs of a field's shown result
        const flush = () => { if (group) { out.push(group); group = null; } };
        for (const el of list) {
            const marks = el && el.type === 'run' && Array.isArray(el.children)
                ? el.children.filter(c => c && (c.type === 'complexField' || c.type === 'instruction')) : [];
            if (marks.length) {
                flush();
                out.push(el);
                for (const m of marks) {
                    if (m.type === 'instruction') { if (stack.length) stack[stack.length - 1].instr += m.text || ''; }
                    else if (m.charType === 'begin') stack.push({instr: '', sep: false, anchor: null});
                    else if (m.charType === 'separate' && stack.length) {
                        const f = stack[stack.length - 1];
                        f.sep = true;
                        const ref = /^\s*(?:REF|PAGEREF|NOTEREF)\s+("?)([^\s"\\]+)\1/i.exec(f.instr);
                        if (ref && !isLink(parent) && stack.length === 1) f.anchor = ref[2];
                    } else if (m.charType === 'end') stack.pop();
                }
                continue;
            }
            const f = stack[stack.length - 1];
            if (f && f.sep && f.anchor && el && el.type === 'run') {
                if (!group) group = {type: 'hyperlink', parent, children: [], anchor: f.anchor};
                group.children.push(el);
                el.parent = group;
                continue;
            }
            flush();
            out.push(el);
            if (el && Array.isArray(el.children) && !isLink(el)) visit(el);
        }
        flush();
        parent.children = out;
    };
    const roots = new Set();
    for (const part of Object.values(doc.parts || {}).concat(doc.documentPart ? [doc.documentPart] : []))
        for (const key of ['body', 'rootElement']) if (part && part[key]) roots.add(part[key]);
    roots.forEach(visit);
}

document.addEventListener('keydown', e => {
    if (e.key !== 'Backspace' || e.ctrlKey || e.altKey || e.metaKey) return;
    if (e.target.closest && e.target.closest('input, textarea, select, [contenteditable="true"]')) return;
    const w = activeWindow(), rt = w && live.get(w.id);
    if (!rt || !rt.back || !rt.back.length || w.kind === 'sheet' || w.kind === 'csv') return;
    e.preventDefault();
    goBackIn(w);
});

// Markup / Final (SFM-316): Markup shows the tracked changes (inserted underlined, deleted struck through, a colour per
// author) and the comments (💬, the commented text highlighted); Final shows the document as if every change were
// accepted, without comments -- as before
function applyMarkup(w, rt) {
    const btn = rt.head.querySelector('[data-act="markup"]');
    const has = w.kind === 'word' && !!rt.word && (rt.word.changes + rt.word.comments > 0);
    btn.hidden = !has;
    btn.classList.toggle('on', has && !!w.markup);
    btn.title = w.markup ? 'Markup is on: tracked changes and comments are shown -- click for Final (as if every change were accepted, no comments)'
                         : 'Final: as if every change were accepted, no comments -- click for Markup (tracked changes and comments)';
    if (!rt.word) return;
    rt.word.box.classList.toggle('markup', !!w.markup);
    if (rt.word.hl) {
        if (w.markup) CSS.highlights.set(rt.word.hlName, rt.word.hl);
        else if (CSS.highlights.get(rt.word.hlName) === rt.word.hl) CSS.highlights.delete(rt.word.hlName);
    }
}

function toggleMarkup(w) {
    const rt = live.get(w.id);
    w.markup = !w.markup;
    if (rt) { applyMarkup(w, rt); renderNotes(w, rt); }   // SFM-387: the comments list says where Markup is
    saveSoon();
}

// Not searched: deleted text and the comments (SFM-316)
const NOT_SEARCHED = 'del, .dd-cref, .dd-cpop';
const searchedText = {acceptNode: n => (n.parentElement && n.parentElement.closest(NOT_SEARCHED) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT)};

// The text of every paragraph (search, SFM-267): its text nodes joined, with each node's start
function wordText(rt) {
    if (!rt.wordText) rt.wordText = [...rt.word.body.querySelectorAll('p')].map(p => {
        const nodes = [], walk = document.createTreeWalker(p, NodeFilter.SHOW_TEXT, searchedText);
        let text = '';
        for (let n = walk.nextNode(); n; n = walk.nextNode()) { nodes.push({n, s: text.length}); text += n.data; }
        return {text, nodes};
    });
    return rt.wordText;
}

// The matches of this window as <mark>s in the paragraphs' text (old marks taken out first)
function markWord(w, rt) {
    const old = rt.word.body.querySelectorAll('mark.dd-hit');
    if (old.length) {
        const parents = new Set();
        old.forEach(m => { parents.add(m.parentNode); m.replaceWith(...m.childNodes); });
        parents.forEach(p => p.normalize());
        rt.wordText = null;
    }
    const list = find.byPlace.get(`${w.id}:w`);
    if (!list) return;
    const paras = wordText(rt);
    const hits = list.map(i => [find.hits[i], i === find.cur]).sort((a, b) => b[0].para - a[0].para || b[0].start - a[0].start);
    for (const [h, cur] of hits) {
        const para = paras[h.para];
        if (!para) continue;
        for (let k = para.nodes.length - 1; k >= 0; k--) {
            const {n, s} = para.nodes[k], len = n.data.length;
            const a = Math.max(h.start - s, 0), b = Math.min(h.end - s, len);
            if (b <= a) continue;
            let part = n;
            if (b < len) part.splitText(b);
            if (a > 0) part = part.splitText(a);
            const m = document.createElement('mark');
            m.className = cur ? 'dd-hit cur' : 'dd-hit';
            part.replaceWith(m);
            m.append(part);
        }
    }
    rt.wordText = null;                       // the nodes are split now
}

const VIEWERS = {pdf: pdfViewer, image: imageViewer, sheet: sheetViewer, csv: sheetViewer, word: wordViewer, app: appViewer};

// ---- reading .xlsx: a zip of XML parts (ECMA-376). Values, shared strings, number formats, fonts, fills, borders,
// alignment, column widths / row heights, hidden rows / columns / sheets, merged cells, frozen panes. Formulas show
// the value Excel saved with them; charts, pictures and conditional formats are not drawn.

async function unzip(buffer) {
    const dv = new DataView(buffer), bytes = new Uint8Array(buffer), utf8 = new TextDecoder();
    let end = -1;
    for (let i = buffer.byteLength - 22; i >= Math.max(0, buffer.byteLength - 65557); i--) {
        if (dv.getUint32(i, true) === 0x06054b50) { end = i; break; }
    }
    if (end < 0) throw new Error('not an .xlsx file (no zip directory)');
    const entries = new Map();
    let p = dv.getUint32(end + 16, true);
    for (let k = dv.getUint16(end + 10, true); k > 0; k--) {
        if (dv.getUint32(p, true) !== 0x02014b50) throw new Error('damaged .xlsx file (zip directory)');
        const nameLen = dv.getUint16(p + 28, true), name = utf8.decode(bytes.subarray(p + 46, p + 46 + nameLen));
        entries.set(name.toLowerCase(), {name, method: dv.getUint16(p + 10, true), time: dv.getUint16(p + 12, true),
            date: dv.getUint16(p + 14, true), crc: dv.getUint32(p + 16, true), size: dv.getUint32(p + 20, true),
            usize: dv.getUint32(p + 24, true), offset: dv.getUint32(p + 42, true)});
        p += 46 + nameLen + dv.getUint16(p + 30, true) + dv.getUint16(p + 32, true);
    }
    const raw = e => {
        const start = e.offset + 30 + dv.getUint16(e.offset + 26, true) + dv.getUint16(e.offset + 28, true);
        return bytes.subarray(start, start + e.size);
    };
    const read = async path => {
        const e = entries.get(path.toLowerCase());
        if (!e) return null;
        if (e.method === 0) return utf8.decode(raw(e));
        if (e.method !== 8) throw new Error('unsupported compression in the .xlsx file');
        const stream = new Blob([raw(e)]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
        return utf8.decode(await new Response(stream).arrayBuffer());
    };
    return Object.assign(read, {entries, raw});
}

const CRC_TABLE = Array.from({length: 256}, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
});
function crc32(data) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
}

// The zip written again: `changed` parts (lower-case path -> bytes, null = left out) stored as they are, every other
// part copied byte for byte (still compressed), in the same order.
function rezip(read, changed, type) {
    const enc = new TextEncoder(), parts = [], dir = [];
    let offset = 0;
    for (const [key, e] of read.entries) {
        if (changed.get(key) === null) continue;
        const name = enc.encode(e.name), mine = changed.get(key);
        const data = mine || read.raw(e);
        const f = {method: mine ? 0 : e.method, crc: mine ? crc32(mine) : e.crc, size: data.length,
                   usize: mine ? mine.length : e.usize, time: e.time, date: e.date, offset};
        const h = new DataView(new ArrayBuffer(30));
        h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true);
        h.setUint16(8, f.method, true); h.setUint16(10, f.time, true); h.setUint16(12, f.date, true);
        h.setUint32(14, f.crc, true); h.setUint32(18, f.size, true); h.setUint32(22, f.usize, true);
        h.setUint16(26, name.length, true); h.setUint16(28, 0, true);
        parts.push(new Uint8Array(h.buffer), name, data);
        dir.push([name, f]);
        offset += 30 + name.length + data.length;
    }
    let dirSize = 0;
    for (const [name, f] of dir) {
        const h = new DataView(new ArrayBuffer(46));
        h.setUint32(0, 0x02014b50, true); h.setUint16(4, 20, true); h.setUint16(6, 20, true); h.setUint16(8, 0x0800, true);
        h.setUint16(10, f.method, true); h.setUint16(12, f.time, true); h.setUint16(14, f.date, true);
        h.setUint32(16, f.crc, true); h.setUint32(20, f.size, true); h.setUint32(24, f.usize, true);
        h.setUint16(28, name.length, true); h.setUint32(42, f.offset, true);
        parts.push(new Uint8Array(h.buffer), name);
        dirSize += 46 + name.length;
    }
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true); end.setUint16(8, dir.length, true); end.setUint16(10, dir.length, true);
    end.setUint32(12, dirSize, true); end.setUint32(16, offset, true);
    parts.push(new Uint8Array(end.buffer));
    return new Blob(parts, {type});
}

const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n';
const XLSX_TYPE = {xlsm: 'application/vnd.ms-excel.sheet.macroEnabled.12', xltm: 'application/vnd.ms-excel.template.macroEnabled.12',
                   xltx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.template'};
const relsPathOf = path => { const i = path.lastIndexOf('/') + 1; return `${path.slice(0, i)}_rels/${path.slice(i)}.rels`; };

// The edited workbook: changed sheets (and table parts) written from their XML, the rest of the file untouched.
// Formulas are recalculated by Excel when it opens the file (fullCalcOnLoad); the calculation chain is left out,
// Excel builds it again.
async function exportBook(book, name) {
    if (book.csv) return exportCsv(book);
    const enc = new TextEncoder(), ser = new XMLSerializer(), changed = new Map();
    const put = (path, doc) => changed.set(path.toLowerCase(), enc.encode(XML_HEAD + ser.serializeToString(doc.documentElement)));
    for (const sh of book.sheets) {
        if (!sh.edited) continue;
        put(sh.path, sh.doc);
        for (const tb of sh.tables) if (tb.edited) put(tb.path, tb.doc);
    }
    if (book.stylesEdited) put(book.stylesPath, book.stylesDoc);       // SFM-511: only new entries were appended
    if (changed.size) {
        const wb = book.wbDoc;
        let calc = all(wb, 'calcPr')[0];
        if (!calc) {
            calc = newEl(wb, 'calcPr');
            const later = ['oleSize', 'customWorkbookViews', 'pivotCaches', 'smartTagPr', 'smartTagTypes', 'webPublishing',
                           'fileRecoveryPr', 'webPublishObjects', 'extLst'];
            wb.documentElement.insertBefore(calc, Array.from(wb.documentElement.children).find(c => later.includes(c.localName)) || null);
        }
        calc.setAttribute('fullCalcOnLoad', '1');
        put(book.wbPath, wb);
        const chain = book.rels.find(r => r.type.endsWith('/calcChain'));
        if (chain) {
            changed.set(chain.target.toLowerCase(), null);
            const rels = await book.parse(relsPathOf(book.wbPath));
            all(rels, 'Relationship').filter(r => r.getAttribute('Id') === chain.id).forEach(r => r.remove());
            put(relsPathOf(book.wbPath), rels);
            const types = await book.parse('[Content_Types].xml');
            if (types) {
                all(types, 'Override').filter(o => (o.getAttribute('PartName') || '').toLowerCase() === '/' + chain.target.toLowerCase())
                    .forEach(o => o.remove());
                put('[Content_Types].xml', types);
            }
        }
    }
    const ext = (/\.([^.]+)$/.exec(name || '') || [, ''])[1].toLowerCase();
    return rezip(book.read, changed, XLSX_TYPE[ext] || 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
}

function exportCsv(book) {
    const sh = book.sheets[0], d = book.csv.delim, lines = [];
    for (let r = 1; r <= sh.maxR; r++) {
        const row = [];
        for (let c = 1; c <= sh.maxC; c++) {
            const cell = sh.cells.get(r * KEY + c), v = cell && cell.v != null ? String(cell.v) : '';
            row.push(/["\r\n]/.test(v) || v.includes(d) ? `"${v.replace(/"/g, '""')}"` : v);
        }
        lines.push(row.join(d));
    }
    return new Blob([(book.csv.bom ? '\uFEFF' : '') + lines.join('\r\n') + '\r\n'], {type: 'text/csv'});
}

const all = (node, name) => Array.from(node.getElementsByTagNameNS('*', name));
const kids = (node, name) => Array.from(node.children).filter(c => c.localName === name);
const kid = (node, name) => node && kids(node, name)[0];

function resolvePath(dir, target) {
    if (target.startsWith('/')) return target.slice(1);
    const out = [];
    for (const part of (dir + target).split('/')) {
        if (part === '..') out.pop(); else if (part && part !== '.') out.push(part);
    }
    return out.join('/');
}

const INDEXED = ('000000 FFFFFF FF0000 00FF00 0000FF FFFF00 FF00FF 00FFFF 000000 FFFFFF FF0000 00FF00 0000FF FFFF00 FF00FF '
    + '00FFFF 800000 008000 000080 808000 800080 008080 C0C0C0 808080 9999FF 993366 FFFFCC CCFFFF 660066 FF8080 0066CC '
    + 'CCCCFF 000080 FF00FF FFFF00 00FFFF 800080 800000 008080 0000FF 00CCFF CCFFFF CCFFCC FFFF99 99CCFF FF99CC CC99FF '
    + 'FFCC99 3366FF 33CCCC 99CC00 FFCC00 FF9900 FF6600 666699 969696 003366 339966 003300 333300 993300 993366 333399 '
    + '333333').split(' ');
// theme colour index -> clrScheme entry (Excel swaps the first two pairs)
const THEME_ORDER = ['lt1', 'dk1', 'lt2', 'dk2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink'];
const DEFAULT_THEME = ['FFFFFF', '000000', 'E7E6E6', '44546A', '4472C4', 'ED7D31', 'A5A5A5', 'FFC000', '5B9BD5', '70AD47', '0563C1', '954F72'];

function readTheme(doc) {
    const scheme = doc && all(doc, 'clrScheme')[0];
    if (!scheme) return DEFAULT_THEME;
    return THEME_ORDER.map((name, i) => {
        const c = kid(scheme, name)?.firstElementChild;
        return (c && (c.getAttribute('lastClr') || c.getAttribute('val'))) || DEFAULT_THEME[i];
    });
}

function colorOf(el, theme) {
    if (!el || el.getAttribute('auto') === '1') return null;
    let hex = null;
    if (el.hasAttribute('rgb')) hex = el.getAttribute('rgb').slice(-6);
    else if (el.hasAttribute('theme')) hex = theme[+el.getAttribute('theme')];
    else if (el.hasAttribute('indexed')) hex = INDEXED[+el.getAttribute('indexed')];
    if (!hex) return null;
    const t = parseFloat(el.getAttribute('tint') || '0');
    return '#' + (t ? tint(hex, t) : hex);
}

function readStyles(doc, theme) {
    const st = {fmts: {}, fonts: [], fills: [], borders: [], xfs: [], dxfs: [], tableStyles: {}};
    if (!doc) return st;
    const color = el => colorOf(el, theme);
    for (const f of all(doc, 'numFmt')) st.fmts[f.getAttribute('numFmtId')] = f.getAttribute('formatCode');
    for (const f of kids(all(doc, 'fonts')[0] || doc, 'font')) st.fonts.push(fontOf(f, color));
    for (const f of kids(all(doc, 'fills')[0] || doc, 'fill')) st.fills.push(fillOf(f, color));
    for (const b of kids(all(doc, 'borders')[0] || doc, 'border')) st.borders.push(borderOf(b, color));
    for (const x of kids(all(doc, 'cellXfs')[0] || doc, 'xf')) {
        const a = kid(x, 'alignment');
        st.xfs.push({fmt: x.getAttribute('numFmtId') || '0', font: +(x.getAttribute('fontId') || 0),
                     fill: +(x.getAttribute('fillId') || 0), border: +(x.getAttribute('borderId') || 0),
                     h: a?.getAttribute('horizontal') || '', v: a?.getAttribute('vertical') || '',
                     wrap: /^(1|true)$/.test(a?.getAttribute('wrapText') || ''), indent: +(a?.getAttribute('indent') || 0),
                     rot: +(a?.getAttribute('textRotation') || 0)});
    }
    // conditional formats and table styles (SFM-320)
    for (const d of kids(all(doc, 'dxfs')[0] || doc, 'dxf')) st.dxfs.push(dxfOf(d, color));
    st.tableStyles = readTableStyles(doc, st.dxfs);
    return st;
}

const parseRef = ref => {
    const m = /^\$?([A-Z]+)\$?(\d+)$/i.exec(ref || '');
    if (!m) return null;
    let c = 0;
    for (const ch of m[1].toUpperCase()) c = c * 26 + ch.charCodeAt(0) - 64;
    return [+m[2], c];
};
function colName(c) {
    let s = '';
    for (; c > 0; c = Math.floor((c - 1) / 26)) s = String.fromCharCode(65 + (c - 1) % 26) + s;
    return s;
}

async function readXlsx(buffer) {
    const read = await unzip(buffer);
    const parse = async path => {
        const text = await read(path);
        return text == null ? null : new DOMParser().parseFromString(text, 'application/xml');
    };
    const relsOf = async path => {
        const doc = await parse(relsPathOf(path));
        const dir = path.slice(0, path.lastIndexOf('/') + 1);
        return doc ? all(doc, 'Relationship').map(r => ({id: r.getAttribute('Id'), type: r.getAttribute('Type') || '',
                                                         target: resolvePath(dir, r.getAttribute('Target') || '')})) : [];
    };
    const root = await relsOf('');
    const wbPath = root.find(r => /\/officeDocument$/.test(r.type))?.target || 'xl/workbook.xml';
    const wb = await parse(wbPath);
    if (!wb || !all(wb, 'sheets').length) throw new Error('not an Excel workbook');
    const rels = await relsOf(wbPath);
    const part = (type, fallback) => rels.find(r => r.type.endsWith('/' + type))?.target || fallback;
    const theme = readTheme(await parse(part('theme', 'xl/theme/theme1.xml')));
    const stylesPath = part('styles', 'xl/styles.xml'), stylesDoc = await parse(stylesPath);   // SFM-511: formatting adds to it
    const book = {...readStyles(stylesDoc, theme), sheets: [], css: [],
                  read, parse, wbPath, wbDoc: wb, rels, theme, stylesPath, stylesDoc};
    const color = el => colorOf(el, theme);
    const pr = all(wb, 'workbookPr')[0];
    book.date1904 = /^(1|true)$/.test(pr?.getAttribute('date1904') || '');
    const ss = await parse(part('sharedStrings', 'xl/sharedStrings.xml'));
    const strings = [], rich = [];         // the text; its parts with their own font (SFM-320), else null
    for (const si of ss ? all(ss, 'si') : []) {
        strings.push(all(si, 't').filter(t => t.parentNode.localName !== 'rPh').map(t => t.textContent).join(''));
        rich.push(richRuns(si, color));
    }
    for (const s of all(wb, 'sheet')) {
        if (/hidden/i.test(s.getAttribute('state') || '')) continue;
        const rid = Array.from(s.attributes).find(a => a.localName === 'id' && a.prefix)?.value;
        const rel = rels.find(r => r.id === rid);
        if (!rel || !/\/worksheet$/.test(rel.type)) continue;          // chart sheets, dialog sheets: not shown
        const doc = await parse(rel.target);
        if (!doc) continue;
        const sh = readSheet(doc, s.getAttribute('name') || 'Sheet', strings, book, rich, color);
        sh.path = rel.target;
        const sheetRels = await relsOf(rel.target);
        for (const tr of sheetRels.filter(r => r.type.endsWith('/table'))) {
            const tdoc = await parse(tr.target), el = tdoc && tdoc.documentElement;
            const [a, b] = (el?.getAttribute('ref') || '').split(':').map(parseRef);
            if (!a || !b) continue;
            const si = all(tdoc, 'tableStyleInfo')[0], on = n => /^(1|true)$/.test(si?.getAttribute(n) || '');
            sh.tables.push({path: tr.target, doc: tdoc, r1: a[0], c1: a[1], r2: b[0], c2: b[1],
                            header: el.getAttribute('headerRowCount') !== '0', cols: all(tdoc, 'tableColumn'),
                            totals: +(el.getAttribute('totalsRowCount') || 0),
                            style: si ? {name: si.getAttribute('name') || '', rowStripes: on('showRowStripes'),
                                         colStripes: on('showColumnStripes'), firstCol: on('showFirstColumn'),
                                         lastCol: on('showLastColumn')} : null});
        }
        // comments (SFM-320): the red mark in the cell's corner, the text when pointing at it
        for (const cr of sheetRels.filter(r => r.type.endsWith('/comments'))) {
            const cdoc = await parse(cr.target);
            if (!cdoc) continue;
            const authors = all(cdoc, 'author').map(a => a.textContent);
            for (const cm of all(cdoc, 'comment')) {
                const ref = parseRef(cm.getAttribute('ref'));
                if (!ref) continue;
                const t = all(kid(cm, 'text') || cm, 't').filter(x => x.parentNode.localName !== 'rPh').map(x => x.textContent).join('');
                const who = authors[+(cm.getAttribute('authorId') || 0)] || '';
                sh.comments.set(ref[0] * KEY + ref[1], (who && !t.startsWith(who) ? who + ': ' : '') + t.trim());
            }
        }
        book.sheets.push(sh);
    }
    return book;
}

function blankSheet(name) {
    return {name, cells: new Map(), rows: {}, colW: {}, merges: [], maxR: 0, maxC: 0, freezeR: 0, freezeC: 0,
            grid: true, defColW: 64, defRowH: 20, note: '', width: 0, tables: [], rowEls: new Map(), cellEls: new Map(),
            cf: [], comments: new Map(), rowStyle: {}, colStyle: {}};
}

// A shared string's parts with their own font (rich text), or null when it is one text in the cell's font
function richRuns(si, color) {
    const runs = kids(si, 'r');
    if (!runs.length || !runs.some(r => kid(r, 'rPr'))) return null;
    return runs.map(r => ({t: kids(r, 't').map(t => t.textContent).join(''), font: kid(r, 'rPr') ? fontOf(kid(r, 'rPr'), color) : null}));
}

function readSheet(doc, name, strings, book, rich = [], color = () => null) {
    const sh = blankSheet(name);
    sh.doc = doc;
    const fp = all(doc, 'sheetFormatPr')[0];
    if (fp) {
        if (fp.getAttribute('defaultColWidth')) sh.defColW = Math.round(+fp.getAttribute('defaultColWidth') * 7);
        else if (fp.getAttribute('baseColWidth')) sh.defColW = Math.ceil((+fp.getAttribute('baseColWidth') * 7 + 5) / 8) * 8;
        if (fp.getAttribute('defaultRowHeight')) sh.defRowH = Math.round(+fp.getAttribute('defaultRowHeight') * PT);
    }
    const view = all(doc, 'sheetView')[0];
    if (view) {
        sh.grid = !/^(0|false)$/.test(view.getAttribute('showGridLines') || '');
        const pane = kid(view, 'pane');
        if (pane && /frozen/i.test(pane.getAttribute('state') || '')) {
            sh.freezeC = Math.floor(+(pane.getAttribute('xSplit') || 0));
            sh.freezeR = Math.floor(+(pane.getAttribute('ySplit') || 0));
        }
    }
    for (const col of all(doc, 'col')) {
        const min = +col.getAttribute('min'), max = Math.min(+col.getAttribute('max'), 1000);
        const px = /^(1|true)$/.test(col.getAttribute('hidden') || '') ? 0
            : col.getAttribute('width') != null ? Math.round(+col.getAttribute('width') * 7) : null;
        if (px != null) for (let c = min; c <= max; c++) sh.colW[c] = px;
        if (col.getAttribute('style')) for (let c = min; c <= max; c++) sh.colStyle[c] = +col.getAttribute('style');
    }
    const visible = s => {                      // an empty cell still counts when it has a fill or a border
        const xf = book.xfs[s];
        if (!xf) return false;
        const b = book.borders[xf.border];
        return !!book.fills[xf.fill] || !!(b && (b.left || b.right || b.top || b.bottom));
    };
    let r = 0;
    for (const row of all(doc, 'row')) {
        r = row.getAttribute('r') ? +row.getAttribute('r') : r + 1;
        sh.rowEls.set(r, row);
        const hidden = /^(1|true)$/.test(row.getAttribute('hidden') || '');
        if (hidden || row.getAttribute('ht')) sh.rows[r] = {hidden, h: Math.round(+(row.getAttribute('ht') || 15) * PT)};
        if (/^(1|true)$/.test(row.getAttribute('customFormat') || '') && row.getAttribute('s')) sh.rowStyle[r] = +row.getAttribute('s');
        let c = 0;
        for (const cell of kids(row, 'c')) {
            const ref = parseRef(cell.getAttribute('r'));
            c = ref ? ref[1] : c + 1;
            cell.ddCol = c;
            sh.cellEls.set(r * KEY + c, cell);
            const t = cell.getAttribute('t') || 'n', s = +(cell.getAttribute('s') || 0);
            const raw = kid(cell, 'v')?.textContent, f = kid(cell, 'f')?.textContent || null;
            let v = null;
            let runs = null;
            if (t === 's') { v = raw != null ? strings[+raw] ?? '' : null; runs = raw != null ? rich[+raw] || null : null; }
            else if (t === 'inlineStr') { v = all(cell, 't').map(x => x.textContent).join(''); runs = kid(cell, 'is') ? richRuns(kid(cell, 'is'), color) : null; }
            else if (t === 'b') v = raw === '1' || raw === 'true';
            else if (t === 'n') v = raw != null && raw !== '' ? +raw : null;
            else v = raw ?? null;               // str, e, d
            const empty = v === null || v === '';
            if (empty && !f && !visible(s)) continue;
            sh.cells.set(r * KEY + c, runs && !empty ? {v, t, s, f, rich: runs} : {v: empty ? null : v, t, s, f});
            sh.maxR = Math.max(sh.maxR, r);
            sh.maxC = Math.max(sh.maxC, c);
        }
    }
    for (const m of all(doc, 'mergeCell')) {
        const [a, b] = (m.getAttribute('ref') || '').split(':').map(parseRef);
        if (!a || !b) continue;
        sh.merges.push({r1: Math.min(a[0], b[0]), c1: Math.min(a[1], b[1]), r2: Math.max(a[0], b[0]), c2: Math.max(a[1], b[1])});
    }
    sh.cf = readConditionalFormats(doc, book, color);       // SFM-320
    return sh;
}

const NUMERIC = /^[-+]?[\d.,\s]*\d[\d.,]*\s*%?$/;

function readCsv(buffer, name) {
    let text, utf8 = true;
    try { text = new TextDecoder('utf-8', {fatal: true}).decode(buffer); }
    catch { text = new TextDecoder('windows-1252').decode(buffer); utf8 = false; }
    const bom = text.startsWith('\uFEFF');
    text = text.replace(/^\uFEFF/, '');
    const head = text.slice(0, Math.max(0, text.indexOf('\n')) || text.length);
    const delim = /\.tsv$/i.test(name) ? '\t'
        : [';', ',', '\t'].map(d => [d, head.split(d).length]).sort((a, b) => b[1] - a[1])[0][0];
    const sh = blankSheet(name.replace(/\.[^.]+$/, ''));
    let r = 1, c = 1, field = '', quoted = false, i = 0;
    const put = () => {
        if (field !== '') {
            sh.cells.set(r * KEY + c, {v: field, t: 'str', s: 0, num: NUMERIC.test(field)});
            sh.maxR = Math.max(sh.maxR, r);
            sh.maxC = Math.max(sh.maxC, c);
        }
        field = '';
    };
    for (; i < text.length; i++) {
        const ch = text[i];
        if (quoted) {
            if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
            else if (ch === '"') quoted = false;
            else field += ch;
        } else if (ch === '"' && field === '') quoted = true;
        else if (ch === delim) { put(); c++; }
        else if (ch === '\n' || ch === '\r') {
            put();
            if (ch === '\r' && text[i + 1] === '\n') i++;
            r++; c = 1;
        } else field += ch;
    }
    put();
    // written back as UTF-8; with a BOM when the file had one or was not UTF-8, so Excel reads the characters right
    return {fmts: {}, fonts: [], fills: [], borders: [], xfs: [], css: [], date1904: false, sheets: [sh],
            csv: {delim, bom: bom || !utf8}};
}

// ---- number formats

const BUILTIN_FMT = {0: 'General', 1: '0', 2: '0.00', 3: '#,##0', 4: '#,##0.00', 9: '0%', 10: '0.00%', 11: '0.00E+00',
    12: '# ?/?', 13: '# ??/??', 14: 'DATE', 15: 'd-mmm-yy', 16: 'd-mmm', 17: 'mmm-yy', 18: 'h:mm AM/PM',
    19: 'h:mm:ss AM/PM', 20: 'h:mm', 21: 'h:mm:ss', 22: 'DATETIME', 37: '#,##0 ;(#,##0)', 38: '#,##0 ;[Red](#,##0)',
    39: '#,##0.00;(#,##0.00)', 40: '#,##0.00;[Red](#,##0.00)', 45: 'mm:ss', 46: '[h]:mm:ss', 47: 'mm:ss.0',
    48: '##0.0E+0', 49: '@'};

function serialToDate(v, date1904) {
    const days = date1904 ? v + 1462 : v < 60 ? v + 1 : v;          // Excel's 1900 calendar has a 29 Feb 1900
    return new Date(Math.round((days - 25569) * 86400000));
}

const DECIMAL = new Intl.NumberFormat().formatToParts(1.5).find(p => p.type === 'decimal')?.value || '.';

function general(v) {
    const a = Math.abs(v);
    if (a !== 0 && (a >= 1e11 || a < 1e-9)) return v.toExponential(5).replace(/\.?0+e/, 'e').replace('e', 'E').replace('.', DECIMAL);
    return new Intl.NumberFormat(undefined, {maximumSignificantDigits: 11, useGrouping: false}).format(v);
}

function splitSections(code) {
    const out = [''];
    for (let i = 0; i < code.length; i++) {
        const ch = code[i];
        if (ch === '"') { const j = code.indexOf('"', i + 1); const end = j < 0 ? code.length : j; out[out.length - 1] += code.slice(i, end + 1); i = end; }
        else if (ch === '\\') { out[out.length - 1] += code.slice(i, i + 2); i++; }
        else if (ch === ';') out.push('');
        else out[out.length - 1] += ch;
    }
    return out;
}

const isDateCode = sec => /[ymdhs]/i.test(sec.replace(/"[^"]*"|\\.|_.|\*./g, ''));

const DATE_TOKEN = /"[^"]*"|\\.|_.|\*.|\[h+\]|\[m+\]|\[s+\]|yyyy|yy|mmmmm|mmmm|mmm|mm|m|dddd|ddd|dd|d|hh|h|ss|s|am\/pm|a\/p|\.0+|./gi;

function formatDate(serial, code, date1904) {
    const tokens = code.match(DATE_TOKEN) || [];
    const low = tokens.map(t => t.toLowerCase());
    const ampm = low.some(t => t === 'am/pm' || t === 'a/p');
    const isMinute = i => {                     // m / mm right after an hour or right before a second = minutes
        for (let j = i - 1; j >= 0; j--) { if (/^(h+|\[h+\])$/.test(low[j])) return true; if (/^[ymdhs]|^\[/.test(low[j])) break; }
        for (let j = i + 1; j < low.length; j++) { if (/^(s+|\[s+\])$/.test(low[j])) return true; if (/^[ymdhs]|^\[/.test(low[j])) break; }
        return false;
    };
    const d = serialToDate(serial, date1904);
    const pad = n => String(n).padStart(2, '0');
    const name = opts => new Intl.DateTimeFormat(undefined, {...opts, timeZone: 'UTC'}).format(d);
    const hours = d.getUTCHours();
    return tokens.map((t, i) => {
        const l = low[i];
        if ((l === 'm' || l === 'mm') && isMinute(i)) return l === 'mm' ? pad(d.getUTCMinutes()) : String(d.getUTCMinutes());
        switch (l) {
            case 'yyyy': return String(d.getUTCFullYear());
            case 'yy': return pad(d.getUTCFullYear() % 100);
            case 'mmmmm': return name({month: 'long'}).charAt(0);
            case 'mmmm': return name({month: 'long'});
            case 'mmm': return name({month: 'short'});
            case 'mm': return pad(d.getUTCMonth() + 1);
            case 'm': return String(d.getUTCMonth() + 1);
            case 'dddd': return name({weekday: 'long'});
            case 'ddd': return name({weekday: 'short'});
            case 'dd': return pad(d.getUTCDate());
            case 'd': return String(d.getUTCDate());
            case 'hh': return pad(ampm ? hours % 12 || 12 : hours);
            case 'h': return String(ampm ? hours % 12 || 12 : hours);
            case 'ss': return pad(d.getUTCSeconds());
            case 's': return String(d.getUTCSeconds());
            case 'am/pm': return hours < 12 ? 'AM' : 'PM';
            case 'a/p': return hours < 12 ? 'A' : 'P';
        }
        if (/^\[h+\]$/.test(l)) return String(Math.floor(serial * 24));
        if (/^\[m+\]$/.test(l)) return String(Math.floor(serial * 1440));
        if (/^\[s+\]$/.test(l)) return String(Math.floor(serial * 86400));
        if (/^\.0+$/.test(l)) {
            const n = l.length - 1;
            return '.' + String(Math.floor((serial * 86400 % 1) * 10 ** n)).padStart(n, '0');
        }
        if (t[0] === '"') return t.slice(1, -1);
        if (t[0] === '\\') return t.slice(1);
        if (t[0] === '_') return ' ';
        if (t[0] === '*' || t === '@') return '';
        return t;
    }).join('');
}

function formatNumeric(val, sec) {
    let pre = '', post = '', pat = '', percent = 0;
    for (let i = 0; i < sec.length;) {
        const ch = sec[i];
        let lit;
        if (ch === '"') { const j = sec.indexOf('"', i + 1); lit = sec.slice(i + 1, j < 0 ? undefined : j); i = j < 0 ? sec.length : j + 1; }
        else if (ch === '\\') { lit = sec[i + 1] || ''; i += 2; }
        else if (ch === '_') { lit = ' '; i += 2; }
        else if (ch === '*') { lit = ''; i += 2; }
        else if (/[0#?]/.test(ch) || (/[.,]/.test(ch) && (pat || /[0#?]/.test(sec[i + 1] || '')))) { pat += ch; i++; continue; }
        else if (pat && /e/i.test(ch) && /[+-]/.test(sec[i + 1] || '')) { pat += 'E' + sec[i + 1]; i += 2; continue; }
        else if (ch === '%') { percent++; lit = '%'; i++; }
        else if (ch === '@') { lit = ''; i++; }
        else { lit = ch; i++; }
        if (pat) post += lit; else pre += lit;
    }
    if (!pat) return pre + post;
    let x = val * 100 ** percent;
    const sci = /E[+-]/.exec(pat);
    if (sci) {
        const decimals = (pat.slice(0, sci.index).split('.')[1] || '').replace(/[^0#?]/g, '').length;
        const [m, e] = x.toExponential(decimals).split('e');
        const digits = pat.slice(sci.index + 2).length;
        return pre + m.replace('.', DECIMAL) + 'E' + (e[0] === '-' ? '-' : '+') + e.replace(/^[+-]/, '').padStart(digits, '0') + post;
    }
    let p = pat;
    while (p.endsWith(',')) { x /= 1000; p = p.slice(0, -1); }
    const [intPart, decPart = ''] = p.split('.');
    const text = new Intl.NumberFormat(undefined, {
        minimumFractionDigits: (decPart.match(/0/g) || []).length,
        maximumFractionDigits: decPart.replace(/[^0#?]/g, '').length,
        minimumIntegerDigits: Math.max(1, Math.min(21, (intPart.match(/0/g) || []).length)),
        useGrouping: intPart.includes(','),
    }).format(x);
    return pre + text + post;
}

// A number in an Excel number format -> {text, color}
function formatNumber(v, code, date1904 = false) {
    if (!code || /^general$/i.test(code) || code === '@') return {text: general(v)};
    if (code === 'DATE') return {text: serialToDate(v, date1904).toLocaleDateString(undefined, {timeZone: 'UTC'})};
    if (code === 'DATETIME') return {text: serialToDate(v, date1904).toLocaleString(undefined, {timeZone: 'UTC',
        year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'})};
    const sections = splitSections(code);
    let sec = sections[0], val = v;
    if (v < 0 && sections.length > 1 && sections[1] !== '') { sec = sections[1]; val = -v; }
    else if (v === 0 && sections.length > 2 && sections[2] !== '') sec = sections[2];
    let color;
    sec = sec.replace(/\[(red|blue|green|black|white|yellow|magenta|cyan)\]/gi, (m, c) => { color = c.toLowerCase(); return ''; })
             .replace(/\[color\s*(\d+)\]/gi, (m, n) => { color = INDEXED[+n + 7] ? '#' + INDEXED[+n + 7] : color; return ''; })
             .replace(/\[\$([^\]-]*)(-[0-9a-f]+)?\]/gi, '$1')
             .replace(/\[(?!h+\]|m+\]|s+\])[^\]]*\]/gi, '');
    if (/^general$/i.test(sec.trim())) return {text: general(val), color};
    if (isDateCode(sec)) return {text: formatDate(val, sec, date1904), color};
    return {text: formatNumeric(val, sec), color};
}

// ---- drawing a sheet

function cellStyle(book, s) {
    if (book.css[s]) return book.css[s];
    const xf = book.xfs[s] || {}, base = book.fonts[0] || {};
    const font = book.fonts[xf.font] || base, css = [];
    if (font.b) css.push('font-weight:700');
    if (font.i) css.push('font-style:italic');
    if (font.u || font.strike) css.push(`text-decoration:${[font.u && 'underline', font.strike && 'line-through'].filter(Boolean).join(' ')}`);
    if (font.size && font.size !== base.size) css.push(`font-size:${(font.size * PT).toFixed(2)}px`);
    if (font.name && font.name !== base.name) css.push(`font-family:"${font.name.replace(/"/g, '')}",Calibri,Arial,sans-serif`);
    if (font.color && font.color !== base.color) css.push(`color:${font.color}`);
    if (font.va === 'superscript' || font.va === 'subscript') css.push(`vertical-align:${font.va === 'superscript' ? 'super' : 'sub'}`);
    if (xf.v === 'top') css.push('vertical-align:top');
    else if (xf.v === 'center') css.push('vertical-align:middle');
    if (xf.indent) css.push(`padding-left:${2 + xf.indent * 9}px`);
    return (book.css[s] = {css: css.join(';'), h: xf.h || '', wrap: !!xf.wrap, rot: xf.rot || 0,
                           explicitColor: !!(font.color && font.color !== base.color),
                           fmt: book.fmts[xf.fmt] ?? BUILTIN_FMT[xf.fmt] ?? 'General'});
}

function cellText(cell, st, book) {
    const v = cell.v;
    if (v === null) return ['', 'left'];
    if (cell.t === 'b') return [v ? 'TRUE' : 'FALSE', 'center'];
    if (cell.t === 'e') return [String(v), 'center'];
    if (typeof v === 'number') { const f = formatNumber(v, st.fmt, book.date1904); return [f.text, 'right', f.color]; }
    if (cell.t === 'd') {
        const d = new Date(v);
        if (!isNaN(d)) return [isDateCode(st.fmt) ? formatDate(d / 86400000 + 25569, st.fmt) : d.toISOString().slice(0, 10), 'right'];
    }
    return [String(v), cell.num ? 'right' : 'left'];
}

// What is drawn of a sheet: the used range plus some empty rows / columns to type into, as in Excel
function sheetLayout(sh) {
    const fullR = Math.max(sh.maxR, 0, ...sh.merges.map(m => m.r2)), fullC = Math.max(sh.maxC, 0, ...sh.merges.map(m => m.c2));
    const lastC = Math.max(1, Math.min(fullC + 8, 200));
    const lastR = Math.max(1, Math.min(fullR + 30, Math.max(130, Math.floor(150000 / lastC))));
    sh.note = lastR < fullR || lastC < fullC ? `first ${lastR} rows / ${lastC} columns shown` : '';
    const colW = c => sh.colW[c] ?? sh.defColW;
    const rowH = r => sh.rows[r] ? (sh.rows[r].hidden ? 0 : sh.rows[r].h) : sh.defRowH;
    const spans = new Map(), covered = new Set();
    for (const m of sh.merges) {
        if (m.r1 > lastR || m.c1 > lastC) continue;
        spans.set(m.r1 * KEY + m.c1, m);
        for (let r = m.r1; r <= Math.min(m.r2, lastR); r++)
            for (let c = m.c1; c <= Math.min(m.c2, lastC); c++) if (r !== m.r1 || c !== m.c1) covered.add(r * KEY + c);
    }
    const headW = Math.max(32, String(lastR).length * 8 + 12), HEAD_H = 20;
    const leftOf = {}, tops = new Map();
    let width = headW, left = headW, top = HEAD_H;
    for (let c = 1; c <= lastC; c++) {
        if (!colW(c)) continue;
        width += colW(c);
        if (c <= sh.freezeC) { leftOf[c] = left; left += colW(c); }
    }
    for (let r = 1; r <= Math.min(sh.freezeR, lastR); r++) if (rowH(r)) { tops.set(r, top); top += rowH(r); }
    const yOf = new Float64Array(lastR + 2);  // y of each row below the frozen ones
    let y = 0;
    for (let r = 1; r <= lastR + 1; r++) { yOf[r] = y; if (r > sh.freezeR && r <= lastR) y += rowH(r); }
    sh.width = width;
    sh.stale = false;
    indexRules(sh, lastR);                    // conditional formats by row; their statistics are read again (SFM-320)
    return (sh.layout = {lastR, lastC, colW, rowH, spans, covered, leftOf, tops, headW, width, yOf, bodyH: y,
                         cols: [...Array(lastC).keys()].filter(i => colW(i + 1)).length});
}

// Only the rows from a to b (and the frozen ones) are drawn, the others are two empty rows of their height: a sheet
// of thousands of rows would otherwise cost Edge thousands of graphics layers (sticky row headings) and turn the page
// black. drawSheet() picks the rows around the view, the sheet's track() draws again while scrolling.
const ROW_MARGIN = 800;

function rowAt(sh, y) {
    const L = sh.layout;
    let lo = sh.freezeR + 1, hi = L.lastR;
    if (lo > hi) return L.lastR + 1;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (L.yOf[mid] <= y) lo = mid; else hi = mid - 1;
    }
    return lo;
}

function drawSheet(w, rt, top) {
    const sh = sheetOf(rt);
    if (!sh.layout || sh.stale) sheetLayout(sh);
    const L = sh.layout, viewH = rt.body.clientHeight / w.zoom || 1000;
    let a = rowAt(sh, top - ROW_MARGIN), b = Math.min(L.lastR, rowAt(sh, top + viewH + ROW_MARGIN));
    for (const m of sh.merges) {              // a merged cell is drawn whole, from its first row
        if (m.r1 < a && m.r2 >= a && m.r1 > sh.freezeR) a = m.r1;
        if (m.r1 <= b && m.r2 > b) b = Math.min(m.r2, L.lastR);
    }
    rt.range = {a, b};
    rt.body.innerHTML = `<div class="dd-sheetbox" style="zoom:${w.zoom}">${sheetHtml(sh, rt.book, a, b)}</div>`;
    if (rt.sel) cellTd(rt, rt.sel.k)?.classList.add('sel');
    markArea(rt);
    markSheet(w, rt);
}

function sheetHtml(sh, book, a, b) {
    const L = sh.layout;
    const font = book.fonts[0];
    const tableCss = [`width:${L.width}px`].concat(font ? [font.size && `font-size:${(font.size * PT).toFixed(2)}px`,
        font.name && `font-family:"${font.name.replace(/"/g, '')}",Calibri,Carlito,Arial,sans-serif`,
        font.color && `color:${font.color}`].filter(Boolean) : []).join(';');      // a fixed layout needs a fixed width
    const out = [`<table class="dd-sheet${sh.grid ? '' : ' nogrid'}" style="${tableCss}"><colgroup><col style="width:${L.headW}px">`];
    for (let c = 1; c <= L.lastC; c++) if (L.colW(c)) out.push(`<col style="width:${L.colW(c)}px">`);
    out.push('</colgroup><thead><tr><th class="dd-corner"></th>');
    for (let c = 1; c <= L.lastC; c++) {
        if (!L.colW(c)) continue;
        out.push(c in L.leftOf ? `<th class="fzc" style="left:${L.leftOf[c]}px">${colName(c)}</th>` : `<th>${colName(c)}</th>`);
    }
    out.push('</tr></thead><tbody>');
    const pad = h => h > 0 ? `<tr class="dd-pad" style="height:${h}px"><td colspan="${L.cols + 1}"></td></tr>` : '';
    const memo = new Map();
    for (let r = 1; r <= Math.min(sh.freezeR, L.lastR); r++) out.push(rowHtml(sh, book, r, sh.freezeR, memo));
    out.push(pad(L.yOf[Math.min(a, L.lastR + 1)]));
    for (let r = a; r <= b; r++) out.push(rowHtml(sh, book, r, b, memo));
    out.push(pad(L.bodyH - L.yOf[Math.min(b + 1, L.lastR + 1)]));
    out.push('</tbody></table>');
    return out.join('');
}

// One row of the sheet. Its cells' look (SFM-320): the table style below the cell's own format, the number format's
// colour, then the conditional formats; fill, data bar and diagonal lines as the background; each edge decided
// with the neighbour cell (sheet_look.js :: edgeCss), so both cells draw the same line. `memo` keeps what one
// drawing has worked out about a cell (its neighbours ask again).
function rowHtml(sh, book, r, upto, memo = new Map()) {
    const L = sh.layout, h = L.rowH(r);
    if (!h) return '';
    const top = L.tops.get(r), frozenRow = top !== undefined;
    const hasValue = k => { const cell = sh.cells.get(k); return !!cell && (cell.v !== null || !!cell.f); };
    const styleOf = s => cellStyle(book, s);
    const facts = (rr, cc) => cellFacts(book, sh, rr, cc, memo, styleOf);
    const nextC = (c, d) => { for (c += d; c >= 1 && c <= L.lastC + 1; c += d) if (L.colW(c)) return c; return null; };
    const nextR = (rr, d) => { for (rr += d; rr >= 1 && rr <= L.lastR + 1; rr += d) if (L.rowH(rr)) return rr; return null; };
    const near = (rr, cc) => (rr == null || cc == null ? null : facts(rr, cc));
    const out = [`<tr data-r="${r}" style="height:${h}px"><th${frozenRow ? ` style="top:${top}px;z-index:4"` : ''}>${r}</th>`];
    for (let c = 1; c <= L.lastC; c++) {
        const w = L.colW(c), k = r * KEY + c;
        if (!w || L.covered.has(k)) continue;
        const cell = sh.cells.get(k), m = L.spans.get(k);
        const F = facts(r, c), st = F.style;
        let [text, align, color] = cell ? cellText(cell, st, book) : ['', 'left'];
        const css = [], cls = [];
        if (F.tl) { const tf = {...F.tl.font}; if (st.explicitColor) delete tf.color; css.push(fontCss(tf)); }
        css.push(st.css);
        if (cell && cell.v === null && cell.f) { text = '=' + cell.f; align = 'left'; cls.push('fx'); }   // calculated by Excel
        let attrs = ` data-k="${k}"`;
        const hAlign = st.h && st.h !== 'general' ? ({centerContinuous: 'center', fill: 'left', distributed: 'center'}[st.h] || st.h) : align;
        if (hAlign !== 'left') css.push(`text-align:${hAlign}`);
        if (color) css.push(`color:${color}`);
        if (F.cf) css.push(fontCss(F.cf.font));
        css.push(backgroundCss(F));
        // the edges: a merged cell's right / bottom edge are those of its last column / row
        const r2 = m ? Math.min(m.r2, L.lastR) : r, c2 = m ? Math.min(m.c2, L.lastC) : c;
        const edges = {top: [F, near(nextR(r, -1), c)], left: [F, near(r, nextC(c, -1))],
                       right: [m ? facts(r, c2) : F, near(r, nextC(c2, 1))], bottom: [m ? facts(r2, c) : F, near(nextR(r2, 1), c)]};
        for (const s of ['top', 'right', 'bottom', 'left']) {
            const e = edgeCss(edges[s][0], edges[s][1], s);
            if (e) css.push(`border-${s}:${e}`);
        }
        if (m) {
            let rows = 0, cols = 0;
            for (let rr = m.r1; rr <= Math.min(m.r2, upto); rr++) if (L.rowH(rr)) rows++;
            for (let cc = m.c1; cc <= Math.min(m.c2, L.lastC); cc++) if (L.colW(cc)) cols++;
            if (rows > 1) attrs += ` rowspan="${rows}"`;
            if (cols > 1) attrs += ` colspan="${cols}"`;
        }
        if (frozenRow || c <= sh.freezeC) {
            cls.push('fz');
            if (frozenRow) css.push(`top:${top}px`);
            if (c <= sh.freezeC) css.push(`left:${L.leftOf[c]}px`);
            if (frozenRow && c <= sh.freezeC) css.push('z-index:2');
        }
        const comment = sh.comments.get(k);
        if (comment) { cls.push('cm'); attrs += ` title="${esc(comment)}"`; }
        const cf = F.cf;
        if (cf && ((cf.bar && cf.bar.hide) || (cf.icon && cf.icon.hide))) text = '';
        // the text: its parts in their own font (rich text), as written
        let inner = cell && cell.rich && typeof cell.v === 'string' && text === cell.v
            ? cell.rich.map(run => {
                const f = run.font, rc = [];
                if (f) {
                    rc.push(fontCss({b: f.b, i: f.i, u: f.u, strike: f.strike, color: f.color || undefined}));
                    if (f.size) rc.push(`font-size:${(f.size * PT).toFixed(2)}px`);
                    if (f.name) rc.push(`font-family:"${f.name.replace(/"/g, '')}",Calibri,Arial,sans-serif`);
                    if (f.va === 'superscript' || f.va === 'subscript') rc.push(`vertical-align:${f.va === 'superscript' ? 'super' : 'sub'};font-size:smaller`);
                }
                const style = rc.filter(Boolean).join(';');
                return style ? `<span style="${style}">${esc(run.t)}</span>` : esc(run.t);
            }).join('')
            : esc(text);
        if (cf && cf.icon) inner = `<span class="dd-icon" style="color:${cf.icon.color}">${esc(cf.icon.glyph)}</span>${inner}`;
        if (text && st.rot) {
            inner = `<span class="dd-rot" style="${rotationCss(st.rot)}">${inner}</span>`;
        } else if (text && st.wrap) {
            cls.push('wrap');
        } else if (text && !m && hAlign === 'left' && !(c <= sh.freezeC)) {
            // text runs on over the empty cells to its right, as in Excel
            let room = w;
            for (let cc = c + 1; cc <= L.lastC && room < 3000; cc++) {
                const kk = r * KEY + cc;
                if (hasValue(kk) || L.covered.has(kk) || L.spans.has(kk)) break;
                room += L.colW(cc);
            }
            if (room > w) { cls.push('ov'); inner = `<span style="width:${room - 4}px">${inner}</span>`; }
        }
        const style = css.filter(Boolean).join(';');
        out.push(`<td${cls.length ? ` class="${cls.join(' ')}"` : ''}${attrs}${style ? ` style="${style}"` : ''}>${inner}</td>`);
    }
    out.push('</tr>');
    return out.join('');
}

// ---------------------------------------------------------------- dropping files

let dragDepth = 0;
const hasFiles = e => !!e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
// Files from this PC (SFM-284): a setting of this PC, off by default in the workbench (data-local-files="0"); the
// standalone page has no setting and takes them. Off, a dropped file is not read -- and not left to the browser either
// (it would open the file in the tab, the same reading).
const LOCAL_FILES = stage.dataset.localFiles !== '0';
const LOCAL_OFF = 'Files from this PC are switched off on this PC (Settings > This PC) -- use "From Library…".';

function showDrop() {
    const drop = $('dd-drop');
    drop.innerHTML = '<div class="dd-drop-add" data-add="1">Drop here: add as new window(s)</div>' + desk.windows.map(w =>
        `<div class="dd-target" data-replace="${w.id}" style="left:${w.x * 100}%;top:${w.y * 100}%;width:${w.w * 100}%;height:${w.h * 100}%">`
        + `Drop here: replace “${esc(w.name)}”<br>(keeps place${w.locked ? ', lock' : ''} and zoom)</div>`).join('');
    drop.hidden = false;
}
function hideDrop() { dragDepth = 0; $('dd-drop').hidden = true; $('dd-drop').innerHTML = ''; }
// a drag that ended outside the page leaves no dragleave behind: the next mouse move clears the targets
document.addEventListener('mousemove', () => { if (!$('dd-drop').hidden) hideDrop(); });

// A document dragged from the Library list (SFM-357) gets the same targets -- also with files from this PC switched
// off (it is a Library document, not a file of this PC); dropped outside the desk it does nothing.
const deskDrag = e => hasFiles(e) || isLibDrag(e);
const dropAllowed = e => LOCAL_FILES || isLibDrag(e);
document.addEventListener('dragenter', e => {
    if (!deskDrag(e)) return;
    e.preventDefault();
    if (!dropAllowed(e)) return;
    if (dragDepth++ === 0) showDrop();
});
document.addEventListener('dragleave', e => {
    if (!deskDrag(e)) return;
    if (--dragDepth <= 0) hideDrop();
});
document.addEventListener('dragover', e => {
    if (!deskDrag(e)) return;
    e.preventDefault();
    const onDesk = !isLibDrag(e) || !!(e.target.closest && e.target.closest('#dd-stage'));
    e.dataTransfer.dropEffect = dropAllowed(e) && onDesk ? 'copy' : 'none';
    if (!dropAllowed(e)) return;
    const target = e.target.closest && e.target.closest('[data-replace], [data-add]');
    $('dd-drop').querySelectorAll('.over').forEach(el => { if (el !== target) el.classList.remove('over'); });
    if (target) target.classList.add('over');
});
document.addEventListener('drop', e => {
    if (isLibDrag(e)) {
        e.preventDefault();
        const id = e.dataTransfer.getData(LIB_DRAG);
        const onDesk = e.target.closest && e.target.closest('#dd-stage');
        const target = onDesk && e.target.closest('[data-replace]');
        hideDrop();
        if (onDesk && id) openFromSide([id], target ? +target.dataset.replace : null);
        return;
    }
    if (!hasFiles(e)) return;
    e.preventDefault();
    if (!LOCAL_FILES) { hideDrop(); status(LOCAL_OFF); return; }        // not read (SFM-284)
    const target = e.target.closest && e.target.closest('[data-replace]');
    const list = Array.from(e.dataTransfer.files);
    // the files' handles (Edge / Chrome), taken while the drop event lasts: Save can then write into the dropped file
    const jobs = Array.from(e.dataTransfer.items || []).filter(i => i.kind === 'file')
        .map(i => i.getAsFileSystemHandle ? i.getAsFileSystemHandle().catch(() => null) : null);
    hideDrop();
    Promise.all(jobs).then(handles => addFiles(list, target ? +target.dataset.replace : null,
                                               handles.filter(h => h && h.kind === 'file')));
});

// Keys for the active window: Ctrl + / Ctrl − / Ctrl 0 zoom it (instead of the browser page), Ctrl+S saves a sheet;
// copy / paste go to the selected cell of an active sheet
const activeWindow = () => desk.windows.find(o => o.id === activeId);
document.addEventListener('keydown', e => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    const w = activeWindow();
    if (!w || (e.target.closest && e.target.closest('input, textarea, select'))) return;
    if (e.key === '+' || e.key === '=') { e.preventDefault(); stepZoom(w, 1); }
    else if (e.key === '-') { e.preventDefault(); stepZoom(w, -1); }
    else if (e.key === '0') { e.preventDefault(); setZoom(w, 1); }
    else if (e.key.toLowerCase() === 's' && EDITABLE[w.kind]) { e.preventDefault(); saveFile(w); }
});
const sheetTarget = () => {
    const w = activeWindow(), rt = w && live.get(w.id);
    return rt && rt.book && rt.sel && !rt.editor && rt.body.contains(document.activeElement) ? rt : null;
};
document.addEventListener('copy', e => { const rt = sheetTarget(); if (rt && rt.onCopy) rt.onCopy(e); });
document.addEventListener('paste', e => { const rt = sheetTarget(); if (rt && rt.onPaste) rt.onPaste(e); });

// ---------------------------------------------------------------- notes in PDFs (SFM-271)
// As in the Library: sticky notes at a point and highlights of selected text with a comment, written into the PDF as
// real annotations (Acrobat shows them). The notes are read by pdf.js from the desk's copy (every markup annotation,
// also Acrobat's), drawn over the pages and listed in the window's 💬 panel. Writing is the app's (pdf_notes): a
// window from the Library writes into the Library's file (its routes) and shows the new file; any other PDF goes to
// /document-desk/api/pdf-notes and comes back with the change -- the window is then "changed" and 💾 saves it into the
// file. A note is named by pdf.js's object id ("12R"), which the app finds too.
// Links (SFM-300, 🔗): a link to a page of another PDF on the desk, written into the PDF as a real link to that file
// (GoToR: the file name -- for two Library documents the path from one to the other -- and the page). Clicked (also in
// the standalone Desk) it brings that PDF's window to the front at the page; a PDF not on the desk is opened from the
// Library when it is there.

const NOTE_LABEL = {text: 'Note', highlight: 'Highlight', freetext: 'Text box', underline: 'Underline', strikeout: 'Strike-out',
    squiggly: 'Squiggly', square: 'Rectangle', circle: 'Circle', ink: 'Drawing', stamp: 'Stamp', line: 'Line',
    polygon: 'Polygon', polyline: 'Polyline', caret: 'Caret', fileattachment: 'Attachment', link: 'Link'};

// A link to another file (GoToR) as pdf.js reports it: unsafeUrl = "<file>#<destination>", a page's destination
// '[index,{"name":"Fit"}]' (0 = the first page). A web link (a scheme such as https:) or a place in the same PDF is no note.
function fileLink(a) {
    if (a.subtype !== 'Link' || typeof a.unsafeUrl !== 'string' || a.dest) return null;
    const raw = a.unsafeUrl, cut = raw.indexOf('#');
    const file = (cut < 0 ? raw : raw.slice(0, cut)).trim().replace(/\\/g, '/');
    if (!file || /^[a-z][a-z0-9+.-]+:/i.test(file) || !/\.pdf$/i.test(file)) return null;
    let page = null;
    if (cut >= 0) {
        try {
            const d = JSON.parse(raw.slice(cut + 1));
            if (Array.isArray(d) && Number.isInteger(d[0]) && d[0] >= 0) page = d[0] + 1;
        } catch { /* a named place in the other file */ }
    }
    return {file, page};
}
const fileName = path => path.split('/').pop();
const OBJECT_KEY = /^\d+R\d*$/;
const pdfDate = s => {
    const d = /^D:(\d{4})(\d{2})(\d{2})(\d{2})?(\d{2})?/.exec(s || '');
    return d ? `${d[1]}-${d[2]}-${d[3]}` + (d[4] ? ` ${d[4]}:${d[5] || '00'}` : '') : '';
};
const rgbHex = c => c && c.length >= 3 ? '#' + [...c].slice(0, 3).map(v => Math.round(v).toString(16).padStart(2, '0')).join('') : '#ffd633';
const quadRect = q => [Math.min(q[0], q[2], q[4], q[6]), Math.min(q[1], q[3], q[5], q[7]),
                       Math.max(q[0], q[2], q[4], q[6]), Math.max(q[1], q[3], q[5], q[7])];
function viewRect(vp, rect) {
    const [x1, y1, x2, y2] = vp.convertToViewportRectangle(rect);
    return {left: Math.min(x1, x2), top: Math.min(y1, y2), width: Math.abs(x2 - x1), height: Math.abs(y2 - y1)};
}

function loadNotes(w, rt, pdf) {
    rt.notesLoading = (async () => {
        const notes = [];
        try {
            for (let i = 1; i <= Math.min(pdf.numPages, 3000); i++) {
                const annots = await (await pdf.getPage(i)).getAnnotations();
                if (rt.pdf !== pdf) return;                 // closed or replaced meanwhile
                for (const a of annots) {
                    const link = fileLink(a);
                    if (!link && !MARKUP.has(a.subtype)) continue;
                    const q = a.quadPoints ? Array.from(a.quadPoints) : [];
                    notes.push({key: a.id || '', page: i, kind: link ? 'link' : a.subtype.toLowerCase(), target: link,
                        rect: a.rect ? Array.from(a.rect) : [],
                        quads: Array.from({length: Math.floor(q.length / 8)}, (_, k) => q.slice(k * 8, k * 8 + 8)),
                        text: (a.contentsObj && a.contentsObj.str) || '', author: (a.titleObj && a.titleObj.str) || '',
                        date: pdfDate(a.modificationDate || a.creationDate), color: rgbHex(a.color), replyTo: a.inReplyTo || null});
                }
            }
        } catch (e) { console.warn('Document Desk: notes', e); }
        if (rt.pdf !== pdf) return;
        rt.notes = notes;
        if (rt.activeNote && !notes.some(n => n.key === rt.activeNote)) rt.activeNote = null;
        redrawMarks(rt);
        renderNotes(w, rt);
        paint(w);
    })();
    return rt.notesLoading;
}

function drawMarks(rt, n) {
    const p = rt.pages && rt.pages[n];
    if (!p || !p.marks || !p.viewport) return;
    const html = [], box = r => `left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px;`;
    for (const note of rt.notes) {
        if (note.page !== n) continue;
        const act = rt.activeNote && rt.activeNote === note.key ? ' active' : '';
        const tip = esc(`${note.author ? note.author + ': ' : ''}${note.text || '(no comment)'}`);
        const key = esc(note.key);
        if (note.kind === 'link') {                       // SFM-300: underlined text or an arrow icon, click follows
            const t = esc(linkTip(note));
            if (note.quads.length) for (const q of note.quads)
                html.push(`<div class="dd-mark link ul${act}" data-key="${key}" title="${t}" style="${box(viewRect(p.viewport, quadRect(q)))}border-color:${note.color}"></div>`);
            else if (note.rect.length === 4) {
                const r = viewRect(p.viewport, note.rect), size = Math.max(14, Math.min(r.width, r.height) || 20 * p.viewport.scale);
                html.push(`<div class="dd-mark link icon${act}" data-key="${key}" title="${t}" style="left:${r.left}px;top:${r.top}px;width:${size}px;height:${size}px;background:${note.color}"></div>`);
            }
        } else if (['highlight', 'underline', 'strikeout', 'squiggly'].includes(note.kind) && note.quads.length) {
            const hl = note.kind === 'highlight';
            for (const q of note.quads)
                html.push(`<div class="dd-mark ${hl ? 'hl' : 'ul'}${act}" data-key="${key}" title="${tip}" style="${box(viewRect(p.viewport, quadRect(q)))}${hl ? 'background' : 'border-color'}:${note.color}"></div>`);
        } else if (note.kind === 'text' && note.rect.length === 4) {
            const r = viewRect(p.viewport, note.rect), size = Math.max(14, Math.min(r.width, r.height) || 20 * p.viewport.scale);
            html.push(`<div class="dd-mark icon${act}" data-key="${key}" title="${tip}" style="left:${r.left}px;top:${r.top}px;width:${size}px;height:${size}px;background:${note.color}"></div>`);
        } else if (note.rect.length === 4) {
            html.push(`<div class="dd-mark box${act}" data-key="${key}" title="${tip}" style="${box(viewRect(p.viewport, note.rect))}border-color:${note.color}"></div>`);
        }
    }
    p.marks.innerHTML = html.join('');
}

function redrawMarks(rt) { (rt.pages || []).forEach((p, n) => { if (p) drawMarks(rt, n); }); }

function renderNotes(w, rt) {
    const box = rt.notesBox;
    if (box && w.kind === 'word' && w.notesOpen && rt.word) { renderWordComments(w, rt); return; }   // SFM-387
    if (!box || w.kind !== 'pdf' || !w.notesOpen) return;
    const notes = [...rt.notes].sort((a, b) => a.page - b.page || (b.rect[3] || 0) - (a.rect[3] || 0));
    const color = desk.noteColor || 'yellow';
    const canWrite = NOTES_ON && !rt.locked;
    const one = n => `<div class="dd-note${n.replyTo ? ' reply' : ''}${rt.activeNote && rt.activeNote === n.key ? ' active' : ''}" data-key="${esc(n.key)}" style="--c:${n.color}">
        <div class="meta"><span>p. ${n.page}</span><span>${esc(n.replyTo ? 'Reply' : NOTE_LABEL[n.kind] || n.kind)}</span><span class="grow"></span><span>${esc(n.author)}</span><span>${esc(n.date)}</span></div>
        ${n.kind === 'link' ? `<div class="target">→ ${esc(targetLabel(n.target))}</div>` : ''}
        <div class="text${n.text ? '' : ' empty'}">${n.text ? esc(n.text) : '(no comment)'}</div>`
        + (n.kind === 'link' || (canWrite && OBJECT_KEY.test(n.key)) ? '<div class="acts">'
            + (n.kind === 'link' ? '<button type="button" data-note-act="open">Open</button>' : '')
            + (canWrite && OBJECT_KEY.test(n.key) ? '<button type="button" class="secondary" data-note-act="edit">Edit</button><button type="button" class="secondary" data-note-act="delete">Delete</button>' : '')
            + '</div>' : '')
        + '</div>';
    box.innerHTML = `<div class="dd-notes-head"><b>Notes (${notes.length})</b>`
        + (canWrite ? `<select class="dd-note-color" title="Colour of new notes and highlights">${Object.keys(NOTE_COLORS).map(c =>
            `<option value="${c}"${c === color ? ' selected' : ''}>${c}</option>`).join('')}</select>` : '') + '</div>'
        + (rt.locked ? `<div class="dd-notes-none dd-locked">${LOCKED_TEXT}${NOTES_ON && rt.pwLocked
            ? '<br><button type="button" class="dd-unlock" title="The window then shows a copy without the password -- 💾 saves it as a new file (from the Library: saved next to the file there)">Save a copy without password</button>' : ''}</div>` : '')
        + (notes.length ? notes.map(one).join('') : `<div class="dd-notes-none">${canWrite
            ? 'No notes yet. 🖍 highlights text you select, 📝 puts a note where you click, 🔗 links to a page of another PDF on the desk -- written into the PDF, so Acrobat shows them too.'
            : 'No notes in this PDF.'}</div>`)
        + (rt.locked ? '' : NOTES_ON ? (w.libId ? `<div class="dd-notes-none">Written into the Library's file (${esc(w.libId)}).</div>` : '')
            : '<div class="dd-notes-none">Shown here; writing notes needs the Integrity Workbench app.</div>');
}

// SFM-387: the Word document's comments in the window's list (read only -- they belong to the Word file)
function renderWordComments(w, rt) {
    const list = rt.word.commentList || [];
    const authors = [...new Set(list.map(c => c.author))];
    const one = c => `<div class="dd-note dd-wcomment${c.depth ? ' reply' : ''}${c.done ? ' done' : ''}${rt.activeComment === c.id ? ' active' : ''}"
        data-cid="${esc(c.id)}" style="--c:${AUTHOR_COLOURS[authors.indexOf(c.author) % AUTHOR_COLOURS.length]}${c.depth > 1 ? `;margin-left:${14 * c.depth}px` : ''}"
        title="${c.node ? 'Show the commented passage' : ''}">
        <div class="meta"><span>${esc(c.depth ? 'Reply' : 'Comment')}</span>${c.done ? '<span class="dd-done">resolved</span>' : ''}<span class="grow"></span>
            <span>${esc(c.author)}</span><span>${esc(wordDate(c.date))}</span></div>
        ${c.passage && !c.depth ? `<div class="quote">“${esc(c.passage.length > 160 ? c.passage.slice(0, 160) + '…' : c.passage)}”</div>` : ''}
        <div class="text${c.text ? '' : ' empty'}">${c.text ? esc(c.text) : '(empty comment)'}</div></div>`;
    rt.notesBox.innerHTML = `<div class="dd-notes-head"><b>Comments (${list.length})</b></div>`
        + (list.length ? list.map(one).join('') : '<div class="dd-notes-none">No comments in this document.</div>')
        + `<div class="dd-notes-none">From the Word file${w.markup ? '' : ' -- Markup (✎) shows them in the text'}.</div>`;
}

function showWordComment(w, rt, id) {
    const c = (rt.word.commentList || []).find(x => x.id === id);
    if (!c) return;
    rt.activeComment = id;
    if (!w.markup) toggleMarkup(w);
    renderNotes(w, rt);
    const el = c.node && (c.node.nextElementSibling || c.node.parentElement);
    if (el) {
        el.scrollIntoView({block: 'center', behavior: 'smooth'});
        el.classList.add('dd-cflash');
        setTimeout(() => el.classList.remove('dd-cflash'), 1200);
    }
}

const LOCKED_TEXT = "Protected PDF (password or restrictions): its notes are shown, but new notes can't be written into it (the file stays as it is).";

function setNoteTool(w, tool) {
    const rt = live.get(w.id);
    if (!rt || w.kind !== 'pdf' || !NOTES_ON) return;
    if (rt.locked) { rt.noteTool = null; paint(w); status(LOCKED_TEXT, true); return; }
    rt.noteTool = rt.noteTool === tool ? null : tool;
    paint(w);
    status({note: 'Click on the page where the note goes (📝 again or Esc: off).',
            highlight: 'Select text on the page: the highlight is made when you let go (🖍 again or Esc: off).',
            link: 'Click on the page where the link goes, or select text; then choose the PDF on the desk it goes to and the page (🔗 again or Esc: off).'}[rt.noteTool] || '');
}

// ---- links (SFM-300)

function targetLabel(t) {
    return t ? fileName(t.file) + (t.page ? ` p. ${t.page}` : '') : '?';
}

function linkTip(note) {
    return `Link to ${targetLabel(note.target)}${note.text ? ' -- ' + note.text : ''} (click to open)`;
}

// The page a PDF window shows (a third down its view), 1 when it isn't open yet
function shownPage(w) {
    const rt = live.get(w.id);
    if (rt && pdfViewer.ready(rt)) return pdfViewer.pageAt(rt, rt.body.scrollTop + rt.body.clientHeight / 3);
    return (w.view && w.view.page) || 1;
}

// Brings the window to the front at the page
function showPdfPage(w, page) {
    activate(w);
    const rt = live.get(w.id);
    if (rt && pdfViewer.ready(rt)) {
        const p = rt.pages[Math.max(1, Math.min(page, rt.pages.length - 1))];
        rt.body.scrollTop = p.div.offsetTop - 6;
        pdfViewer.track(w, rt);
    } else w.view = {page, frac: 0, left: 0};
    rt.el.classList.remove('dd-flash');
    void rt.el.offsetWidth;
    rt.el.classList.add('dd-flash');
}

async function followLink(w, rt, key) {
    const note = rt.notes.find(n => n.key === key), t = note && note.target;
    if (!t) return;
    const name = fileName(t.file);
    const other = desk.windows.find(o => o !== w && o.kind === 'pdf' && o.name.toLowerCase() === name.toLowerCase());
    if (other) { showPdfPage(other, t.page || 1); status(`${other.name}${t.page ? ', page ' + t.page : ''}.`); return; }
    if ($('dd-lib') && await openLinkFromLibrary(w, t)) return;
    status(`“${name}” is not on the desk${$('dd-lib') ? ` and not in ${SRC}` : ''} -- open it (${LOCAL_FILES ? 'Add files…' : ''}`
        + `${LOCAL_FILES && $('dd-lib') ? ' or ' : ''}${$('dd-lib') ? FROM_SRC : ''}) and click the link again.`, true);
}

// The linked PDF from the Library (or the folders of this PC, SFM-485) as a new window at the page: for a link in a
// Library document by its path from that document's folder, otherwise the one Library PDF of that file name. False
// when the Library has none.
async function openLinkFromLibrary(w, t) {
    let docs;
    try { docs = (await readLibrary()).filter(d => d.kind === 'pdf'); } catch { return false; }
    const src = docKey(w) && docs.find(d => d.id === docKey(w));
    // by the path inside the source's library folder (SFM-304: several folders -- same folder only)
    const dir = src ? src.path.replace(/[^/]*$/, '') : '';
    const want = src ? resolvePath(dir, t.file).toLowerCase() : null;
    const named = docs.filter(d => d.name.toLowerCase() === fileName(t.file).toLowerCase());
    const doc = (want && docs.find(d => (d.root || '') === (src.root || '') && d.path.toLowerCase() === want))
        || (named.length === 1 ? named[0] : null);
    if (!doc) return false;
    status(`Opening ${doc.name} from ${SRC}…`);
    try {
        const file = await libFile(doc);
        file.view = {page: t.page || 1, frac: 0, left: 0};
        await addFiles([file]);
        status(`${doc.name}${t.page ? ', page ' + t.page : ''} -- from ${SRC}.`);
        return true;
    } catch (e) {
        status(`${doc.name} not loaded from ${SRC}: ${e.message}.`, true);
        return true;
    }
}

// The editor of a new link on page p at (left, top): the PDF window it goes to, its page (that window's shown page to
// start with), a comment. Resolves with {wid, page, text}, or null.
function linkEditor(w, parent, left, top, title) {
    const others = desk.windows.filter(o => o !== w && o.kind === 'pdf');
    if (!others.length) {
        status('Open the PDF the link goes to on the desk first (scrolled to its page) -- then 🔗 again.', true);
        return Promise.resolve(null);
    }
    document.querySelectorAll('.dd-editor').forEach(e => e.remove());
    const ed = document.createElement('div');
    ed.className = 'dd-editor dd-link-editor';
    ed.style.left = Math.max(0, Math.min(left, parent.clientWidth - 290)) + 'px';
    ed.style.top = Math.max(0, top) + 'px';
    const pick = others.find(o => o.id === desk.lastLinkWindow) || [...others].sort((a, b) => b.z - a.z)[0];
    ed.innerHTML = `<div class="ttl">${esc(title)}</div>
        <select data-f="win" size="${Math.min(5, Math.max(2, others.length))}">${others.map(o =>
            `<option value="${o.id}"${o === pick ? ' selected' : ''}>${esc(o.name)}</option>`).join('')}</select>
        <div class="row"><label>Page <input type="number" data-f="page" min="1" value="${shownPage(pick)}"></label></div>
        <textarea data-f="text" placeholder="Comment (optional)"></textarea>
        <div class="row"><span class="hint">Ctrl+Enter saves</span><button type="button" class="secondary" data-ed="cancel">Cancel</button><button type="button" data-ed="save">Save</button></div>`;
    for (const ev of ['pointerdown', 'mouseup', 'click']) ed.addEventListener(ev, e => e.stopPropagation());
    parent.appendChild(ed);
    const f = name => ed.querySelector(`[data-f=${name}]`);
    f('win').addEventListener('change', () => { const o = byId(+f('win').value); if (o) f('page').value = shownPage(o); });
    f('page').focus();
    f('page').select();
    return new Promise(resolve => {
        const done = ok => {
            const value = ok ? {wid: +f('win').value, page: +f('page').value || 0, text: f('text').value} : null;
            if (value && value.page < 1) { status('The page is 1 or more.', true); return; }
            ed.remove();
            resolve(value);
        };
        ed.querySelector('[data-ed=save]').onclick = () => done(true);
        ed.querySelector('[data-ed=cancel]').onclick = () => done(false);
        ed.addEventListener('keydown', e => {
            e.stopPropagation();
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); done(true); }
            else if (e.key === 'Escape') { e.preventDefault(); done(false); }
        });
    });
}

// The link's target as the app writes it: between two Library documents by identifier (the app writes the path from
// one to the other), otherwise the other PDF's file name
function linkTarget(w, other, page) {
    return w.libId && other.libId ? {doc: other.libId, page} : {file: other.name, page};
}

async function addLinkAt(w, rt, n, e) {
    const p = rt.pages[n];
    if (!p || !p.viewport) return;
    const r = p.div.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
    const [px, py] = p.viewport.convertToPdfPoint(x, y);
    const value = await linkEditor(w, p.div, x + 6, y + 6, 'New link to a page of another PDF');
    const other = value && byId(value.wid);
    if (!other) return;
    desk.lastLinkWindow = other.id;
    await writeNote(w, rt, {action: 'add', page: n, kind: 'link', text: value.text, color: desk.noteColor || 'yellow',
                            point: [px, py], target: linkTarget(w, other, value.page)});
}

async function linkSelection(w, rt) {
    const quads = selectionQuads(rt), pages = Object.keys(quads).map(Number).filter(n => quads[n].length);
    if (!pages.length) return;
    const marked = window.getSelection().toString().trim();
    const last = pages[pages.length - 1], p = rt.pages[last];
    const v = viewRect(p.viewport, quadRect(quads[last][quads[last].length - 1]));
    window.getSelection().removeAllRanges();
    const value = await linkEditor(w, p.div, v.left + v.width - 280, v.top + v.height + 6,
        `Link${marked ? ': “' + (marked.length > 40 ? marked.slice(0, 40) + '…' : marked) + '”' : ''}`);
    const other = value && byId(value.wid);
    if (!other) return;
    desk.lastLinkWindow = other.id;
    for (const n of pages)
        if (!await writeNote(w, rt, {action: 'add', page: n, kind: 'link', text: value.text, color: desk.noteColor || 'yellow',
                                     quads: quads[n], target: linkTarget(w, other, value.page)})) return;
}

function showNote(w, rt, key, scrollPage) {
    rt.activeNote = key;
    if (!w.notesOpen) { w.notesOpen = true; paint(w); saveSoon(); }
    renderNotes(w, rt);
    redrawMarks(rt);
    const item = rt.notesBox.querySelector(`.dd-note[data-key="${CSS.escape(key)}"]`);
    if (item) rt.notesBox.scrollTop = item.offsetTop - rt.notesBox.clientHeight / 3;
    const note = rt.notes.find(n => n.key === key), p = note && rt.pages && rt.pages[note.page];
    if (!scrollPage || !p) return;
    const r = note.rect.length === 4 ? note.rect : note.quads.length ? quadRect(note.quads[0]) : null;
    const y = !r ? 0 : p.viewport ? viewRect(p.viewport, r).top : (1 - r[3] / rt.sizes[note.page][1]) * p.div.offsetHeight;
    rt.body.scrollTop = p.div.offsetTop + y - rt.body.clientHeight / 3;
}

// SFM-470: "AI…" beside Cancel / Save -- the proposal replaces the text in the editor (saved with Save as usual)
function rewordButton(ta, about = {}) {
    if (!AI_ON || !window.RewordDialog) return null;
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'secondary'; b.dataset.ed = 'reword'; b.textContent = 'AI…';
    b.title = 'Reword the note with AI (checked by the program; nothing changes until you accept)';
    b.onclick = e => {
        e.stopPropagation();
        window.RewordDialog.forNote({ text: ta.value, document: about.document || '', page: about.page ?? null,
                                      onAccept: after => { ta.value = after; ta.focus(); } });
    };
    return b;
}

// ---- Reword with AI for a sheet cell (SFM-489, user 2026-12-17: "add AI Reword functionality to the excel sheet
// editor in document desk"): the selected cell's text through the reword dialog (plugin "ai"); Accept writes it into
// the cell as text (never a formula / number, whatever the AI wrote) as one step to undo -- the window is then
// changed, 💾 saves; the dialog logs it in the project. Only cells holding a text, never a formula.
function rewordProblem(rt) {
    if (!rt.sel) return 'Select the cell whose text the AI shall reword first.';
    const sh = sheetOf(rt), {k} = rt.sel, cell = sh.cells.get(k);
    return lockedReason(sh, k) || (cell && cell.f ? 'This cell holds a formula -- only a text can be reworded.' : '')
        || (!cell || typeof cell.v !== 'string' || !cell.v.trim() || cell.num ? 'Only a cell holding a text can be reworded.' : '');
}

function rewordCell(w) {
    const rt = live.get(w.id);
    if (!AI_ON || !rt || !rt.book) return;
    if (!window.RewordDialog) { status('The AI dialog is not loaded -- reload the page.', true); return; }
    commitEdit(w, rt);
    const why = rewordProblem(rt);
    if (why) { status(why, true); return; }
    const sheet = rt.sheet, sh = sheetOf(rt), {k, r, c} = rt.sel, cell = sh.cells.get(k);
    const before = cell.v, ref = colName(c) + r;
    window.RewordDialog.forCell({
        text: before, document: w.libId || w.name, sheet: sh.name, cell: ref,
        onAccept: after => {
            const now = live.get(w.id) === rt && rt.book && rt.sheet === sheet ? sheetOf(rt).cells.get(k) : null;
            if (!now || now.v !== before || now.f) throw new Error(`${ref} has changed since the proposal was made -- ask again.`);
            writeCells(w, rt, [[r, c, after]], true);
            selectCell(w, rt, k, true);
            status(`${ref}: the AI's wording is in the cell -- 💾 saves it into the file, Ctrl+Z takes it back.`);
        },
    });
}

// ---- Ask the AI about a PDF (SFM-490, user 2026-12-17: "also add an ask AI about the document function for pdf
// viewer in document desk" -> "it should add references about where in the pdf it found the information"): a panel on
// the right of the window; the page texts (the search's pdfText()) go to POST /api/model-chat/ask-document (plugin
// "ai", only with data-ai: never in the standalone), the program picks the passages, the AI answers with [p. N: "words"]
// references, the program checks them (doc_ask.check()) and a click on one goes to the page and marks the words.
// Nothing is stored; the answer is marked [AI-GENERATED -- review required].
function toggleAsk(w) {
    const rt = live.get(w.id);
    if (!rt || w.kind !== 'pdf') return;
    if (rt.askOpen) { closeAsk(rt); paint(w); return; }
    rt.askOpen = true;
    if (!rt.askBox.firstChild) buildAsk(w, rt);
    paint(w);
    rt.askBox.querySelector('.dd-ask-q').focus();
}

// clear: a new document in the window -- the question and the answer go too
function closeAsk(rt, clear = false) {
    if (!rt) return;
    if (rt.askCtl) rt.askCtl.abort();
    rt.askCtl = null;
    rt.askOpen = false;
    rt.askMark = null;
    (rt.pages || []).forEach((p, n) => { if (p) markAsk(rt, n); });
    if (clear && rt.askBox) rt.askBox.replaceChildren();
}

function buildAsk(w, rt) {
    const box = rt.askBox;
    box.innerHTML = `<div class="dd-notes-head"><b>Ask AI about this PDF</b><button type="button" class="secondary" data-ask="close" title="Close">✕</button></div>
        <textarea class="dd-ask-q" maxlength="500" placeholder="A question about this document (Enter asks, Shift+Enter = new line)"></textarea>
        <div class="row"><button type="button" data-ask="go">Ask</button><button type="button" class="secondary" data-ask="stop" hidden>Stop</button><button type="button" class="secondary" data-ask="copy" hidden>Copy</button></div>
        <div class="dd-ask-status"></div><div class="dd-ask-tag" hidden></div><div class="dd-ask-answer"></div><div class="dd-ask-check" hidden></div>`;
    for (const t of ['pointerdown', 'mouseup', 'click']) box.addEventListener(t, e => e.stopPropagation());
    const q = box.querySelector('.dd-ask-q');
    q.addEventListener('keydown', e => {
        e.stopPropagation();                               // the desk's keys (search, page keys) stay out of the field
        if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); askDocument(w, rt); }
        else if (e.key === 'Escape') { e.preventDefault(); closeAsk(rt); paint(w); }
    });
    box.querySelector('[data-ask=close]').onclick = () => { closeAsk(rt); paint(w); };
    box.querySelector('[data-ask=go]').onclick = () => askDocument(w, rt);
    box.querySelector('[data-ask=stop]').onclick = () => { if (rt.askCtl) rt.askCtl.abort(); };
    box.querySelector('[data-ask=copy]').onclick = async () => {
        try {
            await navigator.clipboard.writeText(`${box.querySelector('.dd-ask-tag').textContent}\n${box.querySelector('.dd-ask-answer').textContent}`);
            askStatus(rt, 'Copied.');
        } catch (e) { askStatus(rt, 'Copying failed: ' + e.message, true); }
    };
}

function askStatus(rt, text, bad = false) {
    const el = rt.askBox.querySelector('.dd-ask-status');
    if (!el) return;
    el.textContent = text;
    el.classList.toggle('bad', bad);
}

async function askDocument(w, rt) {
    const box = rt.askBox, question = box.querySelector('.dd-ask-q').value.trim();
    if (!question) { askStatus(rt, 'Type a question first.', true); return; }
    if (!rt.pdf) { askStatus(rt, rt.el.dataset.state === 'locked' ? 'Enter the PDF\'s password first.' : 'The PDF is not open yet.', true); return; }
    if (rt.askCtl) rt.askCtl.abort();
    const ctl = rt.askCtl = new AbortController(), mine = () => rt.askCtl === ctl;
    const answer = box.querySelector('.dd-ask-answer'), tag = box.querySelector('.dd-ask-tag'), check = box.querySelector('.dd-ask-check');
    answer.replaceChildren();
    tag.hidden = check.hidden = true;
    box.querySelector('[data-ask=copy]').hidden = true;
    box.querySelector('[data-ask=stop]').hidden = false;
    box.querySelector('[data-ask=go]').disabled = true;
    rt.askMark = null;
    rt.pages.forEach((p, n) => { if (p) markAsk(rt, n); });
    let text = '';
    try {
        const pages = await pdfText(rt, (i, n) => { if (!mine()) return false; if (i % 10 === 1) askStatus(rt, `Reading the text … p. ${i} / ${n}`); });
        if (!pages || !mine()) return;
        askStatus(rt, 'The program chooses the passages for the AI …');
        const page = +(rt.head.querySelector('.dd-pageno')?.dataset.page) || null;
        const resp = await fetch('/api/model-chat/ask-document', {
            method: 'POST', headers: {'Content-Type': 'application/json'}, signal: ctl.signal,
            body: JSON.stringify({name: w.name, question, page, pages: pages.slice(1).map(p => p ? p.text : '')})});
        if (!resp.ok) throw new Error((await resp.json().catch(() => ({}))).error || resp.statusText);
        const reader = resp.body.getReader(), decoder = new TextDecoder();
        let buffer = '';
        while (true) {
            const {value, done} = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, {stream: true});
            let nl;
            while ((nl = buffer.indexOf('\n')) >= 0) {
                const line = buffer.slice(0, nl);
                buffer = buffer.slice(nl + 1);
                if (!line.trim() || !mine()) continue;
                const ev = JSON.parse(line);
                if (ev.type === 'context') {
                    tag.hidden = false;
                    tag.textContent = `[AI-GENERATED -- review required] answered by ${ev.model}`;
                    tag.title = `Given to the AI: ${pageList(ev.pages)} of ${ev.of} (${ev.by_words
                        ? 'the passages sharing the most words with the question'
                        : 'no word of the question is in the PDF: the current page and the pages from the start'})`;
                    askStatus(rt, `The AI (${ev.model}) reads ${pageList(ev.pages)} of ${ev.of} …`);
                } else if (ev.type === 'token') {
                    text += ev.text;
                    answer.textContent = text;
                } else if (ev.type === 'done') {
                    showAnswer(w, rt, text, ev.check);
                    askStatus(rt, `Done${ev.total_s ? ' in ' + ev.total_s + ' s' : ''}. ${tag.title}.`);
                    box.querySelector('[data-ask=copy]').hidden = false;
                } else if (ev.type === 'error') askStatus(rt, ev.message, true);
            }
        }
    } catch (e) {
        if (e.name === 'AbortError') askStatus(rt, text ? 'Stopped -- the references were not checked.' : 'Stopped.');
        else askStatus(rt, e.message, true);
    } finally {
        if (mine()) {
            rt.askCtl = null;
            box.querySelector('[data-ask=stop]').hidden = true;
            box.querySelector('[data-ask=go]').disabled = false;
        }
    }
}

function pageList(pages) {
    if (!pages || !pages.length) return 'no page';
    const runs = [];
    for (const n of pages) {
        const last = runs[runs.length - 1];
        if (last && n === last[1] + 1) last[1] = n; else runs.push([n, n]);
    }
    return (pages.length === 1 ? 'p. ' : 'pp. ') + runs.map(([a, b]) => a === b ? a : `${a}–${b}`).join(', ');
}

// The answer with its references as links (checked ones plain, the others red with the reason below)
function showAnswer(w, rt, text, check) {
    const box = rt.askBox, answer = box.querySelector('.dd-ask-answer'), out = [];
    let at = 0;
    for (const ref of (check && check.refs) || []) {
        if (ref.start < at) continue;
        out.push(document.createTextNode(text.slice(at, ref.start)));
        const cite = document.createElement('span');
        cite.className = 'dd-ask-cite' + (ref.ok ? '' : ' bad');
        cite.append('[');
        const link = (label, n, found) => {
            const a = document.createElement('a');
            a.href = '#';
            a.textContent = label;
            a.dataset.page = n;
            a.title = found ? `p. ${found.page}: the quoted words, checked -- click to show them` : `Go to p. ${n}`;
            a.onclick = e => { e.preventDefault(); goAskRef(w, rt, n, found); };
            return a;
        };
        ref.pages.forEach((n, j) => {
            if (j) cite.append(', ');
            cite.append(link(`p. ${n}`, n, ref.found && ref.found.page === n ? ref.found : null));
        });
        if (ref.quote) {
            cite.append(': ');
            const q = ref.found ? link(`“${ref.quote}”`, ref.found.page, ref.found) : document.createElement('q');
            if (!ref.found) { q.textContent = ref.quote; q.title = 'Not found word for word in the PDF'; }
            q.classList.add('quote');
            cite.append(q);
        }
        cite.append(']');
        out.push(cite);
        at = ref.end;
    }
    out.push(document.createTextNode(text.slice(at)));
    answer.replaceChildren(...out);
    const el = box.querySelector('.dd-ask-check');
    el.hidden = !check;
    if (!check) return;
    const quoted = check.refs.filter(r => r.found).length;
    el.className = 'dd-ask-check ' + (check.ok ? 'ok' : 'bad');
    el.innerHTML = check.ok
        ? `Checked by the program: ${check.refs.length} reference(s), each to a page given to the AI`
          + (quoted ? `; ${quoted} quote(s) found word for word in the PDF.` : '.')
        : `Checked by the program: ${check.findings.length} problem(s) -- read the answer with care.<ul>`
          + check.findings.map(f => `<li>${esc(f.message)}</li>`).join('') + '</ul>';
}

// To the page of a reference; a checked quote is marked there (its text-layer items) until the next question / close
function goAskRef(w, rt, n, found) {
    if (!rt.pages || !rt.pages[n]) return;
    if (w.min) restore(w);
    activate(w);
    remember(w, rt);
    const p = rt.pages[n], pg = rt.textCache && rt.textCache.pages[n];
    rt.askMark = found ? {page: n, start: found.start, end: found.end} : null;
    let y = 0;
    if (found && pg) {
        const item = Math.max(0, upperBound(pg.starts, found.start) - 1);
        y = Math.max(0, (pg.ys[item] || 0) * p.div.offsetHeight - rt.body.clientHeight / 3);
    }
    goToPage(w, rt, n, y);
    rt.pages.forEach((q, i) => { if (q) markAsk(rt, i); });
}

// The marked quote on a drawn page: boxes over its text-layer items, in a layer of its own (drawMarks() rewrites
// .dd-marks); drawn again whenever the page is (zoom, scrolled back into view)
function markAsk(rt, n) {
    const p = rt.pages && rt.pages[n];
    if (!p) return;
    p.div.querySelectorAll('.dd-askmarks').forEach(m => m.remove());
    const m = rt.askMark, pg = rt.textCache && rt.textCache.pages[n];
    if (!m || m.page !== n || !p.layer || !pg) return;
    const layer = document.createElement('div'), b = p.div.getBoundingClientRect(), divs = p.layer.textDivs;
    layer.className = 'dd-askmarks';
    for (let i = Math.max(0, upperBound(pg.starts, m.start) - 1); i < pg.starts.length && pg.starts[i] < m.end; i++) {
        const r = divs[i] && divs[i].getBoundingClientRect();
        if (!r || r.width < 1) continue;
        const el = document.createElement('div');
        el.className = 'dd-askmark';
        Object.assign(el.style, {left: r.left - b.left + 'px', top: r.top - b.top + 'px', width: r.width + 'px', height: r.height + 'px'});
        layer.appendChild(el);
    }
    p.div.appendChild(layer);
}

// A small editor on page p at (left, top); resolves with the text, or null (cancel)
function noteEditor(parent, left, top, title, initial = '', about = {}) {
    document.querySelectorAll('.dd-editor').forEach(e => e.remove());
    const ed = document.createElement('div');
    ed.className = 'dd-editor';
    ed.style.left = Math.max(0, Math.min(left, parent.clientWidth - 250)) + 'px';
    ed.style.top = Math.max(0, top) + 'px';
    ed.innerHTML = `<div class="ttl">${esc(title)}</div><textarea></textarea>
        <div class="row"><span class="hint">Ctrl+Enter saves</span><button type="button" class="secondary" data-ed="cancel">Cancel</button><button type="button" data-ed="save">Save</button></div>`;
    ed.addEventListener('pointerdown', e => e.stopPropagation());
    ed.addEventListener('mouseup', e => e.stopPropagation());
    ed.addEventListener('click', e => e.stopPropagation());
    parent.appendChild(ed);
    const ta = ed.querySelector('textarea');
    ta.value = initial;
    const ai = rewordButton(ta, about);
    if (ai) ed.querySelector('[data-ed=cancel]').before(ai);
    ta.focus();
    return new Promise(resolve => {
        const done = v => { ed.remove(); resolve(v); };
        ed.querySelector('[data-ed=save]').onclick = () => done(ta.value);
        ed.querySelector('[data-ed=cancel]').onclick = () => done(null);
        ta.addEventListener('keydown', e => {
            e.stopPropagation();
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); done(ta.value); }
            else if (e.key === 'Escape') { e.preventDefault(); done(null); }
        });
    });
}

async function addNoteAt(w, rt, n, e) {
    const p = rt.pages[n];
    if (!p || !p.viewport) return;
    const r = p.div.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
    const [px, py] = p.viewport.convertToPdfPoint(x, y);
    const text = await noteEditor(p.div, x + 6, y + 6, 'New note', '', { document: w.libId || w.name, page: n });
    if (text === null) return;
    if (!text.trim()) { status('A note needs a text.', true); return; }
    await writeNote(w, rt, {action: 'add', page: n, kind: 'note', text, color: desk.noteColor || 'yellow', point: [px, py]});
}

// The selected text of this window as quad points per page (PDF coordinates), the pieces of one line merged
function selectionQuads(rt) {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount || !rt.body.contains(sel.getRangeAt(0).commonAncestorContainer)) return {};
    const byPage = {};
    for (const rect of sel.getRangeAt(0).getClientRects()) {
        if (rect.width < 1 || rect.height < 1) continue;
        const cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
        const n = rt.pages.findIndex(p => {
            if (!p || !p.viewport) return false;
            const b = p.div.getBoundingClientRect();
            return cx >= b.left && cx <= b.right && cy >= b.top && cy <= b.bottom;
        });
        if (n > 0) (byPage[n] ||= []).push(rect);
    }
    const out = {};
    for (const [n, rects] of Object.entries(byPage)) {
        const p = rt.pages[n], b = p.div.getBoundingClientRect(), lines = [];
        for (const r of rects.map(r => ({l: r.left - b.left, t: r.top - b.top, r: r.right - b.left, b: r.bottom - b.top}))
                              .sort((a, c) => a.t - c.t || a.l - c.l)) {
            const last = lines[lines.length - 1];
            if (last && Math.abs(last.t - r.t) < 3 && Math.abs(last.b - r.b) < 3 && r.l <= last.r + 4) {
                last.r = Math.max(last.r, r.r); last.l = Math.min(last.l, r.l);
            } else if (!lines.some(x => r.l >= x.l - 1 && r.r <= x.r + 1 && r.t >= x.t - 1 && r.b <= x.b + 1)) lines.push({...r});
        }
        out[n] = lines.map(r => [...p.viewport.convertToPdfPoint(r.l, r.t), ...p.viewport.convertToPdfPoint(r.r, r.t),
                                 ...p.viewport.convertToPdfPoint(r.l, r.b), ...p.viewport.convertToPdfPoint(r.r, r.b)]);
    }
    return out;
}

async function highlightSelection(w, rt) {
    const quads = selectionQuads(rt), pages = Object.keys(quads).map(Number).filter(n => quads[n].length);
    if (!pages.length) return;
    const marked = window.getSelection().toString().trim();
    const last = pages[pages.length - 1], p = rt.pages[last];
    const v = viewRect(p.viewport, quadRect(quads[last][quads[last].length - 1]));
    const preview = [];                               // the coming highlight while the comment is typed
    for (const n of pages) for (const q of quads[n]) {
        const r = viewRect(rt.pages[n].viewport, quadRect(q)), m = document.createElement('div');
        m.className = 'dd-mark hl';
        Object.assign(m.style, {left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px',
                                background: NOTE_COLORS[desk.noteColor || 'yellow']});
        rt.pages[n].marks.appendChild(m);
        preview.push(m);
    }
    window.getSelection().removeAllRanges();
    const text = await noteEditor(p.div, v.left + v.width - 240, v.top + v.height + 6,
        `Highlight${marked ? ': “' + (marked.length > 40 ? marked.slice(0, 40) + '…' : marked) + '”' : ''} -- comment (optional)`,
        '', { document: w.libId || w.name, page: last });
    preview.forEach(m => m.remove());
    if (text === null) return;
    for (const n of pages)
        if (!await writeNote(w, rt, {action: 'add', page: n, kind: 'highlight', text, color: desk.noteColor || 'yellow', quads: quads[n]})) return;
}

function hitNote(rt, n, e) {
    const p = rt.pages[n];
    if (!p || !p.viewport) return null;
    const b = p.div.getBoundingClientRect(), x = e.clientX - b.left, y = e.clientY - b.top;
    for (const note of rt.notes) {
        if (note.page !== n || !note.key) continue;
        const rects = note.quads.length ? note.quads.map(quadRect) : note.rect.length === 4 ? [note.rect] : [];
        if (rects.some(r => { const v = viewRect(p.viewport, r); return x >= v.left && x <= v.left + v.width && y >= v.top && y <= v.top + v.height; }))
            return note.key;
    }
    return null;
}

function editInList(w, rt, item, key) {
    const note = rt.notes.find(n => n.key === key);
    if (!note || item.querySelector('.dd-note-edit')) return;
    const box = document.createElement('div');
    box.className = 'dd-note-edit';
    box.innerHTML = '<textarea></textarea><div class="row"><button type="button" class="secondary" data-ed="cancel">Cancel</button><button type="button" data-ed="save">Save</button></div>';
    item.querySelector('.text').replaceWith(box);
    const ta = box.querySelector('textarea');
    ta.value = note.text;
    const ai = rewordButton(ta, { document: w.libId || w.name, page: note.page ?? null });   // SFM-470
    if (ai) box.querySelector('[data-ed=cancel]').before(ai);
    ta.focus();
    const save = () => writeNote(w, rt, {action: 'update', key, text: ta.value});
    box.querySelector('[data-ed=save]').onclick = e => { e.stopPropagation(); save(); };
    box.querySelector('[data-ed=cancel]').onclick = e => { e.stopPropagation(); renderNotes(w, rt); };
    ta.addEventListener('keydown', e => {
        e.stopPropagation();
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); save(); }
        else if (e.key === 'Escape') { e.preventDefault(); renderNotes(w, rt); }
    });
}

// One change written into the PDF; true when done. The window then shows the new PDF at the same place.
// SFM-322: the window gets a copy without the password. From the Library: the copy is saved next to the file there and
// shown (a new Library document); else the desk's copy, changed -- 💾 asks where to save it (never over the original).
async function unlockCopy(w, rt) {
    if (!NOTES_ON || !rt.pwLocked) return;
    const password = await passwordFor(w.fileId, w.name);
    if (!password) return;
    status('Removing the password …');
    const failed = async r => { let m = `HTTP ${r.status}`; try { const j = await r.json(); m = j.error || j.detail || m; } catch { /* not JSON */ } return m; };
    try {
        let file, restricted;
        if (w.libId) {
            const r = await fetch(`/api/library/documents/${encodeURIComponent(w.libId)}/unlock`, {method: 'POST',
                headers: {'Content-Type': 'application/json'}, body: JSON.stringify({password})});
            if (!r.ok) throw new Error(await failed(r));
            const res = await r.json();
            if (!res.id) throw new Error(`saved as ${res.name}, but it is not in the Library list`);
            const f = await fetch(`/library/file/${encodeURIComponent(res.id)}`, {cache: 'no-store'});
            if (!f.ok) throw new Error(await failed(f));
            file = new File([await f.blob()], res.name, {type: 'application/pdf'});
            file.libId = res.id;
            restricted = res.restricted;
        } else {
            const form = new FormData();
            form.append('file', files.get(w.fileId).blob, w.name);
            form.append('password', password);
            const r = await fetch('/document-desk/api/pdf-unlock', {method: 'POST', body: form});
            if (!r.ok) throw new Error(await failed(r));
            restricted = r.headers.get('X-Restricted') === '1';
            file = new File([await r.blob()], w.name.replace(/(\.pdf)?$/i, ' (no password).pdf'), {type: 'application/pdf'});
        }
        const libId = file.libId;
        if (!await replaceDocument(w, file, 'pdf')) return;
        if (!libId) { w.dirty = true; paint(w); }
        saveSoon();
        status((libId ? `Saved in the Library as ${file.name} (${libId}).` : `${file.name}: a copy without the password -- 💾 saves it as a new file.`)
            + (restricted ? ' It keeps the restrictions of the original, so it takes no notes either.' : ''));
    } catch (e) { status(`No copy without password: ${e.message}`, true); }
}

async function writeNote(w, rt, op) {
    const rec = files.get(w.fileId);
    if (!rec) return false;
    if (rt.locked) { status(LOCKED_TEXT, true); return false; }
    status('Writing into the PDF …');
    const before = new Set(rt.notes.map(n => n.key));
    const failed = async r => { let m = `HTTP ${r.status}`; try { const j = await r.json(); m = j.error || j.detail || m; } catch { /* not JSON */ } return m; };
    try {
        let blob;
        if (w.libId) {                                // into the Library's file, then the desk shows that file
            const url = `/api/library/documents/${encodeURIComponent(w.libId)}/notes` + (op.key ? '/' + encodeURIComponent(op.key) : '');
            const body = op.action === 'add' ? {page: op.page, kind: op.kind, text: op.text, color: op.color, point: op.point,
                                                quads: op.quads, target: op.target}
                : op.action === 'update' ? {text: op.text} : null;
            const r = await fetch(url, {method: {add: 'POST', update: 'PUT', delete: 'DELETE'}[op.action],
                headers: body ? {'Content-Type': 'application/json'} : {}, body: body ? JSON.stringify(body) : undefined});
            if (!r.ok) throw new Error(await failed(r));
            const f = await fetch(`/library/file/${encodeURIComponent(w.libId)}`, {cache: 'no-store'});
            if (!f.ok) throw new Error(await failed(f));
            blob = await f.blob();
        } else {                                      // the desk's copy, sent to the app and back with the change
            const form = new FormData();
            form.append('file', rec.blob, w.name);
            form.append('op', JSON.stringify(op));
            const r = await fetch('/document-desk/api/pdf-notes', {method: 'POST', body: form});
            if (!r.ok) throw new Error(await failed(r));
            blob = await r.blob();
            w.dirty = true;
        }
        rec.blob = new Blob([await blob.arrayBuffer()], {type: 'application/pdf'});
        await putRecord(rec);
        await reloadPdf(w, rt);
        const added = op.action === 'add' ? rt.notes.find(n => !before.has(n.key)) : null;
        if (added) showNote(w, rt, added.key, false);
        else if (op.action === 'update') showNote(w, rt, op.key, false);
        saveSoon();
        status(w.libId ? `Written into the Library's file (${w.libId}).` : 'Written into the desk\'s copy -- 💾 saves it into the file.');
        return true;
    } catch (e) {
        status(`Not written into the PDF: ${e.message}`, true);
        return false;
    }
}

// The window's PDF opened again from the desk's copy: same place, zoom and page
async function reloadPdf(w, rt) {
    if (pdfViewer.ready(rt)) pdfViewer.track(w, rt, false);
    const gen = ++rt.gen;
    pdfViewer.close(rt);
    await pdfViewer.open(w, rt, files.get(w.fileId).blob, gen);
    if (rt.notesLoading) await rt.notesLoading;
    paint(w);
    findDocsChanged();
}

// ---- right-click menu in a PDF window (SFM-491, user 2026-12-18: "all the document desk function in the top menu shall
// be accessible by right click in the pdf (those functions that makes sense.. so resize close window not etc)"): the
// title bar's document functions at the mouse -- an entry only while its button is offered there (same rules: plugin,
// locked PDF, Library file, standalone), plus what the place allows: a note / link at the clicked point, the selected
// text highlighted / linked / copied. Window functions (minimize, maximize, close, lock, on top, swap, close other PDFs,
// a tool instead) stay in the title bar. Shift + right-click = the browser's own menu.
const offered = (rt, act) => { const b = rt.head.querySelector(`[data-act="${act}"]`); return !!b && !b.hidden; };

function selectedIn(rt) {
    const sel = window.getSelection();
    return sel && !sel.isCollapsed && sel.rangeCount && rt.body.contains(sel.getRangeAt(0).commonAncestorContainer)
        ? sel.toString() : '';
}

function pdfMenuItems(w, rt, e) {
    const div = e.target.closest('.dd-page'), n = div ? +div.dataset.page : 0, at = {clientX: e.clientX, clientY: e.clientY};
    const text = selectedIn(rt), items = [], sep = () => { if (items.length && items[items.length - 1] !== '-') items.push('-'); };
    if (text.trim()) {
        items.push(['copy', 'Copy', async () => {
            try { await navigator.clipboard.writeText(text); status('Copied.'); }
            catch { document.execCommand('copy'); }
        }]);
        if (offered(rt, 'hl')) items.push(['hl-sel', '🖍 Highlight the selected text…', () => highlightSelection(w, rt)]);
        if (offered(rt, 'link')) items.push(['link-sel', '🔗 Link the selected text to another PDF…', () => linkSelection(w, rt)]);
        sep();
    }
    if (n && rt.pages && rt.pages[n] && rt.pages[n].viewport) {
        if (offered(rt, 'note')) items.push(['note-here', '📝 Add a note here…', () => addNoteAt(w, rt, n, at)]);
        if (offered(rt, 'link') && !text.trim()) items.push(['link-here', '🔗 Add a link here…', () => addLinkAt(w, rt, n, at)]);
    }
    if (offered(rt, 'hl') && !text.trim())
        items.push(['hl-tool', rt.noteTool === 'highlight' ? '🖍 Highlight tool off' : '🖍 Highlight tool (then select text)', () => setNoteTool(w, 'highlight')]);
    if (offered(rt, 'notes')) items.push(['notes', w.notesOpen && !rt.askOpen ? '💬 Hide the notes list' : '💬 Notes, highlights and links', () => ACTIONS.notes(w)]);
    if (offered(rt, 'ask')) items.push(['ask', rt.askOpen ? 'AI? Close the question panel' : 'AI? Ask the AI about this PDF…', () => ACTIONS.ask(w)]);
    sep();
    if (offered(rt, 'back')) items.push(['back', '← Back to where the link was followed', () => goBackIn(w)]);
    if (!rt.head.querySelector('.dd-pageno').hidden) items.push(['page', 'Go to page…', () => pageJump(w)]);
    items.push(['in', '+ Zoom in', () => stepZoom(w, 1)], ['out', '− Zoom out', () => stepZoom(w, -1)],
               ['fit', '↔ Fit width', () => ACTIONS.fit(w)],
               ['fit-page', 'Fit page', () => { if (pdfViewer.ready(rt) && pdfViewer.fitPage) setZoom(w, pdfViewer.fitPage(w, rt)); }]);
    sep();
    if (offered(rt, 'save')) items.push(['save', '💾 Save into the file', () => saveFile(w)]);
    if (offered(rt, 'lib')) items.push(['lib', `${FOLDERS ? '📁' : '📚'} Show another document here…`, () => openLibrary(w)]);
    if (offered(rt, 'reveal')) items.push(['reveal', '📂 Show in Explorer', () => revealInExplorer(w)]);
    if (items[items.length - 1] === '-') items.pop();
    return items;
}

function pdfMenu(w, rt, e) {
    const sel = window.getSelection(), range = selectedIn(rt) ? sel.getRangeAt(0).cloneRange() : null;
    // a click on an entry: the selection as it was at the right-click
    ctxMenu(w, rt, e, pdfMenuItems(w, rt, e), range ? () => { sel.removeAllRanges(); sel.addRange(range); } : null);
}

// The right-click menu of a window (SFM-491 PDF, SFM-509 sheet): items [key, label, run, why] or '-'; an entry with a
// reason `why` is shown greyed (the reason as its tip) and says the reason when chosen instead of running
function ctxMenu(w, rt, e, items, before = null) {
    closeMenus();
    if (!items.length) return;
    const menu = document.createElement('div');
    menu.className = 'dd-menu dd-ctx';
    // a row (SFM-511): {row: [{key, html (the app's own icons), run, why, tip, on}]} -- small buttons side by side
    const rowHtml = row => '<div class="dd-ctx-row">' + row.map(b => `<button type="button" data-ctx="${b.key}" class="${[b.why && 'off', b.on && 'on'].filter(Boolean).join(' ')}"`
        + ` title="${esc(b.why || b.tip)}" aria-label="${esc(b.tip)}">${b.html}</button>`).join('') + '</div>';
    menu.innerHTML = items.map(it => it === '-' ? '<hr>' : it.row ? rowHtml(it.row)
        : `<button type="button" data-ctx="${it[0]}"${it[3] ? ` class="off" title="${esc(it[3])}"` : ''}>${esc(it[1])}</button>`).join('')
        + '<div class="dd-ctx-hint">Shift + right-click: the browser\'s menu</div>';
    const flat = items.filter(it => it !== '-').flatMap(it => it.row ? it.row.map(b => [b.key, b.tip, b.run, b.why]) : [it]);
    const run = new Map(flat.map(it => [it[0], it[3] ? () => status(it[3], true) : it[2]]));
    menu.addEventListener('pointerdown', ev => ev.stopPropagation());   // the page's own handlers stay out
    menu.addEventListener('mousedown', ev => ev.preventDefault());       // a click on an entry keeps the selected text
    menu.addEventListener('click', ev => {
        const b = ev.target.closest('button[data-ctx]');
        if (!b) return;
        ev.stopPropagation();
        closeMenus();
        if (before) before();
        run.get(b.dataset.ctx)();
    });
    rt.el.appendChild(menu);
    const box = rt.el.getBoundingClientRect();                         // at the mouse, kept inside the window
    menu.style.left = Math.max(0, Math.min(e.clientX - box.left, box.width - menu.offsetWidth - 4)) + 'px';
    menu.style.top = Math.max(0, Math.min(e.clientY - box.top, box.height - menu.offsetHeight - 4)) + 'px';
    const first = menu.querySelector('button');
    if (first) first.focus({preventScroll: true});
    menu.addEventListener('keydown', ev => {
        const list = [...menu.querySelectorAll('button')], i = list.indexOf(document.activeElement);
        if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); closeMenus(); rt.body.focus({preventScroll: true}); }
        else if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
            ev.preventDefault(); ev.stopPropagation();
            list[(i + (ev.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length].focus();
        }
    });
}

// ---- right-click on a cell of a sheet / CSV window (SFM-509, user 2026-12-22: "the document desk ai reword shall work
// by right click what opens context menu"): the cell (or the block, when the click is on it) is selected first; then
// Copy, Edit, Reword with AI, Merge / Unmerge, Undo and the title bar's document functions -- as in the PDF menu, an
// entry only while its title-bar button is offered there (AI only with the plugin, never in the standalone).
function sheetMenuItems(w, rt) {
    const items = [], sep = () => { if (items.length && items[items.length - 1] !== '-') items.push('-'); };
    const sh = sheetOf(rt), k = rt.sel.k;
    items.push(['copy', rt.area ? `Copy ${areaRef(rt.area)}` : 'Copy', async () => {
        try { await navigator.clipboard.writeText(copiedText(rt)); status('Copied.'); }
        catch { status('The browser did not allow copying -- use Ctrl+C.', true); }
    }]);
    if (!rt.area) items.push(['edit', 'Edit the cell (F2)', () => startEdit(w, rt), lockedReason(sh, k)]);
    if (offered(rt, 'reword')) items.push(['reword', 'AI… Reword the text with AI…', () => rewordCell(w), rewordProblem(rt)]);
    if (rt.area) items.push(['clear', `Clear ${areaRef(rt.area)}`, () => clearArea(w, rt)]);
    sep();
    if (!rt.book.csv) { items.push(...formatRows(w, rt)); sep(); }             // SFM-511
    if (!rt.book.csv) {
        items.push(['merge', rt.area ? `Merge ${areaRef(rt.area)}` : 'Merge cells', () => mergeArea(w, rt), mergeProblem(rt)]);
        const merged = mergedHere(rt);
        if (merged.length) items.push(['unmerge', `Unmerge ${merged.map(areaRef).join(', ')}`, () => unmergeArea(w, rt)]);
    }
    if (rt.undo.length) items.push(['undo', 'Undo (Ctrl+Z)', () => undoEdit(w, rt)]);
    sep();
    items.push(['in', '+ Zoom in', () => stepZoom(w, 1)], ['out', '− Zoom out', () => stepZoom(w, -1)],
               ['fit', '↔ Fit width', () => ACTIONS.fit(w)]);
    sep();
    if (offered(rt, 'save')) items.push(['save', '💾 Save into the file', () => saveFile(w)]);
    if (offered(rt, 'lib')) items.push(['lib', `${FOLDERS ? '📁' : '📚'} Show another document here…`, () => openLibrary(w)]);
    if (offered(rt, 'reveal')) items.push(['reveal', '📂 Show in Explorer', () => revealInExplorer(w)]);
    if (items[items.length - 1] === '-') items.pop();
    return items;
}

function sheetMenu(w, rt, e, k) {
    if (!rt.sel || (rt.sel.k !== k && !inArea(rt, k))) selectCell(w, rt, k);
    ctxMenu(w, rt, e, sheetMenuItems(w, rt));
}

function wireNotes(w, rt) {
    rt.body.addEventListener('contextmenu', e => {           // SFM-491: the title bar's document functions at the mouse
        if (e.shiftKey || e.target.closest('.dd-editor, input, textarea, select')) return;
        if (w.kind === 'pdf') { e.preventDefault(); pdfMenu(w, rt, e); return; }
        const td = (w.kind === 'sheet' || w.kind === 'csv') && rt.book && e.target.closest('td[data-k]');
        if (td) { e.preventDefault(); sheetMenu(w, rt, e, +td.dataset.k); }   // SFM-509
    });
    rt.body.addEventListener('mouseup', e => {
        if (w.kind !== 'pdf' || e.target.closest('.dd-editor')) return;
        if (rt.noteTool === 'highlight') setTimeout(() => highlightSelection(w, rt), 0);
        else if (rt.noteTool === 'link') {
            const sel = window.getSelection();
            if (sel && !sel.isCollapsed) setTimeout(() => linkSelection(w, rt), 0);
        }
    });
    rt.body.addEventListener('click', e => {
        if (w.kind !== 'pdf' || !rt.pages || e.target.closest('.dd-editor')) return;
        const div = e.target.closest('.dd-page');
        if (!div) return;
        const n = +div.dataset.page;
        if (rt.noteTool === 'note') { addNoteAt(w, rt, n, e); return; }
        const sel = window.getSelection(), selecting = sel && !sel.isCollapsed;
        if (rt.noteTool === 'link') { if (!selecting) addLinkAt(w, rt, n, e); return; }
        const icon = e.target.closest('.dd-mark.icon, .dd-mark.link');
        const key = icon ? icon.dataset.key : selecting ? null : hitNote(rt, n, e);
        const note = key && rt.notes.find(x => x.key === key);
        if (note && note.kind === 'link') followLink(w, rt, key);
        else if (key) showNote(w, rt, key, false);
        else if (rt.activeNote) { rt.activeNote = null; redrawMarks(rt); renderNotes(w, rt); }
    });
    rt.notesBox.addEventListener('change', e => {
        if (e.target.matches('.dd-note-color')) { desk.noteColor = e.target.value; saveSoon(); }
    });
    rt.notesBox.addEventListener('click', async e => {
        if (e.target.closest('.dd-unlock')) { unlockCopy(w, rt); return; }
        const wc = e.target.closest('.dd-wcomment');                       // SFM-387: a Word comment -> its passage
        if (wc) { showWordComment(w, rt, wc.dataset.cid); return; }
        const item = e.target.closest('.dd-note');
        if (!item || e.target.closest('.dd-note-edit')) return;
        const key = item.dataset.key, act = e.target.closest('[data-note-act]');
        if (!act) { if (key) showNote(w, rt, key, true); return; }
        const kind = (rt.notes.find(n => n.key === key) || {}).kind;
        if (act.dataset.noteAct === 'open') followLink(w, rt, key);
        else if (act.dataset.noteAct === 'edit') editInList(w, rt, item, key);
        else if (act.dataset.noteAct === 'delete' && confirm(`Delete this ${kind === 'link' ? 'link' : 'note'} from the PDF?`))
            await writeNote(w, rt, {action: 'delete', key});
    });
}

document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || (e.target.closest && e.target.closest('input, textarea, select'))) return;
    const w = activeWindow(), rt = w && live.get(w.id);
    if (rt && rt.noteTool) { rt.noteTool = null; paint(w); status(''); }
});

// ---------------------------------------------------------------- search (SFM-267)
// One search over the selected window (SFM-359, `findScope()`; every window only when none shown is selected): the text of every PDF page (pdf.js text content, read once per document
// and kept while it is open) and the shown text of every sheet / CSV cell; images have no text. Whole words and capital letters per the two
// switches next to the field (SFM-399, both on at the start).
// * = any characters within one line of a PDF or one cell -- at the start or the end of the search: the rest of the
// word --, ? = one character, ~* ~? ~~ = the character itself. Matches are marked (PDF: in the text layer of the drawn
// pages, sheets: the cell, one match per cell as in Excel), the current one stronger; Enter / › / F3 goes to the next
// one: its window comes to the front and scrolls there. Everything stays in this browser.

const find = {q: '', re: null, hits: [], cur: -1, gen: 0, timer: 0, byPlace: new Map(), scrollTo: null};

// The search as a regular expression; null when there is nothing to look for (empty, or only * and ?).
// SFM-399: `word` = whole words only -- an end of the search that is a letter / digit (or * / ?) must not have a
// letter / digit next to it in the text (Latin with accents and umlauts, Greek, Cyrillic); capital letters are matched
// unless the flags carry 'i'. Keep in step with library.js :: findPattern().
const WORD_CHARS = 'A-Za-z0-9_\\u00C0-\\u024F\\u0370-\\u03FF\\u0400-\\u04FF';
function findPattern(q, flags = 'gi', word = false) {
    q = q.trim();
    if (!/[^*?\s]/.test(q.replace(/~[*?~]/g, 'x'))) return null;
    let src = '';
    for (let i = 0; i < q.length; i++) {
        const ch = q[i];
        if (ch === '~' && '*?~'.includes(q[i + 1] || '-')) { src += '\\' + q[++i]; continue; }
        if (ch === '*') {
            while (q[i + 1] === '*') i++;
            src += src === '' || i === q.length - 1 ? '\\S*' : '[^\\n]*?';
        } else if (ch === '?') src += '[^\\n]';
        else if (/\s/.test(ch)) { while (/\s/.test(q[i + 1] || '')) i++; src += '\\s+'; }
        else src += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
    if (word) {
        const wordy = new RegExp(`[${WORD_CHARS}*?]`);
        const first = q[0] === '~' && '*?~'.includes(q[1] || '-') ? '' : q[0];
        const last = /~[*?~]$/.test(q) && !/~~[*?~]$/.test(q) ? '' : q[q.length - 1];
        if (wordy.test(first)) src = `(?<![${WORD_CHARS}])` + src;
        if (wordy.test(last)) src += `(?![${WORD_CHARS}])`;
    }
    return new RegExp(src, flags);
}

// SFM-399: the two switches next to a search field (`<id>-case`, `<id>-word`, class `on` = switched on; on at the
// start, user 2026-12-02: "check only whole words and consider capital letters")
const optOn = id => !!$(id) && $(id).classList.contains('on');
const searchFlags = (field, base = 'g') => optOn(field + '-case') ? base : base + 'i';
const searchWord = field => optOn(field + '-word');
function searchSwitches(field, rerun) {
    for (const kind of ['case', 'word']) {
        const b = $(`${field}-${kind}`);
        if (!b) continue;
        b.setAttribute('aria-pressed', b.classList.contains('on'));
        b.addEventListener('click', () => {
            b.classList.toggle('on');
            b.setAttribute('aria-pressed', b.classList.contains('on'));
            rerun();
        });
    }
}

// SFM-359 (user 2026-11-23: "always search in the pdf of the window that is selected"): the search runs in the
// selected window only; choosing another window searches that one. Only when no shown window is selected (all
// minimized) it runs over every window, so a match in a minimized window still brings it back (SFM-315).
function findScope() {
    const w = activeWindow();
    return w && !w.min ? [w] : readingOrder();
}

const upperBound = (arr, x) => { let lo = 0, hi = arr.length; while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m] <= x) lo = m + 1; else hi = m; } return lo; };
const placeKey = h => h.page != null ? `${h.wid}:p${h.page}` : h.para != null ? `${h.wid}:w` : `${h.wid}:s${h.sheet}`;
const readingOrder = () => [...desk.windows].sort((a, b) => Math.round(a.y * 20) - Math.round(b.y * 20) || a.x - b.x);

// The text of every page: the items' strings in text-layer order (item i = the text layer's span i), \n after an item
// that ends a line; per item its start in the page text and its place on the page (fractions, for scrolling there)
async function pdfText(rt, progress) {
    if (!rt.textCache) rt.textCache = {pdf: rt.pdf, pages: []};
    const cache = rt.textCache, pdf = cache.pdf, n = pdf.numPages;
    for (let i = 1; i <= n; i++) {
        if (cache.pages[i]) continue;
        if (progress(i, n) === false) return null;
        const page = await pdf.getPage(i);
        const vp = page.getViewport({scale: 1}), tc = await page.getTextContent();
        if (rt.textCache !== cache) return null;          // closed or replaced meanwhile
        let text = '';
        const starts = [], xs = [], ys = [];
        for (const it of tc.items) {
            if (it.str === undefined) continue;
            const [x, y] = vp.convertToViewportPoint(it.transform[4], it.transform[5]);
            starts.push(text.length);
            xs.push(x / vp.width);
            ys.push(y / vp.height);
            text += it.str + (it.hasEOL ? '\n' : '');
        }
        cache.pages[i] = {text, starts, xs, ys};
    }
    return cache.pages;
}

function shownText(cell, book) {
    if (cell.v === null) return cell.f ? '=' + cell.f : '';
    return cellText(cell, cellStyle(book, cell.s), book)[0];
}

function scheduleFind(delay = 250, jump = true) {
    clearTimeout(find.timer);
    find.timer = setTimeout(() => runFind(jump), delay);
}
// a document opened, closed or edited: the matches again, without jumping
function findDocsChanged() { if (find.re) scheduleFind(400, false); }

async function runFind(jump = true) {
    clearTimeout(find.timer);
    find.timer = 0;
    const gen = ++find.gen, q = $('dd-find').value, before = find.hits[find.cur];
    let re = null;
    try { re = findPattern(q, searchFlags('dd-find'), searchWord('dd-find')); } catch { re = null; }   // SFM-399
    Object.assign(find, {q, re, hits: [], cur: -1, byPlace: new Map(), scrollTo: null});
    markAll();
    if (!re) { findInfo(q.trim() ? 'Type more than * and ?' : '', !!q.trim()); return; }
    const hits = [], scope = findScope(), locked = [];
    for (const w of scope) {
        const rt = live.get(w.id);
        if (!rt) continue;
        // a password PDF whose password was not given (yet) has no text to search: say so (SFM-361)
        if (w.kind === 'pdf' && !rt.pdf && rt.el.dataset.state === 'locked') { locked.push(w.name); continue; }
        if (w.kind === 'pdf' && rt.pdf) {
            let pages = null;
            try {
                pages = await pdfText(rt, (i, n) => {
                    if (gen !== find.gen) return false;
                    if (i % 10 === 1) findInfo(`Searching ${w.name} … p. ${i} / ${n}`);
                });
            } catch (e) { console.warn('Document Desk search', w.name, e); }
            if (gen !== find.gen) return;
            (pages || []).forEach((pg, page) => {
                if (pg) for (const m of pg.text.matchAll(re)) if (m[0]) hits.push({wid: w.id, page, start: m.index, end: m.index + m[0].length});
            });
        } else if (rt.word) {
            wordText(rt).forEach((pg, para) => {
                for (const m of pg.text.matchAll(re)) if (m[0]) hits.push({wid: w.id, para, start: m.index, end: m.index + m[0].length});
            });
        } else if (rt.book) {
            rt.book.sheets.forEach((sh, sheet) => {
                const L = sh.layout && !sh.stale ? sh.layout : sheetLayout(sh);
                for (const k of [...sh.cells.keys()].sort((a, b) => a - b)) {
                    const r = Math.floor(k / KEY), c = k % KEY;
                    if (r > L.lastR || c > L.lastC || !L.rowH(r) || !L.colW(c) || L.covered.has(k)) continue;
                    re.lastIndex = 0;
                    const m = re.exec(shownText(sh.cells.get(k), rt.book));
                    if (m && m[0]) hits.push({wid: w.id, sheet, k});
                }
            });
        }
    }
    if (gen !== find.gen) return;
    find.hits = hits;
    hits.forEach((h, i) => { const key = placeKey(h); if (!find.byPlace.has(key)) find.byPlace.set(key, []); find.byPlace.get(key).push(i); });
    if (!hits.length) {
        markAll();
        findInfo(locked.length ? `Not searched: ${locked.join(', ')} -- enter the password in the window first`
                 : scope.length === 1 ? `No match in ${scope[0].name}` : 'No match', true);
        return;
    }
    if (jump) { goFind(0); return; }
    find.cur = before ? hits.findIndex(h => h.wid === before.wid && h.page === before.page && h.start === before.start
                                             && h.sheet === before.sheet && h.k === before.k && h.para === before.para) : -1;
    markAll();
    findInfo();
}

function findStep(dir) {
    if (find.timer || $('dd-find').value !== find.q) { runFind(true); return; }
    if (find.hits.length) goFind(find.cur < 0 ? (dir > 0 ? 0 : -1) : find.cur + dir);
}

function goFind(i) {
    const n = find.hits.length;
    if (!n) return;
    find.cur = ((i % n) + n) % n;
    const h = find.hits[find.cur], w = byId(h.wid), rt = w && live.get(w.id);
    if (!rt) { scheduleFind(0, false); return; }
    if (w.min) restore(w);                         // a match in a minimized window brings it back (SFM-315)
    activate(w);
    if (h.page != null) {
        find.scrollTo = {wid: w.id, page: h.page};
        markAll();                                     // a drawn page: marked and scrolled to the match at once
        const p = rt.pages && rt.pages[h.page], pg = rt.textCache && rt.textCache.pages[h.page];
        if (find.scrollTo && p && pg) {                // not drawn yet: scroll near it, marked when the page is drawn
            const item = Math.max(0, upperBound(pg.starts, h.start) - 1);
            rt.body.scrollTop = p.div.offsetTop + (pg.ys[item] || 0) * p.div.offsetHeight - rt.body.clientHeight / 2;
            const x = p.div.offsetLeft + (pg.xs[item] || 0) * p.div.offsetWidth;
            if (x < rt.body.scrollLeft || x > rt.body.scrollLeft + rt.body.clientWidth - 40) rt.body.scrollLeft = x - rt.body.clientWidth / 3;
        }
    } else if (rt.word) {
        markAll();
        const m = rt.word.body.querySelector('mark.dd-hit.cur');
        if (m) bringIntoView(rt, m);
    } else if (rt.book) {
        if (rt.editor) commitEdit(w, rt);
        if (rt.sheet !== h.sheet) { w.view = {sheet: h.sheet, top: 0, left: 0}; rt.sel = null; sheetViewer.show(w, rt); }
        selectCell(w, rt, h.k, 'center', false);
        markAll();
    }
    findInfo();
}

function findInfo(msg = null, warn = false) {
    if (msg === null) {
        const n = find.hits.length, h = find.hits[find.cur], w = h && byId(h.wid), rt = w && live.get(w.id);
        let where = '';
        if (h && h.page != null) where = ` p. ${h.page}`;
        else if (h && h.para != null && rt && rt.word) {
            const m = rt.word.body.querySelector('mark.dd-hit.cur'), sec = m && m.closest('section');
            const n = sec ? [...rt.word.body.querySelectorAll('section')].indexOf(sec) + 1 : 0;
            if (n) where = ` p. ${n}`;
        }
        else if (h && rt && rt.book) {
            const sh = rt.book.sheets[h.sheet];
            where = ` ${rt.book.sheets.length > 1 ? sh.name + '!' : ''}${colName(h.k % KEY)}${Math.floor(h.k / KEY)}`;
        }
        msg = !n ? '' : h ? `${find.cur + 1} / ${n} · ${w.name}${where}` : `${n} match${n === 1 ? '' : 'es'}`;
    }
    const el = $('dd-find-info');
    el.textContent = msg;
    el.title = msg;
    el.classList.toggle('warn', warn);
}

function markAll() {
    for (const w of desk.windows) {
        const rt = live.get(w.id);
        if (!rt) continue;
        if (w.kind === 'pdf' && rt.pages) rt.pages.forEach((p, n) => { if (p) markPdfPage(w, rt, n); });
        else if (rt.word) markWord(w, rt);
        else if (rt.book && rt.body.querySelector('.dd-sheet')) markSheet(w, rt);
    }
}

// The matches on one drawn page: <mark>s inside the text layer's spans (the text stays transparent over the canvas)
function markPdfPage(w, rt, n) {
    const p = rt.pages && rt.pages[n];
    if (!p || !p.layer) return;
    const divs = p.layer.textDivs, strs = p.layer.textContentItemsStr;
    for (const i of p.marked || []) if (divs[i]) divs[i].textContent = strs[i];
    p.marked = [];
    const list = find.byPlace.get(`${w.id}:p${n}`), pg = rt.textCache && rt.textCache.pages[n];
    if (!list || !pg) return;
    const parts = new Map();                           // item -> [[from, to, current]]
    for (const hi of list) {
        const h = find.hits[hi];
        for (let i = Math.max(0, upperBound(pg.starts, h.start) - 1); i < pg.starts.length && pg.starts[i] < h.end; i++) {
            const s = pg.starts[i], a = Math.max(h.start - s, 0), b = Math.min(h.end - s, (strs[i] || '').length);
            if (b > a) { if (!parts.has(i)) parts.set(i, []); parts.get(i).push([a, b, hi === find.cur]); }
        }
    }
    for (const [i, segs] of parts) {
        const div = divs[i], str = strs[i];
        if (!div) continue;
        const frag = document.createDocumentFragment();
        let at = 0;
        for (const [a, b, cur] of segs.sort((x, y) => x[0] - y[0])) {
            if (a < at) continue;
            if (a > at) frag.append(str.slice(at, a));
            const m = document.createElement('mark');
            m.className = cur ? 'dd-hit cur' : 'dd-hit';
            m.textContent = str.slice(a, b);
            frag.append(m);
            at = b;
        }
        if (at < str.length) frag.append(str.slice(at));
        div.replaceChildren(frag);
        p.marked.push(i);
    }
    const s = find.scrollTo;
    if (s && s.wid === w.id && s.page === n) {
        const m = p.div.querySelector('mark.cur');
        if (m) { find.scrollTo = null; bringIntoView(rt, m); }
    }
}

function markSheet(w, rt) {
    const list = find.byPlace.get(`${w.id}:s${rt.sheet}`) || [];
    const keys = new Map(list.map(hi => [find.hits[hi].k, hi === find.cur]));
    rt.body.querySelectorAll('td.dd-hit').forEach(td => td.classList.remove('dd-hit', 'cur'));
    if (!keys.size) return;
    rt.body.querySelectorAll('td[data-k]').forEach(td => {
        const k = +td.dataset.k;
        if (keys.has(k)) td.classList.add('dd-hit', ...(keys.get(k) ? ['cur'] : []));
    });
}

// Scrolls the window's body (never the desk or the page) so that el sits about in the middle
function bringIntoView(rt, el) {
    const box = rt.body.getBoundingClientRect(), r = el.getBoundingClientRect();
    if (r.top < box.top + 30 || r.bottom > box.bottom - 10) rt.body.scrollTop += r.top - box.top - rt.body.clientHeight / 2 + r.height / 2;
    if (r.left < box.left || r.right > box.right) rt.body.scrollLeft += r.left - box.left - rt.body.clientWidth / 2 + r.width / 2;
}

$('dd-find').addEventListener('input', () => scheduleFind());
searchSwitches('dd-find', () => runFind(true));                          // SFM-399
$('dd-find').addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); findStep(e.shiftKey ? -1 : 1); }
    else if (e.key === 'Escape') { e.preventDefault(); $('dd-find').value = ''; runFind(); }
});
$('dd-find-prev').addEventListener('click', () => findStep(-1));
$('dd-find-next').addEventListener('click', () => findStep(1));
document.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'f') { e.preventDefault(); $('dd-find').focus(); $('dd-find').select(); }
    else if (e.key === 'F3') { e.preventDefault(); findStep(e.shiftKey ? -1 : 1); }
});

// ---------------------------------------------------------------- toolbar

function refreshEmpty() { $('dd-empty').hidden = desk.windows.length > 0; markSideOpen(); }

function setSlim(on) { desk.slim = on; stage.classList.toggle('slim', on); $('dd-slim').classList.toggle('on', on); }
function setClean(on) { desk.clean = on; document.body.classList.toggle('dd-clean', on); $('dd-clean').classList.toggle('on', on); }

if ($('dd-add')) $('dd-add').addEventListener('click', async () => {
    if (!window.showOpenFilePicker) { $('dd-file').click(); return; }
    let handles;                              // with handles, Save writes the changes into the chosen files
    try { handles = await window.showOpenFilePicker({multiple: true}); }
    catch (e) { if (e.name !== 'AbortError') $('dd-file').click(); return; }
    addFiles(await Promise.all(handles.map(h => h.getFile())), null, handles);
});
if ($('dd-file')) $('dd-file').addEventListener('change', e => { addFiles(Array.from(e.target.files)); e.target.value = ''; });
if ($('dd-app-add')) $('dd-app-add').addEventListener('click', e => {
    const wrap = $('dd-app-add').parentElement;
    if (wrap.querySelector('.dd-menu')) { closeMenus(); return; }
    e.stopPropagation();
    toolMenu($('dd-app-add'), wrap, addApp);
});
document.querySelectorAll('[data-arrange]').forEach(b => b.addEventListener('click', () => arrange(b.dataset.arrange)));
$('dd-layouts').addEventListener('change', e => { if (e.target.value) applyLayout(e.target.value); });
$('dd-save-layout').addEventListener('click', saveLayout);
$('dd-delete-layout').addEventListener('click', () => {
    const name = $('dd-layouts').value;
    if (!name) { status('Choose the saved layout to delete first.', true); return; }
    if (!confirm(`Delete the saved layout "${name}"?`)) return;
    const gone = desk.layouts[name];
    delete desk.layouts[name];
    gone.forEach(e => forgetFileIfUnused(e.fileId));
    fillLayouts();
    saveSoon();
});
$('dd-slim').addEventListener('click', () => { setSlim(!desk.slim); saveSoon(); });
$('dd-sync').addEventListener('click', () => {
    setSync(!desk.sync);
    status(desk.sync ? 'Scroll together: on -- scrolling one window scrolls the others by the same amount.' : 'Scroll together: off.');
    saveSoon();
});
$('dd-clean').addEventListener('click', () => { setClean(!desk.clean); saveSoon(); });
$('dd-present').addEventListener('click', () => {
    if (!stage.requestFullscreen) { status('This browser has no full screen for a page part.', true); return; }
    stage.requestFullscreen().catch(e => status('Full screen refused: ' + e.message, true));
});
$('dd-clear').addEventListener('click', () => {
    if (!desk.windows.length || !confirm('Close all windows and forget their files? Saved layouts stay (with their documents).')) return;
    [...desk.windows].forEach(w => closeWindow(w, true));
    desk.arrange = '';
    markArrange();
    saveSoon();
});

// ---------------------------------------------------------------- from the Library (SFM-259)
// The Library plugin's documents (its own folder on this PC / the server) offered in a dialog; a chosen one is fetched
// from the app (/library/file/<id>) and added like a dropped file -- a copy on the desk, so Save of an edited workbook
// asks where to write it (the Library's file isn't changed from here).

// With a window (its 📚 button, SFM-261) the dialog picks one document that replaces the window's document: place,
// size, lock and -- for the same kind of document -- zoom stay, as when a file is dropped onto the window.
const lib = {docs: null, chosen: new Set(), replace: null, fold: newFold()};
const libSearching = () => !!$('dd-lib-q').value.trim();

async function openLibrary(w = null) {
    const dlg = $('dd-lib');
    lib.chosen.clear();
    lib.replace = w ? w.id : null;
    if ($('dd-lib-path-row')) $('dd-lib-path-row').hidden = !!w;        // SFM-483: not while replacing a window
    $('dd-lib-title').textContent = w ? `Replace “${w.name}” with a document of ${SRC}` : `Documents from ${SRC}`;
    $('dd-lib-q').value = '';
    libNote('');
    dlg.showModal();
    $('dd-lib-q').focus();
    try {
        [lib.docs] = await Promise.all([readLibrary(), loadVersions()]);
    } catch (e) {
        lib.docs = [];
        libNote(`${FOLDERS ? 'Folders' : 'Library'} not read: ${e.message}.`, true);
    }
    renderLibrary();
}

// The documents the desk can show (PDF, Word, Excel, CSV, images), sorted by title inside a folder
async function readLibrary() {
    if (FOLDERS) return folderDocs();                  // the standalone Desk: the folders of this PC (SFM-485)
    const r = await fetch('/api/library', {cache: 'no-store'});
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const data = await r.json();
    if (!data.settings || !data.settings.folder) throw new Error('no Library folder set on this PC -- choose it on the Library page');
    if (data.error) throw new Error(data.error);
    return (data.documents || []).filter(d => d.name && !d.missing && !d.bib_only)
        .map(d => ({...d, kind: kindOf({name: d.name, type: ''})})).filter(d => d.kind)
        .sort((a, b) => (a.title || a.name).localeCompare(b.title || b.name, undefined, {numeric: true}));
}

// every word of the query must occur; * and ? as in the desk's search (SFM-267); with a chosen aircraft / vehicle
// version only that version's documents (SFM-358)
function libMatches(docs, query, field) {               // field: its switches (SFM-399)
    const words = query.split(/\s+/).filter(Boolean).map(w => { try { return findPattern(w, searchFlags(field, ''), searchWord(field)); } catch { return null; } });
    const hay = d => [d.id, d.title, d.name, d.path, sourceOf(d), ...(d.aliases || [])].join(' ');
    return docs.filter(d => (!pv.docs || pv.docs.has(d.id)) && words.every(re => !re || re.test(hay(d))));
}

// ---- aircraft / vehicle versions (SFM-358): the Library page's version filter, on the list and in the dialog
// The versions come from the Aircraft / Vehicle Versions plugin (/api/product-versions, per PC); a version's documents
// are its own and those of every version above it. The selects exist only with that plugin (template), so the
// standalone (no server) never asks. One choice for the Library page and the desk: the Library's localStorage key.
const PV_KEY = 'libraryVersion';
const PV_SELECTS = ['dd-side-version', 'dd-lib-version'];
const pv = {list: [], byId: new Map(), sel: '', docs: null};
const pvSelects = () => PV_SELECTS.map(id => $(id)).filter(Boolean);

async function loadVersions() {
    const sels = pvSelects();
    if (!sels.length) return;
    try {
        const r = await fetch('/api/product-versions', {cache: 'no-store'});
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        pv.list = (await r.json()).versions || [];
    } catch (e) { pv.list = []; }
    pv.byId = new Map(pv.list.map(v => [v.id, v]));
    for (const sel of sels) {
        sel.length = 1;
        for (const v of pv.list)
            sel.add(new Option(`${'  '.repeat(v.depth)}${v.name} (${v.documents.length + v.inherited.length})`, v.id));
    }
    let want = '';
    try { want = localStorage.getItem(PV_KEY) || ''; } catch { /* private window */ }
    setVersion(pv.byId.has(want) ? want : '', false);
}

// render = the user chose: both lists follow and the Library page gets the same choice
function setVersion(id, render = true) {
    const v = pv.byId.get(id);
    pv.sel = v ? id : '';
    pv.docs = v ? new Set([...v.documents, ...v.inherited.map(i => i.doc)]) : null;
    for (const sel of pvSelects()) { sel.value = pv.sel; sel.classList.toggle('on', !!v); }
    if (!render) return;
    try { localStorage.setItem(PV_KEY, pv.sel); } catch { /* private window */ }
    if ($('dd-side') && side.docs) renderSide();
    if ($('dd-lib') && $('dd-lib').open) renderLibrary();
}

// "of 12 documents -- A350 › MSN 42" in the notes under the lists
const pvNote = () => pv.sel ? ` -- ${pv.byId.get(pv.sel).path.join(' › ')}` : '';
const noMatch = docs => docs && docs.length
    ? (pv.sel ? 'No document of this version matches.' : 'No document matches.')
    : FOLDERS ? (dirs.roots.length ? '' : NO_FOLDER) : 'No PDF, Word, Excel, CSV or image in the Library.';

pvSelects().forEach(sel => sel.addEventListener('change', () => setVersion(sel.value)));

// ---- folders collapsed / expanded (SFM-398, user 2026-12-02: "by default everything should be collapsed, when searching
// then only where something is found is uncollapsed") -- per list: a default (closed until Expand all) and the folders
// the user flipped against it; while a search text is typed every folder shown is open (the tree holds only folders with
// a hit). Kept in the page's memory only; a click on a folder during a search is not remembered.
function newFold() { return {open: false, flip: new Set()}; }            // a function: `lib` above uses it at load
function foldOpen(fold, key) { return fold.open !== fold.flip.has(key); }

// the list's clicks on folder headings (the browser opens / closes the folder after the click) and its two buttons
function foldControls(fold, list, searching, expandBtn, collapseBtn) {
    list.addEventListener('click', e => {
        if (e.target.closest('button')) return;           // a folder's × (SFM-485) is not a fold
        const s = e.target.closest('summary');
        if (!s || !s.parentElement.dataset.key || searching()) return;
        const key = s.parentElement.dataset.key;
        if (fold.flip.has(key)) fold.flip.delete(key); else fold.flip.add(key);
    });
    const all = open => {
        fold.open = open;
        fold.flip.clear();
        list.querySelectorAll('details[data-key]').forEach(d => { d.open = open; });
    };
    expandBtn.addEventListener('click', () => all(true));
    collapseBtn.addEventListener('click', () => all(false));
}

// The folder tree of the dialog and the side list: top branches = the library folders, then the subfolders;
// fold = which folders are open (null: all, while searching)
function libTree(shown, item, fold = null) {
    const top = {folders: new Map(), docs: [], n: 0};
    for (const d of shown) {
        let node = top;
        const parts = (d.path || '').split('/').slice(0, -1);
        for (const [i, part] of [sourceOf(d), ...parts].entries()) {
            if (!part) continue;
            if (!node.folders.has(part)) node.folders.set(part, {folders: new Map(), docs: [], n: 0, root: i === 0 ? d.root : '',
                                                                 rootId: i === 0 && d.rootId != null ? d.rootId : null});
            node = node.folders.get(part);
            node.n += 1;
        }
        node.docs.push(d);
    }
    const tree = (node, depth, pre) => [...node.folders.entries()].sort((a, b) => a[0].localeCompare(b[0], undefined, {numeric: true}))
        .map(([name, sub]) => { const key = pre + name; return `<details${!fold || foldOpen(fold, key) ? ' open' : ''} data-key="${esc(key)}" class="dd-lib-folder${depth ? '' : ' dd-lib-source'}">
            <summary${depth ? '' : ` title="${FOLDERS ? 'Folder of this PC' : 'Library folder'} ${esc((sub.root || '').replace(/\//g, '\\'))}"`}>${depth ? '' : '📁 '}${esc(name)} <span class="dd-lib-n">${sub.n}</span>${sub.rootId != null ? rootX(sub.rootId) : ''}</summary>
            ${tree(sub, depth + 1, key + '/')}</details>`; }).join('')
        + node.docs.map(item).join('');
    return tree(top, 0, '');
}

function libNote(msg, warn = false) {
    $('dd-lib-note').textContent = msg;
    $('dd-lib-note').classList.toggle('warn', warn);
}

// The list looks like the Library's (SFM-326): a folder tree whose top branches are the library folders of this PC
// (library.json -- where each document comes from), then its subfolders; per document ID, title, alternative
// references and the file's date.
function sourceOf(d) {
    return d.root_label || (d.root || '').split(/[\\/]/).filter(Boolean).pop() || d.root || '';
}

function renderLibrary() {
    const shown = libMatches(lib.docs || [], $('dd-lib-q').value, 'dd-lib-q');
    const item = d => `
        <label class="dd-lib-item${lib.chosen.has(d.id) ? ' on' : ''}" data-id="${esc(d.id)}" data-kind="${d.kind}"
               title="${esc(sourceOf(d))}: ${esc(d.path || d.name)}${d.modified ? ` -- changed ${esc(d.modified)}` : ''}">
            <input type="checkbox" value="${esc(d.id)}"${lib.chosen.has(d.id) ? ' checked' : ''}>
            <span class="dd-kind">${KIND_LABEL[d.kind]}</span>
            ${libIdSpan(d)}
            <span class="dd-lib-title">${esc(d.title || d.name)}${(d.aliases || []).map(a => `<span class="dd-lib-alias">[${esc(a)}]</span>`).join('')}</span>
            ${d.modified ? `<span class="dd-lib-date" title="Changed ${esc(d.modified)}">${esc(d.modified.slice(0, 10))}</span>` : ''}
        </label>`;
    $('dd-lib-list').innerHTML = folderRows() + (shown.length ? libTree(shown, item, libSearching() ? null : lib.fold)
        : noMatch(lib.docs) ? `<div class="dd-msg">${noMatch(lib.docs)}</div>` : '');
    lib.shown = shown.length;
    libFooter();
}

function libFooter() {
    if (!$('dd-lib-note').classList.contains('warn'))
        libNote(lib.docs ? `${lib.shown} of ${lib.docs.length} documents${pvNote()}` + (lib.chosen.size ? ` -- ${lib.chosen.size} chosen` : '') : '');
    $('dd-lib-add').disabled = !lib.chosen.size;
    $('dd-lib-add').textContent = lib.replace != null ? 'Replace' : lib.chosen.size > 1 ? `Open ${lib.chosen.size}` : 'Open';
}

async function addFromLibrary(ids) {
    $('dd-lib').close();
    const replaceId = lib.replace != null && desk.windows.some(w => w.id === lib.replace) ? lib.replace : null;
    if (replaceId != null) ids = ids.slice(-1);
    await loadFromLibrary(ids.map(id => lib.docs.find(d => d.id === id)).filter(Boolean), replaceId);
}

// A Library document fetched from the app -- or a folder's document read here (SFM-485) -- as a file for addFiles()
async function libFile(d) {
    if (d.handle || d.file) {                         // a folder of this PC: its handle goes along, so Save writes into it
        const file = d.file || await d.handle.getFile();
        file.srcId = d.id;
        file.fsHandle = d.handle || null;
        return file;
    }
    const r = await fetch(`/library/file/${encodeURIComponent(d.id)}`, {cache: 'no-store'});
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const blob = await r.blob();
    const file = new File([blob], d.name, {type: blob.type});
    file.libId = d.id;                                // notes on it are written into the Library's file (SFM-271)
    file.libStamp = r.headers.get('X-File-Stamp') || '';    // what 💾 sends back: the file is still this one (SFM-512)
    return file;
}

// Library documents fetched from the app and added like dropped files (replaceId: into that window)
async function loadFromLibrary(picked, replaceId = null) {
    if (!picked.length) return;
    status(`Loading ${picked.length === 1 ? picked[0].name : picked.length + ' documents'} from ${SRC}…`);
    const got = [], failed = [];
    for (const d of picked) {
        try { got.push(await libFile(d)); } catch (e) { failed.push(`${d.name} (${e.message})`); }
    }
    const done = got.length ? await addFiles(got, replaceId) : true;
    if (failed.length) status(`Not loaded from ${SRC}: ${failed.join(', ')}.`, true);
    else if (!done) status('');
    else status(`${got.length === 1 ? got[0].name : got.length + ' documents'} from ${SRC}.`);
}

if ($('dd-lib')) {
    $('dd-lib-open').addEventListener('click', () => openLibrary());
    foldControls(lib.fold, $('dd-lib-list'), libSearching, $('dd-lib-expand'), $('dd-lib-collapse'));     // SFM-398
    $('dd-lib-q').addEventListener('input', renderLibrary);
    searchSwitches('dd-lib-q', renderLibrary);                           // SFM-399
    $('dd-lib-q').addEventListener('keydown', e => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        const only = $('dd-lib-list').querySelectorAll('.dd-lib-item');
        if (lib.chosen.size) addFromLibrary([...lib.chosen]);
        else if (only.length === 1) addFromLibrary([only[0].dataset.id]);
    });
    $('dd-lib-list').addEventListener('change', e => {
        const box = e.target.closest('input[type=checkbox]');
        if (!box) return;
        if (lib.replace != null && box.checked) {     // replacing: one document only
            lib.chosen.clear();
            $('dd-lib-list').querySelectorAll('.dd-lib-item input:checked').forEach(o => {
                if (o !== box) { o.checked = false; o.closest('.dd-lib-item').classList.remove('on'); }
            });
        }
        if (box.checked) lib.chosen.add(box.value); else lib.chosen.delete(box.value);
        box.closest('.dd-lib-item').classList.toggle('on', box.checked);
        libFooter();
    });
    $('dd-lib-list').addEventListener('dblclick', e => {
        const item = e.target.closest('.dd-lib-item');
        if (item) addFromLibrary(lib.replace != null ? [item.dataset.id] : [...new Set([...lib.chosen, item.dataset.id])]);
    });
    $('dd-lib-add').addEventListener('click', () => addFromLibrary([...lib.chosen]));
    $('dd-lib-cancel').addEventListener('click', () => $('dd-lib').close());
}

// ---------------------------------------------------------------- the Library beside the desk (SFM-357)
// The Library's folder tree as a list left of the stage (same documents and search as the dialog): a click opens a
// document as a new window -- or, when it is on the desk already, brings that window to the front (Ctrl+click opens it
// once more); dragging one onto a window replaces that window's document, onto the free desk adds it. Shown / hidden
// (`desk.side`, once the user chose; until then shown when the Library has documents) and its width are part of the
// desk (IndexedDB). Only in the workbench with the Library plugin (no list in the standalone, which has no server).
const side = {docs: null, fold: newFold()};
const SIDE_MIN = 180;
const sideSearching = () => !!$('dd-side-q').value.trim();

// save = the user's choice (kept in the desk); false = shown / hidden on the desk's own default, nothing stored
function setSide(on, save = true) {
    if (!$('dd-side')) return;
    $('dd-side').hidden = !on;
    $('dd-side-grip').hidden = !on;
    $('dd-side-toggle').classList.toggle('on', on);
    if (on && !side.docs) loadSide();
    if (save) { desk.side = on; saveSoon(); }
}

function setSideWidth(px) {
    const max = Math.max(SIDE_MIN, $('dd-side').parentElement.clientWidth * 0.6);
    desk.sideW = Math.round(Math.min(max, Math.max(SIDE_MIN, px)));
    $('dd-side').style.width = desk.sideW + 'px';
}

async function loadSide() {
    $('dd-side-list').innerHTML = '<div class="dd-msg">Loading…</div>';
    sideNote('');
    try {
        [side.docs] = await Promise.all([readLibrary(), loadVersions()]);
    } catch (e) {
        side.docs = [];
        sideNote(`${FOLDERS ? 'Folders' : 'Library'} not read: ${e.message}.`, true);
    }
    renderSide();
}

function sideNote(msg, warn = false) {
    $('dd-side-note').textContent = msg;
    $('dd-side-note').classList.toggle('warn', warn);
}

function renderSide() {
    const shown = libMatches(side.docs || [], $('dd-side-q').value, 'dd-side-q');
    const item = d => `
        <div class="dd-lib-item" draggable="true" data-id="${esc(d.id)}" data-kind="${d.kind}"
             title="${esc(d.title || d.name)}&#10;${esc(sourceOf(d))}: ${esc(d.path || d.name)}${d.modified ? ` -- changed ${esc(d.modified)}` : ''}&#10;Click: open -- drag onto a window: replace its document">
            <span class="dd-kind">${KIND_LABEL[d.kind]}</span>
            ${libIdSpan(d)}
            <span class="dd-lib-title">${esc(d.title || d.name)}${(d.aliases || []).map(a => `<span class="dd-lib-alias">[${esc(a)}]</span>`).join('')}</span>
        </div>`;
    $('dd-side-list').innerHTML = folderRows() + (shown.length ? libTree(shown, item, sideSearching() ? null : side.fold)
        : noMatch(side.docs) ? `<div class="dd-msg">${noMatch(side.docs)}</div>` : '');
    markSideOpen();
    if (!$('dd-side-note').classList.contains('warn'))
        sideNote(side.docs && side.docs.length ? `${shown.length} of ${side.docs.length} documents${pvNote()}` : '');
}

// documents with a window on the desk are marked (blue edge); called whenever windows come or go
function markSideOpen() {
    if (!$('dd-side')) return;
    const open = new Set(desk.windows.map(docKey).filter(Boolean));
    $('dd-side-list').querySelectorAll('.dd-lib-item').forEach(el => el.classList.toggle('open', open.has(el.dataset.id)));
}

const LIB_DRAG = 'application/x-document-desk-library';
const isLibDrag = e => !!e.dataTransfer && Array.from(e.dataTransfer.types || []).includes(LIB_DRAG);

function openFromSide(ids, replaceId = null) {
    return loadFromLibrary(ids.map(id => (side.docs || []).find(d => d.id === id)).filter(Boolean), replaceId);
}

if ($('dd-side')) {
    $('dd-side-toggle').addEventListener('click', () => setSide($('dd-side').hidden));
    $('dd-side-close').addEventListener('click', () => setSide(false));
    $('dd-side-reload').addEventListener('click', () => { if (FOLDERS) rereadFolders(); else loadSide(); });
    foldControls(side.fold, $('dd-side-list'), sideSearching, $('dd-side-expand'), $('dd-side-collapse'));  // SFM-398
    $('dd-side-q').addEventListener('input', renderSide);
    searchSwitches('dd-side-q', renderSide);                             // SFM-399
    $('dd-side-q').addEventListener('keydown', e => {
        if (e.key === 'Escape' && e.target.value) { e.preventDefault(); e.target.value = ''; renderSide(); return; }
        if (e.key !== 'Enter') return;
        e.preventDefault();
        const only = $('dd-side-list').querySelectorAll('.dd-lib-item');
        if (only.length === 1) openFromSide([only[0].dataset.id]);
    });
    $('dd-side-list').addEventListener('click', e => {
        const item = e.target.closest('.dd-lib-item');
        if (!item) return;
        const w = !(e.ctrlKey || e.metaKey) && [...desk.windows].sort((a, b) => b.z - a.z).find(o => docKey(o) === item.dataset.id);
        if (!w) { openFromSide([item.dataset.id]); return; }
        if (w.min) restore(w); else activate(w);
        status(`“${w.name}” is on the desk already -- Ctrl+click opens it once more.`);
    });
    $('dd-side-list').addEventListener('dragstart', e => {
        const item = e.target.closest('.dd-lib-item');
        if (!item) return;
        e.dataTransfer.setData(LIB_DRAG, item.dataset.id);
        e.dataTransfer.effectAllowed = 'copy';
    });
    $('dd-side-grip').addEventListener('pointerdown', e => {
        e.preventDefault();
        const grip = e.currentTarget, left = $('dd-side').getBoundingClientRect().left;
        grip.setPointerCapture(e.pointerId);
        grip.classList.add('on');
        document.body.classList.add('dd-side-resizing');
        const move = ev => setSideWidth(ev.clientX - left);
        const up = () => {
            grip.removeEventListener('pointermove', move);
            grip.classList.remove('on');
            document.body.classList.remove('dd-side-resizing');
            saveSoon();
        };
        grip.addEventListener('pointermove', move);
        grip.addEventListener('pointerup', up, {once: true});
        grip.addEventListener('pointercancel', up, {once: true});
    });
    $('dd-side-grip').addEventListener('dblclick', () => { setSideWidth(300); saveSoon(); });
}

// ---------------------------------------------------------------- a file of this PC through the Library (SFM-483)
// Send to > Integrity Workbench (the offline package's start script) opens /document-desk?lib=<ids>; a path pasted on
// the desk (Explorer: Ctrl+Shift+C) or typed in the From Library dialog is looked up by the app (find-in-library: the
// file itself in a library folder, or a copy with the same contents) and the Library's document opens. The browser
// never reads the file; the app answers only its own pages on this PC (header X-Safety-Model: find).
const PATH_LINE = /^"?(?:[A-Za-z]:\\|\\\\)[^"<>|?*\r\n]+"?$/;
function pathLines(text) {
    const lines = String(text || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    return lines.length && lines.every(l => PATH_LINE.test(l)) ? lines : null;
}

// The Library documents `ids` on the desk: one already there comes to the front, the others are loaded. Answers how
// many of them the Library has (that the desk can show).
async function openLibIds(ids) {
    const docs = await readLibrary();
    const known = ids.map(id => docs.find(d => d.id === id)).filter(Boolean);
    const fresh = [], there = [];
    for (const d of known) {
        const w = [...desk.windows].sort((a, b) => b.z - a.z).find(o => o.libId === d.id);
        if (!w) fresh.push(d);
        else { there.push(w); if (w.min) restore(w); else activate(w); }
    }
    if (fresh.length) await loadFromLibrary(fresh);
    else if (there.length) status(`${there.length === 1 ? `“${there[0].name}” is` : 'They are'} on the desk already.`);
    return known.length;
}

async function openPaths(paths) {
    status(`Looking for ${paths.length === 1 ? 'the file' : paths.length + ' files'} in the Library…`);
    let results;
    try {
        const r = await fetch('/document-desk/api/find-in-library', {method: 'POST',
            headers: {'Content-Type': 'application/json', 'X-Safety-Model': 'find'}, body: JSON.stringify({paths})});
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(data.detail || `HTTP ${r.status}`);
        results = data.results || [];
    } catch (e) {
        status(`Not looked up in the Library: ${e.message}.`, true);
        return false;
    }
    const found = results.filter(x => x.id);
    const notes = results.filter(x => !x.id && !x.error).map(x => `${x.name} (${x.folder}) is not in the Library -- `
        + `put it into a Library folder${LOCAL_FILES ? ' or drop it on the desk' : ''}`);
    notes.push(...results.filter(x => x.error).map(x => x.error));
    if (found.length) {
        try {
            if (!await openLibIds(found.map(x => x.id))) notes.push('the Library document is not one the desk can show');
        } catch (e) { notes.push(`Library not read: ${e.message}`); }
    }
    const copies = found.filter(x => x.how === 'copy');
    if (notes.length) status(notes.join('. ') + '.', true);
    else if (copies.length) status(copies.map(x => `${x.name} = ${x.id} “${x.title}”`).join(', ')
        + ` -- the Library's document with the same contents is open (notes go into the Library's file).`);
    return found.length > 0;
}

// Ctrl+V of a copied path anywhere on the desk (not in a field, not into a sheet)
document.addEventListener('paste', e => {
    if (!$('dd-lib') || FOLDERS || sheetTarget()) return;      // the standalone has no app to ask
    const t = e.target;
    if (t && t.closest && t.closest('input, textarea, select, dialog, [contenteditable]:not([contenteditable="false"])')) return;
    const paths = pathLines(e.clipboardData && e.clipboardData.getData('text/plain'));
    if (!paths) return;
    e.preventDefault();
    openPaths(paths);
});

if ($('dd-lib-path')) {
    const go = async () => {
        const paths = pathLines($('dd-lib-path').value);
        if (!paths) { libNote('A full path, e.g. "C:\\Documents\\Spec.pdf" -- in Explorer, Ctrl+Shift+C on the file copies it.', true); return; }
        $('dd-lib').close();
        $('dd-lib-path').value = '';
        await openPaths(paths);
    };
    $('dd-lib-path').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); go(); } });
    $('dd-lib-path-go').addEventListener('click', go);
}

// One desk at a time: every Send to opens a new tab. The new tab takes the desk over -- the others save, then stop
// saving and say where the desk went. A tab with unsaved changes in a window keeps the desk and opens the documents
// itself (nothing is lost); the new tab then says so.
const deskChannel = 'BroadcastChannel' in window ? new BroadcastChannel('document-desk') : null;
const TAB_ID = Math.random().toString(36).slice(2);
function coverHandedOver(text) {
    handedOver = true;
    if (document.querySelector('.dd-handed')) return;
    const cover = document.createElement('div');
    cover.className = 'dd-handed';
    cover.innerHTML = `<div>${text}<br>Close this tab, or <button type="button">take the desk back here</button>.</div>`;
    cover.querySelector('button').addEventListener('click', () => location.reload());
    document.body.appendChild(cover);
}
if (deskChannel) deskChannel.addEventListener('message', async e => {
    const m = e.data || {};
    if (m.type !== 'take' || handedOver || m.from === TAB_ID) return;
    if (desk.windows.some(w => w.dirty)) {
        deskChannel.postMessage({type: 'kept', to: m.from});
        if (m.lib && m.lib.length) openLibIds(m.lib).catch(err => status(`Library not read: ${err.message}.`, true));
        return;
    }
    await saveNow();
    deskChannel.postMessage({type: 'given', to: m.from});
    coverHandedOver('<b>The desk is open in a newer tab</b> (a document was sent to it from Explorer).');
});

// Before this tab reads the desk: the other desk tabs hand it over (or one keeps it). True = this tab has the desk.
function takeDesk(ids) {
    if (!deskChannel) return Promise.resolve(true);
    return new Promise(resolve => {
        let kept = false;
        const hear = e => { const m = e.data || {}; if (m.to === TAB_ID && m.type === 'kept') kept = true; };
        deskChannel.addEventListener('message', hear);
        deskChannel.postMessage({type: 'take', from: TAB_ID, lib: ids});
        setTimeout(() => { deskChannel.removeEventListener('message', hear); resolve(!kept); }, 600);
    });
}

// ---------------------------------------------------------------- folders of this PC (SFM-485)
// The standalone Desk has no Library: the user adds folders of this PC instead, and their PDFs, Word, Excel, CSV files
// and images make the same list beside the desk and the same dialog (folder tree, search, click / drag / tick to open).
// Edge / Chrome: the browser's folder picker; the folders' handles are kept in this browser (IndexedDB), so the list
// comes back after a reload -- the browser may then ask once more whether the page may read a folder ("Allow access
// again"). Other browsers: a folder chosen for this visit only. Read in this browser, nothing is uploaded; a document
// opened from a folder keeps its file's handle, so Save writes an edited sheet back into that file. A folder is read
// once per visit (⟳ reads them again); hidden entries (.name) and Office lock files (~$name) are skipped.
const dirs = {roots: [], loaded: false, nextId: 1};
const MAX_ENTRIES = 20000;                     // entries read per folder at most (a whole drive picked by mistake)
const PICKER = typeof window.showDirectoryPicker === 'function';
const NO_FOLDER = 'No folder yet -- <button type="button" class="secondary" data-add-folder="1">＋ Add folder…</button>'
    + ' or drag a folder from Explorer onto this list.<br>Its PDFs, Word, Excel, CSV files and images are listed here, '
    + 'subfolders included. Read in this browser, nothing is uploaded.';
// A picker that comes back "cancelled" sooner than this was not shown: a policy of this PC blocks it (customer PCs:
// file dialogs or file access switched off) -- said so, with the way that needs no dialog (drag the folder onto the list)
const BLOCKED_MS = 600;

async function loadRoots() {
    if (dirs.loaded) return;
    dirs.loaded = true;
    try { dirs.roots = ((await db.getFolders()) || []).filter(r => r && r.handle && r.name); } catch (e) { dirs.roots = []; }
    dirs.nextId = Math.max(0, ...dirs.roots.map(r => +r.id || 0)) + 1;
}

// only the handles are kept (a folder of the upload field is for this visit)
const saveRoots = () => db.putFolders(dirs.roots.filter(r => r.handle).map(({id, name, handle}) => ({id, name, handle})))
    .catch(storageFailed);

async function folderDocs() {
    await loadRoots();
    const docs = [];
    for (const r of dirs.roots) {
        r.scan = r.scan || scanRoot(r);            // one reading per folder, also when the list and the dialog ask at once
        docs.push(...await r.scan);
    }
    return docs.sort((a, b) => a.name.localeCompare(b.name, undefined, {numeric: true}));
}

// r.docs and r.state are set when the reading is done
async function scanRoot(r) {
    const docs = [];
    let state = 'ok', cut = false;
    const add = (path, src) => {
        const name = path.split('/').pop(), kind = kindOf({name, type: ''});
        if (kind && !/^(\.|~\$)/.test(name))
            docs.push({id: `${r.id}:${path}`, label: '', name, title: name, path, root: r.name, root_label: r.name,
                         rootId: r.id, kind, ...src});
    };
    if (r.entry) try {                             // a dropped folder's entry: read from disk again on every ⟳ (SFM-486)
        for (const f of await entryFiles(r.entry)) add(f.relPath, {file: f});
    } catch (e) {
        state = 'gone';
        docs.length = 0;
    } else if (r.files) {                          // the upload field: the files of this visit
        for (const f of r.files) add(f.relPath || f.webkitRelativePath.split('/').slice(1).join('/') || f.name, {file: f});
    } else try {
        if ((await r.handle.queryPermission({mode: 'read'})) !== 'granted') state = 'ask';
        else {
            let seen = 0;
            const walk = async (dir, pre) => {
                for await (const [name, h] of dir.entries()) {
                    if (++seen > MAX_ENTRIES) { cut = true; return; }
                    if (name.startsWith('.')) continue;
                    if (h.kind === 'directory') await walk(h, pre + name + '/');
                    else add(pre + name, {handle: h});
                    if (cut) return;
                }
            };
            await walk(r.handle, '');
        }
    } catch (e) {
        state = 'gone';
        docs.length = 0;
    }
    Object.assign(r, {docs, state, cut});
    return docs;
}

// the folders that show no document: they need access again, are gone, are empty -- or were read only in part
function folderRows() {
    if (!FOLDERS) return '';
    return dirs.roots.filter(r => r.docs && (r.state !== 'ok' || !r.docs.length || r.cut)).map(r =>
        `<div class="dd-root-row${r.state === 'ok' ? '' : ' warn'}" data-root-row="${r.id}">📁 <b>${esc(r.name)}</b> `
        + (r.state === 'ask' ? `<button type="button" class="secondary" data-grant="${r.id}" title="The browser asks whether this page may read the folder again">Allow access again</button>`
           : r.state === 'gone' ? '<span>not found -- moved, renamed or deleted?</span>'
           : r.cut ? `<span>only the first ${MAX_ENTRIES} entries read</span>` : '<span>no PDF, Word, Excel, CSV or image</span>')
        + rootX(r.id) + '</div>').join('');
}

const rootX = id => `<button type="button" class="secondary dd-root-x" data-root="${id}" title="Remove this folder from the list -- the folder and its files are not touched">×</button>`;
const libIdSpan = d => (d.label ?? d.id) ? `<span class="dd-lib-id">${esc(d.label ?? d.id)}</span>` : '';

// The picker is asked first, while the click still counts as the user's (nothing awaited before it)
async function addFolder() {
    if (!PICKER) { pickWithField(); return; }
    const asked = performance.now();
    let handle;
    try { handle = await window.showDirectoryPicker({id: 'document-desk', mode: 'read'}); }
    catch (e) {
        if (e.name === 'AbortError' && performance.now() - asked > BLOCKED_MS) return;     // closed by the user
        pickerBlocked(e.name === 'AbortError' ? '' : `${e.name}: ${e.message}`);
        return;
    }
    await loadRoots();
    if (await knownRoot(handle)) return;
    await addRoot({handle}, handle.name);
}

// browsers without the folder picker: the folder upload field ("cancel" at once = blocked as well)
function pickWithField() {
    const input = $('dd-folder-input'), asked = performance.now();
    input.addEventListener('cancel', () => { if (performance.now() - asked < BLOCKED_MS) pickerBlocked(''); }, {once: true});
    input.click();
}

function pickerBlocked(detail) {
    status(`The folder picker did not open${detail ? ` (${detail})` : ''} -- this PC's browser settings seem to block it. `
        + 'Drag the folder from Explorer onto the Folders list instead.', true);
    if ($('dd-side').hidden) setSide(true);
}

async function knownRoot(handle) {
    for (const r of dirs.roots)
        if (r.handle && await r.handle.isSameEntry(handle).catch(() => false)) { status(`“${r.name}” is in the list already.`); return true; }
    return false;
}

// Folders dragged from Explorer onto the list: kept like picked ones (Edge / Chrome give their handles), else read
// for this visit (the entries of the drop). Taken during the drop event -- the items are gone after it.
// SFM-486: a policy of this PC may refuse reading through the handle (customer PC: "Allow access again" at once, and
// allowing is refused too) -- then the drop's entries are read, which that policy does not cover, for this visit.
function dropJobs(e) {
    return Array.from(e.dataTransfer.items || []).filter(i => i.kind === 'file').map(i => ({
        handle: i.getAsFileSystemHandle ? i.getAsFileSystemHandle().catch(() => null) : Promise.resolve(null),
        entry: i.webkitGetAsEntry ? i.webkitGetAsEntry() : null,
    }));
}

async function dropFolders(jobs) {
    await loadRoots();
    let added = 0, files = 0;
    for (const j of jobs) {
        const h = await j.handle, dir = !!h && h.kind === 'directory';
        const entryDir = !!j.entry && j.entry.isDirectory;
        if (dir && (!entryDir || await canRead(h))) {
            if (!await knownRoot(h)) await addRoot({handle: h}, h.name);
            added++;
        } else if (entryDir) {
            if (dir) await forgetRoot(h);         // the same folder kept unreadable before: replaced by this reading
            await addRoot({entry: j.entry}, j.entry.name,
                          dir ? ' -- this PC does not let the page keep the folder: drag it in again after a reload.' : '');
            added++;
        } else files++;
    }
    if (!added) status(files ? 'Only folders go onto this list -- drop files onto the desk (or Add files…).'
        : 'Nothing added -- drag a folder from Explorer onto this list.', true);
}

// the documents of a dropped folder's entries, with their path inside it (at most MAX_ENTRIES entries)
async function entryFiles(dir, pre = '', out = [], seen = {n: 0}) {
    const reader = dir.createReader();
    for (;;) {
        const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
        if (!batch.length) return out;
        for (const en of batch) {
            if (++seen.n > MAX_ENTRIES || en.name.startsWith('.')) continue;
            if (en.isDirectory) await entryFiles(en, pre + en.name + '/', out, seen);
            else if (kindOf({name: en.name, type: ''})) {
                const f = await new Promise((res, rej) => en.file(res, rej));
                f.relPath = pre + en.name;
                out.push(f);
            }
        }
    }
}

const canRead = h => h.queryPermission({mode: 'read'}).then(s => s === 'granted', () => false);

async function forgetRoot(handle) {
    const same = [];
    for (const r of dirs.roots) if (r.handle && await r.handle.isSameEntry(handle).catch(() => false)) same.push(r);
    if (same.length) dirs.roots = dirs.roots.filter(r => !same.includes(r));
}

async function addRoot(src, base, note = '') {
    let name = base, n = 2;
    while (dirs.roots.some(r => r.name === name)) name = `${base} (${n++})`;
    const r = {id: dirs.nextId++, name, ...src};
    dirs.roots.push(r);
    saveRoots();
    status(`Reading “${name}”…`);
    await foldersChanged(true);
    status(`“${name}”: ${r.docs.length} document${r.docs.length === 1 ? '' : 's'}${r.cut ? ` (only the first ${MAX_ENTRIES} entries read)` : ''}${note || '.'}`,
           false, !!note);
}

async function removeRoot(id) {
    const r = dirs.roots.find(o => o.id === id);
    if (!r || !confirm(`Remove “${r.name}” from the list?\n\nThe folder and its files are not touched; windows already on the desk stay.`)) return;
    dirs.roots = dirs.roots.filter(o => o !== r);
    saveRoots();
    await foldersChanged();
}

const DRAG_AGAIN = 'Drag the folder from Explorer onto this list again: it is then read for this visit.';  // SFM-486

async function grantRoot(id) {
    const r = dirs.roots.find(o => o.id === id);
    if (!r || !r.handle) return;
    try {
        if ((await r.handle.requestPermission({mode: 'read'})) !== 'granted') { status(`Not allowed to read “${r.name}”. ${DRAG_AGAIN}`, true); return; }
    } catch (e) { status(`“${r.name}”: ${e.message} ${DRAG_AGAIN}`, true); return; }
    r.scan = r.docs = null;
    await foldersChanged();
}

function rereadFolders() {
    dirs.roots.forEach(r => { r.scan = r.docs = null; });
    return foldersChanged();
}

// show: the list beside the desk opens (a folder was just added)
async function foldersChanged(show = false) {
    refDocsCache = null;
    side.docs = null;
    if (show && $('dd-side').hidden) setSide(true);     // reads the list
    else if (!$('dd-side').hidden) loadSide();
    await folderDocs();                                // the same reading as the list's (one per folder)
    if ($('dd-lib').open) { lib.docs = await readLibrary(); renderLibrary(); }
}

if (FOLDERS) {
    for (const list of [$('dd-side-list'), $('dd-lib-list')]) list.addEventListener('click', e => {
        const b = e.target.closest('button[data-root], button[data-grant], button[data-add-folder]');
        if (!b) return;
        e.preventDefault();                       // inside a folder's heading: no fold
        e.stopPropagation();
        if (b.dataset.root) removeRoot(+b.dataset.root);
        else if (b.dataset.grant) grantRoot(+b.dataset.grant);
        else addFolder();
    });
    $('dd-folder-add').addEventListener('click', addFolder);
    $('dd-lib-folder-add').addEventListener('click', addFolder);
    $('dd-folder-input').addEventListener('change', e => {      // browsers without the folder picker
        const list = Array.from(e.target.files || []);
        e.target.value = '';
        if (list.length) addRoot({files: list}, (list[0].webkitRelativePath || '').split('/')[0] || 'Folder');
    });
    const sideEl = $('dd-side'), folderDrag = e => hasFiles(e) && !isLibDrag(e);
    for (const type of ['dragenter', 'dragover', 'dragleave', 'drop']) sideEl.addEventListener(type, e => {
        if (!folderDrag(e)) return;
        e.preventDefault();
        e.stopPropagation();                      // not the desk's drop (files as windows)
        if (type === 'dragleave') { if (!sideEl.contains(e.relatedTarget)) sideEl.classList.remove('dd-side-drop'); return; }
        if (type !== 'drop') { e.dataTransfer.dropEffect = 'copy'; sideEl.classList.add('dd-side-drop'); return; }
        sideEl.classList.remove('dd-side-drop');
        hideDrop();
        dropFolders(dropJobs(e));
    });
}

async function init() {
    const asked = $('dd-lib') && !FOLDERS ? (new URLSearchParams(location.search).get('lib') || '').split(',')
        .filter(id => /^[A-Za-z0-9_.-]{1,40}$/.test(id)) : [];
    if (asked.length) {
        history.replaceState(null, '', location.pathname);
        if (!await takeDesk(asked)) {
            coverHandedOver('<b>Opened on the Document Desk in your other tab</b> -- it has unsaved changes, so it '
                + 'keeps the desk. Switch to that tab.');
            return;
        }
    }
    await restoreDesk();
    if (asked.length) {
        try {
            if (!await openLibIds(asked)) status(`Not in the Library (any more): ${asked.join(', ')}.`, true);
        } catch (e) { status(`Library not read: ${e.message}.`, true); }
    }
}

async function restoreDesk() {
    let saved = null;
    try { saved = await db.getState(); } catch (e) { storageFailed(e); }
    if (saved && Array.isArray(saved.windows)) Object.assign(desk, saved);
    desk.windows.forEach(mount);
    const top = [...desk.windows].sort((a, b) => b.z - a.z)[0];
    if (top) { activeId = top.id; desk.windows.forEach(paint); }
    setSlim(!!desk.slim);
    setClean(!!desk.clean);
    setSync(!!desk.sync);
    if ($('dd-side')) {
        if (desk.sideW) setSideWidth(desk.sideW);
        if (typeof desk.side === 'boolean') setSide(desk.side, false);     // the user's own choice
        else loadSide().then(() => {
            if (typeof desk.side !== 'boolean') setSide((FOLDERS ? dirs.roots.length : side.docs.length) > 0, false);
        });
    }
    fillLayouts();
    markArrange();
    refreshEmpty();
    renderTray();
}

const byId = id => desk.windows.find(w => w.id === id);
window.documentDesk = {ready: init(), desk, addFiles, arrange, applyLayout, formatNumber, readXlsx,
    saveFile: id => saveFile(byId(id)),
    exportWindow: id => { const w = byId(id); return exportBook(live.get(w.id).book, w.name); },
    attachHandle: (id, handle) => { files.get(byId(id).fileId).handle = handle; }};
