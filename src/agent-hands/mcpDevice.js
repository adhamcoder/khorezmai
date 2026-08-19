// services/mcpDevice.js
//
// Khorezmai "hands" — an MCP (stdio, newline-delimited JSON-RPC 2.0) server that lets
// the Claude agent DRIVE the operator's emulator like a human tester:
//   • emu_ui         — the on-screen elements (uiautomator dump) → tap by TEXT, not pixels
//   • emu_screenshot — saves a PNG the agent can open with its Read tool
//   • emu_tap / emu_swipe / emu_text / emu_key / emu_wait / emu_launch / emu_logcat
//
// WHY: until now the mobile dev/QA agent had NO device access, so it GUESSED crash
// causes and could never confirm a feature actually works on screen. This closes
// that gap.
//
// MULTI-DEVICE: the agent can drive SEVERAL emulators in one run (Emulator 1 =
// passenger, Emulator 2 = driver — e.g. to exercise a points/rating flow end to end).
// Every tool takes an optional `slot`; the ALLOWED slots come from ENV
// (KH_EMU_USER_ID + KH_EMU_SLOTS) — never from a tool argument — so an agent can
// still never touch another user's / another project's emulator. `emu_devices` lists
// the run's devices so the agent can work out ITSELF who is logged in where.
//
// Sibling of services/mcpEyes.js (read-only DB/app eyes); same hand-rolled protocol
// (no @modelcontextprotocol/sdk — it's ESM-only, the engine is CommonJS).
//
// CRITICAL: stdout is the JSON-RPC channel — nothing else may be written there.
// Any stray console.log from required modules is redirected to stderr below.

console.log = (...a) => process.stderr.write(a.map(String).join(' ') + '\n');
console.info = console.log;
console.debug = console.log;

const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const emuService = require('./emulator');

const USER_ID   = Number(process.env.KH_EMU_USER_ID || 0);
// MULTI-EMULATOR: the agent can drive several devices in ONE run (e.g. Emulator 1 =
// passenger, Emulator 2 = driver, to exercise a points flow end to end).
// The allowed slots are pinned by ENV (NOT by a tool argument) → the agent still
// cannot touch another user's / another project's emulator.
const SLOTS = String(process.env.KH_EMU_SLOTS || process.env.KH_EMU_SLOT || '0')
    .split(',').map(s => Number(String(s).trim())).filter(n => Number.isFinite(n));
const DEFAULT_SLOT = SLOTS[0];
const PKG       = process.env.KH_PKG || '';                 // app package (default for launch/logcat)
const SHOTS_DIR = process.env.KH_SHOTS_DIR || '/tmp/kh-shots';
// Safety: prevents endless "just keep tapping" (costs tokens and emulator time).
const MAX_ACTIONS = Number(process.env.KH_MAX_ACTIONS || 150);

let actions = 0;
let shotNo = 0;
const emuCache = new Map();      // slot -> emulator record

// Which device: args.slot when given (and allowed), otherwise the first one.
function pickSlot(args) {
    if (args.slot === undefined || args.slot === null || args.slot === '') return DEFAULT_SLOT;
    const s = Number(args.slot);
    if (!SLOTS.includes(s)) {
        throw new Error(`Emulator ${s + 1} is not part of this run. Allowed: ${SLOTS.map(x => `Emulator ${x + 1} (slot ${x})`).join(', ')}`);
    }
    return s;
}

// One audit line per action: the engine reads this file to show the operator what the
// agent is doing (live view). Also useful for the final report.
const AUDIT = path.join(SHOTS_DIR, 'actions.jsonl');
const API_URL  = process.env.KH_API_URL || 'http://127.0.0.1:3001';
const INTERNAL = process.env.KH_INTERNAL_TOKEN || '';
const TASK_ID  = process.env.KH_TASK_ID || null;
const PROJECT_ID = process.env.KH_PROJECT_ID || null;
const MODULE_ID  = process.env.KH_MODULE_ID || null;
const MEDIA_DIR  = process.env.KH_MEDIA_DIR || path.join(__dirname, '../public/media');
const RUN_ID     = process.env.KH_RUN_ID || null;
const startedSlots = new Set();   // slots a 'start' was published for (each tile gets its own badge)
let operatorPaused = false;       // ✋ applies to the WHOLE run: pausing from any surface stops everything

