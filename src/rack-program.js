import { SEED, assess, supplierRisk } from './data.js';

const MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const RUN_CHECK = '[[ACTION:run_check]]';

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });

// One Durable Object per program. It holds the program data, the conversation
// history and the latest readiness report, so state survives restarts and
// every request for a program lands on the same instance.
export class RackProgram {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.programId = (ctx.id && ctx.id.name) || SEED.id;
  }

  async program() {
    const stored = await this.ctx.storage.get('program');
    if (stored) return stored;
    await this.ctx.storage.put('program', SEED);
    return SEED;
  }

  async snapshot() {
    const program = await this.program();
    const assessment = assess(program);
    return {
      program,
      assessment,
      suppliers: supplierRisk(program, assessment),
      messages: (await this.ctx.storage.get('messages')) || [],
      report: (await this.ctx.storage.get('latest_report')) || null,
    };
  }

  async fetch(request) {
    const url = new URL(request.url);

    try {
      if (url.pathname === '/api/state') return json(await this.snapshot());

      if (url.pathname === '/api/reset' && request.method === 'POST') {
        await this.ctx.storage.deleteAll();
        return json(await this.snapshot());
      }

      if (url.pathname === '/api/chat' && request.method === 'POST') {
        const body = await request.json();
        return json(await this.chat(String(body.message || '').slice(0, 4000)));
      }

      if (url.pathname === '/api/check' && request.method === 'POST') {
        return json(await this.startCheck());
      }

      if (url.pathname === '/api/check-status') {
        return json(await this.checkStatus(url.searchParams.get('id')));
      }

      if (url.pathname === '/api/report') {
        if (request.method === 'POST') {
          await this.saveReport(await request.json());
          return json({ ok: true });
        }
        return json((await this.ctx.storage.get('latest_report')) || null);
      }

      return json({ error: 'not_found' }, 404);
    } catch (error) {
      return json({ error: String((error && error.message) || error) }, 500);
    }
  }

  async chat(message) {
    const program = await this.program();
    const assessment = assess(program);
    const suppliers = supplierRisk(program, assessment);

    const stored = (await this.ctx.storage.get('messages')) || [];
    const messages = [
      { role: 'system', content: this.systemPrompt(program, assessment, suppliers) },
      ...stored.slice(-8).map((entry) => ({ role: entry.role, content: entry.content })),
      { role: 'user', content: message },
    ];

    const result = await this.env.AI.run(MODEL, { messages, max_tokens: 800 });
    let reply = String(result.response || '').trim();
    let check = null;

    if (reply.includes(RUN_CHECK)) {
      reply = reply.split(RUN_CHECK).join('').trim();
      check = await this.startCheck();
    }

    const updated = [...stored, { role: 'user', content: message }, { role: 'assistant', content: reply }].slice(-40);
    await this.ctx.storage.put('messages', updated);

    return { reply, check, state: await this.snapshot() };
  }

  systemPrompt(program, assessment, suppliers) {
    // Each rack lists its risk parts worst first, so the model leads with the
    // part that actually carries the risk instead of whichever it reads first.
    const rackLines = assessment.racks
      .map((rack) => {
        const risk = rack.lines.filter((line) => line.status !== 'ready');
        const detail = risk.length
          ? [...risk]
              .sort((a, b) => b.shortfall - a.shortfall)
              .map((line) => {
                if (line.shortfall > 0) {
                  return `${line.part} (supplier: ${line.supplier}) ${line.shortfall} of ${line.need} SHORT, nothing covering it, earliest ${line.eta}`;
                }
                const late = line.slip_days > 0 ? `, ${line.slip_days} days past the rack due date` : '';
                return `${line.part} (supplier: ${line.supplier}) IN TRANSIT, due to arrive ${line.eta}${late}`;
              })
              .join('; ')
          : 'all material ready';

        return `${rack.id} | ${rack.site} | due ${rack.due_date} | status ${rack.status} | ${detail}`;
      })
      .join('\n');

    const supplierLines = suppliers
      .map(
        (s) =>
          `${s.name} | supplies ${s.parts.join(', ')} | OTD ${s.otd_pct}% | avg slip ${s.avg_slip_days}d | late lines ${s.late_lines} | risk ${s.risk_score}`,
      )
      .join('\n');

    return [
      `You are the Rack Readiness Copilot for the ${program.name} program, working for a supply chain program manager who owns rack integration.`,
      'You answer questions about material readiness, supplier exposure, capacity timing and escalation options.',
      '',
      `As of: ${assessment.asOf}`,
      `Racks: ${assessment.summary.racks} total, ${assessment.summary.ready} ready, ${assessment.summary.at_risk} at risk, ${assessment.summary.late} late.`,
      '',
      'Racks, risk parts worst first:',
      rackLines,
      '',
      'Suppliers:',
      supplierLines || 'none',
      '',
      'Rules:',
      '- Use only the racks, parts, suppliers, dates and day counts in this state. Never invent a part, supplier or date.',
      '- A part belongs only to the supplier named beside it. Never attribute one supplier part to another supplier.',
      '- Report every rack status exactly as given: ready, at risk or late.',
      '- For a rack that is at risk or late, name the part listed first for that rack, the one with the largest shortfall, and say whether it is SHORT or IN TRANSIT.',
      '- Never give a part that arrives before the rack due date as the reason a rack is at risk. A rack is at risk because a part has to be ordered, or arrives after the due date.',
      '- Be concrete and short: cite rack IDs, part numbers, dates and day counts. Three to five sentences unless a report is asked for.',
      '- If the user asks for a fresh readiness check, a full analysis or an escalation draft, say what you are doing and end the reply with ' +
        RUN_CHECK +
        ' on its own line.',
    ].join('\n');
  }

  async startCheck() {
    const program = await this.program();
    const reportId = `rc-${Date.now()}`;
    const instance = await this.env.READINESS_CHECK.create({
      params: { programId: this.programId, program, reportId },
    });
    await this.ctx.storage.put('latest_check', {
      checkId: instance.id,
      reportId,
      started: new Date().toISOString(),
    });
    return { checkId: instance.id, reportId };
  }

  async checkStatus(id) {
    if (!id) return { status: 'unknown', report: null };
    const instance = await this.env.READINESS_CHECK.get(id);
    const status = await instance.status();
    const report = status.status === 'complete' && status.output ? status.output.report : null;
    return { id, status: status.status, error: status.error || null, report };
  }

  async saveReport(report) {
    await this.ctx.storage.put('latest_report', report);
    const history = (await this.ctx.storage.get('reports')) || [];
    await this.ctx.storage.put('reports', [...history, { id: report.id, generated: report.generated }].slice(-10));
  }
}
