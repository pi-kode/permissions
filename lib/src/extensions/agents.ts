import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { basename, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { mkdir, readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import type { GovernanceRuntime } from '../runtime/governance.ts';
import { decide } from './policy.ts';
import { atomicWrite, textResult, canonical, agentSummary, humanReadable } from '../runtime/utils.ts';
import { agentTerminalText, isAgentActive, showAgentDashboard, type AgentDashboardSource, type AgentRunView } from '../runtime/agent-dashboard.ts';

const spec = Type.Object(
  {
    prompt: Type.String({ minLength: 1 }),
    subagent_type: Type.Optional(
      Type.Union([Type.Literal('Explore'), Type.Literal('Plan'), Type.Literal('general-purpose')]),
    ),
    resume: Type.Optional(Type.String({ pattern: '^[0-9a-f-]{36}$' })),
    max_turns: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
    timeout: Type.Optional(Type.Integer({ minimum: 1, maximum: 3600000 })),
  },
  { additionalProperties: false },
);

export function registerAgents(runtime: GovernanceRuntime, createSession = createAgentSession): void {
  let active = 0;
  let generation = 0;
  let resetting = false;
  let dashboardOpen = false;
  let dashboardContext: ExtensionContext | undefined;
  const waiters: (() => void)[] = [];
  const runs: (AgentRunView & { controller: AbortController; approvals: number })[] = [];
  const listeners = new Set<() => void>();
  const changed = () => {
    // Bound completed history even when many children finish without a new launch.
    const finished = runs.filter(run => !isAgentActive(run));
    for (const old of finished.slice(0, Math.max(0, finished.length - 40))) runs.splice(runs.indexOf(old), 1);
    const ctx = dashboardContext;
    const pending = runs.filter(isAgentActive);
    if (ctx?.hasUI) {
      const summary = pending.length
        ? `${pending.length} subagents · ${pending.filter(run => run.status === 'queued').length} queued · ${pending.filter(run => run.approvals > 0).length} awaiting approval`
        : undefined;
      ctx.ui.setStatus('compat-agents', summary);
      ctx.ui.setWidget?.('compat-agents', summary ? [summary, 'Ctrl+Shift+A / /agents: inspect and cancel'] : undefined);
    }
    for (const listener of listeners) listener();
  };
  const source: AgentDashboardSource = {
    runs: () => runs,
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    suspended: () => resetting || !runtime.ready || runs.some(run => run.approvals > 0),
    cancel: runId => {
      const run = runs.find(run => run.runId === runId);
      if (!run || !isAgentActive(run) || run.controller.signal.aborted) return;
      run.status = 'cancelling';
      run.controller.abort(new Error('Subagent cancelled'));
      changed();
    },
  };
  const openDashboard = async (ctx: ExtensionContext) => {
    if (dashboardOpen) return;
    if (ctx.mode !== 'tui' || typeof ctx.ui.custom !== 'function') {
      runtime.message(agentTerminalText(runs.map(run => `${run.id} · ${run.role} · ${run.status}\n${run.activity}\n${run.output}${run.error ? `\n${run.error}` : ''}`).join('\n\n') || 'No subagent runs yet.'));
      return;
    }
    dashboardOpen = true;
    try { await showAgentDashboard(ctx, source); }
    finally { dashboardOpen = false; }
  };
  runtime.pi.registerCommand('agents', { description: 'Inspect live subagents and cancel individual runs', handler: async (_args, ctx) => openDashboard(ctx) });
  runtime.pi.registerShortcut('ctrl+shift+a', { description: 'Inspect live subagents', handler: openDashboard });
  const reset = (_event: unknown, ctx: ExtensionContext) => {
    generation++;
    for (const run of runs) if (isAgentActive(run)) run.controller.abort(new Error('Parent session changed or closed'));
    // Close any dashboard before clearing its source, including on tree navigation.
    resetting = true;
    changed();
    runs.length = 0;
    dashboardContext = ctx;
    resetting = false;
    changed();
  };
  runtime.pi.on('session_start', reset);
  runtime.pi.on('session_tree', reset);
  runtime.pi.on('session_shutdown', reset);

  async function run(input: any, ctx: ExtensionContext, parentSignal?: AbortSignal) {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, ...(parentSignal ? [parentSignal] : []), AbortSignal.timeout(input.timeout ?? 600000)]);
    const epoch = generation;
    const policyEpoch = runtime.planning.generation;
    const store = runtime.store;
    const id = input.resume ?? randomUUID();
    const view = {
      runId: randomUUID(), id, role: input.subagent_type ?? 'general-purpose', prompt: input.prompt.slice(0, 8000),
      status: 'queued', startedAt: Date.now(), activity: 'Waiting for a child slot', output: '',
      controller, approvals: 0,
    } as AgentRunView & { controller: AbortController; approvals: number };
    runs.push(view);
    dashboardContext = ctx;
    changed();
    let acquired = false;
    let child: any;
    let remove = () => {};
    const publish = () => { if (epoch === generation) changed(); };
    const append = (text: string) => { view.output = (view.output + text).slice(-64000); };
    const current = () => runtime.ready && epoch === generation && policyEpoch === runtime.planning.generation && !signal.aborted;
    try {
      signal.throwIfAborted();
      if (active >= 4) await new Promise<void>((resolve, reject) => {
        const ready = () => { signal.removeEventListener('abort', abort); resolve(); };
        const abort = () => {
          const index = waiters.indexOf(ready);
          if (index >= 0) waiters.splice(index, 1);
          signal.removeEventListener('abort', abort);
          reject(signal.reason);
        };
        waiters.push(ready);
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
      });
      else active++;
      acquired = true;
      signal.throwIfAborted();
      if (!current()) throw Error('Parent session changed');
      view.status = 'running';
      view.activity = 'Starting child session';
      publish();
      if (!ctx.model) throw Error('Select a parent model before delegating');
      const sessions = join(store, 'agents', 'sessions');
      await mkdir(sessions, { recursive: true });
      const previous = input.resume
        ? JSON.parse(await readFile(join(store, 'agents', id + '.json'), 'utf8'))
        : undefined;
      if (previous && input.subagent_type && input.subagent_type !== previous.role) {
        throw Error('A resumed agent must keep its original role');
      }
      if (previous && (typeof previous.sessionFile !== 'string' || !/^[-a-zA-Z0-9_.]+\.jsonl$/.test(previous.sessionFile))) {
        throw Error('Invalid saved child session');
      }
      const role = previous?.role ?? input.subagent_type ?? 'general-purpose';
      view.role = role;
      const manager = previous
        ? SessionManager.open(join(sessions, previous.sessionFile))
        : SessionManager.create(ctx.cwd, sessions);
      const allowed =
        role === 'general-purpose' && runtime.state.mode !== 'plan'
          ? ['read', 'grep', 'find', 'ls', 'bash', 'edit', 'write']
          : ['read', 'grep', 'find', 'ls'];
      const settings = SettingsManager.inMemory();
      const loader = new DefaultResourceLoader({
        cwd: ctx.cwd,
        agentDir: join(homedir(), '.pi/agent'),
        settingsManager: settings,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        extensionFactories: [
          api => {
            api.on('before_agent_start', () => ({
              systemPrompt: `${ctx.getSystemPrompt()}\n\nYou are a ${role} subagent. Work only on the delegated request. Available tools: ${allowed.join(', ')}. No recursive delegation. Return findings, changed files and verification results. Parent permission policy applies.`,
            }));
            api.on('tool_call', async e => {
              if (!allowed.includes(e.toolName)) return { block: true, reason: 'Tool is outside child allowlist' };
              if (!current()) return { block: true, reason: 'Parent session changed or subagent cancelled' };
              await runtime.reload(ctx);
              if (!current()) return { block: true, reason: 'Parent session changed or subagent cancelled' };
              const aliases: Record<string, string> = {
                read: 'Read',
                grep: 'Grep',
                find: 'Glob',
                ls: 'Glob',
                bash: 'Bash',
                write: 'Write',
                edit: 'Edit',
              };
              const normalized = { ...e.input } as any;
              if (['read', 'write', 'edit'].includes(e.toolName)) normalized.file_path = normalized.path;
              const fingerprint = JSON.stringify(runtime.config.permissions);
              const path = normalized.file_path ?? normalized.path;
              const target = typeof path === 'string' ? await canonical(resolve(ctx.cwd, path)) : undefined;
              const decision = await decide(
                aliases[e.toolName],
                normalized,
                runtime.state.mode,
                runtime.config,
                ctx.cwd,
                runtime.state.plan?.path,
                e.toolName,
              );
              if (decision.action === 'deny') return { block: true, reason: decision.reason };
              if (decision.action === 'ask') {
                view.approvals++;
                view.status = 'awaiting_approval';
                publish(); // Dismiss the dashboard before opening the parent approval dialog.
                let approved = false;
                try {
                  approved = await runtime.approvals.request(ctx, `Subagent ${role}: ${e.toolName}`, humanReadable(normalized), signal);
                } finally {
                  view.approvals--;
                  view.status = signal.aborted ? 'cancelling' : view.approvals ? 'awaiting_approval' : 'running';
                  publish();
                }
                if (!approved) return { block: true, reason: decision.reason };
              }
              await runtime.reload(ctx);
              const currentTarget = typeof path === 'string' ? await canonical(resolve(ctx.cwd, path)) : undefined;
              if (
                !current() ||
                fingerprint !== JSON.stringify(runtime.config.permissions) ||
                target !== currentTarget
              ) {
                return { block: true, reason: 'Parent policy or child target changed during approval' };
              }
            });
          },
        ],
      });
      await loader.reload();
      const created = await createSession({
        cwd: ctx.cwd,
        model: ctx.model,
        thinkingLevel: ctx.thinkingLevel,
        settingsManager: settings,
        resourceLoader: loader,
        sessionManager: manager,
        tools: allowed,
      });
      child = created.session;
      await child.bindExtensions({
        mode: 'print',
        onError: (error: any) => {
          throw new Error(`Child extension failed: ${String(error.message ?? error)}`);
        },
      });
      const cancel = () => {
        view.status = 'cancelling';
        publish();
        void child.abort().catch(() => {});
      };
      signal.addEventListener('abort', cancel, { once: true });
      remove = () => signal.removeEventListener('abort', cancel);
      let turns = 0;
      let limited = false;
      let streamed = false;
      const tools = new Map<string, string>();
      const partials = new Map<string, string>();
      const resultText = (result: any) => (result?.content ?? []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n').slice(-16000);
      const unsubscribe = child.subscribe((e: any) => {
        if (e.type === 'message_start' && e.message?.role === 'assistant') streamed = false;
        if (e.type === 'message_update' && e.assistantMessageEvent?.type === 'text_delta') {
          streamed = true;
          append(e.assistantMessageEvent.delta);
        }
        if (e.type === 'message_end' && e.message?.role === 'assistant') {
          if (!streamed) append(resultText(e.message));
          append('\n');
          streamed = false;
        }
        if (e.type === 'tool_execution_start') {
          const activity = `${e.toolName}: ${humanReadable(e.args).slice(0, 1000)}`;
          tools.set(e.toolCallId, activity);
          append(`\n> ${activity}\n`);
        }
        if (e.type === 'tool_execution_update') {
          const next = resultText(e.partialResult);
          const previous = partials.get(e.toolCallId) ?? '';
          // Tool updates are generally cumulative snapshots, not deltas.
          if (next !== previous) append(next.startsWith(previous) ? next.slice(previous.length) : `\n${next}`);
          partials.set(e.toolCallId, next);
        }
        if (e.type === 'tool_execution_end') {
          const text = resultText(e.result);
          const previous = partials.get(e.toolCallId) ?? '';
          append(`${text.startsWith(previous) ? text.slice(previous.length) : text}\n`);
          partials.delete(e.toolCallId);
          tools.delete(e.toolCallId);
        }
        view.activity = tools.size ? [...tools.values()].join(' · ').slice(0, 2000) : 'Generating response';
        publish();
        if (
          e.type === 'turn_end' &&
          ++turns >= (input.max_turns ?? 20) &&
          (e.message?.content ?? []).some((c: any) => c.type === 'toolCall')
        ) {
          limited = true;
          void child.abort().catch(() => {});
        }
      });
      try {
        signal.throwIfAborted();
        if (!current()) throw Error('Parent session changed');
        view.activity = 'Generating response';
        publish();
        await child.prompt(input.prompt);
      } finally {
        unsubscribe();
      }
      signal.throwIfAborted();
      const assistants = child.messages.filter((m: any) => m.role === 'assistant');
      const last = assistants.at(-1);
      if (last?.stopReason === 'error') throw new Error(last.errorMessage ?? 'Child model failed');
      const output = assistants
        .flatMap((m: any) => m.content.filter((c: any) => c.type === 'text').map((c: any) => c.text))
        .join('\n')
        .slice(-64000);
      const record = {
        id,
        role,
        sessionFile: basename(manager.getSessionFile()!),
        status: limited ? 'turn_limit' : 'completed',
        turns,
        output,
      };
      await atomicWrite(join(store, 'agents', id + '.json'), JSON.stringify(record));
      view.status = record.status;
      if (!view.output) view.output = output;
      return record;
    } catch (error) {
      view.status = signal.aborted && signal.reason?.name !== 'TimeoutError' ? 'cancelled' : 'failed';
      view.error = String(error).slice(0, 2000);
      throw error;
    } finally {
      remove();
      try { child?.dispose(); }
      finally {
        if (acquired) {
          const next = waiters.shift();
          if (next) next();
          else active--;
        }
        view.finishedAt = Date.now();
        view.activity = view.status;
        publish();
      }
    }
  }

  runtime.register(
    spec,
    'Agent',
    'Run an isolated-context Explore, Plan or general-purpose child pi session. Inherits parent model and permissions; child approvals use the parent UI. No recursive delegation. Four children maximum at once.',
    false,
    async (input, ctx, signal) => {
      const result = await run(input, ctx, signal);
      return textResult(agentSummary(result), result);
    },
  );

  runtime.register(
    Type.Object({ agents: Type.Array(spec, { minItems: 1, maxItems: 8 }) }, { additionalProperties: false }),
    'AgentBatch',
    'Run independent delegated requests concurrently; preserve reports when a sibling fails.',
    false,
    async (input, ctx, signal) => {
      const results = await Promise.allSettled(input.agents.map((a: any) => run(a, ctx, signal)));
      const reports = results.map((v: any) =>
        v.status === 'fulfilled' ? v.value : { status: 'failed', error: String(v.reason) },
      );
      return textResult(reports.map(agentSummary).join('\n\n────────\n\n'), { reports });
    },
  );
}
