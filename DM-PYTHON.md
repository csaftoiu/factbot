# Factbot private DM Python setup


Send `tool <question>` in the same direct chat to let Factbot use isolated Python alongside the normal sources and web tools. Factbot sends generated code and the worker's bounded output back to OpenRouter for the answer. The prefix applies to that message only. Factbot adds 👀 to the triggering message after five seconds and removes it when the reply is delivered or the attempt ends. On the shared two-minute deadline Factbot cancels its requests and Python execution, then makes one tool-free wrap-up request with a ten-second timeout. Upstream web calls already accepted by OpenRouter can outlast the closed request.

Install the sandbox from the same clean origin/main release as Factbot. Its runtime is a separate root built from the host distribution's Python and shared libraries. Rebuild and test it whenever Python, a staged library or the worker changes.

1. With the distribution's Python and libseccomp installed, build a fresh root with `sudo /usr/bin/python3 sandbox/stage-runtime.py /opt/factbot-python-runtime.new` from the approved release. The destination must be absent. Run the opt-in check with `/usr/bin/python3 sandbox/smoke-test.py /opt/factbot-python-runtime.new` from an account that can start a transient system service. It runs locally without bot credentials.
2. Create the system group `factbot-python`. Install both sandbox units in `/etc/systemd/system` and `sandbox/factbot-python.conf` in `/etc/systemd/system/factbot.service.d`. Install the staged root at `/opt/factbot-python-runtime` with root ownership. When replacing an existing root, stop Factbot and its sandbox socket and let active worker units finish before swapping directories.
3. Run `systemctl daemon-reload` and start Factbot. Its drop-in starts the socket. Verify the socket is owned by root and group `factbot-python` with mode 0660. Each connection starts a separate worker with no writable filesystem or raw network access, a 96 MiB address-space cap, one CPU and 8 KiB output. Each turn allows up to six Python runs, with up to 16 KiB of source per run. The same turn deadline applies to every run.

## Enable filtered HTTP

Install `sandbox/factbot-python-http.conf` into `/etc/systemd/system/factbot.service.d` and add a root-owned `/etc/factbot-sandbox-http.env` containing the complete public IPv4 addresses of the host and any public NAT addresses. Current mgmweb setting:

```ini
FACTBOT_SANDBOX_BLOCKED_IPS=95.217.200.110,2a01:4f9:4a:4351::2
```

Include the IPv6 address for the deployment record. The helper connects only over IPv4. An absent or invalid setting leaves Python offline. The filter also excludes local interfaces, special ranges and destinations whose DNS results include a blocked address. It uses standard HTTP and HTTPS ports, a valid certificate for HTTPS, and one pinned DNS result. Redirects, custom headers, URL credentials, and raw sockets are unavailable.

Inside Python, `http_get(url)` or `http_post(url, data, content_type="application/json")` returns a dict with `status`, `body` (bytes), and `content_type`. Pass form data with `application/x-www-form-urlencoded`. POST accepts up to 16 KiB, and each response allows up to 1 MiB raw. A turn gets six requests across all Python runs, at most ten seconds per request, within the existing two-minute deadline. An HTTP policy or transport error raises `OSError`. External sites receive only the URL and body that Python explicitly submits, plus ordinary network metadata. Keep private messages and credentials out of them.

### Cutover and rollback

Stage both the approved clean-main archive and the current active release. Record their full SHAs and retain the current runtime root and all v2 configuration. Build the new runtime and run the offline smoke before switching. Test the actual socket with `sandbox/smoke-test.py --socket /run/factbot-python.sock` and run the opt-in public echo check with `node sandbox/http-smoke.mjs /run/factbot-python.sock` as a client with the socket group and the same blocked IP setting. The echo check sends only synthetic data. It requires the network-enabled worker and makes no Mattermost or model requests.

Stop Factbot and its socket before swapping the release and runtime root. Install the separate HTTP drop-in and environment file, reload units and restart. Verify the SHA and hashes, the post-restart socket client identity, and Mattermost reconnect. Keep the existing private-jev drop-in and corpus. To disable only HTTP, remove the HTTP drop-in and restart Factbot. To roll back the release, stop Factbot and its socket, restore the previous clean-main archive and saved runtime, remove the HTTP drop-in, reload units and restart with the unchanged v2 configuration. An older Node client keeps the new worker offline, and a new client gets basic Python from the old worker. Swap both before enabling HTTP helpers.

## Logging

Each `tool` DM turn logs structured JSON lines under `factbot` in journald keyed by `turnId`: `factbot tool start` (question and context counts), `factbot tool completion` (each model round and deadline wrap-up), `factbot tool python` (exact executed source, output, status, HTTP call count, and elapsed ms), `factbot tool http` (method, origin/path, query parameter names without values, byte counts, status, and elapsed ms), `factbot tool eyes` (5-second reaction add/remove), `factbot tool done`, and `factbot tool turn`. Non-tool DMs also log `factbot dm completion` metadata without DM text.
