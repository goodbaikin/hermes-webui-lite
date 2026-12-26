# Hermes WebUI Lite

A lightweight browser UI for [Hermes Agent](https://github.com/NousResearch/hermes-agent).
It is plain HTML, CSS and ES modules served by a small aiohttp server. The server also
proxies the Hermes API Server and keeps streaming state, so a reload or a dropped
connection reattaches to the running turn instead of stopping it.

The UI is built for daily use on a desktop or a tablet: compact controls, split panes
and a terminal next to the chat.

## Features

- Sessions sidebar, with chats in tabs and up to four resizable split panes
- Streaming replies over WebSocket. Reconnects replay from the last buffered offset,
  and closing the page never interrupts the agent.
- Tool cards, reasoning and edit progress, and a monitor for child agents
- Rewind to any completed reply (forks a new session and keeps the original)
- Per-session model, reasoning effort and Fast mode, plus server-wide defaults in Settings
- Profile picker and an execution inspector
- Home page: token usage per day by profile, purpose, model and chat; failures, running
  chats (stop), cron jobs of every profile (run, pause, resume), quota left and its pace,
  host load, profiles and connected nodes
- Subscription usage gauges (5h / 7d) in the status bar and on the landing page
- Standing goals that run across turns
- Image attachments
- A terminal on the session's node (xterm.js through the API Server)
- Color themes (Graphite, Matrix, Neon, Amber) and an installable PWA

## Requirements

- Python 3 with `aiohttp` and `python-dotenv` (deployed on 3.12)
- A running Hermes API Server (`python -m api_server`) from the
  [goodbaikin/hermes-agent](https://github.com/goodbaikin/hermes-agent) fork. The UI
  relies on endpoints that upstream does not ship yet: stream state, usage limits,
  nodes, session fork, goals and so on.

The xterm.js assets are vendored under `static/node_modules`, so no Node build step is
needed.

## Running

```bash
pip install aiohttp python-dotenv
HERMES_API_URL=http://127.0.0.1:8642 HERMES_API_KEY=<api server key> python3 server.py
```

Then open `http://<host>:8080/`.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8080` | Listen port (binds `0.0.0.0`) |
| `HERMES_API_URL` | `http://localhost:8642` | Hermes API Server base URL |
| `HERMES_API_KEY` | empty | Bearer token sent to the API Server (its `API_SERVER_KEY`) |
| `WEBUI_BUFFER_DIR` | `~/.hermes/webui-buffer` | Buffered stream events used for replay |

A `.env` file next to `server.py` is loaded at startup. Keep the API key there or in
the service environment, never in the repository.

### systemd

```ini
[Unit]
Description=Hermes WebUI Lite
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/hermes-webui-lite
EnvironmentFile=/opt/hermes-webui-lite/.env
ExecStart=/usr/bin/python3 /opt/hermes-webui-lite/server.py
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

### Deploying static changes

Static files are read on every request. Asset URLs carry `?v=<version>`, where the
version comes from `.version_override` (or the git hash when that file is missing).
After replacing files under `static/`, write a new value to `.version_override` to bust
browser caches. Changes to `server.py` or `stream_manager.py` need a service restart.

## Tests

The tests are standalone scripts under `scripts/` that load the real modules with fake
browser and network I/O. They need no API Server and make no provider calls.

```bash
# Frontend (Node 22+). Some scripts need linkedom for a DOM.
npm install --prefix /tmp/testdeps linkedom
export TEST_DOM_MODULE=/tmp/testdeps/node_modules/linkedom
for t in scripts/test_*.mjs scripts/test_*.cjs; do node --experimental-vm-modules "$t" || echo "FAILED $t"; done

# Server (needs aiohttp; the usage-limits proxy test imports the API handlers)
export HERMES_SOURCE=/path/to/hermes-agent
for t in scripts/test_*.py; do python3 "$t" || echo "FAILED $t"; done
```

`tests/perf-stream.html` is a manual benchmark for streaming text rendering.

## Layout

```
server.py          aiohttp app: static files, API/WebSocket proxy, terminal relay, stream buffer
stream_manager.py  Per-session stream fan-out and replay for /ws/stream
static/index.html  Shell page and import map
static/js/         ES modules (app, messages, stream, input, sidebar, settings, ...)
static/css/        Styles; conversation.css loads last and holds theme overrides
scripts/           Regression tests
```

## License

[MIT](LICENSE)
