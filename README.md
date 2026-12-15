# @factbot

Factbot answers questions in the public **Web** and **General** channels of the OSAI team on [Rocky Linux Mattermost](https://chat.rockylinux.org). Mention `@factbot` in a new post for a public channel reply or in a thread for a reply in that thread. Mention it again to follow up. Factbot handles new posts and ignores DMs, other channels, edits, its own posts, webhook and bot posts, and mentions confined to blockquotes or code.

## Data and limits

Each question starts a fresh request to OpenRouter’s DeepSeek Flash model (`deepseek/deepseek-v4.1-flash-1214`). OpenRouter and its model provider receive the question (up to 6,000 characters), the current UTC timestamp, and earlier public text from the same channel.

- Channel history includes up to 40 recent top-level posts and 12,000 characters total.
- For a threaded mention, the request also includes the thread root and up to 199 recent replies, with a 24,000-character budget for the replies.
- Each history message is capped at 1,200 characters and includes a timestamp and a per-request speaker label.

Factbot uses Mattermost account IDs locally for access checks and speaker attribution. The model payload contains text and timestamps. It excludes account IDs and attachment files. Public message text can itself contain personal information. Factbot keeps no transcript, and provider processing is separate.

Factbot enables private reasoning and asks for a final answer within 550 characters. The first attempt allows 8,192 tokens including reasoning. Only a token-limit retry doubles this budget. The model can make up to six [web search](https://openrouter.ai/tool/web-search/) and [page fetch](https://openrouter.ai/tool/web-fetch/) calls combined per attempt. Factbot retries once after a blank reply, a pending tool call, or a reply cut short by the token limit. A retry can incur the cost of a second OpenRouter request and its tool calls. External providers may receive model-generated queries or URLs based on the public conversation. Tool costs count toward OpenRouter usage.

Web and General share a daily OpenRouter spending limit and a rate limit of four simultaneous requests, 30 per minute overall, and one per sender per five seconds. Factbot skips mentions over those rate limits and relies on live WebSocket events.

## Deployment

Factbot requires Node.js 24+ and has no npm dependencies.

1. Use a dedicated regular Mattermost account named `factbot`. Add it to both public channels, verify its account ID and both channel IDs, and disclose the automation and provider processing to participants.
2. Install a release from clean `origin/main` under `/opt/factbot`. Set `MM_USER_ID`, `MM_CHANNEL_ID` (Web), `MM_GENERAL_CHANNEL_ID` (General, slug `town-square`), `AGENT_ROUTER_HOME`, and the dedicated consumer’s `AGENT_ROUTER_HOME_KEY` in `/etc/factbot.env`. Store the Mattermost password verbatim without a trailing newline in `/etc/factbot.password` and a dedicated OpenRouter key with a daily spending limit in `/etc/factbot.openrouter`. Keep all three files root-owned with mode `0600`. The service loads the password and key through systemd credentials and keeps Mattermost session tokens in memory. It reports usage to agent-router and uses the dedicated OpenRouter key only.
3. Install [factbot.service](factbot.service) in `/etc/systemd/system`. Run `systemctl daemon-reload` and `systemctl enable --now factbot`. The service uses `chat.rockylinux.org` for REST and `ws.chat.rockylinux.org` for WebSocket events. Check the journal for `mattermost connected`, which follows verification of identity, channel membership, and public visibility. Send a mention and a threaded follow-up to verify replies.
4. After rotating credentials, restart the service. Invalid login credentials stop automatic retries. To stop the service, run `systemctl disable --now factbot`. Keep it disabled if rolling back to a release without dedicated OpenRouter key support.

## License and attribution

This repository is licensed under the [GNU Affero General Public License, version 3](LICENSE). The [Factbot system prompt](factbot.txt) adapts xAI’s [published X bot prompt](https://github.com/xai-org/grok-prompts/blob/a7c186f5ccac95875c0041aed60398f6ecb6d6c7/ask_grok_system_prompt.j2) under the same license. Factbot has no X integration or affiliation with xAI.

### Optional OSAI Defense KB and private DM trial

Set `FACTBOT_CORPUS` to the absolute path of a validated version-3 public KB corpus JSON file readable by the service to enable the two-step OSAI Defense knowledge-base lookup on public `#web` and `#general` mentions (sharing the single unified `factbot.txt` prompt across channels and DMs; public KB lookup or budget errors log a warning and fall back to answering without KB pages). Optionally opt in one verified immutable Mattermost user ID via `FACTBOT_TRIAL_USER_ID` (with `FACTBOT_CORPUS` or `FACTBOT_TRIAL_CORPUS`, plus optional `FACTBOT_TRIAL_RESET_FLOOR` epoch ms) for reset-bounded DM testing. No TypeSafe/Jev credential is used.

Build the version-3 KB corpus outside the bot service with `python3 scripts/build-corpus.py /path/to/new-corpus.json --openrouter-key-file /etc/factbot.openrouter`. The builder reads the public OSAI Defense site and forum sitemaps and summarizes each page’s `catalog` line and `excerpt` with `anthropic/claude-haiku-5.5` via OpenRouter.

In the verified direct chat, messages keep normal channel and thread history (up to 40 top-level posts / 12,000 chars and 199 thread replies / 24,000 chars) bounded strictly after the most recent reset:

- `reset kb` switches to the OSAI Defense knowledge-base branch and clears earlier DM context.
- `reset main` switches to the standard `main` branch (zero KB calls) and clears earlier DM context.
- `tool <question>` runs the Python sandbox on whichever branch (`kb` or `main`) is currently active.

On the `kb` branch, DeepSeek first runs a structured relevance gate (`kb-gate`) asking whether the question (given recent post-reset background) may possibly relate to open-source AI, open models, or OSAI Defense. If relevant, DeepSeek receives the prefix-cached catalog and Haiku excerpts (`source-selection`) and picks relevant document IDs; Factbot adds the complete selected documents (`{url, title, body}`) to the unchanged `factbot.txt` main prompt so Factbot can cite and link OSAI Defense pages with clickable Markdown links just like `main`.
