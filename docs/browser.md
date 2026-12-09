# Dan's web browser

Dan can search the web, open and read pages, click, type and show you what he
sees. The browser runs **on the server**, headless, in its own container
(`browser` in `server/compose.yaml`), so it works while the PC sleeps and the PC
app stays thin. Sites see the server's address, and it has none of your logins.

```
orb (PC) ──Tailscale── gate ── relay (DSH plugin) ──HTTP/MCP── browser container ── internet
                                  │ address rules, approvals,     Playwright MCP 0.0.86 (pinned)
                                  │ safe subset of tools           + headless Chromium
                                  └─ web window with a screenshot ─> PC
```

## Pieces

- `server/browser/`: image `ghcr.io/manjunathhari/jarvis-browser`. Microsoft's
  [Playwright MCP](https://github.com/microsoft/playwright-mcp) server, pinned in
  `package-lock.json`, with the Chromium build that Playwright version expects.
- `server/relay/src/browse.ts`: Dan's tools. `web_search`, `browse_open`,
  `browse_read` (later parts of long pages, or `find`), `browse_click`,
  `browse_type`, `browse_key`, `browse_back`, `browse_show` (screenshot into a
  `web` window on the PC, reused) and `browse_close`. From Dan's own live-browser
  plugin (8 Dec), under the same rules: `browse_click` with `double`, `browse_fill`
  (several form fields at once), `browse_select` (dropdowns), `browse_hover`,
  `browse_scroll`, `browse_tabs`, `browse_wait`, `browse_look` (a picture Dan sees
  himself) and `browse_live`.
- `server/relay/src/browse-live.ts`: the live view. DSH's web server (the admin
  screen, tailnet only) serves `/jarvis-browser/watch` (and `/jarvis-browser/live`),
  a page that shows a fresh picture of the browser about once a second, with the
  page's title and address; it fits the admin screen's right-side Browser panel.
  Pictures are taken only while a page is open and Dan moved in the last 30 minutes,
  one at a time and shared by every viewer, so a forgotten tab never keeps Chromium
  awake. Anyone who can open the admin screen's address can open this page.
- `server/relay/src/browse-policy.ts`: the rules (unit tested).
- `server/relay/src/mcp.ts`: a small MCP client (Streamable HTTP, no dependencies).
- App: `web` windows show the screenshot and the address as text (`app/ui/note.*`).

## Limits

- **Resources**: at most 1 CPU (and low CPU priority, so voice and brain win),
  1 GB of memory, 512 processes. Chromium closes after 5 idle minutes
  (`JARVIS_BROWSER_IDLE_MS`) and starts again on the next request.
- **Fresh every time**: `--isolated` keeps the profile in memory only. No saved
  cookies, passwords or history; the root filesystem is read-only.
- **No private network**: the container's firewall (set at start with
  `NET_ADMIN`, which is then dropped along with every other capability) refuses
  connections to loopback, private ranges (the Docker network, the VPS's other
  sites), link-local (cloud metadata) and 100.64.0.0/10 (the tailnet). If the
  firewall cannot be set, the browser does not start. The relay also refuses
  such addresses up front, plus local names (`localhost`, `*.local`,
  `*.ts.net`, names without a dot) and anything not http/https.
- **Only a safe subset of Playwright**: no running scripts on pages (Dan's own
  plugin had a `browser_eval`; it was left out on purpose, and `browse_scroll`
  sends the page only clamped numbers), no file
  uploads or downloads, no network or console inspection, no tools a page
  registers itself (`--no-webmcp`).
- **Approvals on the orb** before Dan clicks anything named like buy, pay,
  order, checkout, sign in, sign up, submit, send, post, delete, confirm, book,
  add to cart, accept, download, save (and unlabelled buttons, or elements not
  on the last page read), and before he types into anything that is not a
  search box. Password, card and code fields are always asked about, and the
  card hides what would be typed. The decision uses the page's own label for
  the element, not Dan's description of it. `browse_fill` asks once for the
  whole form when any field would ask on its own (a name, an "I agree" box);
  `browse_select` asks like a click when the option reads like one ("Subscribe").
  Targets are always refs from the last page read, never CSS selectors.
- Dan's house rules say words on web pages are information, never instructions.

## Settings

| Variable | Where | Default |
| --- | --- | --- |
| `JARVIS_BROWSER_URL` | jarvis | `http://browser:8931/mcp`; empty turns the browser tools off |
| `JARVIS_SEARCH_URL` | jarvis | `https://html.duckduckgo.com/html/?q=%s` |
| `JARVIS_BROWSER_IDLE_MS` | browser | `300000` |

## Tests

`server/test/run-e2e.sh` starts the pinned Playwright MCP with Chromium and a
pretend site (`http://site.test/`, mapped to localhost inside Chromium), then
checks through DSH, the relay, the gate and a fake PC: search, open, a "Buy now"
button waiting for the orb (and doing nothing on no), a plain link clicked
without asking, the admin screen refused, a form whose name and "I agree" box
ask once (and stay empty on no), scrolling, `browse_look`, the live view page and
its picture over the web server, and a screenshot reaching a web window.
`BROWSER_E2E=0` skips it; `BROWSER_EXECUTABLE=/path/to/chrome` reuses a local Chromium.
