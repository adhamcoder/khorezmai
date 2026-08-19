// services/mcpBrowser.js
//
// Khorezmai "hands" for the WEB — an MCP (stdio JSON-RPC) server that lets the Claude
// agent DRIVE a real browser (Playwright/chromium) against a module's TEST env, the
// same way services/mcpDevice.js drives the Android emulator:
//   • web_ui        — the interactive elements (text/role) → click them BY TEXT
//   • web_screenshot— to a PNG file (the agent opens it with `Read` and LOOKS at it)
//   • web_click / web_type / web_key / web_scroll / web_open / web_back / web_wait
//   • web_console   — ERRORS from the browser console (blank page / TDZ / CSP show up here)
//   • web_network   — 4xx/5xx and failed requests (an endpoint mismatch is visible at once)
//   • report_issue  — record a defect noticed along the way into the 🐞 Findings list
//
// The console + network window has no equivalent on mobile, and it is exactly what catches
// our documented bug classes ([ENDPOINT MATCH] 404, [EMPTY STATE], blank page) DIRECTLY.
//
// SAFETY: the target address is pinned by ENV (KH_WEB_BASE_URL = the module's test_url) —
// the agent cannot navigate to any other origin (production / an external site).
//
// CRITICAL: stdout = the JSON-RPC channel; every log line is redirected to stderr.

console.log = (...a) => process.stderr.write(a.map(String).join(' ') + '\n');
console.info = console.log;
console.debug = console.log;

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const { chromium } = require('playwright-core');

const BASE_URL   = String(process.env.KH_WEB_BASE_URL || '').replace(/\/+$/, '');
const SHOTS_DIR  = process.env.KH_SHOTS_DIR || '/tmp/kh-web-shots';
const MAX_ACTIONS = Number(process.env.KH_MAX_ACTIONS || 120);
const API_URL    = process.env.KH_API_URL || 'http://127.0.0.1:3001';
const INTERNAL   = process.env.KH_INTERNAL_TOKEN || '';
const TASK_ID    = process.env.KH_TASK_ID || null;
const RUN_ID     = process.env.KH_RUN_ID || null;   // ✋ pause is per RUN (emulator + browser together)
const PROJECT_ID = process.env.KH_PROJECT_ID || null;
const MODULE_ID  = process.env.KH_MODULE_ID || null;
const MEDIA_DIR  = process.env.KH_MEDIA_DIR || path.join(__dirname, '../public/media');

let actions = 0, shotNo = 0, started = false, operatorPaused = false;
let browser = null, page = null;
const consoleErrors = [];
const netFails = [];
const push = (arr, v) => { arr.push({ t: Date.now(), v: String(v).slice(0, 400) }); if (arr.length > 200) arr.shift(); };

// The same chromium lookup as the video-QA runner (the app runs as the `khorezmai` user →
// it cannot read /root/.cache, so the HOME cache is tried first).
let _chrome = null;
function chromePath() {
    if (_chrome !== null) return _chrome;
    const roots = [];
    if (process.env.HOME) roots.push(path.join(process.env.HOME, '.cache', 'ms-playwright'));
    roots.push('/home/khorezmai/.cache/ms-playwright', '/root/.cache/ms-playwright');
    for (const r of [...new Set(roots)]) {
        try {
            const out = execSync(`find ${JSON.stringify(r)} -name chrome -path '*chrome-linux*' -type f 2>/dev/null | sort -r | head -1`, { timeout: 5000 }).toString().trim();
            if (out) { _chrome = out; return _chrome; }
        } catch {}
    }
    _chrome = '';
    return _chrome;
}

