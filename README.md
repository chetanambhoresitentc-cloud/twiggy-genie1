# Twiggy Genie

Food ordering through a commerce API, an MCP server and a web agent. Runs with no paid service: SQLite (built into Node), no build step, and no LLM key needed.

## Run

Needs Node 22.13 or newer.

```bash
npm install
npm start          # http://localhost:3000
npm test
npm run eval
```

## Dataset

Unzip the official dataset and put `restaurants.json` and `dishes.json` in `data/`, then delete `twiggy.db` and restart. **Without these files the app uses built-in sample data.** The loader in `src/seed.ts` guesses common field names and has not yet been checked against the official files.

## Get a test token

```bash
curl -X POST http://localhost:3000/api/eval/token -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanuts"],"city":"Bengaluru","budget":500}'
```

## Connect an MCP client

Endpoint: `POST /mcp` (Streamable HTTP) with `Authorization: Bearer <token>`.

- MCP Inspector: `npx @modelcontextprotocol/inspector`, choose Streamable HTTP, enter the URL and the header.
- Cursor (`mcp.json`): `{"mcpServers":{"twiggy":{"url":"http://localhost:3000/mcp","headers":{"Authorization":"Bearer <token>"}}}}`

Tools: `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`.

## Optional free LLM

Without a key, Genie uses a rule-based planner (English and some Hinglish, limited vocabulary). For wider language understanding, set an OpenAI-compatible endpoint that has a free tier (check the provider's current limits and model names):

```bash
export LLM_BASE_URL=https://api.groq.com/openai/v1   # or Gemini / OpenRouter
export LLM_API_KEY=...
export LLM_MODEL=...   # a model that supports tool calling
```

If the LLM call fails or is rate-limited, Genie falls back to the rules.

## Other settings

`PORT`, `DB_PATH`, `DATA_DIR`, `SIM_STEP_SECONDS` (default 20 per order status).

## Deploy

`Dockerfile` and `render.yaml` are included. On hosts without a persistent disk, users and orders are lost on restart.

## Eval results

| Metric | Value |
|---|---|
| Intent set | `evals/intents.sample.json` (30 cases written for this project, **not** the official 40) |
| Data | built-in sample data |
| Agent | rule-based, no LLM |
| Task success | 30/30 |
| Constraint violations | 0 |
| Avg tool calls | 4.7 |
| Avg latency (local) | 35 ms |
| Cost | $0 |

These cases were written alongside the code, so they show that the behaviour works, not how it generalises. The LLM path has only been tested with a mock model.

**One failure and the change:** "order kung pao" ordered nothing, because the planner only knew a fixed list of dish words and asked a clarifying question. It now tries the leftover words as a catalogue search. The case still failed afterwards, correctly: the test user had a peanut allergy and the dish contains peanut, so the test expectation was fixed.
