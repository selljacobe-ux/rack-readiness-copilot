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

    const narrative = await step.do(
      'write-summary',
      { retries: { limit: 2, delay: '5 seconds', backoff: 'exponential' }, timeout: '2 minutes' },
      async () => {
        const result = await this.env.AI.run(MODEL, {
          messages: [
            {
              role: 'system',
              content:
                'You write terse, factual supply readiness summaries for infrastructure program managers. You use only the data you are given. A part belongs only to the supplier it is listed under, and a rack keeps the status it is given. No filler, no adjectives, no offers to help.',
            },
            { role: 'user', content: buildPrompt(program, assessment, suppliers) },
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

function buildPrompt(program, assessment, suppliers) {
  // Every short or at-risk material line, with the supplier it actually comes
  // from, so the model cannot attribute a part to the wrong supplier.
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

  return [
    `Program: ${program.name}. As of ${assessment.asOf}.`,
    `Totals: ${assessment.summary.racks} racks, ${assessment.summary.ready} ready, ${assessment.summary.at_risk} at risk, ${assessment.summary.late} late, ${assessment.summary.parts_short} material lines short.`,
    '',
    'Racks:',
    racks,
    '',
    'Suppliers:',
    supplierLines,
    '',
    'Write exactly two parts.',
    '',
    'Part 1, three bullets, one line each:',
    '- "On track:" followed only by racks whose STATUS is ready.',
    '- "At risk:" followed only by racks whose STATUS is at_risk, naming the part that puts them there and its earliest date.',
    '- "Decision needed:" followed only by racks whose STATUS is late, naming the part, the short quantity and the earliest date.',
    'Copy each status exactly as given. Never move a rack from one bullet to another. No wrapping onto a second line.',
    '',
    'Part 2, an email of six lines or fewer to the single supplier with the highest risk score. Name only the parts listed under that supplier in the supplier block, with the short quantity per part, the racks affected and their due dates, and ask for a committed ship date for each short part. Mention no other supplier and no part that supplier does not supply.',
    '',
    'Under 220 words total. Start the email with "Subject:" on its own line and end it with "Thanks,".',
  ].join('\n');
}
