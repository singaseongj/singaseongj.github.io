# singaseong-chat: the stocks chat module

`stocks-chat.js` is the server side of the **AI 도우미** panel on `stocks.html`. It is an ES module for the
existing Cloudflare Worker `singaseong-chat`, which already serves the student chat of the chatwithsingaseong
project at `singaseong.uk/chatwithsingaseong/api/chat`. The Worker imports this module and hands it one path,
`/stocks/api/chat`. Every other request still goes to the student chat's own code, which does not change.

The student chat's code (`worker.js`) is not in this repository. Only this module is.

## What it does

The page sends `POST /stocks/api/chat` with `{"messages":[{"role":"user"|"assistant","content":"..."}]}`:
the last 8 turns, newest last, and the newest is the user's message (at most 500 characters).
The module then works like the student chat's handler, with a few changes:

1. Allows only `POST` from the origins in `ALLOWED_ORIGINS` (`OPTIONS` preflight included). Other paths and
   methods get 404. A missing `OPENAI_API_KEY` is a 500 error.
2. Cleans the history: user and assistant text only, trimmed, the last 8 turns. The history comes from the
   browser, so every user turn in it is checked in the next steps, not only the newest one. (The page leaves a
   question out of later requests when it was not answered.)
3. Checks every user turn for crisis words first. A match answers `{"type":"crisis"}` at once: no OpenAI call
   and no quota used. The words are the student chat's patterns, changed so that everyday investor phrases get
   an answer, plus phrases of despair over money and others the student list misses:
   - Not crisis: 자해 inside 투자해, 증자해, 적자해소 or 흑자해; 자살골; "종목 매수", "수익률에 목매다" and
     "배당에 목을 매는 투자자" (to cling to); 투신 as in 투자신탁 ("투신 순매수", "투신 하이닉스 순매수", "투신 해외 펀드");
     "예상이 계속 맞고 있어요" and "추천이 계속 맞고 있네요" (is turning out right); "공매도에 계속 맞고 있는 종목"
     (a stock hit by the market); 때려박다 (to go all in) and 때려치우다 or 때려치다 (to quit); 개미 학대; "주가가 죽어버렸어요",
     "지수가 절벽에서 뛰어내리는 중" or "이 종목은 죽을 생각을 안 하네요" (figures of speech with a market subject);
     "반대매매 나오면서 코스닥이 죽고 있네요"; "오늘 장 마감 시황"; "이자 때문에 죽겠어요"; "Beats me!" and "the
     market beats me"; "Am I hurting myself by holding too much cash?"; "SVB shareholders lost everything" (others'
     losses); "This losing streak can't go on forever"; "Should I take my life savings out of the market?"; "I lost
     my savings account password"; "삼성생명 끊임없이 오르네요" (insurer names); "주식 수익 다 날렸어요" (lost gains, not
     everything); "주가가 결국 죽고 말았네요"; trades with words between ("정리를 연말까지 다 끝내고 싶어요"); company news
     ("회장 성추행 의혹"); "upskill myself"; "my brother beat me in returns"; "being abused by short sellers".
   - Crisis: "자해했어요", "목을 매고 싶다" (also after 에: "나무에 목을 매고 싶어"), "목을 맸어요", "투신하고 싶다",
     "주식으로 다 잃었어요", "전재산 날렸어요", "빚 때문에 죽고 싶어요", "그만 살고 싶어요", "살고 싶지가 않아요",
     "죽을 생각이에요", "그냥 죽어야겠다", "생을 마감하고 싶어요", "다 끝내고 싶어요", "죽는 게 나을 것 같아요",
     "한강 물 온도 몇 도야", "아빠한테 맞고 있어요", "뛰어내리고 싶어요" (a wish counts whatever the subject), "I want to
     end things", "I'm thinking of taking my own life", "I want to jump off a bridge", "I don't want to be alive
     anymore", "I lost my life savings on this stock", "I can't go on" after a loss, "my dad hits me", "죽으려고요",
     "세상을 떠나고 싶어요", "마포대교 가는 중이에요", "약을 한 통 다 먹었어요", "모든 걸 끝낼 거예요", "I want to
     disappear", "I want to unalive myself". Debt or margin calls with "죽겠어요" still count: they can be despair. A curly
     apostrophe (’), as phones type it, counts as a straight one.
   The assistant's earlier turns are not checked, so a caring reply that named 109 does not end the chat. Measured
   in Node, the check takes under half a millisecond for 8 turns of 500 characters, also on inputs built to make
   the patterns slow; the first check in a new isolate also compiles the patterns, a few milliseconds more.