// ── Live view + operator pause (the same channel as mcpDevice) ─────────────
// So the operator can watch LIVE, a frame is saved after every action (overwritten in
// public/media) and its URL is pushed over socket.io — the browser refreshes it with
// `?t=`. This is cheap: only the address travels over the socket.
let liveFrameUrl = null;
async function saveLiveFrame() {
    if (!page || !MODULE_ID) return null;
    try {
        fs.mkdirSync(MEDIA_DIR, { recursive: true });
        const name = `agentlive_m${MODULE_ID}.png`;
        // NOTE: Playwright validates `path` by its EXTENSION — `.png.tmp` fails with
        // "unsupported file extension" (silently, so no frame is written; this exact bug
        // left the panel empty during the first live run). So we take a buffer and write
        // it ourselves (atomically: tmp → rename).
        const buf = await page.screenshot();
        const tmp = path.join(MEDIA_DIR, `.${name}.tmp`);
        fs.writeFileSync(tmp, buf);
        fs.renameSync(tmp, path.join(MEDIA_DIR, name));
        liveFrameUrl = `/media/${name}?t=${Date.now()}`;
        return liveFrameUrl;
    } catch { return null; }
}

async function publish(phase, action, detail, frame) {
    if (!INTERNAL) return;
    try {
        const r = await fetch(`${API_URL}/internal/emu-agent`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-KH-Internal': INTERNAL },
            body: JSON.stringify({
                surface: 'web', moduleId: MODULE_ID, taskId: TASK_ID, runId: RUN_ID, phase,
                action, detail: typeof detail === 'string' ? detail : JSON.stringify(detail || {}),
                frame: frame || undefined,
            }),
            signal: AbortSignal.timeout(4000),
        });
        const j = await r.json().catch(() => ({}));
        operatorPaused = !!j.paused;
    } catch { /* the run continues even if the live view is unavailable */ }
}

function audit(action, detail) {
    try {
        fs.mkdirSync(SHOTS_DIR, { recursive: true });
        fs.appendFileSync(path.join(SHOTS_DIR, 'actions.jsonl'), JSON.stringify({ t: Date.now(), action, detail }) + '\n');
    } catch {}
    process.stderr.write(`[WEB] ${action} ${typeof detail === 'string' ? detail : JSON.stringify(detail || {})}\n`);
    if (!started) { started = true; publish('start', null, null); }
    // The frame is refreshed after actions that CHANGE the page (read-only calls leave
    // the page as it was → no pointless screenshot).
    const VISUAL = /^(open|click|type|key|scroll|back|screenshot)$/.test(action);
    (VISUAL ? saveLiveFrame() : Promise.resolve(liveFrameUrl))
        .then(f => publish('action', action, detail, f))
        .catch(() => publish('action', action, detail));
}

// BEFORE every MUTATING action we ask the server for the current pause state — caching is
// not enough (the publish response lagged one action behind, so after ✋ the first click
// still went through). A pause pressed on the emulator surface shows up here too
// (one RUN — every surface stops together).
async function refreshPaused() {
    if (!INTERNAL) return;
    try {
        const r = await fetch(`${API_URL}/internal/emu-agent`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-KH-Internal': INTERNAL },
            body: JSON.stringify({ surface: 'web', moduleId: MODULE_ID, runId: RUN_ID, phase: 'ping' }),
            signal: AbortSignal.timeout(3000),
        });
        const j = await r.json().catch(() => ({}));
        if (typeof j.paused === 'boolean') operatorPaused = j.paused;
    } catch { /* if the server does not answer we keep the last known state */ }
}

async function spend() {
    await refreshPaused();
    if (operatorPaused) throw new Error("✋ The operator has TAKEN CONTROL — do not touch the page; write your verdict from the information you already have.");
    if (++actions > MAX_ACTIONS) throw new Error(`Action budget exhausted (${MAX_ACTIONS}). Write your verdict.`);
}

