import { WorkflowEntrypoint } from 'cloudflare:workers';
import { assess, supplierRisk } from './data.js';

const MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';

// A durable, resumable readiness check: assess, score suppliers, get the exact
// exposure numbers, write the escalation email, then persist the report back
// into the program's Durable Object. Every step checkpoints, so a slow model
// call or a restart mid-run does not throw the analysis away.
export class ReadinessCheck extends WorkflowEntrypoint {
  async run(event, step) {
    const { programId, program, reportId } = event.payload;

    const assessment = await step.do('assess-readiness', async () => assess(program));

    const suppliers = await step.do('score-suppliers', async () => supplierRisk(program, assessment));

    // The three summary bullets are facts, not prose, so code writes them.
    const bullets = await step.do('write-bullets', async () => buildBullets(assessment));

    const exposure = await step.do('build-escalation', async () => worstSupplierExposure(assessment, suppliers));

    const email = await step.do(
      'write-escalation',
      { retries: { limit: 2, delay: '5 seconds', backoff: 'exponential' }, timeout: '2 minutes' },
      async () => {
        const result = await this.env.AI.run(MODEL, {
          messages: [
            {
              role: 'system',
              content:
                'You write short, factual supplier escalation emails for infrastructure program managers. You use only the figures in the escalation block you are given, verbatim. You never total anything, never add a rack, a part or a quantity that is not in the block, and never use filler or adjectives.',
            },
            { role: 'user', content: buildPrompt(program, exposure) },
          ],
          max_tokens: 700,
        });
        return String(result.response || '').trim();
      },
    );

    const report = {
      id: reportId,
      program: program.name,
      generated: new Date().toISOString(),
      assessment,
      suppliers,
      bullets,
      exposure,
      narrative: email,
    };

    await step.do('store-report', async () => {
      const stub = this.env.RACK_PROGRAM.get(this.env.RACK_PROGRAM.idFromName(programId));
      const response = await stub.fetch('https://rack-program/api/report', {
        method: 'POST',
        body: JSON.stringify(report),
      });
      if (!response.ok) throw new Error('report store failed: ' + response.status);
      return true;
    });

    return { reportId, report };
  }
}

function buildBullets(assessment) {
  const racks = (status) => assessment.racks.filter((rack) => rack.status === status);

  const onTrack = racks('ready')
    .map((rack) => rack.id)
    .join(', ');

  const atRisk = racks('at_risk')
    .map((rack) => {
      const parts = rack.lines
        .filter((line) => line.status !== 'ready')
        .map((line) => `${line.part}, ${line.eta || 'no eta'}`)
        .join('; ');
      return `${rack.id} (${parts})`;
    })
    .join('; ');

  const decision = racks('late')
    .map((rack) => {
      const parts = rack.lines
        .filter((line) => line.status === 'late')
        .map((line) => `${line.part}, ${line.shortfall} short, ${line.eta || 'no eta'}`)
        .join('; ');
      return `${rack.id} (${parts})`;
    })
    .join('; ');

  return [
    { label: 'On track:', text: onTrack || 'nothing' },
    { label: 'At risk:', text: atRisk || 'nothing' },
    { label: 'Decision needed:', text: decision || 'nothing' },
  ];
}

// Everything the escalation email may say, computed here rather than by the
// model: per part totals, the racks behind each total, the parts already in
// transit, and the earliest date a new order could land.
function worstSupplierExposure(assessment, suppliers) {
  const worst = suppliers[0];
  if (!worst) return null;

  const byPart = new Map();

  for (const rack of assessment.racks) {
    for (const line of rack.lines) {
      if (line.supplier !== worst.name) continue;
      if (line.status === 'ready') continue;

      const entry = byPart.get(line.part) || {
        part: line.part,
        description: line.description,
        short_total: 0,
        earliest_eta: line.eta,
        short_lines: [],
        transit_lines: [],
      };

      entry.short_total += line.shortfall;
      if (line.eta && (!entry.earliest_eta || line.eta > entry.earliest_eta)) entry.earliest_eta = line.eta;

      const row = { rack: rack.id, due: rack.due_date, short: line.shortfall, eta: line.eta };
      if (line.shortfall > 0) entry.short_lines.push(row);
      else entry.transit_lines.push(row);

      byPart.set(line.part, entry);
    }
  }

  return { supplier: worst.name, risk_score: worst.risk_score, parts: [...byPart.values()] };
}

function buildPrompt(program, exposure) {
  if (!exposure) return `Program: ${program.name}. No supplier exposure to escalate. Reply with the single line: nothing to escalate.`;

  const block = exposure.parts
    .map((part) => {
      const shortText = part.short_lines
        .map((line) => `${line.rack} (${line.short} short, due ${line.due})`)
        .join(', ');
      const transitText = part.transit_lines.map((line) => `${line.rack} (due ${line.due})`).join(', ');

      return [
        `Part ${part.part} (${part.description}):`,
        `  short ${part.short_total}${shortText ? ' across ' + shortText : ' - none short'}`,
        transitText ? `  already in transit for ${transitText}, date unconfirmed` : null,
        `  earliest a new order could land: ${part.earliest_eta || 'unknown'}`,
      ]
        .filter(Boolean)
        .join('\n');
    })
    .join('\n');

  return [
    `Program: ${program.name}. Supplier: ${exposure.supplier}.`,
    '',
    'Escalation block. These are the only facts you may use:',
    block,
    '',
    'Write the email:',
    '- Line 1: "Subject: " and a subject of eight words or fewer naming the supplier and the parts.',
    '- Then one line per part: the part, its total short quantity, the racks behind that total with their due dates, and the earliest it could land.',
    '- For a part that also has units in transit, say which rack those are for and that the date needs confirming, on its own line.',
    '- Then one line asking for a committed ship date per short part.',
    '- Then "Thanks,".',
    'Use the quantities, racks and dates exactly as written in the block. Do not total anything, do not round, do not add a rack or a part. No greeting, no closing paragraph, nothing after "Thanks,". 140 words at most.',
  ].join('\n');
}
