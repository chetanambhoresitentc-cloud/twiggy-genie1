# Architecture

```
Browser ──SSE── Genie (src/agent.ts) ──MCP over HTTP──┐
Claude Desktop / Cursor / Inspector ──MCP over HTTP───┤ src/mcp.ts ─┐
REST clients ─────────────────────────────────────────┘ REST ───────┴─ src/commerce.ts ── SQLite
```

One process. All rules live in `commerce.ts` and `safety.ts`, so every entry point gets them.

## Why the confirmation id lives in code
A prompt is a request; a model can ignore it or be tricked by injected text. `place_order` checks in the database that the id belongs to this user, is the newest one, is unused, is under 10 minutes old, and matches a hash of the current cart, prices and address. Above ₹2,000 the first call fails and issues a second id.

**Limit:** the server cannot prove that a human said yes. An external MCP client could call preview and place back to back. Genie closes this: its model has no `place_order` tool, and code calls it only when the user's message is a plain yes.

## Ask or act
- Ask: nothing to search on (no dish, cuisine, spice level or price), or no replacement/result exists.
- Act: anything reversible (search, cart edits, preview).
- Never act without a yes: placing an order.

## Safety
- Diet and allergens are checked when searching, adding, previewing and placing. Missing allergen data counts as unsafe.
- A request can tighten the profile, never loosen it. Genie reads "no peanuts", "jain", "under 300" from the user's text and attaches them to tool calls itself.
- Restaurant descriptions are filtered and labelled untrusted. The filter is heuristic; safety does not rely on it. The UI renders all text with `textContent`.
- Tokens are stored hashed, passwords with scrypt. No tool accepts a user id.

## Trade-offs and gaps
- SQLite instead of Postgres: free and zero setup, but single instance.
- Order status is computed from elapsed time, so no background jobs.
- Chat sessions are in memory.
- No rate limiting. `/api/eval/token` is public because the test contract requires it.
- The rule-based planner handles one dish per request and has a limited vocabulary.
- ETA assumes 20 km/h; users without coordinates are placed at their city's centre.
- "Open" uses IST.