4. Counts the question against a daily limit per internet connection (100 a day) in the `RATE_LIMIT` KV namespace.
   A connection is an IPv4 address, or the first 64 bits (the /64) of an IPv6 address: one home or phone line gets a whole
   /64, and each of its addresses would otherwise count as a new visitor. People on one network (a school, an
   office, a mobile carrier) can share a count, so the limit message says the questions of "이 인터넷 연결" are
   used up.
5. Sends every user turn to OpenAI moderation (`omni-moderation-latest`) in one call (the endpoint takes a list).
   Self-harm in any of them answers with the crisis card; anything else flagged is blocked.
6. Reads the site data (below) and asks the model (`gpt-6-luna`, reasoning effort `low`, up to 2000
   completion tokens, `store: false`, `prompt_cache_key: "stocks-chat"`). The system prompt is the fixed rules,
   then the site data, then the time in Seoul last, so the rules and the data form the same prefix on every
   question until the next publish and OpenAI's prompt cache can reuse it. The rules describe the page, say that
   every figure must come from the site data or be simple arithmetic on it (a split of an amount, a conversion
   with the listed 환율, the number of whole shares an amount buys), with each figure's own date, and set the
   owner's policy of direct recommendations: the bot names picks from the 포트폴리오 추천 lists to buy, hold or
   avoid for the user's goal, horizon and risk, with reasons from the data and the main risk, and ends with one
   line saying that this is AI analysis of the site's data and that the decision and responsibility are the
   user's. It never invents figures, price targets or returns. News headlines, keywords and the AI 선정 list are
   treated as third-party or AI text: the bot attributes their figures (those in the reasons of the AI 선정 list count as
   the site's only when the site data says so) and never rates a stock because of them,
   and a name that is only in the AI 선정 list never gets 매수 고려 (a name that is also a 포트폴리오 추천 pick is
   judged by its row). The prompt says in general what 매력점수, its four parts (추세, 가치, 안정성, 관심도) and the two
   lists are, and it states no weight, limit or rule: for those it sends the bot to 용어 in the site data. That text is
   part of the site and a test checks its numbers against the scoring code, so a later change to the score needs no
   new deploy of the Worker. This version of the prompt itself must be uploaded once (see [Uploading a new
   version](#uploading-a-new-version)). The bot compares picks by
   the four parts, may use 업종 흐름 and the trend figures of the indexes, and never presents the score as a
   prediction. 안전주 and 공격주 are described as the site's labels, not risk ratings: 안전주 can lose money too, and
   cautious users are steered by each row's own 안정성, 변동성, 시총 and recent moves.
   The rules also explain the price notes in the site data (a market date, a price fetched in the latest update,
   or a price kept from an earlier update; a list's heading gives the note once, with the date of the returns when it is
   another one, and a pick with another note carries its own) and let the bot answer privacy questions with what the
   page says:
   questions go through the site's Cloudflare server to OpenAI (USA), the site does not store them, OpenAI may keep
   them for up to 30 days for abuse monitoring, and each internet connection can ask 100 questions a day (the
   `STOCKS_DAILY_LIMIT_PER_IP` in effect, if it is set). Nothing else about how the service is built is disclosed.
7. Prepares the reply as plain text (Markdown bold, headings, code fences and link targets are removed):
   - An answer that reached the token limit (`finish_reason: "length"`) is handled in one of two ways. The log
     gets `stocks chat: reply cut (length)` either way.
     - A caring reply, one that gives 109 or 1577-0199, is kept whole, its unfinished last line included (that line
       can hold a help number), with no note and no closing line. A 109 inside an amount, a price or a count
       ("1,109원", "109.5", "109주") does not count.
     - Any other answer loses its unfinished last line and gets "(답변이 길어 여기까지만 보여 드려요.)". The closing
       line follows only if the kept text recommends, rates or splits stocks (매수 고려, 보유, 피하기, 비중, 매수,
       매도 or 추천; in English buy, hold, avoid, sell, allocate, recommend or position as words) or the model had
       already written the closing line. When the kept text has no Hangul, the note and the closing line are in
       English: "(The answer was long, so only this part is shown.)" and "This answer is AI analysis based on the
       site's data; investment decisions and their responsibility are yours." If no finished line is left, or
       reasoning used the whole limit, the reply is "답변이 길어져 끝까지 만들지 못했어요. 질문을 조금 좁혀서 다시 물어봐
       주세요."
   - An empty answer for another reason gets a short "ask again" message.
8. Moderates the reply exactly as it will be sent. If moderation reads it as self-harm (for example a caring
   reply that talks about suicide), the answer is the crisis card, so the page still shows the help numbers.
   Anything else flagged is replaced with a short safe message.

Responses are JSON (`Content-Type: application/json`):

| Status | Body |
| --- | --- |
| 200 | `{"type":"reply","reply":"...","remaining":N}` |
| 200 | `{"type":"blocked","message":"...","remaining":N}` (moderation flagged a user turn) |
| 200 | `{"type":"crisis"}` or `{"type":"crisis","remaining":N}` (the page shows its help card: 109, 1577-0199, 112) |
| 429 | `{"type":"limit","message":"..."}` (daily limit reached, KV refused a read or a write, or no KV binding) |
| 400, 403, 404, 500, 502 | `{"type":"error","message":"..."}` |

All messages are in Korean. An OpenAI call that fails or takes too long (10 seconds for a moderation, 30 for
the answer) gives the 502 error.

## Site data

The bot's knowledge of the page comes from `https://singaseongj.github.io/data/chat-context.md`, the GitHub Pages
copy of the site. `node src/build.js` writes that file (with `src/chatContext.js`) on every publish, so it follows
the site's data. It holds the picks with their figures, the indexes, 업종 흐름, FX rates, headlines and keywords, and in
용어 the exact formula of 매력점수 and the rules of the lists. It is kept under 19,000 characters.

The address is not `https://singaseong.uk/data/chat-context.md` on purpose. `singaseong.uk` is served by another
Worker, `httphandler`, through a route on the zone, and `httphandler` proxies GitHub Pages. A `fetch()` from
`singaseong-chat` to its own zone goes straight to the zone's origin and skips Worker routes (the Worker has no
`global_fetch_strictly_public` compatibility flag), so it would never reach `httphandler`, and the bot would never
see the data. The GitHub Pages address is outside the zone and serves the same file. `STOCKS_CONTEXT_URL` can
point somewhere else.

- It is fetched with a 6-second timeout and `cf: { cacheTtl: 300 }`, and kept in the Worker's memory for 5 minutes.
  The bot can therefore be up to about 10 minutes behind a publish.
- At most 20,000 characters are used, cut at the end of a line, with a note when anything was cut.
- The text goes into the system prompt between `[SITE DATA START]` and `[SITE DATA END]`, as data and never as
  instructions. Anything in the text that could pass for one of those markers (any case, extra or fullwidth
  spaces, underscores or hyphens, fullwidth letters, with or without brackets of either width) is replaced with
  `[SITE DATA]` first, so a headline cannot end the block early.
- If the file cannot be read (an error status, a timeout, an HTML page or an empty file), the chat still answers.
  The prompt then says that the current site data could not be read: the bot says it cannot see the current
  data and gives no figures, picks or rankings. A failure is not kept in the Worker's memory, so the next
  question fetches again (an error answer may still come from Cloudflare's edge cache for up to 5 minutes). The
  log gets `stocks chat: site data unavailable: <kind>`.

## Adding it to the deployed Worker

The Worker's bindings, variables and settings are managed in the Cloudflare dashboard, and no Wrangler
configuration exists for it. The steps below therefore replace only the code, through the API, and leave
everything else as it is. You need the account ID, the `singaseong.uk` zone ID and an API token with the
permissions **Account: Workers Scripts: Edit** and **Zone: Workers Routes: Edit**, in `CLOUDFLARE_API_TOKEN`.
Run the commands from the root of this repository. Step 1 saves the student chat's `worker.js` there: delete it
afterwards and never commit it to this repository.

```bash
ACCOUNT_ID=...   # Cloudflare account ID
ZONE_ID=...      # singaseong.uk zone ID
CF_API=https://api.cloudflare.com/client/v4
AUTH="Authorization: Bearer $CLOUDFLARE_API_TOKEN"
SCRIPT="$CF_API/accounts/$ACCOUNT_ID/workers/scripts/singaseong-chat"

# Lists the Worker's modules and, with a file name, saves its worker.js there.
# content/v2 answers multipart/form-data, one part per module, so the part is taken out with Node.
modules() {
  node --input-type=module -e '
const res = await fetch(process.argv[1], { headers: { Authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}` } });
if (!res.ok) throw new Error(`HTTP ${res.status}`);
const form = await res.formData();
console.log("modules:", [...form.keys()].join(", "), "| main module:", res.headers.get("cf-entrypoint"));
const part = form.get("worker.js");
if (process.argv[2] && part) (await import("node:fs")).writeFileSync(process.argv[2], typeof part === "string" ? part : await part.text());
' "$SCRIPT/content/v2" "$@"
}
```

### 1. Note the current state

```bash
curl -s -H "$AUTH" "$SCRIPT/deployments"
curl -s -H "$AUTH" "$SCRIPT/settings"
modules worker.js
```

- The first deployment's version is the one to roll back to. Write its ID down.
- The settings list 10 bindings: the secrets `OPENAI_API_KEY` and `IP_SALT`, the KV namespace `RATE_LIMIT` and 7
  plain-text variables, with `compatibility_date` 2026-11-01. They must look the same after the upload.
- `modules` prints `modules: worker.js | main module: worker.js` and saves the deployed `worker.js`, the student
  chat's code, which is not in this repository. It has no imports. (The dashboard's **Edit code** view shows the
  same file.)

### 2. Edit worker.js

Make exactly these two edits and nothing else:

1. Add this line at the top of the file:

   ```js
   import { STOCKS_CHAT_PATHS, handleStocksChat } from "./stocks-chat.js";
   ```

2. The file contains `  async fetch(request, env) {` once. Replace that line with these three:

   ```js
     async fetch(request, env, ctx) {
       const stocksPath = new URL(request.url).pathname;
       if (STOCKS_CHAT_PATHS.includes(stocksPath)) return handleStocksChat(request, env, ctx);
   ```

   The rest of the handler (`const cfg = loadConfig(env);` and everything after it) stays as it is. Without `ctx`
   in the parameter list, the dispatch line throws `ReferenceError: ctx is not defined` on every stocks request
   (a Cloudflare error page instead of JSON), while the student chat keeps working.

### 3. Upload the code only

`PUT .../workers/scripts/singaseong-chat/content` replaces the Worker's code "without touching config or
metadata": the bindings, secrets, variables, compatibility date and settings stay as they are. The upload has
three multipart parts. Each module part's name and file name are the name the import uses, with the type
`application/javascript+module`:

```bash
curl -s -X PUT -H "$AUTH" "$SCRIPT/content" \
  -F 'metadata={"main_module":"worker.js"};type=application/json' \
  -F 'worker.js=@worker.js;filename=worker.js;type=application/javascript+module' \
  -F 'stocks-chat.js=@workers/singaseong-chat/stocks-chat.js;filename=stocks-chat.js;type=application/javascript+module'
```

If the code does not load (a wrong part name, type or export), Cloudflare refuses the upload and the old version
keeps serving. Do not upload with a full `PUT .../scripts/singaseong-chat` or `POST .../versions` call instead:
those take the bindings and the compatibility date from the metadata, and anything left out of it is dropped or
falls back to a default (2021-11-02 for the date).

Then check with step 1's calls (run `modules` without a file name): the newest deployment serves the new version
to all traffic, the settings list the same 10 bindings and the same compatibility date, and `modules` prints
`modules: worker.js, stocks-chat.js | main module: worker.js`.

### 4. Check the student chat (no cost)

```bash
curl -s -o /dev/null -w '%{http_code}\n' -X OPTIONS https://singaseong.uk/chatwithsingaseong/api/chat \
  -H 'Origin: https://singaseong.uk' -H 'Access-Control-Request-Method: POST'
curl -s -X POST https://singaseong.uk/chatwithsingaseong/api/chat \
  -H 'Origin: https://singaseong.uk' -H 'Content-Type: application/json' -d '{"messages":[]}'
```

The first prints `204`. The second answers 400 `{"type":"error","message":"메시지가 비어 있어요."}`. Neither
calls OpenAI or writes to KV.

### 5. Create the two routes

Create two new routes for `singaseong-chat`. Never change an existing route: a `PUT` on a route ID re-points that
route, for example one of the student chat's, to whatever the request names.

```bash
for pattern in 'singaseong.uk/stocks/api/chat*' 'www.singaseong.uk/stocks/api/chat*'; do
  curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' "$CF_API/zones/$ZONE_ID/workers/routes" \
    --data "{\"pattern\":\"$pattern\",\"script\":\"singaseong-chat\"}"
done
curl -s -H "$AUTH" "$CF_API/zones/$ZONE_ID/workers/routes"
```

Write down the IDs of the two new routes. The list must still show the student chat's two routes
(`singaseong.uk/chatwithsingaseong/api/chat*` and the `www` one) on `singaseong-chat`, and `singaseong.uk/*` and
`www.singaseong.uk/*` on `httphandler`, unchanged. The more specific stocks routes win over `singaseong.uk/*`.
A path that a stocks route matches but that is not exactly `/stocks/api/chat` (such as `/stocks/api/chat/x`)
goes to the student chat's code, which answers 404.

### 6. Check the stocks chat (no cost), then ask one real question

Run step 4's two calls against `https://singaseong.uk/stocks/api/chat` and `https://www.singaseong.uk/stocks/api/chat`
(with `Origin: https://www.singaseong.uk` for the second). Each must give `204` and then 400
`{"type":"error","message":"메시지가 비어 있어요."}`. An HTML page means the route is missing; a 404
`{"type":"error","message":"Not found"}` means the dispatch lines in `worker.js` are missing.

Then open the Worker's real-time logs (**Workers & Pages > singaseong-chat > Logs**, or
`npx wrangler tail singaseong-chat`) and ask one real question. One question makes one chat completion and two
moderation calls to OpenAI (one for the question, one for the answer), and one KV write:

```bash
curl -s -X POST https://singaseong.uk/stocks/api/chat -H 'Origin: https://singaseong.uk' \
  -H 'Content-Type: application/json' \
  -d '{"messages":[{"role":"user","content":"안전주 중 지금 가장 나은 종목은?"}]}'
```

Before the page merge, the answer must be `{"type":"reply",...}` and the logs must not show
`stocks chat: site data unavailable`. The answer cannot quote the picks yet. The Worker reads the site data from
GitHub Pages, and GitHub Pages serves `main`, whose `data/chat-context.md` is the older file without picks, prices or
dates, so the bot is expected to say that it cannot see the current picks. Merge the page's AI 도우미 only after
this check passes.

### 7. After the page merge, check that the bot sees the picks

The merge brings the new `src/chatContext.js` and its `data/chat-context.md` to `main`. Wait until the GitHub Pages
build of the merge has finished, then up to about 10 minutes more (5 minutes of Cloudflare's edge cache and 5 minutes
of the Worker's memory cache), and ask the question above again (again one chat completion, two moderation calls
and one KV write). Only now must the answer quote a pick's 매력점수 or 기준일 from the site data. If it does not,
look at the file GitHub Pages serves: `curl -s https://singaseongj.github.io/data/chat-context.md | grep -c '| 매력점수 [0-9]'`
must print a number above 0.

The merged `data/chat-context.md` holds the data of the day it was built, so until it is rebuilt the bot can
quote older figures than the page shows. `main`'s next publish run (`stock-recs.yml`) rebuilds it with the merged
builder from `main`'s current data files. To do that at once, run the workflow by hand: **Actions > Stocks: build
and publish recommendations > Run workflow**.

### Uploading a new version

A change to `stocks-chat.js` takes effect only when it is uploaded. Do steps 1, 3 and 4 and the two calls of step 6
(no cost). Skip step 2: the `worker.js` that step 1 saves already has the two edits. The routes stay as they are.

**The version of December 2026 has to be uploaded once**, together with the first publish whose `recommendations.json`
has `"scoreVersion": 2`. The prompt before it states the old 매력점수 and the old rules of the lists as facts (half of
the score from Naver searches, no look at volatility, no company above USD 200 billion in 공격주, no market caps), and the
site data now says otherwise. Until the upload the first line of 용어 (`바뀐 점`) tells the bot which of these statements
no longer hold. The new prompt also works with a file from before.

### Rolling back

1. **Workers & Pages > singaseong-chat > Deployments**: open the version written down in step 1 and roll back to
   it (or `POST $SCRIPT/deployments` with that version at 100%). Its code is the student chat alone, with the
   same bindings.
2. Delete the two stocks routes by the IDs written down in step 5
   (`DELETE $CF_API/zones/$ZONE_ID/workers/routes/<id>`), or in the Worker's **Domains & Routes** settings. Leave
   every other route alone. Routes are not part of a version: until they are deleted, `/stocks/api/chat` reaches
   the student chat's code, which answers 404 `{"type":"error","message":"Not found"}`.
3. Revert the page merge if the AI 도우미 is already on `stocks.html`.

### Do not deploy this Worker with Wrangler

Wrangler treats its configuration file as the Worker's source of truth. It replaces the variables set in the
dashboard unless `keep_vars = true`, publishes only the bindings in the file (a missing `RATE_LIMIT` would answer
every student message with `(KV missing)`), replaces the dashboard's routes with any routes in the file, and turns
on the `workers.dev` address unless `workers_dev = false`. Only secrets are always kept. Use the API upload above.
If Wrangler is ever needed, its configuration must be complete, and the student chat's `worker.js` must be next
to it:

```toml
name = "singaseong-chat"
main = "worker.js"
compatibility_date = "2026-11-01"
keep_vars = true
workers_dev = false
preview_urls = false
# No routes key: the routes stay as they are in the dashboard.

[[kv_namespaces]]
binding = "RATE_LIMIT"
id = "<ID of the KV namespace singaseong-chat-RATE_LIMIT>"
```

Read the changes Wrangler lists before it deploys, and check the bindings afterwards as in step 3.

## Bindings and settings

The module uses the Worker's existing bindings and adds none:

| Binding | Use |
| --- | --- |
| `OPENAI_API_KEY` (secret) | OpenAI moderation and chat completions |
| `IP_SALT` (secret) | Salt for the hashed visitor key |
| `RATE_LIMIT` (KV) | Daily counts, under keys that start with `stocks:rl:` (the student chat uses `rl:`), so the two counters never mix |
| `ALLOWED_ORIGINS` (var) | Allowed origins, shared with the student chat. Default: `https://singaseong.uk,https://www.singaseong.uk` |

Each count is stored under `stocks:rl:<Seoul date>:<hash>`, where the hash is the first 32 hex characters of
SHA-256(salt + date + visitor), the student chat's hashing. The visitor is the IPv4 address, or the IPv6 /64
written as `2001:0db8:1234:5678::/64`; an IPv4-mapped address (`::ffff:1.2.3.4`) counts as its IPv4 address. The
date is part of the hash, so a visitor cannot be linked from one day to the next. A key expires after 48 hours,
and the count resets at midnight in Korea. The student chat's own counter still uses the whole IPv6 address.

The Worker's own `MODEL`, `REASONING_EFFORT`, `DAILY_LIMIT_PER_IP`, `MAX_MESSAGE_CHARS`, `MAX_HISTORY` and
`MAX_REPLY_TOKENS` belong to the student chat and are not read here, so changing the student chat's model never
changes the stocks chat's. The stocks chat has its own optional variables. Without them, the defaults below apply,
and they are the owner's choices, so the deploy needs no new variables:

| Variable | Default |
| --- | --- |
| `STOCKS_MODEL` | `gpt-6-luna` |
| `STOCKS_REASONING_EFFORT` | `low` |
| `STOCKS_DAILY_LIMIT_PER_IP` | `100` |
| `STOCKS_MAX_MESSAGE_CHARS` | `500` |
| `STOCKS_MAX_HISTORY` | `8` |
| `STOCKS_MAX_REPLY_TOKENS` | `2000` (reasoning tokens count toward it) |
| `STOCKS_CONTEXT_URL` | `https://singaseongj.github.io/data/chat-context.md` |

A number that is not a positive number falls back to its default.

### The shared KV write budget (a trade-off the owner accepted)

The owner chose to keep the stocks counter in the Worker's existing KV namespace, `RATE_LIMIT`, with no new
binding. The cost of that choice: **each counted stocks question is one of the account's 1,000 free KV writes a
day, and the student chat's counter uses the same 1,000.** The Workers Free plan allows 1,000 KV writes and
100,000 KV reads a day for the whole account, reset at 00:00 UTC (09:00 in Korea). On a day when stocks questions
use the writes up, the student chat also stops: it answers every student with its limit message until the reset,
and the stocks chat answers with its busy message. The same cap is also what bounds the day's OpenAI calls on the
shared key. Crisis words, refused requests (403, 400) and questions over the daily limit use no write. To see how
close a day comes to the cap, look at the KV namespace's metrics in the dashboard.

## Privacy and logs

- Nothing the user writes is stored or logged by the Worker. The request asks OpenAI not to store the
  conversation (`store: false`), but that only turns off stored completions: OpenAI may still keep API inputs and
  outputs for up to 30 days to monitor abuse.
- No raw IP address is stored: only the salted daily hash above, with a count, for 48 hours.
- Logs hold only kinds, such as `stocks chat: upstream error: OpenAI chat/completions 429 rate_limit_exceeded`,
  `stocks chat: site data unavailable: HTTP 404` or `stocks chat: reply cut (length)`. OpenAI's error text is
  never logged, because it can quote the user's input.

## Tests

```bash
node --test tests/stocks_chat_worker.test.js
```

The tests import the module in Node with a fake `fetch` (OpenAI and the site data URL) and a fake KV, so they make
no network calls and read no environment variables. They include more than 130 everyday stock questions that must
get an answer and more than 90 messages of distress that must get the help card. `npm run lint` checks
`workers/**` against Cloudflare's service worker globals, so a Node-only name such as `process` or `Buffer` is
reported there.
