# @osaidbot

Standalone Node 24+ public channel assistant for Mattermost and Rocket.Chat. No npm dependencies. Mention @osaidbot with a question. Mention it again in the thread to follow up. Its public thread replies are visible to everyone.

## Data and limits

Only public channels joined by the assistant are supported. Add the account to a channel and restart the service to subscribe. Rocket.Chat subscribes to up to 100 joined public channels. Mattermost delivers events by WebSocket. Rocket.Chat has a ten-request/minute limit, so the bot checks one room every seven seconds in rotation for up to 50 mentions. Messages during outages are not replayed. Edits are ignored.

OpenRouter and its DeepSeek Flash provider receive the question (up to 6,000 characters), the thread root and up to five recent replies (1,200 characters each). Text only. No account IDs, attachments, direct messages or private groups are sent. A message may itself contain personal information. The service does not store transcripts. Provider processing is separate. Responses use deepseek/deepseek-v4.1-flash and the model's own limits apply. Four simultaneous requests, 30 per minute overall, and one per sender per five seconds. Excess mentions are skipped to bound API usage.

Includes xAI's [published X bot prompt](https://github.com/xai-org/grok-prompts/blob/a7c186f5ccac95875c0041aed60398f6ecb6d6c7/ask_grok_system_prompt.j2) unchanged under the GNU AGPL v3. Deployment instructions appended at runtime specify actual identity, no browsing, and evidence-based answers. No affiliation with xAI. Source and license in this repository.

## Install

1. Use dedicated non-admin identities named osaidbot on both servers. Issue a Mattermost bot token, add it to the team and public channels. Use a Rocket.Chat account with ordinary user permissions and a random local password. Keep management credentials away from the daemon. Put the source link and data disclosure in the profiles.
2. Run on the same host as the local Mattermost and Rocket.Chat backends (127.0.0.1 ports 8872 and 8874). For hosted Mattermost, set `MM_ORIGIN=https://mm.osaid.io` for HTTPS and WSS. Omitting it preserves the local Mattermost connection. Use a clean checkout of origin/main. Run `node --test test.mjs`, then install *.mjs, ask_grok_system_prompt.j2 and LICENSE from that revision under /opt/osaidbot, root-owned and readable by the service.
3. Set MM_TOKEN and ROCKET_PASSWORD in root-owned /etc/osaidbot.env (0600), one assignment per line. Register a dedicated osaidbot consumer with agent-router home. Store only AGENT_ROUTER_HOME and AGENT_ROUTER_HOME_KEY in /etc/osaidbot-router.env (root, 0600). The bot borrows an OpenRouter account per question and reports usage back to the router. No coding agent, shell, or tools run for users. Install osaidbot.service into /etc/systemd/system, run `systemctl daemon-reload` then `systemctl enable --now osaidbot`. Verify both connections in the journal and send a mention and a threaded follow-up on each.
4. To stop, run `systemctl disable --now osaidbot`. To roll back, reinstall the prior clean release and restart. Revoke dedicated credentials if retiring the bot.
