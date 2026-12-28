# Upthread for Reddit

**Let Claude read Reddit for you.** Ask Claude something like *"How do Sony XM5 headphones hold up after a year?"* or *"What does the ending of Tenet mean?"* and it can search Reddit, read the threads, and tell you what real people say, alongside its normal web search.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE) ![MCP](https://img.shields.io/badge/MCP-server-6b4fbb)

- **Read-only.** It never posts, votes or messages, and it stores nothing.
- **Private to you.** You run your own copy, and only you have its address.
- **Free to run** on a free Vercel account, for personal use.

## What you need

- **A Claude account** that can add custom connectors (claude.ai → *Settings → Connectors*).
- **A Reddit API app** with its *client ID* and *secret*. If you've made one before, find it at [reddit.com/prefs/apps](https://www.reddit.com/prefs/apps). If you haven't, you'll need to [request access from Reddit](https://support.reddithelp.com/hc/en-us/articles/42728983564564). Since November 2025 new apps need Reddit's approval, and that can take a while. Existing apps should be registered at [developers.reddit.com/app-registration](https://developers.reddit.com/app-registration). The app must be a **script** or **web** app (these have a secret); an *installed app* won't work.
- **A free [GitHub](https://github.com/signup) account and a free [Vercel](https://vercel.com/signup) account.** Vercel is the service that runs your copy; you can sign up for it with GitHub.

Setup takes about 10 minutes and needs no coding.

## Setup

### 1. Collect your Reddit details
Go to [reddit.com/prefs/apps](https://www.reddit.com/prefs/apps) and find your app. Copy these into a note:
- **Client ID**: the short code under the app's name
- **Secret**: next to the word "secret"
- **Your Reddit username**

### 2. Make a private password for your connector
This becomes part of your connector's address, so only you can use it. Use a password generator (for example in 1Password, Bitwarden or your browser) and create a password that is:
- **at least 32 characters long**
- **letters and numbers only**, with no symbols

Save it somewhere safe. You'll need it in steps 3 and 5. A shorter password won't work: the connector simply won't answer.

### 3. Create your copy on Vercel
Click this button:

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fkudryilia-ux%2Fupthread-mcp&env=MCP_PATH_SECRET,REDDIT_CLIENT_ID,REDDIT_CLIENT_SECRET,REDDIT_USER_AGENT&envDescription=Your%20connector%20password%20and%20Reddit%20app%20details&envLink=https%3A%2F%2Fgithub.com%2Fkudryilia-ux%2Fupthread-mcp%23setup&project-name=upthread-mcp&repository-name=upthread-mcp)

Sign in with GitHub when asked. Vercel will ask for four values:

| Box | What to enter |
|---|---|
| `MCP_PATH_SECRET` | The password from step 2 |
| `REDDIT_CLIENT_ID` | Your Reddit client ID |
| `REDDIT_CLIENT_SECRET` | Your Reddit secret |
| `REDDIT_USER_AGENT` | `web:upthread:1.0 (by /u/YOUR_REDDIT_USERNAME)`, with your username in place of `YOUR_REDDIT_USERNAME` |

Click **Deploy** and wait about a minute. When it's done, Vercel shows your app's address, something like `https://upthread-mcp-abc123.vercel.app`. Copy it.

**Check your setup:** open that address in your browser. A setup page shows a ✅ or ❌ for your password, your Reddit settings and whether Reddit accepts them, with what to fix. It never shows the values themselves.

### 4. Build your connector address
Join your app's address, then `/mcp/`, then your password from step 2:

```
https://upthread-mcp-abc123.vercel.app/mcp/YOUR_PASSWORD
```

There's no slash at the end. Keep this address private; anyone who has it can use your connector.

### 5. Add it to Claude
1. In [claude.ai](https://claude.ai), click your name (bottom left) → **Settings** → **Connectors** → **Add custom connector**.
2. **Name:** `Upthread - Reddit opinions & reviews`. Use this exact name: it becomes the start of the tool names Claude sees, and those names are most of what Claude goes on when deciding whether to check Reddit.
3. **URL:** your connector address from step 4
4. Click **Add**. You should see two tools listed: `search_reddit_opinions_reviews` and `read_reddit_threads`.

### 6. Try it
Start a new chat and ask: *"Search Reddit for how Sony XM5 headphones hold up after a year."* Claude should show Reddit search steps and then answer using what people said.

## Getting Claude to use Reddit on its own

Mentioning "Reddit" in your question always works. Without it, Claude decides for itself whether to check Reddit, and by default it often doesn't. Until it decides to use a connector, Claude sees only the connector's tool names, not their descriptions, so on questions it thinks it can answer from memory it usually doesn't look further. Either of these makes it more automatic:

1. **Add an instruction for Claude** (one-time). Click your initials (bottom left) → **Settings** → **General** → **Instructions for Claude** (called "personal preferences" on older layouts), and paste:
   > For questions about how people experience or view something (products, media, places, advice, troubleshooting), also check Reddit with the Upthread tools. Whenever you use Reddit, also run a web search and combine both in your answer.
2. **Install the Upthread skill** (one-time). Download [`upthread-skill.zip`](https://github.com/kudryilia-ux/upthread-mcp/raw/main/skill/upthread-skill.zip), then in claude.ai open **Customize → Skills** and upload the file (on older layouts: *Settings → Capabilities → Skills → Upload skill*). Skills need code execution turned on in your settings.

The **Tool access** setting (under **+** → **Connectors**) doesn't change this for custom connectors: in our tests Claude saw only the tool names under both options.

Even with these, Claude sometimes skips Reddit when web search seems enough, or skips web search after using Reddit. If you want both for sure, say so, e.g. *"search the web and Reddit, then combine them"*.

## If something isn't working

**Start by opening your app's address in a browser.** The setup page shows which setting is wrong.

- **Claude says it can't connect, or shows no tools:** check the connector address. It must be your Vercel address + `/mcp/` + your exact password, with no slash at the end. If you changed the password in Vercel, redeploy (Vercel → your project → **Deployments** → **⋯** → **Redeploy**) and update the address in Claude.
- **"Reddit rejected the app credentials":** re-check your client ID, secret and user agent in Vercel (*your project → Settings → Environment Variables*), then redeploy. Also make sure your Reddit app is still active and registered.
- **"NOT SENT":** Upthread chose not to contact Reddit. The message says why: the daily limit, too many requests at once, a pause, or a block. Open your [usage page](#limits-and-the-usage-page) to see details or override it.
- **"BLOCKED":** Reddit refused your whole app, not one thread. Everything stops for 12 hours, then one test request is tried.
- **"Reddit rate limit reached":** Reddit asked for a pause. Wait a minute and try again.
- **"Couldn't resolve share link":** open the link in your browser and give Claude the full `reddit.com/r/…/comments/…` address instead.
- **Claude answered without checking Reddit:** see [Getting Claude to use Reddit on its own](#getting-claude-to-use-reddit-on-its-own), or add "check Reddit" to your question.

## Limits and the usage page

Upthread sends at most 30 requests a minute and 250 in any 24 hours. A search is 1 request, and each thread opened is 1. When Reddit blocks your app, it stops everything.

**Your usage page** is your connector address with `/usage/` in place of `/mcp/`. When the daily limit is reached, work already under way may finish (up to 40% extra), but new work can't start until some of the allowance frees up. A chat question counts as finished after 10 quiet minutes. A block stops everything at once. The page shows requests by day, and lets you change the limits, add 100 for a day, pause, or resume early after a block. Keep its address private too.

**See who is calling.** The page groups calls that came close together, which is usually one question. Open a group to see its calls and the Reddit requests behind each. You can filter by caller, period or problems. Claude usually only says which app it is, not which chat or project. A Claude Code hook can add the project's name to each call, as an extra `upthread_project` argument, which Upthread removes before running the tool. To name any other connection, give it its own connector address ending in `?from=`, such as `/mcp/<your password>?from=my-project`.

**Unexpected use is flagged.** A caller the page hasn't seen before is marked as new until you confirm it. The page also compares Reddit's own count for your app with the requests it allowed, and warns you when something used Reddit without asking. It can only notice this when Upthread or a connected script contacts Reddit in the same 10 minutes.

**Search words are off by default.** Turn on **Save search words** under Settings to see what each search was for. They're kept in your own database with the last 1,000 calls. Turning it off deletes them.

**Connect a database (recommended).** Vercel can run several copies of your app at once, and they need one shared count. In Vercel: your project → **Storage** → **Create Database** → **Upstash for Redis** → free plan → connect it to the project, then redeploy. It stores counts, limits, block status, and the last 1,000 calls: when, which app called, what kind of call and how it went. Search words are stored only if you turn that on. It never stores thread links or Reddit content. If it can't be reached, Upthread doesn't contact Reddit. Without a database, each copy counts separately and the usage page says so.

## Privacy and safety

- Your copy runs in your own Vercel account. Claude can only use it at your private address. Your app's main address shows the setup page (✅/❌ only, never your settings, hidden from search engines), and every other address returns "not found".
- It reads public Reddit posts and comments when Claude asks. It keeps nothing, and it never sees your Claude conversations beyond the searches Claude sends it.
- If you think your address leaked, change `MCP_PATH_SECRET` in Vercel, redeploy, and update the address in Claude. The old address stops working immediately.

## Questions

**Does it cost anything?** No. Claude uses your normal plan's limits (Reddit results take some room in the conversation, so heavy use reaches your limit a bit sooner). Vercel's free plan and Reddit's API are free for personal use.

**Can I share my connector with someone?** They'd only need your connector address, not your Reddit details. Your Reddit app is for personal use, so keep it to people close to you; everyone else should set up their own copy. To cut off access, change your password in Vercel, redeploy, and send the new address only to the people who should still have it.

**Something went wrong. What should I send when reporting it?** What you asked, what Claude showed (a screenshot helps), and roughly when. On Vercel's free plan, logs are kept for about an hour, so check them soon (Vercel → your project → **Logs**). Upthread logs one line per tool call with the outcome and timing, never your questions or Reddit content.

## Reddit's rules

Upthread for Reddit is not affiliated with or endorsed by Reddit, Inc. It uses Reddit's official API with your own app, so Reddit's [Data API Terms](https://www.redditinc.com/policies/data-api-terms) apply to you: **personal, non-commercial use only**, no training AI models on Reddit content, and no storing content.

<details>
<summary><strong>For developers</strong></summary>

### Tools

**`search_reddit_opinions_reviews`**: `query` (Reddit operators allowed: `title:`, `subreddit:`, `OR`, …), `sort` (`relevance` · `new`), `time_range` (`hour` … `all`), `limit` (1–25, default 15). Returns posts with score, upvote ratio, comment count, date, subreddit and excerpt, plus a per-subreddit summary and search notes.

**`read_reddit_threads`**: `threads` (1–5 post IDs or Reddit URLs, including share links and comment permalinks), `comment_sort` (`best` · `top` · `controversial` · `new` · `qa`). Returns each post and up to 20 top-level comments with replies three levels deep, trimmed, with `(OP)`/`(mod)` markers and no usernames.

### How the access gate works

The MCP endpoint lives only at `/mcp/<MCP_PATH_SECRET>`, compared in constant time. Every other path, including `/mcp` and `/.well-known/*`, returns a plain 404 and never a 401, because claude.ai custom connectors can't send auth headers and a 401 makes claude.ai attempt OAuth. If the secret is missing or shorter than 32 characters, the MCP endpoint answers nothing. The site root serves a setup page that reports configuration states (never values) and is marked noindex. Logs record one line per tool call (outcome, counts, error type, timing), never secrets, paths, queries or Reddit content.

### Other clients

Any client that supports remote MCP over Streamable HTTP works with the same URL, e.g. Claude Code:

```sh
claude mcp add --transport http upthread "https://<your-app>.vercel.app/mcp/<MCP_PATH_SECRET>"
```

### Scripts that call Reddit themselves

Scripts sharing the same Reddit app can share the limit and the stop switch while still calling Reddit directly. Set `GUARD_SECRET` in Vercel (at least 32 characters, different from `MCP_PATH_SECRET`), then before **every** request, including logins and retries:

```
POST https://<your-app>.vercel.app/guard/<GUARD_SECRET>
{"action":"ask","app":"my-script"}            (add "login":true for a login request)
```

For a longer run, add `"job":"nightly-2027-01-05"` (one name per run) and `"need":200` (roughly how many requests it will make) to every `ask`. It is refused up front if there isn't enough left, and once started it may finish past the limit.

Scripts share an allowance of 50 requests in 24 hours. For large scheduled work, add `"lane":"jobs"` to every `ask` to use a separate allowance of 250. Both can be changed on the usage page.

- `200` `{"send":true,"wait_ms":0,"probe":false,...}`: wait `wait_ms`, then send one request.
- Anything else, or no answer: **don't send**, and report a failure. `code` is `daily_limit`, `busy`, `blocked`, `login_rejected`, `paused` or `unavailable`, with a readable `message` and `retry_at`.

Then report what Reddit said: `{"action":"report","app":"my-script","outcome":"ok","probe":false}`, passing back the `probe` you were given. If you can, add `"used"` and `"reset_seconds"` from Reddit's `x-ratelimit-used` and `x-ratelimit-reset` headers, which helps spot unreported use. Outcomes: `ok`, `blocked` (a 403 for the whole app; stop, don't retry), `rate_limited` (429, with `reset_seconds`), `login_rejected`, `forbidden` (an unexplained 403), `error`.

### Local development

```sh
pnpm install
cp .env.example .env.local   # fill in values; never commit them
pnpm dev                     # http://localhost:3000/mcp/<MCP_PATH_SECRET>
pnpm test                    # unit tests (no network)
MCP_PATH_SECRET=... node scripts/test-client.mjs http://localhost:3000            # live smoke test
MCP_PATH_SECRET=... node scripts/check-deploy.mjs https://<your-app>.vercel.app  # gate check
```

Generate a secret from the command line with `openssl rand -base64 32 | tr '+/' '-_' | tr -d '='`. Design notes are in [`docs/superpowers/specs`](docs/superpowers/specs).

</details>

## Contributing and security

Issues and pull requests are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md). Please report security problems privately, as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
