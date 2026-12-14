import { Type } from 'typebox';
import { randomUUID } from 'node:crypto';
import { constants, renameSync } from 'node:fs';
import { lstat, mkdir, open, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Text } from '@earendil-works/pi-tui';
import type { GovernanceRuntime, PlanState } from '../runtime/governance.ts';
import type { PlanReviewRequest } from '../runtime/approvals.ts';
import { modes } from '../runtime/config.ts';
import { atomicWrite, canonical, hash, safePlanFile, textResult, humanReadable } from '../runtime/utils.ts';
import { object } from '../runtime/schema.ts';
import { selectOption } from '../runtime/option-picker.ts';

const uuid = /^[a-f0-9-]{36}$/;

async function draftBytes(path: string): Promise<Buffer | undefined> {
  try {
    await lstat(path);
    if (!(await safePlanFile(path))) throw Error('Plan artifact is not a private regular file');
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.nlink !== 1) throw Error('Plan artifact is not a private regular file');
      return await file.readFile();
    } finally {
      await file.close();
    }
  } catch (error: any) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
}

export class Planning {
  private epoch = 0;
  private entry?: object;
  private review?: AbortController;
  handoffPending = false;
  phase = 'Waiting for input';
  readonly inFlight = new Set<string>();
  effects = 0;

  private readonly runtime: GovernanceRuntime;

  constructor(runtime: GovernanceRuntime) {
    this.runtime = runtime;
  }

  get entering() { return this.entry !== undefined; }
  get reviewing() { return this.review !== undefined; }
  get restricted() { return this.entering || this.handoffPending || this.runtime.state.mode === 'plan'; }
  get generation() { return this.epoch; }

  invalidate(): void {
    this.epoch++;
    this.entry = undefined;
    this.handoffPending = false;
    const review = this.review;
    this.review = undefined;
    review?.abort();
    this.phase = 'Waiting for input';
  }

  private async checkJobs(): Promise<void> {
    if (this.inFlight.size || this.effects) throw Error('Wait for active tools or hooks to finish before entering plan mode');
    // The tasks extension records running status before spawning and clears it on completion.
    const root = join(this.runtime.store, 'jobs');
    let files: string[];
    try {
      files = await readdir(root);
    } catch (error: any) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    for (const file of files.filter(name => /^[a-f0-9-]{36}\.json$/.test(name))) {
      const job = JSON.parse(await readFile(join(root, file), 'utf8'));
      if (job.status === 'running') throw Error(`Stop or wait for background job ${file.slice(0, -5)} before entering plan mode`);
    }
  }

  async ensureEnterable(): Promise<void> {
    if (this.entry) throw Error('Plan entry is already in progress');
    if (this.inFlight.size || this.effects) throw Error('Wait for active tools or hooks to finish before entering plan mode');
    await this.checkJobs();
  }

