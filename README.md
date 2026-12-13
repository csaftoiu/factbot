# @osaidbot

Standalone Node 24+ public channel assistant for Mattermost and Rocket.Chat. No npm dependencies. Mention @osaidbot with a question. Mention it again in the thread to follow up. Its public thread replies are visible to everyone.

## Data and limits

Only public channels joined by the assistant are supported. Add the account to a channel and restart the service to subscribe. Rocket.Chat subscribes to up to 100 joined public channels. Mattermost delivers events by WebSocket. Rocket.Chat has a ten-request/minute limit, so the bot checks one room every seven seconds in rotation for up to 50 mentions. Messages during outages are not replayed. Edits are ignored.

OpenRouter and its DeepSeek Flash provider receive the question (up to 6,000 characters), the thread root and up to five recent replies (1,200 characters each). Text only. No account IDs, attachments, direct messages or private groups are sent. A message may itself contain personal information. The service does not store transcripts. Provider processing is separate. Responses use deepseek/deepseek-v4.1-flash and the model's own limits apply. Four simultaneous requests, 30 per minute overall, and one per sender per five seconds. Excess mentions are skipped to bound API usage.

Includes xAI's [published X bot prompt](https://github.com/xai-org/grok-prompts/blob/a7c186f5ccac95875c0041aed60398f6ecb6d6c7/ask_grok_system_prompt.j2) unchanged under the GNU AGPL v3. Deployment instructions appended at runtime specify actual identity, no browsing, and evidence-based answers. No affiliation with xAI. Source and license in this repository.

## Install

1. Issue a Mattermost token for the non-admin bot `osaidbot`. Set both its display name and nickname to `OSAID Bot`. Add it to the team and public channels. Keep management credentials away from the daemon. Put the source link and data disclosure in the profiles.
2. Use a clean checkout of origin/main. Run `node --test test.mjs`, then install *.mjs, ask_grok_system_prompt.j2 and LICENSE from that revision under /opt/osaidbot, root-owned and readable by the service.
3. Configure /etc/osaidbot.env (root, 0600), one assignment per line. Set MM_TOKEN, MM_BOT_ID (the bot's immutable Mattermost ID), `MM_ORIGIN=https://mm.osaid.io` and `ROCKET_ORIGIN=https://chat.osaid.io`. Confirm that the Rocket username is unclaimed or already linked to that provider identity. Hosted Rocket uses shared OAuth with an ordinary user role and no Rocket password. The in-memory session renews after 20 hours or a 401. Failed logins back off from 65 seconds to 15 minutes.
4. For the legacy loopback setup only, omit ROCKET_ORIGIN and set ROCKET_PASSWORD for a dedicated local user on 127.0.0.1:8874. Omitting MM_ORIGIN selects Mattermost on 127.0.0.1:8872.
5. Register a dedicated osaidbot consumer with agent-router home. Store only AGENT_ROUTER_HOME and AGENT_ROUTER_HOME_KEY in /etc/osaidbot-router.env (root, 0600). The bot borrows an OpenRouter account per question and reports usage back to the router. No coding agent, shell, or tools run for users. Install osaidbot.service into /etc/systemd/system, run `systemctl daemon-reload` then `systemctl enable --now osaidbot`. Verify both connections in the journal and send a mention and a threaded follow-up on each.
6. To stop, run `systemctl disable --now osaidbot`. To roll back, restore the matching environment, reinstall the prior clean release and restart. Revoke dedicated credentials if retiring the bot.