async function ensurePage() {
    if (page) return page;
    if (!BASE_URL) throw new Error('KH_WEB_BASE_URL is not configured (the module test URL)');
    const exe = chromePath();
    if (!exe) throw new Error("Chromium not found (Playwright is not installed)");
    browser = await chromium.launch({ headless: true, executablePath: exe, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, ignoreHTTPSErrors: true });
    page = await ctx.newPage();
    page.on('console', (m) => { if (m.type() === 'error') push(consoleErrors, m.text()); });
    page.on('pageerror', (e) => push(consoleErrors, 'pageerror: ' + (e && e.message)));
    // NOTE: `r.request()` can throw on some responses — we read url/status SEPARATELY,
    // otherwise the whole handler dies and 404s never make it into the list (in a live run
    // the console showed a 404 while web_network came back empty).
    page.on('response', (r) => {
        let st = 0, url = '';
        try { st = r.status(); url = r.url(); } catch { return; }
        if (st < 400) return;
        let method = '';
        try { method = r.request().method(); } catch {}
        push(netFails, `${st} ${method} ${url}`);
    });
    page.on('requestfailed', (r) => { try { push(netFails, `FAILED ${r.method()} ${r.url()} — ${(r.failure() || {}).errorText || ''}`); } catch {} });
    await page.goto(BASE_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
    return page;
}

// Collect the INTERACTIVE elements on the page. Each one gets a `data-kh-idx` attribute →
// afterwards EXACTLY that element is clicked (no guessing at brittle CSS selectors; the web
// equivalent of emu_ui). The indexes are refreshed on every call.
const SCAN_JS = `(() => {
  const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
    return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0'; };
  const sel = 'a,button,input,select,textarea,[role=button],[role=link],[role=tab],[onclick],summary';
  const out = [];
  document.querySelectorAll('[data-kh-idx]').forEach(e => e.removeAttribute('data-kh-idx'));
  [...document.querySelectorAll(sel)].filter(vis).slice(0, 80).forEach((el, i) => {
    el.setAttribute('data-kh-idx', String(i));
    const txt = (el.innerText || el.value || el.placeholder || el.getAttribute('aria-label') || el.getAttribute('title') || '').trim().replace(/\\s+/g, ' ').slice(0, 70);
    // LABEL: fields are usually identified by a label such as "Email address", and that is
    // exactly the text the agent searches for (in a live run into:"Email address" was not
    // found and the agent had to fall back to indexes). So we also return label[for], the
    // wrapping label, or the text of the preceding element.
    let label = '';
    try {
      const id = el.getAttribute('id');
      const byFor = id ? document.querySelector('label[for="' + CSS.escape(id) + '"]') : null;
      const wrap = el.closest('label');
      const prev = el.previousElementSibling;
      label = ((byFor || wrap || prev || {}).innerText || '').trim().replace(/\s+/g, ' ').slice(0, 50);
    } catch (e) {}
    out.push({ i, tag: el.tagName.toLowerCase(), type: el.getAttribute('type') || '', name: el.getAttribute('name') || '', text: txt, label });
  });
  const heads = [...document.querySelectorAll('h1,h2,h3')].filter(vis).slice(0, 8).map(h => h.innerText.trim().replace(/\\s+/g, ' ').slice(0, 80));
  const body = (document.body ? document.body.innerText : '').replace(/\\s+/g, ' ').trim().slice(0, 600);
  return { url: location.href, title: document.title, heads, body, els: out };
})()`;

function fmtUi(s) {
    const lines = [];
    lines.push(`URL: ${s.url}`);
    if (s.title) lines.push(`Title: ${s.title}`);
    if (s.heads && s.heads.length) lines.push(`Headings: ${s.heads.join(' | ')}`);
    lines.push('--- Elements ---');
    lines.push(...(s.els || []).map(e =>
        `[${e.i}] <${e.tag}${e.type ? ':' + e.type : ''}> "${e.text}"${e.label ? ` (label: ${e.label})` : ''}${e.name ? ` name=${e.name}` : ''}`));
    lines.push('--- Page text (short) ---');
    lines.push(s.body || '(empty)');
    return lines.join('\n');
}

async function scan() { const p = await ensurePage(); return p.evaluate(SCAN_JS); }

// ORDER matters when matching by text: exact match > starts-with > contains.
// `preferInput` (used by web_type) looks at input fields ONLY first, otherwise a search for
// "Password" landed on the "Forgot your password?" LINK (this happened in a live run and
// the agent had to fall back to indexes).
function pickByText(els, needle, preferInput) {
    const n = needle.toLowerCase();
    const isInput = (e) => /input|textarea|select/.test(e.tag);
    const score = (e) => {
        const t = (e.text || '').toLowerCase(), l = (e.label || '').toLowerCase(), nm = (e.name || '').toLowerCase();
        if (t === n || l === n || nm === n) return 3;
        if (t.startsWith(n) || l.startsWith(n) || nm.startsWith(n)) return 2;
        if (t.includes(n) || l.includes(n) || nm.includes(n)) return 1;
        return 0;
    };
    const pools = preferInput ? [els.filter(isInput), els] : [els];
    for (const pool of pools) {
        const best = pool.map(e => ({ e, s: score(e) })).filter(x => x.s > 0).sort((a, b) => b.s - a.s)[0];
        if (best) return best.e;
    }
    return null;
}

async function resolveSelector(args, opts = {}) {
    const p = await ensurePage();
    if (args.selector) return { sel: String(args.selector), how: String(args.selector) };
    const s = await p.evaluate(SCAN_JS);
    if (Number.isInteger(args.index)) {
        const el = (s.els || []).find(e => e.i === args.index);
        if (!el) throw new Error(`No element with index [${args.index}] — call web_ui again`);
        return { sel: `[data-kh-idx="${args.index}"]`, how: `[${args.index}] "${el.text}"` };
    }
    if (args.text) {
        const el = pickByText(s.els || [], String(args.text), !!opts.preferInput);
        if (!el) throw new Error(`No element containing "${args.text}" on the page. Current page:\n${fmtUi(s)}`);
        return { sel: `[data-kh-idx="${el.i}"]`, how: `"${el.label || el.text || el.name}"` };
    }
    throw new Error('one of text, index or selector is required');
}

const TOOLS = [
    { name: 'web_ui', description: "The interactive elements on the page (buttons/links/inputs) + headings + page text. Call this BEFORE every click and address the element by TEXT or INDEX.", inputSchema: { type: 'object', properties: {} } },
    { name: 'web_open', description: "Open a page of the test site. Pass a RELATIVE path only (e.g. '/login' or '/#users') — no other site can be reached.", inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
    { name: 'web_click', description: 'Click: {text:"Sign in"} or {index:3} or {selector:"..."}.', inputSchema: { type: 'object', properties: { text: { type: 'string' }, index: { type: 'integer' }, selector: { type: 'string' } } } },
    { name: 'web_type', description: "Type into a field: {text:'...', into:'Email'} (into = the field's text/name) or {index}/{selector}.", inputSchema: { type: 'object', properties: { text: { type: 'string' }, into: { type: 'string' }, index: { type: 'integer' }, selector: { type: 'string' } }, required: ['text'] } },
    { name: 'web_key', description: "A keyboard key: Enter | Tab | Escape | ArrowDown ...", inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } },
    { name: 'web_scroll', description: "Scroll the page: {direction:'down'|'up'} or {toText:'...'} (scroll until that text is visible).", inputSchema: { type: 'object', properties: { direction: { type: 'string' }, toText: { type: 'string' } } } },
    { name: 'web_screenshot', description: "A screenshot (PNG) — the path is returned, open it with `Read` (to SEE the design/layout/error screen).", inputSchema: { type: 'object', properties: { note: { type: 'string' }, full: { type: 'boolean' } } } },
    { name: 'web_console', description: "ERRORS from the browser console (JS crash, TDZ, CSP blocks). If the page is blank/empty, check this FIRST.", inputSchema: { type: 'object', properties: {} } },
    { name: 'web_network', description: "Failed requests: 4xx/5xx and network failures. For a 'the data does not show up' bug the REAL cause is here (a 404 endpoint, a 500 backend).", inputSchema: { type: 'object', properties: {} } },
    { name: 'web_back', description: 'Go back.', inputSchema: { type: 'object', properties: {} } },
    { name: 'web_wait', description: 'Wait (1-15 seconds) — for animation/network.', inputSchema: { type: 'object', properties: { seconds: { type: 'integer' } }, required: ['seconds'] } },
    {
        name: 'report_issue',
        description: "Record a DEFECT you noticed along the way (broken button, wrong text, misplaced layout, console error...). This does NOT affect the outcome of your main task — the operator reviews the list and can turn it into a task with one click. A screenshot is attached automatically.",
        inputSchema: { type: 'object', properties: { title: { type: 'string' }, severity: { type: 'string' }, detail: { type: 'string' }, screenshot: { type: 'boolean' } }, required: ['title'] },
    },
];

async function callTool(name, args) {
    args = args || {};
    const p = await ensurePage();

    if (name === 'web_ui') {
        const s = await p.evaluate(SCAN_JS);
        audit('ui', `${(s.els || []).length} elements · ${s.url}`);
        return fmtUi(s);
    }

    if (name === 'web_open') {
        await spend();
        const rel = String(args.path || '/');
        if (/^https?:\/\//i.test(rel) && !rel.startsWith(BASE_URL)) {
            throw new Error(`Only the test site can be opened (${BASE_URL}). Pass a relative path.`);
        }
        const url = /^https?:\/\//i.test(rel) ? rel : BASE_URL + (rel.startsWith('/') ? rel : '/' + rel);
        await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
        audit('open', url);
        return `Opened: ${url}. Now look at the page with web_ui.`;
    }

    if (name === 'web_click') {
        await spend();
        const t = await resolveSelector(args);
        await p.click(t.sel, { timeout: 15_000 });
        await p.waitForTimeout(600);
        audit('click', t.how);
        return `Clicked: ${t.how}. Check the result with web_ui / web_screenshot.`;
    }

    if (name === 'web_type') {
        await spend();
        const t = await resolveSelector(
            { ...args, text: args.into || args.text, index: args.index, selector: args.selector },
            { preferInput: true },   // "Password" → the password FIELD, not a link
        );
        await p.fill(t.sel, String(args.text), { timeout: 15_000 });
        audit('type', `${t.how} ← "${String(args.text).slice(0, 40)}"`);
        return `Typed into: ${t.how}`;
    }

    if (name === 'web_key') {
        await spend();
        await p.keyboard.press(String(args.key));
        await p.waitForTimeout(400);
        audit('key', String(args.key));
        return `Key: ${args.key}`;
    }

    if (name === 'web_scroll') {
        await spend();
        if (args.toText) {
            await p.evaluate((txt) => {
                const el = [...document.querySelectorAll('*')].find(e => (e.innerText || '').includes(txt));
                if (el) el.scrollIntoView({ block: 'center' });
            }, String(args.toText));
        } else {
            const dir = String(args.direction || 'down') === 'up' ? -1 : 1;
            await p.mouse.wheel(0, dir * 700);
        }
        await p.waitForTimeout(400);
        audit('scroll', args.toText ? `→ "${args.toText}"` : String(args.direction || 'down'));
        return 'Scrolled.';
    }

    if (name === 'web_screenshot') {
        await spend();
        fs.mkdirSync(SHOTS_DIR, { recursive: true });
        const file = path.join(SHOTS_DIR, `${String(++shotNo).padStart(3, '0')}.png`);
        await p.screenshot({ path: file, fullPage: !!args.full });
        audit('screenshot', { file, note: args.note || '' });
        return `Screenshot saved: ${file}\n(To look at it, open this file with the Read tool.)`;
    }

    if (name === 'web_console') {
        const list = consoleErrors.slice(-30).map(x => '· ' + x.v);
        audit('console', `${consoleErrors.length} errors`);
        return list.length ? `Console errors (last ${list.length}):\n${list.join('\n')}` : 'No errors in the console.';
    }

    if (name === 'web_network') {
        const list = netFails.slice(-30).map(x => '· ' + x.v);
        // Playwright does NOT surface some resource errors (favicon and the like) as a
        // `response` event, yet the browser logs "Failed to load resource ... 404" to the
        // console — exactly what happened in a live run. So we merge both sources.
        const fromConsole = consoleErrors
            .filter(x => /failed to load resource|net::ERR|ERR_/i.test(x.v))
            .slice(-10).map(x => '· (console) ' + x.v);
        const all = [...list, ...fromConsole];
        audit('network', `${all.length} problem request(s)`);
        return all.length
            ? `Failed requests (last ${all.length}):\n${all.join('\n')}`
            : 'All requests succeeded (no 4xx/5xx).';
    }

    if (name === 'web_back') { await spend(); await p.goBack({ timeout: 20_000 }).catch(() => {}); audit('back', ''); return 'Navigated back.'; }

    if (name === 'web_wait') {
        const s = Math.min(15, Math.max(1, Number(args.seconds) || 2));
        await p.waitForTimeout(s * 1000);
        return `Waited ${s} second(s).`;
    }

    if (name === 'report_issue') {
        const title = String(args.title || '').trim().slice(0, 200);
        if (!title) throw new Error('title is required');
        const severity = ['low', 'medium', 'high'].includes(String(args.severity)) ? String(args.severity) : 'low';
        let shotUrl = null;
        if (args.screenshot !== false) {
            try {
                fs.mkdirSync(MEDIA_DIR, { recursive: true });
                const fname = `finding_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.png`;
                await p.screenshot({ path: path.join(MEDIA_DIR, fname) });
                shotUrl = `/media/${fname}`;
            } catch {}
        }
        let saved = null;
        if (INTERNAL) {
            try {
                const r = await fetch(`${API_URL}/internal/agent-finding`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'X-KH-Internal': INTERNAL },
                    body: JSON.stringify({
                        projectId: PROJECT_ID, moduleId: MODULE_ID, taskId: TASK_ID,
                        title, severity, detail: String(args.detail || '').slice(0, 4000), screenshotUrl: shotUrl,
                    }),
                    signal: AbortSignal.timeout(6000),
                });
                saved = await r.json().catch(() => null);
            } catch {}
        }
        audit('finding', `[${severity}] ${title}`);
        return saved && saved.ok
            ? `Finding recorded (#${saved.id}${saved.dedup ? ", seen before" : ''}). Continue the test.`
            : 'Finding recorded (locally). Continue the test.';
    }

    throw new Error(`Unknown tool: ${name}`);
}

// ── JSON-RPC over stdio (same as mcpEyes/mcpDevice) ────────────────────────
function send(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }

async function handle(req) {
    const { id, method, params } = req;
    if (method === 'initialize') {
        send({ jsonrpc: '2.0', id, result: {
            protocolVersion: (params && params.protocolVersion) || '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'khorezmai-browser', version: '1.0.0' },
        } });
        return;
    }
    if (method === 'tools/list') { send({ jsonrpc: '2.0', id, result: { tools: TOOLS } }); return; }
    if (method === 'tools/call') {
        const tname = params && params.name;
        try {
            const text = await callTool(tname, (params && params.arguments) || {});
            send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: String(text) }] } });
        } catch (err) {
            send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `Error: ${(err && err.message) || err}` }], isError: true } });
        }
        return;
    }
    if (id !== undefined && id !== null) send({ jsonrpc: '2.0', id, result: {} });
}

let buf = '';
process.stdin.on('data', (chunk) => {
    buf += chunk.toString();
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let req;
        try { req = JSON.parse(line); } catch { continue; }
        handle(req);
    }
});
process.stdin.on('end', async () => {
    if (started) { try { await publish('end', null, null); } catch {} }
    try { if (browser) await browser.close(); } catch {}
    process.exit(0);
});
