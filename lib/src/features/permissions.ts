import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { createAgentSession } from '@earendil-works/pi-coding-agent';
import { dirname, join, resolve } from 'node:path';
import { GovernanceRuntime } from '../runtime/governance.ts';
import { defaultPermissionMode, modeLabels, parsePermissionMode } from '../runtime/config.ts';
import { atomicWrite, canonical, hash, humanReadable, optionalText } from '../runtime/utils.ts';
import { decide, isPlanWrite, mayMutate, shellWords, withoutRedundantCd } from '../extensions/policy.ts';
import { registerStopHook } from '../extensions/hooks.ts';
import { registerPlanning } from '../extensions/planning.ts';
import { registerAgents } from '../extensions/agents.ts';
import { selectSearchableMenu, type MenuItem } from '../runtime/permission-menu.ts';

const CHANNEL = 'pi-ko:governance:v1';

export function installGovernance(pi: ExtensionAPI, createSession = createAgentSession): GovernanceRuntime | undefined {
  let existing: GovernanceRuntime | undefined;
  pi.events.emit(CHANNEL, { accept: (value: GovernanceRuntime) => { existing = value; } });
  if (existing) {
    existing.pi = pi;
    return undefined;
  }

  const r = new GovernanceRuntime(pi);
  const unsubscribe = pi.events.on(CHANNEL, (request: any) => request.accept(r));

  const grants = new Set<string>();
  const sessionRules = new Set<string>();

  const restoreSessionGrants = (ctx: any) => {
    grants.clear();
    sessionRules.clear();
    for (const e of ctx.sessionManager.getBranch()) {
      if (e.type === 'custom') {
        if ((e.customType === 'pk:permission-grant' || e.customType === 'cc:permission-grant') && typeof e.data?.key === 'string') {
          grants.add(e.data.key);
        }
        if ((e.customType === 'pk:permission-rule' || e.customType === 'cc:permission-rule') && typeof e.data?.rule === 'string') {
          sessionRules.add(e.data.rule);
        }
      }
    }
  };

  pi.on('session_start', async (_e, ctx) => {
    restoreSessionGrants(ctx);
    await r.start(ctx);
  });
  pi.on('session_tree', async (_e, ctx) => {
    restoreSessionGrants(ctx);
    await r.start(ctx, true);
  });
  pi.on('session_shutdown', async (e, ctx) => {
    const ready = r.ready;
    r.ready = false;
    r.planning.invalidate();
    if (ready) await r.runHook('SessionEnd', {}, ctx);
    if (e.reason === 'reload' || e.reason === 'quit') unsubscribe();
  });

  registerAgents(r, createSession);
  registerStopHook(r);

  const selectableModes = ['auto-accept', 'ask', 'acceptEdits', 'fullAccess', 'plan'] as const;
  const modeDescriptions = {
    'auto-accept': 'allow workspace reads and read-only commands; ask before edits',
    ask: 'approve every tool call',
    acceptEdits: 'allow workspace reads and edits; ask before shell commands',
    fullAccess: 'allow all operations except explicit deny rules',
    plan: 'source edits and shell blocked',
  } satisfies Record<(typeof selectableModes)[number], string>;
  const choices = selectableModes.map(mode => `${modeLabels[mode]} — ${modeDescriptions[mode]}`);
  const modeUsage = `Use /permissions mode ${selectableModes.join('|')}`;
  const showPermissions = () => r.message(humanReadable({
    mode: `${modeLabels[r.state.mode]} (${r.state.mode})`,
    rules: r.config.permissions,
    sessionApprovals: grants.size,
    sessionRules: [...sessionRules],
  }));
  type PermissionChoice =
    | { kind: 'mode'; mode: (typeof selectableModes)[number] }
    | { kind: 'rule'; ruleKind: string; rule: string };

  const permissionMenuItems = (): MenuItem<PermissionChoice>[] => [
    ...selectableModes.map((mode, index): MenuItem<PermissionChoice> => ({
      label: choices[index],
      detail: mode === (r.config.permissions.defaultMode ?? defaultPermissionMode) ? 'default' : undefined,
      searchText: `mode ${mode} ${choices[index]}`,
      value: { kind: 'mode', mode },
    })),
    ...(['allow', 'ask', 'deny'] as const).flatMap(kind =>
      r.config.permissions[kind].map((rule): MenuItem<PermissionChoice> => ({
        label: `${kind}: ${rule}`,
        searchText: `rule ${kind} ${rule}`,
        value: { kind: 'rule', ruleKind: kind, rule },
      })),
    ),
    ...[...sessionRules].map((rule): MenuItem<PermissionChoice> => ({
      label: `session allow: ${rule}`,
      searchText: `rule session allow ${rule}`,
      value: { kind: 'rule', ruleKind: 'session allow', rule },
    })),
  ];

  const wildcards = (aliased: string, input: any, target?: string, cwd = ''): string[] => {
    const out: string[] = [];
    if (aliased === 'Bash' && typeof input.command === 'string') {
      const words = shellWords(withoutRedundantCd(input.command, cwd) ?? input.command);
      if (words?.length) {
        if (words.length > 1) out.push(`Bash(${words.slice(0, 2).join(' ')}:*)`);
        out.push(`Bash(${words[0]}:*)`);
      }
    } else if (['Read', 'Write', 'Edit', 'NotebookEdit'].includes(aliased) && target) {
      out.push(`${aliased}(${dirname(target)}/**)`);
    } else if (['Grep', 'Glob'].includes(aliased) && target) {
      out.push(`${aliased}(${target}/**)`);
    }
    return [...new Set(out)];
  };

  const truncate = (value: any) =>
    typeof value === 'string' && value.length > 600
      ? value.slice(0, 600) + `… (${value.length - 600} more chars)`
      : value;

  const formatDetail = (input: any): string => {
    if (typeof input?.code === 'string') {
      const lines = (input.code as string).split('\n');
      const reached = [...new Set([...(input.code as string).matchAll(/\btools\.([A-Za-z]\w*)/g)].map(match => match[1]))];
      return `code:\n${lines.slice(0, 15).map(line => `  ${line}`).join('\n')}${
        lines.length > 15 ? `\n  … (${lines.length - 15} more lines)` : ''
      }${reached.length ? `\nreaches tools: ${reached.join(', ')}` : ''}`;
    }
    if (typeof input?.command === 'string') return `command:\n  ${truncate(input.command)}`;
    const path = input.file_path ?? input.path;
    const rest = Object.fromEntries(
      Object.entries(input)
        .filter(([key]) => !['file_path', 'path'].includes(key))
        .map(([key, value]) => [key, truncate(value)]),
    );
    return `${typeof path === 'string' ? `path: ${path}\n` : ''}${Object.keys(rest).length ? humanReadable(rest) : ''}`.trim();
  };

  pi.registerCommand('permissions', {
    description: `Select a permission mode (${selectableModes.map(mode => modeLabels[mode]).join(', ')}); ${modeUsage}; /permissions allow|ask|deny Tool`,
    handler: async (args, ctx) => {
      let [operation, ...rest] = args.trim().split(/\s+/);
      let value = rest.join(' ');
      const epoch = r.planning.generation;
      if (!operation || (operation === 'mode' && !value)) {
        if (r.state.mode === 'plan') throw Error('Use /plan to leave Plan mode, or ExitPlanMode to request approval');
        if (!ctx.hasUI) throw Error(modeUsage);
        if (ctx.mode === 'tui' && typeof ctx.ui.custom === 'function') {
          const picked = await selectSearchableMenu(ctx, 'Permissions — search modes and rules', permissionMenuItems());
          if (!picked || epoch !== r.planning.generation) return;
          if (picked.kind === 'rule') {
            ctx.ui.notify(`${picked.ruleKind} rule: ${picked.rule}`, 'info');
            await r.reload(ctx);
            showPermissions();
            return;
          }
          operation = 'mode';
          value = picked.mode;
        } else {
          const selected = await ctx.ui.select('Permission mode', choices);
          if (!selected || epoch !== r.planning.generation) return;
          operation = 'mode';
          value = selectableModes[choices.indexOf(selected)];
        }
      }
      if (operation === 'mode') {
        const mode = parsePermissionMode(value);
        if (!mode) throw Error(`${modeUsage} (legacy modes: dontAsk, bypassPermissions)`);
        if (!r.ready || r.planning.entering) throw Error('Permission transition in progress');
        if (mode === 'plan') {
          if (!ctx.isIdle()) throw Error('Wait for the current operation to finish before entering plan mode');
          await r.planning.enter(ctx);
        } else {
          if (r.state.mode === 'plan') throw Error('Use /plan to leave Plan mode, or ExitPlanMode to request approval');
          r.persist({ ...r.state, mode });
          grants.clear();
        }
        r.status(ctx);
      } else if (['allow', 'ask', 'deny'].includes(operation)) {
        if (!r.ready || r.planning.restricted) throw Error('Project permission files cannot be changed during planning');
        if (!/^[A-Za-z][\w]*(?:\(.*\))?$/.test(value)) throw Error('Invalid tool rule');
        if (!ctx.isProjectTrusted()) throw Error('Trust project configuration before writing project policy');
        const file = join(ctx.cwd, '.pi/settings.local.json');
        r.planning.effects++;
        try {
          const data = JSON.parse((await optionalText(file)) ?? '{}');
          data.permissions ??= {};
          data.permissions[operation] = [...new Set([...(data.permissions[operation] ?? []), value])];
          await atomicWrite(file, JSON.stringify(data, null, 2) + '\n');
        } finally {
          r.planning.effects--;
        }
        r.message(`Saved ${operation} rule to ${file}`);
      }
      await r.reload(ctx);
      showPermissions();
    },
  });

  pi.on('tool_call', async (e, ctx) => {
    if (!r.ready || r.planning.entering) return { block: true, reason: 'Permission runtime unavailable or transitioning' };
    if (r.planning.handoffPending) return { block: true, reason: 'Wait for the next turn to use the approved plan' };
    const registered = r.tools.has(e.toolName);
    if (registered && r.state.mode !== 'plan') return;
    const state = r.state;
    const epoch = r.planning.generation;
    const unchanged = () => r.ready && !r.planning.entering && !r.planning.handoffPending &&
      state === r.state && epoch === r.planning.generation;
    await r.reload(ctx);
    if (!unchanged()) return { block: true, reason: 'Permission state changed; retry' };

    const aliases: Record<string, string> = {
      read: 'Read',
      write: 'Write',
      edit: 'Edit',
      bash: 'Bash',
      grep: 'Grep',
      find: 'Glob',
      ls: 'Glob',
    };
    const input = { ...e.input } as any;
    if (['read', 'write', 'edit'].includes(e.toolName)) input.file_path = input.path;
    const aliased = aliases[e.toolName] ?? e.toolName;
    if (state.mode !== 'plan') {
      const hookResult = await r.runHook('PreToolUse', { tool_name: e.toolName, tool_input: e.input, tool_use_id: e.toolCallId }, ctx);
      if (hookResult.deny || hookResult.updatedInput) {
        return { block: true, reason: hookResult.deny ?? 'Tool hook rewrites are not supported on native tools.' };
      }
      if (!unchanged()) return { block: true, reason: 'Permission state changed; retry' };
    }

    const effective = {
      ...r.config,
      permissions: { ...r.config.permissions, allow: [...r.config.permissions.allow, ...sessionRules] },
    };
    const fingerprint = JSON.stringify(r.config.permissions);
    const decision = await decide(aliased, input, state.mode, effective, ctx.cwd, state.plan?.path, e.toolName);
    if (decision.action === 'deny') return { block: true, reason: decision.reason };
    const draftWrite = state.mode === 'plan' && isPlanWrite(aliased);
    if (!unchanged() || (draftWrite && r.planning.reviewing)) {
      return { block: true, reason: 'Permission state changed or plan review is open; retry' };
    }
    const inputHash = hash(JSON.stringify(e.input));
    const path = input.file_path ?? input.path;
    const target = typeof path === 'string' ? await canonical(resolve(ctx.cwd, path)) : undefined;
    // Keep persisted exact-call approvals valid across the mode ID rename.
    const grantMode = state.mode === 'auto-accept' ? 'safe' : state.mode;
    const grantFingerprint = r.config.permissions.defaultMode === 'auto-accept'
      ? JSON.stringify({ ...r.config.permissions, defaultMode: 'safe' }) : fingerprint;
    const key = hash(JSON.stringify([e.toolName, inputHash, target, grantFingerprint, grantMode]));

    if (decision.action === 'ask' && (r.state.mode === 'ask' || !grants.has(key))) {
      if (!ctx.hasUI) return { block: true, reason: 'Approval requires TUI/RPC UI' };
      const sessionOptions =
        r.state.mode === 'ask'
          ? []
          : [
              'Allow this exact call for session',
              ...wildcards(aliased, input, target, ctx.cwd).map(rule => `Allow ${rule} for session`),
            ];
      const answer = await ctx.ui.select(
        `${e.toolName}: ${decision.reason}\n${formatDetail(input)}`,
        ['Allow once', ...sessionOptions, 'Deny'],
        { signal: ctx.signal },
      );
      if (!answer || !['Allow once', ...sessionOptions].includes(answer)) return { block: true, reason: 'Permission denied' };
      await r.reload(ctx);
      if (
        !unchanged() ||
        fingerprint !== JSON.stringify(r.config.permissions) ||
        inputHash !== hash(JSON.stringify(e.input)) ||
        (typeof path === 'string' && target !== (await canonical(resolve(ctx.cwd, path))))
      ) {
        return { block: true, reason: 'Policy or call target changed during approval; retry' };
      }
      if (answer === 'Allow this exact call for session') {
        grants.add(key);
        pi.appendEntry('pk:permission-grant', { key });
      } else if (answer.startsWith('Allow ') && answer.endsWith(' for session')) {
        const rule = answer.slice(6, -12);
        if (/^[A-Za-z][\w]*\(.*\)$/.test(rule)) {
          sessionRules.add(rule);
          pi.appendEntry('pk:permission-rule', { rule });
        }
      }
    }
    if (draftWrite) {
      const checked = await decide(aliased, input, state.mode, effective, ctx.cwd, state.plan?.path, e.toolName);
      if (checked.action === 'deny') return { block: true, reason: checked.reason };
    }
    if (!unchanged() || fingerprint !== JSON.stringify(r.config.permissions) ||
        (draftWrite && (r.planning.reviewing || r.planning.inFlight.size))) {
      return { block: true, reason: 'Permission state changed or another plan operation is active; retry' };
    }
    if (e.toolCallId && (draftWrite || (!registered && state.mode !== 'plan' && mayMutate(aliased)))) {
      r.planning.inFlight.add(e.toolCallId);
    }
  });

  pi.on('tool_execution_end', e => { r.planning.inFlight.delete(e.toolCallId); });
  pi.on('tool_result', async (e, ctx) => {
    if (!r.ready || r.tools.has(e.toolName)) return;
    const result = await r.runHook(
      e.isError ? 'PostToolUseFailure' : 'PostToolUse',
      { tool_name: e.toolName, tool_input: e.input, tool_response: e.content },
      ctx,
    );
    if (result.context.length) {
      return { content: [...e.content, ...result.context.map(text => ({ type: 'text' as const, text }))] };
    }
  });

  pi.on('input', async (e, ctx) => {
    if (!r.ready) return;
    await r.reload(ctx);
    if (!r.ready) return;
    const outcome = await r.runHook('UserPromptSubmit', { prompt: e.text }, ctx);
    if (outcome.deny) {
      r.message(outcome.deny);
      return { action: 'handled' as const };
    }
    if (outcome.context.length) {
      return { action: 'transform' as const, text: e.text + '\n' + outcome.context.join('\n'), images: e.images };
    }
  });

  registerPlanning(r);

  return r;
}

export default function (pi: ExtensionAPI): void {
  installGovernance(pi);
}
