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
                'You write terse, factual supply readiness summaries for infrastructure program managers. Use only the data given. No filler, no adjectives, no offers to help.',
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
  const racks = assessment.racks
    .map((rack) => {
      const lines = rack.lines
        .filter((line) => line.status !== 'ready')
        .map((line) => `${line.part} ${line.shortfall > 0 ? line.shortfall + ' short' : 'in transit'}, earliest ${line.eta}, ${line.status}`)
        .join('; ');
      return `${rack.id} | ${rack.site} | due ${rack.due_date} | ${rack.status}${lines ? ' | ' + lines : ''}`;
    })
    .join('\n');

  const supplierLines = suppliers
    .map((s) => `${s.name} | OTD ${s.otd_pct}% | avg slip ${s.avg_slip_days}d | late ${s.late_lines} | at risk ${s.at_risk_lines} | racks ${s.racks_affected} | risk ${s.risk_score}`)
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
    'Write:',
    '1. Three bullets: what is on track, what is at risk, what needs a decision this week. Name racks, parts and dates.',
    '2. A six-line escalation email to the worst supplier, asking for committed ship dates on the specific short parts.',
    'Under 200 words total. No greeting or sign-off beyond "Thanks,".',
  ].join('\n');
}
