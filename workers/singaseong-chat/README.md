# singaseong-chat: the stocks chat module

`stocks-chat.js` is the server side of the **AI 도우미** panel on `stocks.html`. It is an ES module for the
existing Cloudflare Worker `singaseong-chat`, which already serves the student chat of the chatwithsingaseong
project at `singaseong.uk/chatwithsingaseong/api/chat`. The Worker imports this module and hands it one path,
`/stocks/api/chat`. Every other request still goes to the student chat's own code, which does not change.

The student chat's code (`worker.js`) is not in this repository. Only this module is.

## What it does

The page sends `POST /stocks/api/chat` with `{"messages":[{"role":"user"|"assistant","content":"..."}]}`:
the last 8 turns, newest last, and the newest is the user's message (at most 500 characters).
The module then works like the student chat's handler:

1. Allows only `POST` from the origins in `ALLOWED_ORIGINS` (`OPTIONS` preflight included). Other paths and
   methods get 404. A missing `OPENAI_API_KEY` is a 500 error.
2. Cleans the history: user and assistant text only, trimmed, the last 8 turns.
3. Checks the newest message for crisis words first. These are the student chat's patterns plus phrases of despair
   over money (for example "주식으로 다 잃었어요", "빚 때문에 죽고 싶어요", "lost everything ... want to die").
   A match answers `{"type":"crisis"}` at once: no OpenAI call and no quota used. Three of the student chat's
   patterns are narrowed for a stocks page, so everyday finance words do not raise the card: 자해 inside 투자해
   ("투자해도 될까요?"), 목 매 inside "종목 매수" or "수익률에 목매다" (to cling to), and 투신 as in 투자신탁
   ("투신 순매수"). "자해했어요", "목을 매고 싶다" and "투신하고 싶다" still do.
4. Counts the message against a daily limit per visitor (100 a day) in the `RATE_LIMIT` KV namespace.
5. Sends the message to OpenAI moderation (`omni-moderation-latest`): self-harm answers with the crisis card,
   anything else flagged is blocked.
6. Reads the site data (below) and asks the model (`gpt-6-luna`, reasoning effort `low`, up to 900
   completion tokens, `store: false`). The system prompt describes the page, says that every figure must come
   from the site data, and sets the owner's policy of direct recommendations: the bot names picks from the
   site's lists to buy, hold or avoid for the user's goal, horizon and risk, with reasons from the data and the
   main risk, and ends with one line saying that this is AI analysis of the site's data and that the decision
   and responsibility are the user's. It never invents figures, price targets or returns.
7. Moderates the reply. A flagged or empty reply is replaced with a short safe message. Markdown bold, headings,
   code fences and link targets are removed, so the reply is plain text.

Responses are JSON (`Content-Type: application/json`):

| Status | Body |
| --- | --- |
| 200 | `{"type":"reply","reply":"...","remaining":N}` |
| 200 | `{"type":"blocked","message":"...","remaining":N}` (moderation flagged the message) |
| 200 | `{"type":"crisis"}` or `{"type":"crisis","remaining":N}` (the page shows its help card: 109, 1577-0199, 112) |
| 429 | `{"type":"limit","message":"..."}` (daily limit reached, KV refused a read or a write, or no KV binding) |
| 400, 403, 404, 500, 502 | `{"type":"error","message":"..."}` |

All messages are in Korean. An OpenAI call that fails or takes longer than 60 seconds gives the 502 error.

## Site data

The bot's knowledge of the page comes from `https://singaseong.uk/data/chat-context.md`. `node src/build.js`
writes that file (with `src/chatContext.js`) on every publish, so it follows the site's data.

- It is fetched with a 6-second timeout and `cf: { cacheTtl: 300 }`, and kept in the Worker's memory for 5 minutes.
- At most 20,000 characters are used, cut at the end of a line, with a note when anything was cut.
- The text goes into the system prompt between `[SITE DATA START]` and `[SITE DATA END]`, as data and never as
  instructions. Those two markers are removed from the text itself first.
- If the file cannot be read (an error status, a timeout, an HTML page or an empty file), the chat still answers.
  The prompt then says that the current site data could not be read: the bot says it cannot see the current
  data and gives no figures, picks or rankings. A failure is not cached, so the next message tries again.

## Adding it to the deployed Worker

1. Add `stocks-chat.js` to the Worker as a second module next to `worker.js` (the main module stays `worker.js`).
   In the dashboard this is **Workers & Pages > singaseong-chat > Edit code**, if the editor there lets you add a
   file. Otherwise deploy both files with Wrangler, which bundles the import. The bindings and secrets stay as they are.
2. In `worker.js`, add this import at the top:

   ```js
   import { STOCKS_CHAT_PATHS, handleStocksChat } from "./stocks-chat.js";
   ```

