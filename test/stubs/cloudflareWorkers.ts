// Stand-in for the workerd module 'cloudflare:workers' (vitest.config.ts alias): only what src/index.ts's exports extend.
export class WorkflowEntrypoint<Env = unknown> {
  constructor(protected ctx: unknown, protected env: Env) {}
}
