import type { ExtensionAPI, ExtensionContext, ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { TSchema } from 'typebox';
import { Check } from 'typebox/value';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Approvals } from './approvals.ts';
import { loadConfig, modes, type Mode, type Settings } from './config.ts';
import type { ReturnMode } from './approvals.ts';
import type { CompatEvent, HookOutcome } from './events.ts';
import { Planning } from '../extensions/planning.ts';
import { decide } from '../extensions/policy.ts';
import { hash, textResult } from './utils.ts';
import { Hooks } from '../extensions/hooks.ts';

export interface PlanState {
  path: string;
  previousMode: ReturnMode;
  planId?: string;
  task?: string;
  approvedHash?: string;
  approvedRevision?: { path: string; revision: string };
  status: 'draft' | 'approved' | 'rejected';
}

export interface GovernanceState {
  version: 1;
  mode: Mode;
  plan?: PlanState;
}

const modeLabels: Record<Mode, string> = {
  safe: 'Auto Accept',
  ask: 'Ask Everything',
  fullAccess: 'Full Access',
  acceptEdits: 'Accept Edits',
  plan: 'Plan',
  dontAsk: 'Don’t Ask',
  bypassPermissions: 'Bypass Permissions',
};

export const initialState = (): GovernanceState => ({ version: 1, mode: 'safe' });

function normalizeMode(mode: unknown): Mode {
  return modes.includes(mode as Mode) ? mode as Mode : 'safe';
}

export function restoreState(entries: readonly any[]): GovernanceState {
  let state = initialState();
  for (const entry of entries) {
    if (entry.type === 'custom' && entry.customType === 'code-compat:state' && entry.data?.version === 1) {
      const plan = entry.data.plan ? structuredClone(entry.data.plan) : undefined;
      if (plan) {
        const previous = normalizeMode(plan.previousMode);
        plan.previousMode = previous === 'plan' ? 'safe' : previous;
        if (entry.data.mode === 'plan') {
          plan.status = 'draft';
          delete plan.approvedHash;
          delete plan.approvedRevision;
        }
      }
      state = {
        version: 1,
        mode: normalizeMode(entry.data.mode),
        ...(plan ? { plan } : {}),
      };
    }
  }
  return state;
}

export class GovernanceRuntime {
  pi: ExtensionAPI;
  readonly approvals = new Approvals();
  readonly hooks = new Hooks();
  readonly planning = new Planning(this);
  readonly tools = new Set<string>();
  state: GovernanceState = initialState();
  config: Settings = { permissions: { allow: [], ask: [], deny: [] }, hooks: {}, provenance: {}, diagnostics: [] };
  cwd = '';
  store = '';
  ready = false;

  constructor(pi: ExtensionAPI) {
    this.pi = pi;
  }

  async start(ctx: ExtensionContext, forkDraft = false): Promise<void> {
    this.ready = false;
    this.planning.invalidate();
    const epoch = this.planning.generation;
    this.cwd = ctx.cwd;
    this.state = restoreState(ctx.sessionManager.getBranch());
    this.store = join(
      homedir(),
      '.local/share/pi-code-compat',
      hash(ctx.cwd).slice(0, 24),
      hash(ctx.sessionManager.getSessionId()).slice(0, 24),
    );
    await this.reload(ctx);
    if (epoch !== this.planning.generation) return;
    if (!ctx.sessionManager.getBranch().some((e: any) => e.customType === 'code-compat:state' && e.data?.version === 1)) {
      this.state.mode = this.config.permissions.defaultMode ?? 'safe';
    }
    if (this.state.mode === 'plan') await this.planning.enter(ctx, undefined, forkDraft);
    const startup = await this.runHook('SessionStart', { source: 'startup', session_id: ctx.sessionManager.getSessionId() }, ctx);
    if (epoch !== this.planning.generation) return;
    if (startup.deny) throw new Error(startup.deny);
    this.ready = true;
    this.status(ctx);
  }

  async reload(ctx: ExtensionContext): Promise<void> {
    this.config = await loadConfig(ctx.cwd, ctx.isProjectTrusted());
  }

  async runHook(event: CompatEvent, payload: Record<string, unknown>, ctx: ExtensionContext): Promise<HookOutcome> {
    if (this.planning.restricted) return { context: [] };
    this.planning.effects++;
    try {
      return await this.hooks.run(event, payload, this.config, ctx.cwd, ctx.signal);
    } finally {
      this.planning.effects--;
    }
  }

  persist(next: GovernanceState): void {
    this.pi.appendEntry('code-compat:state', structuredClone(next));
    this.state = next;
  }

  status(ctx: ExtensionContext): void {
    const plan = this.state.mode === 'plan';
    ctx.ui.setStatus('code-compat', plan ? 'Plan mode · source edits and shell blocked' : `PK ${modeLabels[this.state.mode] ?? this.state.mode}`);
    ctx.ui.setWidget?.('code-compat:plan', plan ? [
      `Plan mode · source edits and shell blocked · ${this.planning.reviewing ? 'Waiting for approval' : this.planning.phase}`,
      this.state.plan ? 'Use /plan-path to see the draft location' : 'Draft unavailable',
    ] : undefined);
  }

  message(content: string): void {
    this.pi.sendMessage({ customType: 'code-compat', content, display: true });
  }

  register(
    schema: TSchema,
    name: string,
    description: string,
    write: boolean,
    backend: (input: any, ctx: ExtensionContext, signal?: AbortSignal) => Promise<ReturnType<typeof textResult>>,
    renderResult?: ToolDefinition<any, any>['renderResult'],
  ): void {
    this.tools.add(name);
    const tool: ToolDefinition<any, any> = {
      name,
      label: name,
      description,
      parameters: schema,
      executionMode: write ? 'sequential' : 'parallel',
      ...(renderResult ? { renderResult } : {}),
      execute: async (_id, raw, signal, _update, ctx) => {
        if (!this.ready) throw new Error('Governance runtime is unavailable');
        const input: any = structuredClone(raw);
        if (!Check(schema, input)) throw new Error(`Invalid ${name} input`);
        const epoch = this.planning.generation;
        await this.reload(ctx);
        const state = this.state;
        if (!this.ready || epoch !== this.planning.generation || this.planning.entering || this.planning.handoffPending) {
          throw Error('Permission state changed; retry on the next turn');
        }
        if (state.mode === 'plan') {
          const decision = await decide(name, input as Record<string, unknown>, state.mode, this.config, ctx.cwd, state.plan?.path);
          if (decision.action === 'deny') throw Error(decision.reason);
          if (!this.ready || epoch !== this.planning.generation || state !== this.state || this.planning.entering) {
            throw Error('Permission state changed; retry');
          }
        }
        const mayMutate = (name === 'Agent' || name === 'AgentBatch') && state.mode !== 'plan';
        if (mayMutate) this.planning.effects++;
        try {
          const result = await backend(input, ctx, signal);
          if (epoch === this.planning.generation) this.status(ctx);
          return result;
        } finally {
          if (mayMutate) this.planning.effects--;
        }
      },
    };
    this.pi.registerTool(tool);
  }
}
