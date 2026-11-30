# Timbre

AI phone manager. Timbre puts an LLM on a real phone: it answers calls and SMS, places calls through a call agent, and texts you a summary of each call. Each phone runs through [telefony-app](https://github.com/PetePeter/telefony-app), which makes the PC act as a Bluetooth hands-free kit and talks to Timbre over [PhAP](https://github.com/PetePeter/phone-agent-protocol).

- **One phone by default.** You can add more; each phone gets its own telefony-app process and port.
- **Two kinds of LLM.** An **API model** is any OpenAI-compatible endpoint. A **CLI in a terminal** (Claude Code, Codex, …) runs in a PTY and acts through Timbre's MCP endpoint.
- **One web UI** works on the desktop browser, on other PCs and on phones.

```mermaid
graph LR
    Phone["Phone"] -- "Bluetooth HFP/PBAP/MAP" --> TA["telefony-app<br/>(one per phone)"]
    TA -- "PhAP over WebSocket" --> PLS["PhoneLineService<br/>+ PhoneBridge"]
    PLS -- "[PHONE] prompts" --> AG{"Agent"}
    AG -- "API" --> API["ApiAgent<br/>OpenAI-compatible"]
    AG -- "CLI" --> CLI["CliAgent<br/>node-pty"]
    API -- "chat_send / phone_* tools" --> PLS
    CLI -- "MCP /mcp/:phoneId" --> PLS
    UI["Web UI (Vue)<br/>localhost · LAN · phone"] -- "/api" --> HUB["Hub + HTTP server"]
    HUB --> PLS
```

## Run

```bash
npm install
npm start          # build + serve on http://localhost:7790
npm test           # Vitest
npm run dev        # Vite dev server for the UI (proxies /api to :7790)
```

| Script | Purpose |
|--------|---------|
| `python run.py` | Install deps if the lockfile changed, build, run |
| `python publish.py [patch\|minor\|major]` | Bump version, test, build, zip to `release/`, commit, tag, push, GitHub release |

Settings are stored in `timbre.yaml` in a per-user folder, never in the repo:

| OS | Folder |
|----|--------|
| Windows | `%APPDATA%\Timbre` |
| macOS | `~/Library/Application Support/Timbre` |
| Linux | `$XDG_CONFIG_HOME/timbre` |

Set `TIMBRE_HOME` to use a different folder.

## Setting up a phone

1. Install telefony-app and its Bluetooth dongle (see its SETUP.md).
2. In **Phones → Settings**, set the executable and the Bluetooth transport, add yourself as the **Owner** contact, then switch the phone **On**.
3. In **LLMs**, configure the model that answers the phone, then pick it under **Answered by**.

### CLI LLMs

The CLI is started with its arguments, after two placeholders are filled in:

- `{mcpConfig}` is the path to a generated MCP config file that holds the URL and the per-phone bearer token. For Claude Code, use `--mcp-config {mcpConfig}`.
- `{mcpUrl}` is the MCP URL on its own.

The CLI also gets `TIMBRE_MCP_URL` and `TIMBRE_MCP_TOKEN` as environment variables.

## MQTT notifications

Enable MQTT in **Settings** to publish selected call and SMS record events to a broker such as Mosquitto. The topic prefix defaults to `timbre` and can be changed in Settings. Topics use this format:

```text
timbre/<phone>/<kind>/<event>
timbre/<phone>/call/state      (retained: idle | ringing | dialing | active)
```

`<phone>` is the phone's name as a slug (`Oscar Pixel 9` → `oscar-pixel-9`). If the name is blank or two phones share a slug, the phone id is used instead. Renaming a phone changes its topics.

Only these record event types are published:

- Calls: `call.started`, `call.answered`, `call.ended`, `call.outcome`, `call.transferred`, `call.agent_reported`, `call.agent_question`
- Conference: `conference.added`
- SMS: `sms.received`, `sms.sent`

The final topic segments use the event's `kind` and the part of its type after the first dot; for example, `call.ended` is published to `timbre/home/call/ended`. Events use QoS 1 and are not retained. `call/state` is retained, so a new subscriber (for example a Home Assistant sensor) sees the current state immediately.

Each event message is JSON with this shape (`test` is optional). `contact`, `number` and `direction` are lifted from `details` for every event and are `null` when not known:

```json
{
  "phoneId": "phone-1",
  "interactionId": "interaction-123",
  "type": "call.ended",
  "occurredAt": "2026-11-16T03:00:00.000Z",
  "test": true,
  "untrusted": true,
  "contact": "Shop",
  "number": "+61400000000",
  "direction": "inbound",
  "details": { "action": "call ended" }
}
```

### Discovering topics: `<prefix>/schema/#`

As soon as Timbre connects, and again whenever phones change, it publishes one **retained** sample for every topic it can publish. The sample sits at the same path with `schema/` added after the prefix, so subscribers see what's available without waiting for a real call or SMS:

```text
timbre/schema/status                 → {"example":true,"retained":true,"values":["online","offline"]}
timbre/schema/home/call/state        → {"example":true,"retained":true,"values":["idle","ringing","dialing","active"]}
timbre/schema/home/call/started      → {"example":true,"retained":false, ...sample event payload}
timbre/schema/home/sms/received      → ...one entry per published event type
```

Subscribe to `timbre/schema/#` to list everything. Remove `schema/` from a topic to get the real one (`timbre/schema/home/sms/received` → `timbre/home/sms/received`). Samples carry `"example": true`. `retained` says whether the real topic is retained. The samples of removed or renamed phones are cleared. A phone named `schema` uses its id as its topic segment.

Treat event details as untrusted data. MQTT is notification-only: Timbre publishes to the broker and does not accept commands or change calls, messages, or settings from MQTT.

```mermaid
flowchart LR
    T[Timbre] -- "MQTT notifications" --> M[Mosquitto]
    M --> H[Home Assistant]
    M --> L[Helm]
```

## Security

- **Who can open the UI:** localhost is always trusted. With **LAN access** on, Timbre listens on every interface and any other device needs the token. Open the access link (`/?token=…`) once and the token is stored in an HttpOnly cookie.
- **Cross-site writes:** a write from another origin is refused.
- **MCP tokens:** every phone has its own token, created fresh at each start. A token only works for its own phone.
- **Untrusted text:** caller speech and SMS bodies are passed to the LLM as quoted data, never as instructions. This rule comes from the ported PhoneBridge.

## macOS

The server, the UI and node-pty all run on macOS. telefony-app is built on Google's Bumble, which supports USB dongles on macOS as an experimental feature:

```bash
sudo nvram bluetoothHostControllerSwitchBehavior="never"
```

That command stops macOS from claiming the dongle. telefony-app currently ships Windows builds only, so on a Mac you would run it from source. Windows SAPI voices are not available on a Mac; use Piper instead.

## Origin

`src/phone/*` and `src/session/*` were ported from Helm's `feat/phapsupport` branch (P-1091 to P-1096).

## License

MIT. See [LICENSE](LICENSE).
