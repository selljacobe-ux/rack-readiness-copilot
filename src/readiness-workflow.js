import { WorkflowEntrypoint } from 'cloudflare:workers';
import { assess, supplierRisk } from './data.js';

const MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';

// A durable, resumable readiness check: assess, score suppliers, write the
// narrative, then persist the report back into the program's Durable Object.
// Each step is retried and its result checkpointed, so a slow model call or a
// restart mid-run does not throw the analysis away.
export class ReadinessCheck extends WorkflowEntrypoint {
  async run(event, step) {
    const { programId, program, reportId } = event.payload;

    const assessment = await step.do('assess-readiness', async () => assess(program));

    const suppliers = await step.do('score-suppliers', async () => supplierRisk(program, assessment));

    const exposure = await step.do('build-escalation', async () => worstSupplierExposure(assessment, suppliers));

    const narrative = await step.do(
      'write-summary',
      { retries: { limit: 2, delay: '5 seconds', backoff: 'exponential' }, timeout: '2 minutes' },
      async () => {
        const result = await this.env.AI.run(MODEL, {
          messages: [
            {
              role: 'system',
              content:
                'You write terse, factual supply readiness summaries for infrastructure program managers. You use only the data you are given: a part belongs only to the supplier it is listed under, a rack keeps the status it is given, and every quantity comes from the escalation block verbatim. No filler, no adjectives, no offers to help.',
            },
            { role: 'user', content: buildPrompt(program, assessment, suppliers, exposure) },
          ],
          max_tokens: 900,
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
      exposure,
      narrative,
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

// Everything the escalation email is allowed to say, computed here rather than
// by the model: per part totals, the racks behind each total, and the earliest
// date a new order could land.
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
        lines: [],
      };

      entry.short_total += line.shortfall;
      if (line.eta && (!entry.earliest_eta || line.eta > entry.earliest_eta)) entry.earliest_eta = line.eta;
      entry.lines.push({ rack: rack.id, due: rack.due_date, short: line.shortfall, status: line.status, eta: line.eta });
      byPart.set(line.part, entry);
    }
  }

  return { supplier: worst.name, risk_score: worst.risk_score, parts: [...byPart.values()] };
}

function buildPrompt(program, assessment, suppliers, exposure) {
  const racks = assessment.racks
    .map((rack) => {
      const lines = rack.lines
        .map((line) => {
          const position = line.shortfall > 0 ? `${line.shortfall} of ${line.need} short` : 'covered';
          const eta = line.eta ? `, earliest ${line.eta}` : '';
          return `${line.part} (supplier: ${line.supplier}) ${position}${eta}, ${line.status}`;
        })
        .join('; ');
      return `${rack.id} | ${rack.site} | due ${rack.due_date} | STATUS ${rack.status} | ${lines}`;
    })
    .join('\n');

  const supplierLines = suppliers
    .map(
      (s) =>
        `${s.name} | supplies ${s.parts.join(', ')} | OTD ${s.otd_pct}% | avg slip ${s.avg_slip_days}d | late lines ${s.late_lines} | at risk lines ${s.at_risk_lines} | racks affected ${s.racks_affected} | risk ${s.risk_score}`,
    )
    .join('\n');

  const exposureBlock = !exposure
    ? 'none'
    : [
        `Supplier: ${exposure.supplier} (risk score ${exposure.risk_score})`,
        ...exposure.parts.map((part) => {
          const rackText = part.lines
            .map((line) => `${line.rack} (${line.short > 0 ? line.short + ' short' : 'in transit'}, due ${line.due})`)
            .join(', ');
          return `- ${part.part}: ${part.short_total} short in total, on ${rackText}; earliest availability ${part.earliest_eta || 'unknown'}`;
        }),
      ].join('\n');

  return [
    `Program: ${program.name}. As of ${assessment.asOf}.`,
    `Totals: ${assessment.summary.racks} racks, ${assessment.summary.ready} ready, ${assessment.summary.at_risk} at risk, ${assessment.summary.late} late.`,
    '',
    'Racks:',
    racks,
    '',
    'Suppliers:',
    supplierLines,
    '',
    'Escalation block (the only facts the email may use):',
    exposureBlock,
    '',
    'Write exactly this, nothing else:',
    '- "On track:" and only the rack IDs whose STATUS is ready.',
    '- "At risk:" and only the racks whose STATUS is at_risk, each with the part and its date.',
    '- "Decision needed:" and only the racks whose STATUS is late, each with the part, the short quantity and its earliest date.',
    'One line per bullet, no wrapping, no numbering, no labels like "Part 1".',
    '',
    'Then one blank line, then an email to the supplier named in the escalation block: the first line is "Subject: " followed by a subject of eight words or fewer. Then five lines or fewer: each part with its total short quantity and the racks and due dates behind it, then one line asking for a committed ship date per short part. End with "Thanks,".',
    'Every quantity, rack and date in the email comes from the escalation block verbatim. Do not add a rack, a part or a quantity that is not in it, and do not total anything yourself.',
    '',
    'Under 220 words total.',
  ].join('\n');
}