  async enter(ctx: ExtensionContext, task?: string, fork = false): Promise<PlanState> {
    const r = this.runtime;
    const state = r.state;
    const epoch = this.epoch;
    const current = state.mode === 'plan' ? state.plan : undefined;
    const token = {};
    if (this.entry) throw Error('Plan entry is already in progress');
    this.entry = token;
    try {
      const store = await canonical(r.store);
      const parts = current ? relative(dirname(store), current.path).split(sep) : [];
      const modern = parts.length === 5 && parts[1] === 'plans' && uuid.test(parts[2]) &&
        parts[2] === current?.planId && uuid.test(parts[3]) && parts[4] === 'draft.md';
      const own = modern && parts[0] === relative(dirname(store), store);
      if (current && own && !fork) {
        if (epoch !== this.epoch || state !== r.state) throw Error('Session changed during plan entry');
        return current;
      }
      if (!current) await this.checkJobs();
      const planId = current?.planId && uuid.test(current.planId) ? current.planId : randomUUID();
      const directory = join(store, 'plans', planId, randomUUID());
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const path = join(directory, 'draft.md');
      if (!(await safePlanFile(path))) throw Error('Plan directory must not contain symlinks');
      if (current) {
        // Accept only files in this project's private session stores, including legacy plan.md.
        if (!/^[a-f0-9]{24}$/.test(parts[0]) && parts[0] !== relative(dirname(store), store)) {
          throw Error('Plan artifact is outside the private session store');
        }
        if (!modern && !(parts.length === 3 && parts[1] === 'plans' && parts[2] === 'plan.md')) {
          throw Error('Invalid stored plan artifact');
        }
        const bytes = await draftBytes(current.path);
        if (bytes) await atomicWrite(path, bytes);
      }
      if (epoch !== this.epoch || state !== r.state) throw Error('Session changed during plan entry');
      const previousMode = current?.previousMode ?? (state.mode === 'plan' ? 'auto-accept' : state.mode);
      const plan: PlanState = {
        planId, path, previousMode, status: 'draft', task: current?.task ?? task,
      };
      r.persist({ ...state, plan, mode: 'plan' });
      r.status(ctx);
      return plan;
    } finally {
      if (this.entry === token) this.entry = undefined;
    }
  }

  async requestReview(ctx: ExtensionContext, signal?: AbortSignal, userExit = false) {
    const r = this.runtime;
    const state = r.state;
    const plan = state.plan;
    if (!r.ready || this.entering || this.handoffPending) throw Error('Wait for the permission transition to finish');
    if (state.mode !== 'plan' || !plan?.planId) throw Error('Enter plan mode first');
    if (this.review) throw Error('A plan review is already open');
    if (this.inFlight.size) throw Error('Wait for plan writes to finish before requesting review');
    if (!modes.includes(plan.previousMode) || (plan.previousMode as string) === 'plan') throw Error('Invalid plan return mode');
    const controller = new AbortController();
    this.review = controller;
    const reviewSignal = AbortSignal.any([controller.signal, ...[signal, ctx.signal].filter((s): s is AbortSignal => !!s)]);
    const branch = ctx.sessionManager.getLeafId();
    const current = () => this.review === controller && !reviewSignal.aborted && r.ready &&
      r.state === state && r.state.mode === 'plan' && r.state.plan === plan && ctx.sessionManager.getLeafId() === branch &&
      (!userExit || ctx.isIdle());
    const saved = () => textResult('Plan saved; approval required. Remain in plan mode.', { approved: false });
    try {
      const bytes = await draftBytes(plan.path);
      const body = bytes?.toString('utf8') ?? '';
      if (!userExit && !body.trim()) throw Error('Write a non-empty plan before requesting approval');
      if (bytes && !bytes.equals(Buffer.from(body))) throw Error('The plan must be UTF-8 text');
      if (!current() || !ctx.hasUI) return saved();
      const request: PlanReviewRequest = {
        requestId: randomUUID(), planId: plan.planId, revision: hash(bytes ?? body), body, returnMode: plan.previousMode,
      };
      r.status(ctx);
      const response = await r.approvals.review(ctx, request, reviewSignal, userExit);
      if (!current() || !ctx.hasUI || response.requestId !== request.requestId || response.planId !== request.planId ||
          response.revision !== request.revision || response.returnMode !== request.returnMode) return saved();
      if (response.decision === 'leave' && userExit) {
        r.persist({ ...state, mode: request.returnMode, plan: { ...plan, status: 'rejected' } });
        return textResult(`Plan mode ended without approving the draft. Restored ${request.returnMode}.`, { approved: false, left: true });
      }
      if (response.decision === 'dismiss' || !bytes || !body.trim()) return saved();
      if (response.decision === 'revise') {
        return response.feedback
          ? textResult(`Plan not approved. User feedback:\n${response.feedback}`, { approved: false, feedback: response.feedback })
          : saved();
      }
      const matches = async () => (await draftBytes(plan.path))?.equals(bytes) ?? false;
      if (!(await matches())) throw Error('Plan changed; review the new version');
      if (!current()) return saved();
      if (response.decision !== 'accept' && response.decision !== 'edit') return saved();
      const editing = response.decision === 'edit';
      const stagedPath = join(dirname(plan.path), `${editing ? 'edit' : 'approved'}-${request.requestId}.md`);
      await writeFile(stagedPath, response.decision === 'edit' ? response.body : bytes, {
        flag: 'wx', mode: editing ? 0o600 : 0o400,
      });
      let committed = false;
      try {
        if (!(await matches())) throw Error('Plan changed; review the new version');
        if (!current() || !ctx.hasUI) return saved();
        // No await between the identity check and the commit. Tool writes are held during review.
        if (editing) {
          renameSync(stagedPath, plan.path);
          committed = true;
          return textResult('Plan edited. Request a new review before implementation.', { approved: false });
        }
        r.persist({
          ...state,
          mode: request.returnMode,
          plan: { ...plan, status: 'approved', approvedRevision: { path: stagedPath, revision: request.revision } },
        });
        committed = true;
        // Calls queued in the same model response have not seen the approved snapshot yet.
        this.handoffPending = !ctx.isIdle();
        return textResult(
          `Approved plan ${request.revision}. Continue in ${request.returnMode} using this reviewed revision:\n\n${body}`,
          { approved: true, revision: request.revision },
        );
      } finally {
        if (!committed) await rm(stagedPath, { force: true });
      }
    } finally {
      if (this.review === controller) {
        this.review = undefined;
        r.status(ctx);
      }
    }
  }
}

