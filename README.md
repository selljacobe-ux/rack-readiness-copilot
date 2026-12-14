# Rack Readiness Copilot

A supply and material readiness copilot for rack integration programs, built on Cloudflare. It answers the question a rack integration program manager actually asks every morning: which racks are short, on what part, from which supplier, and what slips if nothing changes.

**Live app:** deployed on Cloudflare Workers (URL in the submission).

## What it does

- Shows every rack in the program with its readiness status: ready, at risk (covered only by an order that has to be placed) or late (earliest material arrival is after the rack due date).
- Allocates on-hand and in-transit stock to racks in due-date order, so a shortage is attributed to the rack that actually loses the material.
- Ranks suppliers by exposure: on-time delivery, average slip, late lines and racks affected.
- Runs a durable readiness check that produces a three-bullet executive summary and a supplier escalation email for the worst performer.
- Keeps the conversation and the last report in durable state, so a reload or a restart does not lose context.

## How the assignment's four components map

| Required | Where it is |
| --- | --- |
| LLM | Workers AI, `@cf/meta/llama-3.3-70b-instruct-fp8-fast`, used both for chat and for the report narrative (`src/rack-program.js`, `src/readiness-workflow.js`) |
| Workflow / coordination | Cloudflare Workflows. `ReadinessCheck` runs four checkpointed steps: assess readiness, score suppliers, write the summary, store the report (`src/readiness-workflow.js`) |
| User input via chat | A chat UI served by the Worker from `public/index.html`, talking to `/api/chat` |
| Memory or state | A Durable Object per program (`RackProgram`) holding program data, conversation history and the latest report (`src/rack-program.js`) |

## How a request flows

1. The browser loads the app from the Worker's static assets.
2. `/api/state` returns the program, the current readiness assessment and the conversation, read from the program's Durable Object.
3. `/api/chat` sends the message to Workers AI with a compact digest of the program state, then stores both turns in the Durable Object. The model can request a full analysis, which starts the workflow.
4. `/api/check` starts a `ReadinessCheck` workflow. The UI polls `/api/check-status` and renders the report when the workflow completes; the workflow also writes the report back into the Durable Object.

## Run it locally

```bash
npm install
npx wrangler dev
```

Open the printed local URL. Workers AI runs in local development through the same binding.

## Deploy

```bash
npx wrangler login
npx wrangler deploy
```

Requires a Cloudflare account with Workers AI enabled (the free allocation covers this app). No API keys or secrets are needed: the AI model, the Durable Object and the Workflow are all bindings in `wrangler.jsonc`.

## Data

`src/data.js` holds a small seed program: six racks across three sites and four long-lead parts with lead times, on-hand and in-transit stock, and supplier performance. Replace `SEED` with a real extract from an ERP or planning system and nothing else in the app has to change.

## Design decisions worth knowing

- **Deterministic engine, LLM on top.** The readiness math is plain code, so the same data always produces the same answer. The model only explains and drafts. It cannot invent a part or a date that is not in the state it was given.
- **One Durable Object per program.** All state for a program is serialized through one instance, which keeps stock allocation and conversation history consistent.
- **The workflow is restartable.** Each step checkpoints, so a model timeout retries the narrative instead of rerunning the whole check.

## Prompt history

See `PROMPT_HISTORY.md` for the prompts used to build this, as requested in the assignment.