// Every action is posted to the API → it shows up LIVE on the operator's screen over
// socket.io (tap ripple + action feed). If the response carries `paused`, the operator
// pressed "✋ Take control", which means the agent must NOT touch the device.
async function publish(phase, action, detail, xy, slot) {
    if (!INTERNAL) return;
    try {
        const r = await fetch(`${API_URL}/internal/emu-agent`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-KH-Internal': INTERNAL },
            body: JSON.stringify({
                userId: USER_ID, slot: slot === undefined ? DEFAULT_SLOT : slot,
                taskId: TASK_ID, runId: RUN_ID, phase,
                action, detail: typeof detail === 'string' ? detail : JSON.stringify(detail || {}),
                x: xy && xy.x, y: xy && xy.y,
            }),
            signal: AbortSignal.timeout(4000),
        });
        const j = await r.json().catch(() => ({}));
        operatorPaused = !!j.paused;
    } catch { /* the run continues even if the live view is unavailable */ }
}

function audit(action, detail, xy, slot) {
    const s = slot === undefined ? DEFAULT_SLOT : slot;
    try {
        fs.mkdirSync(SHOTS_DIR, { recursive: true });
        fs.appendFileSync(AUDIT, JSON.stringify({ t: Date.now(), slot: s, action, detail }) + '\n');
    } catch {}
    process.stderr.write(`[DEVICE ${s + 1}] ${action} ${typeof detail === 'string' ? detail : JSON.stringify(detail || {})}\n`);
    // A separate 'start' per device, so EVERY tile shows the 🤖 badge.
    if (!startedSlots.has(s)) { startedSlots.add(s); publish('start', null, null, null, s); }
    publish('action', action, detail, xy, s);
}

// BEFORE every MUTATING action we ask the server for the current pause state.
// (Caching is not enough: the publish response lagged one action behind → after ✋ the
// first tap still went through, and after ▶ the next one was still blocked.)
async function refreshPaused() {
    if (!INTERNAL) return;
    try {
        const r = await fetch(`${API_URL}/internal/emu-agent`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-KH-Internal': INTERNAL },
            body: JSON.stringify({ userId: USER_ID, slot: DEFAULT_SLOT, runId: RUN_ID, phase: 'ping' }),
            signal: AbortSignal.timeout(3000),
        });
        const j = await r.json().catch(() => ({}));
        if (typeof j.paused === 'boolean') operatorPaused = j.paused;
    } catch { /* if the server does not answer we keep the last known state */ }
}

// If the operator has taken control, we do not touch the device.
function assertNotPaused() {
    if (operatorPaused) {
        throw new Error("✋ The operator has TAKEN CONTROL — do not touch the device. Wait, and write your verdict from the information you already have (or wait for the operator to press 'Return to agent').");
    }
}

async function emu(slot) {
    const s = slot === undefined ? DEFAULT_SLOT : slot;
    if (emuCache.has(s)) return emuCache.get(s);
    const e = await emuService.getEmulator(USER_ID, s);
    if (!e) throw new Error(`Emulator not found (user ${USER_ID}, slot ${s})`);
    if (!e.adb_device) throw new Error(`Emulator ${s + 1} is not running (no adb_device)`);
    emuCache.set(s, e);
    return e;
}

async function spend(what) {
    await refreshPaused();
    assertNotPaused();
    if (++actions > MAX_ACTIONS) {
        throw new Error(`Action budget exhausted (${MAX_ACTIONS}). Write your verdict — no further actions are possible.`);
    }
    return what;
}

