# Architecture

Khorezmai is made of several independent services, each responsible for one link in the
chain. Below is the overall structure and where the part shown in this repository fits.

---

## Overall flow

```
┌─────────────────────────────────────────────────────────────────┐
│  OPERATOR — Studio (React)                                      │
│  writes a task · watches live · approves · ✋ takes control      │
└───────────────────────────┬─────────────────────────────────────┘
                            │  socket.io (live log, agent actions)
┌───────────────────────────┴─────────────────────────────────────┐
│  API (Node.js / Express / MySQL)                                │
│  task queue · emulator control · deploys · crash intake         │
└───────────────────────────┬─────────────────────────────────────┘
                            │
┌───────────────────────────┴─────────────────────────────────────┐
│  ENGINE — orchestration engine                       [CLOSED]   │
│                                                                 │
│   1. Architect        splits the task across modules            │
│   2. Developer agent  writes the code in each module            │
│   3. Quality gate     red tests → the code NEVER ships          │
│   4. Deploy           test env → review branch → production     │
│   5. Agentic QA       ACTUALLY uses the app to verify it        │
└───────────────────────────┬─────────────────────────────────────┘
                            │  MCP (stdio JSON-RPC)
        ┌───────────────────┼───────────────────┐
        │                   │                   │
┌───────┴──────┐   ┌────────┴───────┐   ┌───────┴────────┐
│  mcpDevice   │   │   mcpBrowser   │   │    mcpEyes     │
│    [OPEN]    │   │     [OPEN]     │   │    [CLOSED]    │
│              │   │                │   │                │
│  emulator    │   │   Playwright   │   │  database and  │
│  adb +       │   │   console +    │   │  application   │
│  uiautomator │   │   network      │   │  state         │
└──────┬───────┘   └────────┬───────┘   └────────────────┘
       │                    │
┌──────┴───────┐   ┌────────┴─────────┐
│  Android     │   │  Test environment │
│  emulator    │   │  Docker + TLS     │
│  farm        │   │  m*.test.<domain> │
└──────────────┘   └───────────────────┘
```

---

## MCP — giving the agent "hands"

The Model Context Protocol (MCP) is a standard for exposing external tools to an AI agent.
Khorezmai runs three MCP servers; two of them are open in this repository.

Each server speaks **JSON-RPC 2.0 over stdio** (hand-rolled, no SDK — the system is CommonJS).
The agent calls a tool, the server talks to the device or the browser, and the result comes
back as **text** — the agent reads that text and decides the next step itself.

### Why elements, not pixels?

Emulator screens come in many sizes (from 720×1280 to 1080×2400). Working with pixel
coordinates is brittle: a tap that lands correctly on one device is off by 1.5× on another.

That is why `mcpDevice` reads the **uiautomator** tree and the agent taps an element
**by its text**:

```js
emu_tap({ text: "Sign in" })       // ✅ correct on every device
emu_tap({ x: 540, y: 960 })        // ⚠️ last resort only
```

The same principle applies in the browser: `web_click({ text: "..." })` — no guessing at
brittle CSS selectors; every element is tagged with a temporary index instead.

---

## Safety boundaries

The agent drives a device, so the boundaries have to be strict:

| Boundary | How it is enforced |
|---|---|
| **Target device** | Pinned by ENV (`KH_EMU_USER_ID`, `KH_EMU_SLOTS`) — NOT by a tool argument. The agent cannot reach another user's device |
| **Target site** | Restricted to the `KH_WEB_BASE_URL` origin — it cannot navigate to production |
| **Action budget** | `KH_MAX_ACTIONS` — endless clicking is impossible |
| **Operator override** | The pause state is fetched from the server before every mutating action; if the operator presses ✋ the agent stops immediately |
| **Audit** | Every action is written to `actions.jsonl` |

---

## Multi-device testing

A two-role flow (a customer places an order → a specialist accepts it) cannot be tested on a
single device. So one run can open several emulators and a browser together:

```js
emu_devices()                                  // devices + who is logged in
emu_tap({ slot: 0, text: "Post a listing" })   // customer's device
emu_ui({ slot: 1 })                            // check the result on the specialist's device
web_click({ text: "Users" })                   // confirm in the admin panel
```

The agent **works out the roles itself** — from the text on screen, or by opening the
profile screen.

---

## About the closed parts

The following are the company's core intellectual property and are not published:

**Orchestration engine** — task queue, session management, the git/deploy flow, the quality
gate, the automatic repair loop.

**Architect module** — splitting a task across modules, asking clarifying questions,
estimating scope.

**Quality-rule corpus** — the set of deterministic rules injected into every task. Each one
was born from a real production failure (API contract match, endpoint match, empty state,
end-to-end flow, diagnostics, and more). This corpus is the most valuable part of the system:
reproducing it would mean living through those same failures again.

These parts are opened under NDA for a technical review.