export function registerPlanning(runtime: GovernanceRuntime): void {
  const planning = runtime.planning;
  const entryNotice = 'Plan mode active. Source edits and shell are blocked. Use /plan-path to see the draft location.';
  runtime.pi.registerCommand('plan', {
    description: 'Enter Plan mode or review how to leave it; /plan <task> sends a planning task',
    handler: async (args, ctx) => {
      if (!runtime.ready || !ctx.isIdle()) throw Error('Wait for the current operation to finish before changing plan mode');
      const task = args.trim();
      if (runtime.state.mode === 'plan' && !task) {
        const result = await planning.requestReview(ctx, undefined, true);
        const content = result.content[0].text;
        if (result.details.approved || result.details.left || result.details.feedback) {
          runtime.pi.sendMessage({ customType: 'code-compat:plan', content, display: false });
        }
        ctx.ui.notify(result.details.approved ? 'Plan approved. Previous permissions restored.' : content, 'info');
        return;
      }
      await planning.enter(ctx, task || undefined);
      ctx.ui.notify(entryNotice, 'info');
      if (task) runtime.pi.sendUserMessage(task);
    },
  });
  runtime.pi.registerCommand('plan-path', {
    description: 'Show the full path of the current or last plan draft',
    handler: async (_args, ctx) => {
      const path = runtime.ready ? runtime.state.plan?.path : undefined;
      ctx.ui.notify(path ?? 'No plan draft is available.', 'info');
    },
  });
  runtime.register(
    object({ task: Type.Optional(Type.String({ minLength: 1 })) }),
    'EnterPlanMode',
    'Ask the user whether they want to start a plan, and enter Plan mode only if they choose Yes. Reads are allowed; source edits and shell are blocked. Only the designated plan file may be edited.',
    true,
    async (input, ctx, signal) => {
      if (runtime.state.mode !== 'plan') {
        if (!ctx.hasUI) throw new Error('EnterPlanMode requires a connected TUI or RPC UI to ask whether to start a plan');
        await planning.ensureEnterable();
        const epoch = planning.generation;
        const start = await selectOption<boolean>(ctx, 'Would you like to start a plan?', [
          {
            label: 'Yes, start a plan',
            description: 'Enter Plan mode; source edits and shell are blocked while I research and draft the plan.',
            value: true,
          },
          {
            label: 'No, not now',
            description: 'Stay in the current mode and continue without Plan mode.',
            value: false,
          },
        ], { signal });
        if (epoch !== planning.generation || !runtime.ready) {
          throw Error('Permission state changed; retry on the next turn');
        }
        if (start !== true) {
          return textResult(
            'The user chose not to start a plan. Stay in the current mode and continue without Plan mode.',
            { started: false },
          );
        }
      }
      const plan = await planning.enter(ctx, input.task);
      planning.phase = 'Researching';
      return textResult(
        `Plan mode active. Write the plan to ${plan.path}. Source edits and shell are blocked.${plan.task ? `\nTask: ${plan.task}` : ''}`,
        { plan },
      );
    },
    (result, _options, _theme, { isError }) => {
      const declined = result.details?.started === false;
      const content = result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n');
      return new Text(isError || declined ? content : entryNotice, 0, 0);
    },
  );

  runtime.register(
    object({}),
    'ExitPlanMode',
    'Present the current plan for explicit UI approval. Only acceptance of the reviewed revision restores permissions.',
    true,
    async (_input, ctx, signal) => planning.requestReview(ctx, signal),
  );

  runtime.register(
    object({
      questions: Type.Array(
        object({
          question: Type.String({ minLength: 1 }),
          header: Type.String(),
          options: Type.Array(object({ label: Type.String(), description: Type.String() }), { minItems: 2, maxItems: 4 }),
          multiSelect: Type.Optional(Type.Literal(false)),
        }),
        { minItems: 1, maxItems: 4 },
      ),
    }),
    'AskUserQuestion',
    'Ask up to four questions via TUI/RPC. Single-select options and a free-text answer are supported. Unattended execution fails explicitly.',
    true,
    async (input, ctx, signal) => {
      if (!ctx.hasUI) throw new Error('AskUserQuestion requires a connected TUI or RPC UI');
      const answers: Record<string, string> = {};
      const epoch = planning.generation;
      planning.phase = 'Waiting for input';
      runtime.status(ctx);
      try {
        for (const question of input.questions) {
          const other = '[Enter a custom answer]';
          const selected = await selectOption<string>(ctx, question.question, [
            ...question.options.map((o: any) => ({
              label: o.label,
              description: o.description,
              value: `${o.label}: ${o.description}`,
            })),
            { label: other, value: other },
          ], { signal });
          if (selected === undefined) throw new Error('Question cancelled');
          const answer = selected === other ? await ctx.ui.input(question.question, '', { signal }) : selected;
          if (answer === undefined) throw new Error('Question cancelled');
          answers[question.question] = answer;
        }
        return textResult(humanReadable({ answers }), { answers });
      } finally {
        if (epoch === planning.generation) {
          planning.phase = 'Researching';
          runtime.status(ctx);
        }
      }
    },
  );

  runtime.pi.on('before_agent_start', (_e, ctx) => {
    if (!runtime.ready || runtime.state.mode !== 'plan') return;
    planning.phase = 'Researching';
    runtime.status(ctx);
    return {
      message: {
        customType: 'code-compat:plan',
        content: `Plan mode is active. Do not mutate source files or run shell commands. Write only the designated plan artifact (${runtime.state.plan?.path ?? 'plan.md'}) and request approval with ExitPlanMode.`,
        display: false,
      },
    };
  });

  runtime.pi.on('turn_end', () => { planning.handoffPending = false; });
  runtime.pi.on('agent_settled', (_e, ctx) => {
    planning.handoffPending = false;
    planning.phase = 'Waiting for input';
    runtime.status(ctx);
  });

  runtime.pi.on('user_bash', () =>
    (planning.restricted || !runtime.ready)
      ? { result: { output: 'Shell is blocked during planning or while permissions are unavailable.', exitCode: 1, cancelled: false, truncated: false } }
      : undefined,
  );
}
