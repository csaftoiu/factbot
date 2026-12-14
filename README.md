# @osaidbot

Standalone Node 24+ public channel assistant for Mattermost and Rocket.Chat. No npm dependencies. Mention @osaidbot with a question. Mention it again in the thread to follow up. Its public thread replies are visible to everyone.

## Data and limits

Only public channels joined by the assistant are supported. Add the account to a channel and restart the service to subscribe. Rocket.Chat subscribes to up to 100 joined public channels. Mattermost delivers events by WebSocket. Rocket.Chat has a ten-request/minute limit, so the bot checks one room every seven seconds in rotation for up to 50 mentions. Messages during outages are not replayed. Edits are ignored.

OpenRouter and its DeepSeek Flash provider receive the question (up to 6,000 characters), the thread root and up to five recent replies (1,200 characters each). Text only. No account IDs, attachments, direct messages or private groups are sent. A message may itself contain personal information. The service does not store transcripts. Provider processing is separate. Responses use deepseek/deepseek-v4.1-flash-1214 and the model's own limits apply. Four simultaneous requests, 30 per minute overall, and one per sender per five seconds. Excess mentions are skipped to bound API usage.

The shared [prompt](factbot.txt) adapts xAI's [published X bot prompt](https://github.com/xai-org/grok-prompts/blob/a7c186f5ccac95875c0041aed60398f6ecb6d6c7/ask_grok_system_prompt.j2) under the GNU AGPL v3. Only the handle varies. Both modes can use web search and page fetch through OpenRouter as described below. No affiliation with xAI. Source and license in this repository.

## Install

