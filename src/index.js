export { RackProgram } from './rack-program.js';
export { ReadinessCheck } from './readiness-workflow.js';

const DEFAULT_PROGRAM = 'NA-RI-FY27';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Everything under /api goes to the program's Durable Object, which holds
    // the state, the conversation and the latest readiness report.
    if (url.pathname.startsWith('/api/')) {
      const programId = url.searchParams.get('program') || DEFAULT_PROGRAM;
      const stub = env.RACK_PROGRAM.get(env.RACK_PROGRAM.idFromName(programId));
      return stub.fetch(request);
    }

    return env.ASSETS.fetch(request);
  },
};
