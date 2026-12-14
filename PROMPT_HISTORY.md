# Prompt history

The assignment asks for prompt history when AI-assisted coding is used. This project was built with an AI assistant (Pally) from the briefs below, in order. Prompts are reproduced as issued. Each entry notes what was verified or changed after the output came back.

1. "Build a rack integration supply-readiness app on Cloudflare for a supply chain program manager. It needs all four components Cloudflare lists: an LLM via Workers AI, workflow or coordination, chat input, and memory or state. Use Llama 3.3 on Workers AI, Workflows for the coordination, a Durable Object for state."
   - Chose one Worker with an API layer routing to a Durable Object per program, plus a static chat UI.

2. "The domain has to be real rack integration, not a generic demo. Model racks with due dates and required parts, materials with lead times, on-hand, in-transit and promised dates, and suppliers with on-time delivery and average slip. Seed six racks across three sites and four long-lead parts."
   - Reviewed the seed: GPU trays, CDUs, power shelves and top-of-rack switches, with lead times of 42 to 84 days.

3. "Make the readiness math deterministic and put it in its own module. Allocate stock to racks in due-date order, on-hand first then in-transit, and mark each rack ready, at risk or late. A rack is at risk when the only thing covering the shortage is an order that has not been placed yet."
   - This is `assess()` in `src/data.js`. Kept it free of any model call so answers are reproducible.

4. "Add supplier risk scoring on top of the assessment: on-time delivery, average slip, late lines and racks affected, sorted worst first."
   - `supplierRisk()` in the same module.

5. "Put the four-step analysis in a Cloudflare Workflow so it checkpoints: assess readiness, score suppliers, write the narrative, store the report in the Durable Object. Retry the model step, not the whole run."
   - `ReadinessCheck` in `src/readiness-workflow.js`. Steps named and checkpointed as described.

6. "Write the chat layer. Give the model a compact digest of the program state and hard rules: cite rack IDs, parts, dates and day counts; never invent a part or a supplier; keep answers to three to five sentences unless a report is asked for. Let it request a full analysis through a single marker the server strips."
   - `systemPrompt()` and `chat()` in `src/rack-program.js`. The marker is `[[ACTION:run_check]]`, stripped before the reply is stored or shown.

7. "Build the UI: a rack table with status chips and slip days, four KPIs, a report panel, and a chat panel. No framework, no build step, one HTML file served as a static asset."
   - `public/index.html`. Added polling against `/api/check-status` so a workflow run shows up when it finishes.

8. "Write the README so a reviewer can map each of the four required components to a file, run it locally, and deploy it. Also write this prompt history file and keep it updated as the build continues."
   - This file.

9. First live run, escalation bug: the email told Meridian Compute about CDU-42 and PSU-3K, which are Northline Thermal and Halvard parts. The code had never told the model which supplier makes which part, so it guessed by adjacency.
   - "Give every material line its supplier in both prompts, state that a part belongs only to the supplier named beside it, and pin each rack to the status it is given rather than letting it drift into another bullet."
   - Fixed, redeployed, checked. The second run named only Meridian's own parts and held the three bullets correctly.

10. Second live run, numbers bug: the email said "8 GPU-TRAY-L10 short ... affecting" all six racks, including racks that were fully ready, and it quoted a single line's quantity as the total. A program manager would have caught it in ten seconds.
    - "Stop letting the model total anything. Compute the per-part shortfall totals, the racks behind each total, and the earliest availability in code, hand them to the model as the only facts the email may use, and forbid it from adding a rack or a quantity outside that block. Also drop the stray 'Part 1' / 'Subject:' labelling and make the subject line carry text."
    - Added `worstSupplierExposure()` and a fifth workflow step, `build-escalation`, and rewrote the report brief around that block.

## Notes on what the model was not allowed to decide

The readiness calculation, the allocation order, the status thresholds and now every quantity in the escalation are code, reviewed line by line, not model output. The model writes prose only, from a digest it is given, under instructions not to introduce parts, suppliers, racks, dates or totals that are not in that digest.