1. Issue a Mattermost token for the non-admin bot `osaidbot`. Set both its display name and nickname to `OSAID Bot`. Add it to the team and public channels. Keep management credentials away from the daemon. Put the source link and data disclosure in the profiles.
2. Use a clean checkout of origin/main. Run `node --test test.mjs`, then install *.mjs, factbot.txt and LICENSE from that revision under /opt/osaidbot, root-owned and readable by the service.
3. Configure /etc/osaidbot.env (root, 0600), one assignment per line. Set MM_TOKEN, MM_BOT_ID (the bot's immutable Mattermost ID), `MM_ORIGIN=https://mm.osaid.io` and `ROCKET_ORIGIN=https://chat.osaid.io`. Confirm that the Rocket username is unclaimed or already linked to that provider identity. Hosted Rocket uses shared OAuth with an ordinary user role and no Rocket password. The in-memory session renews after 20 hours or a 401. Failed logins back off from 65 seconds to 15 minutes.
4. For the legacy loopback setup only, omit ROCKET_ORIGIN and set ROCKET_PASSWORD for a dedicated local user on 127.0.0.1:8874. Omitting MM_ORIGIN selects Mattermost on 127.0.0.1:8872.
5. Register a dedicated osaidbot consumer with agent-router home. Store only AGENT_ROUTER_HOME and AGENT_ROUTER_HOME_KEY in /etc/osaidbot-router.env (root, 0600). The bot borrows an OpenRouter account per question and reports usage back to the router. No coding agent or shell runs for users. Install osaidbot.service into /etc/systemd/system, run `systemctl daemon-reload` then `systemctl enable --now osaidbot`. Verify both connections in the journal and send a mention and a threaded follow-up on each.
6. To stop, run `systemctl disable --now osaidbot`. To roll back, restore the matching environment, reinstall the prior clean release and restart. Revoke dedicated credentials if retiring the bot.

## @factbot on Rocky Linux Mattermost

This deployment runs separately, with the dedicated regular account factbot. Rocky serves REST on chat.rockylinux.org and advertises ws.chat.rockylinux.org for WebSocket events. Both hosts are pinned. It only handles new explicit @factbot mentions in the public OSAI Web and General channels. History stays in the channel of the mention. Both channels share one rate limit and one daily OpenRouter budget. A top-level mention gets one channel post. A mention inside a thread gets one reply in that thread. Follow-ups need a new mention. By default it ignores other channels, DMs, message edits, its own messages, webhook posts and mentions confined to Markdown blockquotes or backticks. The service uses no Rocket.Chat credentials or connections.

[factbot.txt](factbot.txt) is the entire system prompt, adapted from the published xAI prompt above on 2026-12-14 under the same license. The UTC date travels with the question. DeepSeek Flash can call [web search](https://openrouter.ai/tool/web-search/) and [page fetch](https://openrouter.ai/tool/web-fetch/) through OpenRouter, up to six calls total per answer. External search and fetch providers can receive model-generated queries and URLs derived from public conversation. Tool use adds cost, included in OpenRouter usage. No X integration.

Each question starts a fresh DeepSeek Flash request. In addition to the question, OpenRouter and its provider receive earlier public text from that channel (up to 40 recent top-level messages, 12,000 characters total) and, when applicable, the thread root and up to 199 recent replies (24,000 reply characters). Each message is capped at 1,200 characters. The two histories are ordered separately, with timestamps and per-request speaker labels. The service keeps no transcript. Account IDs are used locally to restrict access and attribute messages.

1. Use a dedicated, non-admin password account in both channels. Verify the account ID and both channel IDs against the server. Disclose the automation and provider processing to participants.
2. Install a clean origin/main archive in /opt/factbot. Store the password verbatim without a trailing newline in /etc/factbot.password and MM_USER_ID, MM_CHANNEL_ID (Web), MM_GENERAL_CHANNEL_ID (General, slug town-square), AGENT_ROUTER_HOME and the dedicated consumer's AGENT_ROUTER_HOME_KEY in /etc/factbot.env. Save a dedicated OpenRouter key with a daily spending limit in /etc/factbot.openrouter. Keep all three files root-owned and mode 0600. The unit loads the key and password through systemd credentials. Factbot reports usage to agent-router but never borrows a shared key, even if the dedicated key is exhausted. Mattermost session tokens stay in memory.
3. Install factbot.service in /etc/systemd/system, run systemctl daemon-reload and systemctl enable --now factbot. Check for mattermost connected, which follows identity, membership and public channel verification. Invalid password responses stop retries. Update the credential and restart the service after rotation. Disable with systemctl disable --now factbot. Keep the service disabled if rolling back to a revision without dedicated key support.

### Optional private OSAI Defense trial

A Rocky Factbot release can opt in one account with `FACTBOT_TRIAL_USER_ID`, its verified immutable Mattermost user ID. Leave that setting absent to keep the trial disabled. With it present, set `FACTBOT_TRIAL_CORPUS` to the absolute path of a validated public corpus JSON file readable by the service. Put a dedicated TypeSafe key in the root-owned 0600 file `/etc/factbot.jev` and add a Factbot-only systemd drop-in containing:

```ini
[Service]
LoadCredential=jev:/etc/factbot.jev
```

The service requires both the corpus and the systemd credential when enabled. The corpus contains public content and can be generated outside the bot service with `python3 scripts/build-corpus.py /path/to/new-corpus.json`. Build from the two public sitemaps and the known forum profile’s stable author ID. On the forum the builder reads only matching post revisions and the matching sequence overview. It excludes comments, wiki tags and aliases. The main site builder extracts authored content and current bill milestones. It omits block quotations, explicit official-text subtitles and navigation. Check the counts and selected excerpts after rebuilding. On the review snapshot the builder found 102 site pages and 11 forum pages. The asset is not committed with the bot.

In the verified direct chat, send `main <question>` for the standard Factbot prompt and model. Send `osaid <question>` or just the question for the trial. A leading `@factbot` is optional. Every run starts from the current question. Factbot checks the native direct channel’s sorted account pair and exact membership before handling the question and again before posting. The trial can accept two simultaneous questions and six per minute. Its rate budget is independent of the public-channel gate. Both paths use the existing capped Factbot OpenRouter key and its standard web tools.

The trial sends that question and the public index titles/descriptions to TypeSafe Jev. It uses the vault scorer’s question and criteria from `vault-system` at `a730b830`, `jev-latest`, batches of 20, and a duplicate request for batches still pending after 1.8 seconds. The 10-second deadline covers all batches. The result uses the vault’s strict score above 3.75 on the 1–5 scale and sends at most three excerpts. The compact single corpus uses no trigger bypass, usage prior, per-vault allocation or Groq fallback. Trial replies answer directly using relevant excerpts as background, without linking to OSAI Defense material. The same reply style applies when there are no matches. A lookup failure returns a private retry message. The credential stays in the Factbot unit. OpenRouter receives the question and relevant public excerpts, and may use its web tools. Neither service receives DM history or Mattermost IDs through this flow.

Use an approved clean `origin/main` release before turning the trial on. To disable the trial, remove the opt-in environment setting and the trial credential drop-in, then reload the unit configuration and restart from the clean release.
