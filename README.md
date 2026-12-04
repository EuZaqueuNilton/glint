# Glint MCP (`glint-mcp`)

Minimalist, browser-agnostic MCP automation and live debugger for **Google Chrome, Brave, Chromium, Microsoft Edge, Vivaldi, and Opera**.

Designed for multi-agent workflows:
- **Per-card / per-session tab groups** (`group: "SISPUB-785"` or `GLINT_GROUP`), reusing existing groups by exact title without ever creating duplicates.
- **Automatic per-client tab cleanup**: each MCP client tracks the tabs it opened and closes only its own tabs on disconnect (unless `keep_open: true`).
- **True per-tab parallel queues**: multiple agents operating on different tabs/groups execute concurrently without blocking each other.
- **Activity edge glow**: animated viewport border glow + discrete status pill in the group's color whenever an agent is acting, automatically hidden during screenshots.
- **Token-efficient & expressive tools**: scoped `browser_snapshot` (`selector`, `interactive_only`, `search`), `network_idle` & `console_clean` waits, `select` by visible label or value, `browser_extract` (tables/links/forms), and `browser_storage`.
- **1-command setup + zero-copy-paste auto-pairing**: interactive browser selector, automatic Native Messaging registration, and idempotent MCP client setup.

---

## Quick Start (1 Command)

Requires **Node.js >= 22** and a Chromium-based browser (125+).

```bash
# Run interactive setup wizard (browser selector + MCP client auto-config + Native Messaging)
npx glint-mcp setup

# Or non-interactively for all detected browsers and clients
npx glint-mcp setup --yes
```

From a local clone:

```bash
git clone https://github.com/EuZaqueuNilton/glint.git
cd glint
npm ci
npm run setup
```

Then load the extension once in your selected browser:
1. Open the browser's extensions page printed by setup (`chrome://extensions`, `brave://extensions`, `edge://extensions`, etc.) and enable **Developer mode**.
2. Click **Load unpacked** and select the `extension/` folder printed by setup (or run `npx glint-mcp launch` to open the browser with `--load-extension` preloaded).
3. Pairing happens **automatically via Native Messaging** — no manual token copy-paste needed. Run `npx glint-mcp doctor` to verify health.

---

## CLI Commands

- `glint setup [--yes] [--browsers chrome,brave,chromium,edge,vivaldi,opera|all] [--clients codex,claude,agy,gemini,cursor,opencode,vscode|all] [--silent-debugger] [--dry-run]`
- `glint launch [--browser <id>]` — opens the chosen browser with the unpacked extension loaded.
- `glint doctor [--json]` — checks Node version, pairing token, Native Messaging manifests, detected browsers, configured MCP clients, and ports (`47651`/`47652`).
- `glint serve` — starts the stdio MCP server (same as `node server.js`).

Supported MCP clients auto-configured by `setup`:
- OpenAI Codex CLI (`~/.codex/config.toml`)
- Claude Code (`~/.claude.json`)
- Antigravity CLI (`agy mcp add`)
- Gemini CLI (`~/.gemini/settings.json`)
- Cursor (`~/.cursor/mcp.json`)
- OpenCode (`~/.config/opencode/opencode.json`)
- VS Code (`~/.config/Code/User/mcp.json`)

---

## MCP Tools

| Tool | Behavior |
| --- | --- |
| `browser_status` | Bridge/extension status, active groups, running tab tasks, capabilities, dialogs, and active test report. |
| `browser_tabs` | Lists owned tabs with `group_title`, `group_color`, `owned_by_me`, `keep_open`; `include_existing: true` shows non-owned tabs. |
| `browser_open` | Opens `url` in a named `group` (defaults to `GLINT_GROUP` / `WT_ISSUE_KEY` / `"AI"`), reusing any existing group with that title. Supports `reuse: true` and `keep_open: true`. |
| `browser_tab` | `activate`, `close`, `reload`, `back`, `forward`, `adopt`, `close_group`, `close_mine`, `keep_open`. |
| `browser_snapshot` | Accessibility tree with `uid`s, frames, optional `selector` scoping, `interactive_only: true`, and `search` filtering. |
| `browser_act` | `click`, `right_click`, `double_click`, `move`, `hover`, `fill`, `type_text`, `press_key`, `select` (by value or visible label), `check`, `uncheck`, `clear`, `focus`, `scroll`, `scroll_into_view`, `drag`, `upload`, `tap`, `swipe`, `pinch`, `navigate`. |
| `browser_batch` | Up to 30 ordered actions/waits/assertions in one call without interleaving on that tab. |
| `browser_wait` / `browser_assert` | Conditions: `text`, `url`, `visible`, `hidden`, `value`, `checked`, `count`, `network`, `network_idle`, `console_clean`, `javascript`. |
| `browser_extract` | Extracts `text`, `html`, `links`, `table` (headers + rows), or `form_values` in a single call. |
| `browser_storage` | Reads or modifies `localStorage`, `sessionStorage`, or `cookies` (`get`, `set`, `remove`, `clear`), redacting sensitive keys. |
| `browser_screenshot` | PNG capture (viewport, `full_page`, or `clip`). Masks password/sensitive inputs and hides pointer/edge glow by default. |
| `browser_console` / `browser_network` / `browser_network_body` | Bounded console & network logs and explicit response body inspection with secret redaction. |
| `browser_evaluate` / `browser_cdp` | Controlled JS evaluation and safe CDP commands. |
| `browser_emulate` / `browser_network_mock` / `browser_dialog` / `browser_downloads` / `browser_control` | Device/network emulation, request mocking, JS dialogs, download tracking, and pause/resume/stop controls. |
| `browser_test_start` / `browser_test_finish` | Generates local HTML & JSON test reports with failure screenshots and automatic environment restoration. |

---

## Architecture & Multi-Agent Coordination

1. Each MCP session (`server.js`) connects to the shared local broker (`127.0.0.1:47652`) with a unique `client_id`.
2. The first client auto-spawns `src/broker.js` in the background, which bridges the browser extension (`127.0.0.1:47651`) using a local `0600` pairing token.
3. The extension maintains per-tab execution queues (`extension/controller.js`) and per-tab ownership (`client_id`, `groupTitle`, `keepOpen`) in `chrome.storage.session`.
4. When a client disconnects, `broker.js` sends `client_disconnected` so the extension closes only tabs opened by that client (unless `keep_open: true` or toggled off in the extension popup).

---

## Development & Testing

```bash
npm run test:unit
npm run test:browser
```

- `npm run test:unit` runs all unit, grouping, pointer/overlay, broker/lifecycle, setup/Native Messaging, and MCP JSON-RPC tests.
- `npm run test:browser` launches an isolated headless Chromium instance with a temporary profile and verifies real extension behavior end-to-end.

## License

[MIT](LICENSE)