// ── UI tree (uiautomator) ──────────────────────────────────────────────────
// REAL elements instead of pixel guesswork. This closes the 720x1280 vs 1080x2340
// coordinate trap completely (a bug we actually shipped once).
const NODE_RE = /<node\b[^>]*\/?>/g;
// uiautomator turns non-ASCII characters into numeric entities (emoji → &#128205;),
// so we decode them — otherwise the agent cannot match an element by its text.
function decodeEntities(s) {
    return String(s)
        .replace(/&#(\d+);/g, (_, d) => { try { return String.fromCodePoint(Number(d)); } catch { return ''; } })
        .replace(/&#x([0-9a-f]+);/gi, (_, h) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch { return ''; } })
        .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}
const attr = (s, name) => {
    const m = s.match(new RegExp(`${name}="([^"]*)"`));
    return m ? decodeEntities(m[1]) : '';
};

async function readUi(slot) {
    const e = await emu(slot);
    await emuService.adb(e, ['shell', 'uiautomator', 'dump', '--compressed', '/sdcard/kh_ui.xml'], { timeout: 25_000 })
        .catch(() => emuService.adb(e, ['shell', 'uiautomator', 'dump', '/sdcard/kh_ui.xml'], { timeout: 25_000 }));
    const xml = await emuService.adb(e, ['shell', 'cat', '/sdcard/kh_ui.xml'], { timeout: 25_000, maxBuffer: 8 * 1024 * 1024 });
    const nodes = [];
    for (const raw of String(xml).match(NODE_RE) || []) {
        const text = attr(raw, 'text').trim();
        const desc = attr(raw, 'content-desc').trim();
        const rid = attr(raw, 'resource-id').split('/').pop() || '';
        const cls = attr(raw, 'class').split('.').pop() || '';
        const clickable = attr(raw, 'clickable') === 'true';
        const b = attr(raw, 'bounds').match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
        if (!b) continue;
        const [x1, y1, x2, y2] = b.slice(1).map(Number);
        if (x2 <= x1 || y2 <= y1) continue;
        // Only useful elements: has text/description OR is clickable OR is an input field.
        const isInput = /EditText/i.test(cls);
        if (!text && !desc && !clickable && !isInput) continue;
        const cx = Math.round((x1 + x2) / 2), cy = Math.round((y1 + y2) / 2);
        const label = text || desc || (rid ? `#${rid}` : `(${cls})`);
        // Parent/child nodes often report the SAME text+centre → drop the duplicate
        // (prefer the clickable one, so the tap lands on the right node).
        const dup = nodes.find(n => n.text === label && Math.abs(n.x - cx) < 3 && Math.abs(n.y - cy) < 3);
        if (dup) { if (clickable) dup.clickable = true; if (isInput) dup.input = true; continue; }
        nodes.push({
            i: nodes.length,
            text: label,
            id: rid || undefined,
            cls,
            input: isInput || undefined,
            clickable: clickable || undefined,
            x: cx,
            y: cy,
        });
        if (nodes.length >= 80) break;
    }
    return nodes;
}

function fmtUi(nodes) {
    if (!nodes.length) return '(no elements found on screen — use emu_screenshot to look)';
    return nodes.map(n =>
        `[${n.i}] "${n.text}"${n.input ? ' <input>' : ''}${n.clickable ? ' <clickable>' : ''} @${n.x},${n.y}`
    ).join('\n');
}

async function resolveTarget(args, slot) {
    if (Number.isFinite(args.x) && Number.isFinite(args.y)) return { x: args.x, y: args.y, how: 'coordinates' };
    const nodes = await readUi(slot);
    if (Number.isInteger(args.index)) {
        const n = nodes[args.index];
        if (!n) throw new Error(`No element with index [${args.index}] — call emu_ui again`);
        return { x: n.x, y: n.y, how: `[${args.index}] "${n.text}"` };
    }
    if (args.text) {
        const needle = String(args.text).toLowerCase();
        const hit = nodes.find(n => n.text.toLowerCase().includes(needle));
        if (!hit) throw new Error(`No element containing "${args.text}" on screen. Current screen:\n${fmtUi(nodes)}`);
        return { x: hit.x, y: hit.y, how: `"${hit.text}"` };
    }
    throw new Error('one of index, text or x+y is required');
}

// The shared `slot` argument added to every device tool.
const SLOT_PROP = {
    type: 'integer',
    description: `Which emulator: ${SLOTS.map(s => `${s} = Emulator ${s + 1}`).join(', ')}. Defaults to Emulator ${DEFAULT_SLOT + 1}.`,
};
const withSlot = (props) => ({ ...props, slot: SLOT_PROP });

const TOOLS = [
    {
        name: 'emu_devices',
        description: SLOTS.length > 1
            ? "The EMULATORS INCLUDED IN THIS RUN: slot number, whether the app is installed, screen size and the texts currently on screen. START HERE — work out YOURSELF who is logged in on each device (their role) from this information, opening the profile screen if needed, then assign the roles and plan the test."
            : "Information about the emulator in this run: whether the app is installed, screen size, the texts currently on screen.",
        inputSchema: { type: 'object', properties: {} },
    },
    {
        name: 'emu_ui',
        description: "The list of elements on the emulator screen (uiautomator): text, input fields, clickable buttons + centre coordinates. Call this BEFORE every tap and address the element by TEXT or INDEX — never guess pixels.",
        inputSchema: { type: 'object', properties: withSlot({}) },
    },
    {
        name: 'emu_screenshot',
        description: "Saves a PNG of the screen and returns its PATH. To SEE the image, open the returned path with the `Read` tool. Use it for visual checks (design, layout, error screens).",
        inputSchema: { type: 'object', properties: withSlot({ note: { type: 'string', description: 'Why this frame is being captured (for the report)' } }) },
    },
    {
        name: 'emu_tap',
        description: 'Tap the screen. Preferred: {text:"Sign in"} or {index:3} (from emu_ui). Last resort: {x,y}.',
        inputSchema: { type: 'object', properties: withSlot({ text: { type: 'string' }, index: { type: 'integer' }, x: { type: 'integer' }, y: { type: 'integer' } }) },
    },
    {
        name: 'emu_swipe',
        description: "Swipe/scroll. {direction:'up'|'down'|'left'|'right'} (computed from the screen size) or explicit {x1,y1,x2,y2}.",
        inputSchema: { type: 'object', properties: withSlot({ direction: { type: 'string' }, x1: { type: 'integer' }, y1: { type: 'integer' }, x2: { type: 'integer' }, y2: { type: 'integer' }, durationMs: { type: 'integer' } }) },
    },
    {
        name: 'emu_text',
        description: "Type text into a field. Pass `into` — that field is tapped FIRST (to focus it), then the text is typed; without it the text goes to the FOCUSED field (and is silently lost if nothing is focused). Spaces and apostrophes are passed through correctly.",
        inputSchema: {
            type: 'object',
            properties: withSlot({
                text: { type: 'string' },
                into: { type: 'string', description: "Field name/hint text (as shown by emu_ui) — it is tapped first" },
            }),
            required: ['text'],
        },
    },
    {
        name: 'emu_key',
        description: "Press a key: back | home | recent | enter | delete | tab | space; a SINGLE character ('1', 'a') TYPES that character (for OTP-style fields); a multi-digit number = an Android keycode.",
        inputSchema: { type: 'object', properties: withSlot({ key: { type: 'string' } }), required: ['key'] },
    },
    {
        name: 'emu_hide_keyboard',
        description: "Close the keyboard — ONLY if it is open. Unlike `emu_key({key:'back'})`: when the keyboard is closed, BACK navigates away from the screen/flow (which derails the agent), whereas this does nothing.",
        inputSchema: { type: 'object', properties: withSlot({}) },
    },
    {
        name: 'emu_wait',
        description: 'Wait (for animation/network). 1-15 seconds.',
        inputSchema: { type: 'object', properties: { seconds: { type: 'integer' } }, required: ['seconds'] },
    },
    {
        name: 'emu_launch',
        description: "(Re)open the app — force-stops it first for a clean start. Without `package` the app under test is opened.",
        inputSchema: { type: 'object', properties: withSlot({ package: { type: 'string' }, fresh: { type: 'boolean', description: "true = force-stop first for a clean start (default true)" } }) },
    },
    {
        name: 'report_issue',
        description: "Record a DEFECT you noticed along the way (broken button, wrong text, misplaced layout, slowness, blank screen...). This does NOT affect the outcome of your main task — the operator reviews the list and can turn it into a task with one click. A screenshot is attached automatically. Call this SEPARATELY for each finding.",
        inputSchema: {
            type: 'object',
            properties: {
                title: { type: 'string', description: 'Short title (e.g. "The profile button does not respond")' },
                severity: { type: 'string', description: 'low | medium | high' },
                detail: { type: 'string', description: 'What was expected, what happened, on which screen' },
                screenshot: { type: 'boolean', description: 'Attach a screenshot (default true)' },
                slot: SLOT_PROP,
            },
            required: ['title'],
        },
    },
    {
        name: 'emu_logcat',
        description: "The device log (logcat) — to READ the cause of a crash/error instead of GUESSING it. With `filter`, only matching lines are returned.",
        inputSchema: { type: 'object', properties: withSlot({ lines: { type: 'integer' }, filter: { type: 'string' } }) },
    },
];

async function callTool(name, args) {
    args = args || {};

    // emu_wait touches no device — neither a slot nor an emulator record is needed.
    if (name === 'emu_wait') {
        const s = Math.min(15, Math.max(1, Number(args.seconds) || 2));
        await new Promise(r => setTimeout(r, s * 1000));
        return `Waited ${s} second(s).`;
    }

    if (name === 'emu_devices') {
        const out = [];
        for (const s of SLOTS) {
            const row = { slot: s, label: `Emulator ${s + 1}` };
            try {
                const d = await emu(s);
                row.device = d.adb_device;
                // NOTE: returning `installed:false` when adb is unreachable is MISLEADING
                // (the agent then wrongly concludes "the app is not installed"), so when a
                // device does not answer we report an EXPLICIT error and omit the rest.
                const size = await emuService.adb(d, ['shell', 'wm', 'size'], { timeout: 15_000 });
                row.screen = (String(size).match(/(\d+x\d+)\s*$/) || [])[1] || String(size).trim();
                if (PKG) {
                    const pth = await emuService.adb(d, ['shell', 'pm', 'path', PKG], { timeout: 20_000 }).catch(() => '');
                    row.installed = /package:/.test(String(pth));
                }
                // The texts currently on screen: from these the agent can usually tell who
                // is logged in without any extra taps (name, role, greeting, etc.).
                try {
                    const nodes = await readUi(s);
                    row.screenTexts = nodes.map(n => n.text).filter(Boolean).slice(0, 18);
                } catch (err) { row.screenTexts = []; }
            } catch (err) {
                row.error = `DEVICE IS NOT RESPONDING — ${String((err && err.message) || err).slice(0, 140)}`;
                row.hint = "The emulator is stopped or adb is disconnected. Do not test on this device; say so in your verdict.";
            }
            out.push(row);
        }
        audit('devices', `${out.length} device(s)`);
        return JSON.stringify(out, null, 1) +
            (SLOTS.length > 1
                ? `\n\nWork out WHO is logged in on each device yourself (if the texts above are not enough, open the profile/menu screen: emu_tap({slot:N, ...})). Then assign the roles and plan the test.`
                : '');
    }

    const slot = pickSlot(args);
    const e = await emu(slot);

    if (name === 'emu_ui') {
        const nodes = await readUi(slot);
        audit('ui', `${nodes.length} elements`, null, slot);
        return fmtUi(nodes);
    }

    if (name === 'emu_screenshot') {
        await spend('screenshot');
        const png = await emuService.screencap(e);
        fs.mkdirSync(SHOTS_DIR, { recursive: true });
        const file = path.join(SHOTS_DIR, `${String(++shotNo).padStart(3, '0')}_emu${slot + 1}.png`);
        fs.writeFileSync(file, png);
        audit('screenshot', { file, note: args.note || '' }, null, slot);
        return `Screenshot saved: ${file}\n(To look at it, open this file with the Read tool.)`;
    }

    if (name === 'emu_tap') {
        await spend('tap');
        const t = await resolveTarget(args, slot);
        await emuService.adb(e, ['shell', 'input', 'tap', String(t.x), String(t.y)], { timeout: 20_000 });
        audit('tap', `${t.how} @${t.x},${t.y}`, { x: t.x, y: t.y }, slot);
        return `Emulator ${slot + 1} — tapped: ${t.how} (${t.x},${t.y}). Use emu_ui or emu_screenshot to see the result.`;
    }

    if (name === 'emu_swipe') {
        await spend('swipe');
        let { x1, y1, x2, y2 } = args;
        if (args.direction) {
            const size = await emuService.adb(e, ['shell', 'wm', 'size'], { timeout: 15_000 });
            const m = String(size).match(/(\d+)x(\d+)/);
            const W = m ? Number(m[1]) : 1080, H = m ? Number(m[2]) : 1920;
            const cx = Math.round(W / 2), cy = Math.round(H / 2);
            const dy = Math.round(H * 0.3), dx = Math.round(W * 0.35);
            ({ x1, y1, x2, y2 } = {
                up:    { x1: cx, y1: cy + dy, x2: cx, y2: cy - dy },
                down:  { x1: cx, y1: cy - dy, x2: cx, y2: cy + dy },
                left:  { x1: cx + dx, y1: cy, x2: cx - dx, y2: cy },
                right: { x1: cx - dx, y1: cy, x2: cx + dx, y2: cy },
            }[String(args.direction)] || {});
            if (!Number.isFinite(x1)) throw new Error("direction: up|down|left|right");
        }
        const dur = Math.min(800, Math.max(80, Number(args.durationMs) || 250));
        await emuService.adb(e, ['shell', 'input', 'swipe', String(x1), String(y1), String(x2), String(y2), String(dur)], { timeout: 25_000 });
        audit('swipe', `${x1},${y1} → ${x2},${y2}`, { x: x2, y: y2 }, slot);
        return `Swiped (${x1},${y1} → ${x2},${y2}).`;
    }

    if (name === 'emu_text') {
        await spend('text');
        // `into` — we tap the FIELD first to focus it (the same pattern as web_type).
        // Without it the agent ended up in the "I typed it but nothing went in" state:
        // `input text` writes into the FOCUSED field and is silently lost otherwise (in a
        // live run this happened on the OTP screen and the agent spun for 8 minutes).
        let focused = '';
        if (args.into) {
            const nodes = await readUi(slot);
            const needle = String(args.into).toLowerCase();
            const match = (pool) => pool.find(n => n.text.toLowerCase() === needle)
                || pool.find(n => n.text.toLowerCase().startsWith(needle))
                || pool.find(n => n.text.toLowerCase().includes(needle));
            const hit = match(nodes.filter(n => n.input)) || match(nodes);
            if (!hit) throw new Error(`No field matching "${args.into}" on screen. Current screen:\n${fmtUi(nodes)}`);
            await emuService.adb(e, ['shell', 'input', 'tap', String(hit.x), String(hit.y)], { timeout: 20_000 });
            await new Promise(r => setTimeout(r, 600));
            focused = ` (into the "${hit.text}" field)`;
        }
        await emuService.typeText(e, String(args.text));
        audit('text', String(args.text).slice(0, 60) + focused, null, slot);
        return `Emulator ${slot + 1} — typed: "${args.text}"${focused}. VERIFY it actually went in, with emu_ui or emu_screenshot.`;
    }

    if (name === 'emu_key') {
        await spend('key');
        const map = { back: 4, home: 3, recent: 187, enter: 66, delete: 67, del: 67, tab: 61, menu: 82, power: 26, space: 62 };
        const raw = String(args.key);
        const low = raw.toLowerCase();
        // A SINGLE CHARACTER means TYPE THAT CHARACTER (digit/letter), NOT an Android keycode.
        // Previously `emu_key("1")` → Number("1") = keycode 1 = SOFT_LEFT, i.e. when the agent
        // wanted to type "1" into an OTP field nothing was typed and it kept spinning without
        // ever finding out why (this happened in a live run). A multi-digit number (e.g. 66)
        // is a deliberately supplied keycode.
        let k;
        if (map[low] !== undefined) k = map[low];
        else if (/^[0-9]$/.test(raw)) k = 7 + Number(raw);                       // KEYCODE_0..9
        else if (/^[a-z]$/.test(low)) k = 29 + (low.charCodeAt(0) - 97);         // KEYCODE_A..Z
        else k = Number(raw);
        if (!Number.isFinite(k)) throw new Error(`Unknown key: ${args.key}`);
        await emuService.adb(e, ['shell', 'input', 'keyevent', String(k)], { timeout: 20_000 });
        audit('key', String(args.key), null, slot);
        return `Emulator ${slot + 1} — key pressed: ${args.key}`;
    }

    if (name === 'emu_hide_keyboard') {
        // We only press BACK when the keyboard is OPEN. Otherwise BACK closes the screen
        // and knocks the agent out of the flow (a trap we hit in the video-QA runner).
        let shown = false;
        try {
            const out = await emuService.adb(e, ['shell', 'dumpsys', 'input_method'], { timeout: 20_000, maxBuffer: 4 * 1024 * 1024 });
            shown = /mInputShown=true/.test(String(out));
        } catch (err) {}
        if (shown) {
            await emuService.adb(e, ['shell', 'input', 'keyevent', '4'], { timeout: 20_000 });
            audit('hide_keyboard', 'closed', null, slot);
            return `Emulator ${slot + 1} — keyboard closed.`;
        }
        audit('hide_keyboard', 'was not open', null, slot);
        return `Emulator ${slot + 1} — the keyboard was not open, nothing was done (BACK was not pressed).`;
    }

    if (name === 'emu_launch') {
        await spend('launch');
        const pkg = args.package || PKG;
        if (!pkg) throw new Error('Unknown app package (pass "package")');
        if (args.fresh !== false) {
            await emuService.adb(e, ['shell', 'am', 'force-stop', pkg], { timeout: 20_000 }).catch(() => {});
        }
        await emuService.launchApp(e, pkg);
        audit('launch', pkg, null, slot);
        return `Emulator ${slot + 1} — app launched: ${pkg}. (Give it emu_wait 3-5 seconds to load, then emu_ui.)`;
    }

    if (name === 'report_issue') {
        const title = String(args.title || '').trim().slice(0, 200);
        if (!title) throw new Error('title is required');
        const severity = ['low', 'medium', 'high'].includes(String(args.severity)) ? String(args.severity) : 'low';
        let shotUrl = null;
        if (args.screenshot !== false) {
            try {
                const png = await emuService.screencap(e);
                fs.mkdirSync(MEDIA_DIR, { recursive: true });
                const fname = `finding_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.png`;
                fs.writeFileSync(path.join(MEDIA_DIR, fname), png);
                shotUrl = `/media/${fname}`;
            } catch (err) { /* the finding is saved even without a screenshot */ }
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
            } catch (err) { /* silent */ }
        }
        audit('finding', `[${severity}] ${title}`, null, slot);
        return saved && saved.ok
            ? `Finding recorded (#${saved.id}${saved.dedup ? ', seen before' : ''}). Continue the test.`
            : `Finding recorded (locally). Continue the test.`;
    }

    if (name === 'emu_logcat') {
        const lines = Math.min(400, Math.max(20, Number(args.lines) || 120));
        const out = await emuService.adb(e, ['logcat', '-d', '-t', String(lines)], { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 });
        let txt = String(out);
        if (args.filter) {
            const re = new RegExp(String(args.filter).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
            txt = txt.split('\n').filter(l => re.test(l)).join('\n') || '(no matching lines)';
        }
        audit('logcat', `${lines} lines${args.filter ? ' filter=' + args.filter : ''}`, null, slot);
        return txt.slice(-6000);
    }

    throw new Error(`Unknown tool: ${name}`);
}

// ── JSON-RPC over stdio (same as mcpEyes.js) ───────────────────────────────
function send(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }

async function handle(req) {
    const { id, method, params } = req;
    if (method === 'initialize') {
        send({ jsonrpc: '2.0', id, result: {
            protocolVersion: (params && params.protocolVersion) || '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'khorezmai-device', version: '1.0.0' },
        } });
        return;
    }
    if (method === 'tools/list') { send({ jsonrpc: '2.0', id, result: { tools: TOOLS } }); return; }
    if (method === 'tools/call') {
        const tname = params && params.name;
        const targs = (params && params.arguments) || {};
        try {
            const text = await callTool(tname, targs);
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
    for (const s of startedSlots) { try { await publish('end', null, null, null, s); } catch {} }
    process.exit(0);
});