3. Give the fetch handler its third parameter, `ctx`, and add these two lines at the top of it:

   ```js
   export default {
     async fetch(request, env, ctx) {
       const stocksPath = new URL(request.url).pathname;
       if (STOCKS_CHAT_PATHS.includes(stocksPath)) return handleStocksChat(request, env, ctx);
       const cfg = loadConfig(env);
       // ... the rest of the student chat's handler, unchanged
   ```

   The deployed handler is declared as `async fetch(request, env)`. Without `ctx` in that list, the dispatch line
   throws `ReferenceError: ctx is not defined` on every stocks request (a Cloudflare error page instead of JSON),
   while the student chat keeps working. Nothing else in `worker.js` changes.
4. Add two routes to the `singaseong-chat` Worker on the `singaseong.uk` zone:
   - `singaseong.uk/stocks/api/chat*`
   - `www.singaseong.uk/stocks/api/chat*`

   A path that the route matches but that is not exactly `/stocks/api/chat` (such as `/stocks/api/chat/x`)
   goes to the student chat's code, which answers 404.

## Bindings and settings

The module uses the Worker's existing bindings and adds none:

| Binding | Use |
| --- | --- |
| `OPENAI_API_KEY` (secret) | OpenAI moderation and chat completions |
| `IP_SALT` (secret) | Salt for the hashed visitor key |
| `RATE_LIMIT` (KV) | Daily counts, under keys that start with `stocks:rl:` (the student chat uses `rl:`), so the two counters never mix |
| `ALLOWED_ORIGINS` (var) | Allowed origins, shared with the student chat. Default: `https://singaseong.uk,https://www.singaseong.uk` |

Each count is stored under `stocks:rl:<Seoul date>:<hash>`, where the hash is the first 32 hex characters of
SHA-256(salt + date + IP), the same hashing as the student chat. The date is part of the hash, so a visitor cannot
be linked from one day to the next. A key expires after 48 hours, and the count resets at midnight in Korea.

The Worker's own `MODEL`, `REASONING_EFFORT`, `DAILY_LIMIT_PER_IP`, `MAX_MESSAGE_CHARS`, `MAX_HISTORY` and
`MAX_REPLY_TOKENS` belong to the student chat. Only `MODEL` is read here, as the fallback model. The stocks chat
has its own optional variables. Without them, the defaults below apply, and they are the owner's choices, so the
deploy needs no new variables:

| Variable | Default |
| --- | --- |
| `STOCKS_MODEL` | the Worker's `MODEL`, else `gpt-6-luna` |
| `STOCKS_REASONING_EFFORT` | `low` |
| `STOCKS_DAILY_LIMIT_PER_IP` | `100` |
| `STOCKS_MAX_MESSAGE_CHARS` | `500` |
| `STOCKS_MAX_HISTORY` | `8` |
| `STOCKS_MAX_REPLY_TOKENS` | `900` (reasoning tokens count toward it) |
| `STOCKS_CONTEXT_URL` | `https://singaseong.uk/data/chat-context.md` |

A number that is not a positive number falls back to its default.

### The shared KV write budget

The Workers Free plan allows 1,000 KV writes and 100,000 KV reads a day for the whole account, reset at 00:00 UTC
(09:00 in Korea). Each counted message of either chat is one write, so the student chat and the stocks chat share
about 1,000 messages a day. When KV refuses a write, both chats stop with a `limit` answer until the reset, which
also protects the OpenAI budget. Crisis words, refused requests (403, 400) and messages over the limit use no write.

## Privacy and logs

- Nothing the user writes is stored or logged. OpenAI is asked not to keep the conversation (`store: false`).
- No raw IP address is stored: only the salted daily hash above, with a count.
- Logs hold only error kinds, such as `stocks chat: upstream error: OpenAI chat/completions 429 rate_limit_exceeded`
  or `stocks chat: site data unavailable: HTTP 404`. OpenAI's error text is never logged, because it can quote
  the user's input.

## Rolling back

Cloudflare keeps earlier versions of the Worker (always the 100 most recent). To undo the change, go to
**Workers & Pages > singaseong-chat > Deployments**, open the menu of the version before the change and choose
**Rollback**. Routes are not part of a version, so after a rollback requests to `/stocks/api/chat` reach the
student chat's code, which answers 404 `{"type":"error","message":"Not found"}`. Remove the two stocks routes
as well to take the path away completely. Without the import, the `ctx` parameter and the two dispatch lines,
the student chat's code is exactly as before.

## Tests

```bash
node --test tests/stocks_chat_worker.test.js
```

The tests import the module in Node with a fake `fetch` (OpenAI and the site data URL) and a fake KV, so they make
no network calls and read no environment variables. `npm run lint` checks `workers/**` against Cloudflare's
service worker globals, so a Node-only name such as `process` or `Buffer` is reported there.
