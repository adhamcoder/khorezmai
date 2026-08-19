# Khorezmai

**An autonomous developer studio** — it takes a task written in plain language all the way
to a running application: architecture, code, test environment, quality control, production
deployment and app-store release.

> What makes it different: the system does not just write code — **it tries the app it wrote
> with its own hands, on a real Android emulator and in a real browser.**

---

## About this repository

This is a **public demo repository**. It was prepared because the President Tech Award
application form asks for *"part of your project's code"*.

What is shown here is the most characteristic piece of the system — the **agent's "hands"**.
The orchestration engine, the architect module and the quality-rule corpus are the company's
core intellectual property and stay closed; they are shown during a technical review
**under NDA**.

| Open (in this repo) | Closed |
|---|---|
| `src/agent-hands/mcpDevice.js` — driving the emulator | Orchestration engine |
| `src/agent-hands/mcpBrowser.js` — driving the browser | Architect (task-splitting) module |
| `docs/` — architecture and metrics | Quality-rule corpus (15 standing rules) |
| | Infrastructure and deployment configuration |

---

## Products in production

Two applications Khorezmai built, both live today:

| Project | What it is | Status |
|---|---|---|
| **Viloyatga** | Passenger–driver platform: referral tree, points system, competitions | Production server + TestFlight |
| **TezHal** | Customer–specialist service marketplace: listings, offers, deals, tracking, in-app voice and video calls | Production server + TestFlight |

Each with its own domain, its own production server and its own mobile app.

---

## Metrics

Eleven weeks of continuous delivery (taken from the platform's own database):

| Metric | Value |
|---|---|
| Period | 77 days |
| Projects / modules | 4 / 16 (backend · web · mobile) |
| Tasks completed | **677**, success rate **93.6%** |
| Features delivered | **220** → **182** approved and deployed |
| Throughput | ≈ **2.4** deployed features per day |
| Model usage | 988 M tokens / 587 calls |

---

## How it works

```
Task description
   ↓
Architect — splits the task across modules (backend / web / mobile)
   ↓
Developer agent — writes the code in each module
   ↓
Quality gate — if the tests are red, the code NEVER reaches the repository
   ↓
Test environment — Docker + subdomain + TLS, provisioned automatically
   ↓
Agentic QA — the agent USES the app itself, on the emulator and in the browser
   ↓
Approval → production deploy → App Store / Play
```

At every stage the operator watches live and can **take back control** at any moment.

---

## The agent's "hands" — the code in this repository

Ordinary AI tools write code and stop. The Khorezmai agent is **handed a device**:

### `src/agent-hands/mcpDevice.js` — the Android emulator

An MCP server (stdio JSON-RPC). The agent can:

- `emu_ui` — read the on-screen elements through **uiautomator** (no pixel guessing)
- `emu_tap({text:"Sign in"})` — tap an element **by its text**
- `emu_text({text, into})` — focus a field and type into it
- `emu_screenshot` → the agent opens the image and **looks at it**
- `emu_logcat` — **reads** the crash cause instead of guessing it
- `emu_devices` — **several devices in one run**; the agent works out for itself who is
  logged in where

**Safety:** the target devices are pinned by ENV (never by a tool argument) — the agent can
never touch another user's or another project's device. The number of actions is capped and
every action is audited.

### `src/agent-hands/mcpBrowser.js` — the browser

A Playwright-based MCP server. On top of the above:

- `web_console` — **errors** from the browser console
- `web_network` — **4xx/5xx** and failed requests

These two have no equivalent on mobile, and they expose the **real cause** — without guessing —
behind problems such as "blank page", "data doesn't show up" or "404 endpoint".

---

## A real test run

In the TezHal app, two emulators, **13 minutes, fully autonomous**:

```
E1 customer   created a listing — Electrician, 2 rooms
E2 specialist found the job — 50 km filter
E2 specialist sent an offer — 150,000 UZS
E1 customer   accepted the offer — status: accepted
E1 customer   pressed 📞 Call
E2 specialist answered — the timer ran on both sides
E1 customer   🎥 Video — connected on both sides
verdict       ✅ requirement met — 9 steps, 11 screenshots
finding       🐞 the listing screen does not refresh in real time
```

That last line matters: the agent also found and recorded **a real defect that had nothing to
do with its assigned task**.

---

## Technology

**Backend:** Node.js · Express · MySQL · socket.io
**Frontend:** React 19 · Tailwind
**Mobile:** React Native (Android + iOS)
**Testing:** Playwright (web) · uiautomator + adb (mobile) · Maestro
**Infrastructure:** Docker · nginx · Let's Encrypt · GitLab CI · Redroid/AVD emulator farm
**AI:** Claude (Anthropic) — with purpose-built tools exposed over the MCP protocol

---

## Contact

For a technical review of the complete system, a live demo or partnership enquiries,
please use the contact details in the application form.

---

© Khorezmai. All rights reserved. See [LICENSE](LICENSE) for the terms.
