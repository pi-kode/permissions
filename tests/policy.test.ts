import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initTheme } from '@earendil-works/pi-coding-agent';
import { getCapabilities, setCapabilities } from '@earendil-works/pi-tui';
import { decide, shellWords, withoutRedundantCd } from '../lib/src/extensions/policy.ts';
import install from '../lib/src/features/permissions.ts';
import { loadConfig } from '../lib/src/runtime/config.ts';
import { initialState, restoreState } from '../lib/src/runtime/governance.ts';
import { hash } from '../lib/src/runtime/utils.ts';
import { harness } from './helper.ts';

const config: any = { permissions: { allow: ['Bash(npm test:*)'], ask: [], deny: [] }, hooks: {} };

test('shell prefix grammar accepts simple arguments and rejects compound/expansion escapes', async () => {
  assert.deepEqual(shellWords(`npm test 'literal value'`), ['npm', 'test', 'literal value']);
  assert.equal((await decide('Bash', { command: 'npm test -- --run' }, 'auto-accept', config, '/tmp')).action, 'allow');
  for (const command of [
    'npm test; touch x',
    'npm test && sh',
    'npm test $(touch x)',
    'npm test `id`',
    'npm test > x',
    'npm test\nsh',
    'env npm test',
  ]) {
    assert.equal((await decide('Bash', { command }, 'auto-accept', config, '/tmp')).action, 'ask', command);
  }
});

test('TaskRun shares Bash deny rules and plan mode rejects shell jobs', async () => {
  const c: any = { permissions: { allow: ['TaskRun'], ask: [], deny: ['Bash'] } };
  assert.equal((await decide('TaskRun', { command: 'echo hi' }, 'bypassPermissions', c, '/tmp')).action, 'deny');
  assert.equal((await decide('TaskRun', { command: 'echo hi' }, 'plan', config, '/tmp')).action, 'deny');
});

test('native approvals bind session grants to exact inputs and current policy', async t => {
  const h = await harness(install);
  t.after(() => h.close());
  h.answers.push('Allow this exact call for session');
  const call = { toolName: 'bash', input: { command: 'echo one' } };
  await h.emit('tool_call', call);
  assert.ok(h.entries.some(e => e.customType === 'pk:permission-grant'));
  h.ctx.hasUI = false;
  assert.equal((await h.emit('tool_call', call))[0], undefined);
  assert.equal((await h.emit('tool_call', { ...call, input: { command: 'echo two' } }))[0].block, true);
});

test('auto-accept restores exact-call grants created under the old safe ID', async t => {
  const h = await harness(install);
  t.after(() => h.close());
  const call = { toolName: 'bash', input: { command: 'echo one' } };
  const rules = { allow: [], ask: [], deny: [] };
  h.runtime.config.permissions = { ...rules, defaultMode: 'auto-accept' };
  const legacyFingerprint = JSON.stringify({ ...rules, defaultMode: 'safe' });
  const key = hash(JSON.stringify([call.toolName, hash(JSON.stringify(call.input)), undefined, legacyFingerprint, 'safe']));
  h.pi.appendEntry('code-compat:state', { version: 1, mode: 'safe' });
  h.pi.appendEntry('pk:permission-grant', { key });
  await h.emit('session_start');
  h.ctx.hasUI = false;
  assert.equal((await h.emit('tool_call', call))[0], undefined);
  assert.equal((await h.emit('tool_call', { ...call, input: { command: 'echo two' } }))[0].block, true);
});

test('selectable modes enforce safe defaults, per-call approval and full access', async () => {
  const c: any = { permissions: { allow: ['Bash'], ask: ['Write'], deny: ['Edit'] } };
  assert.equal((await decide('Read', { file_path: '/tmp/example' }, 'auto-accept', c, '/tmp')).action, 'allow');
  assert.equal((await decide('Write', { file_path: '/tmp/example' }, 'auto-accept', config, '/tmp')).action, 'ask');
  assert.equal((await decide('Bash', { command: 'echo hi' }, 'ask', c, '/tmp')).action, 'ask');
  assert.equal((await decide('Read', {}, 'ask', c, '/tmp')).action, 'ask');
  assert.equal((await decide('Write', {}, 'fullAccess', c, '/tmp')).action, 'allow');
  for (const mode of ['auto-accept', 'ask', 'fullAccess'] as const) {
    assert.equal((await decide('Edit', {}, mode, c, '/tmp')).action, 'deny');
  }
});

test('mode picker persists selection and Ask Everything never reuses grants', async t => {
  const h = await harness(install);
  t.after(() => h.close());
  h.answers.push('Ask Everything — approve every tool call');
  await h.commands.get('permissions').handler('', h.ctx);
  assert.equal(h.runtime.state.mode, 'ask');
  assert.ok(h.entries.some(e => e.customType === 'code-compat:state' && e.data.mode === 'ask'));
  await h.emit('tool_call', { toolName: 'read', input: { path: 'example' } });
  h.ctx.hasUI = false;
  assert.equal((await h.emit('tool_call', { toolName: 'read', input: { path: 'example' } }))[0].block, true);
  h.ctx.hasUI = true;
  h.runtime.state.mode = 'plan';
  await assert.rejects(h.commands.get('permissions').handler('mode fullAccess', h.ctx), /ExitPlanMode/);
});

test('Accept Edits is selectable and honors workspace boundaries and explicit rules', async t => {
  const h = await harness(install);
  t.after(() => h.close());
  const messages: string[] = [];
  h.pi.sendMessage = ({ content }: { content: string }) => messages.push(content);
  const command = h.commands.get('permissions');
  await command.handler('status', h.ctx);
  assert.match(messages.at(-1)!, /^mode: Auto Accept \(auto-accept\)$/m);
  h.answers.push('Accept Edits — allow workspace reads and edits; ask before shell commands');
  await command.handler('', h.ctx);
  assert.equal(restoreState(h.entries).mode, 'acceptEdits');
  assert.match(messages.at(-1)!, /^mode: Accept Edits \(acceptEdits\)/);

  const outside = await mkdtemp(join(tmpdir(), 'pi-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await symlink(outside, join(h.root, 'outside'));
  h.ctx.hasUI = false;
  h.runtime.config.permissions.allow = ['Bash(npm test)'];
  h.runtime.config.permissions.ask = ['Edit(review.ts)'];
  h.runtime.config.permissions.deny = ['Write(blocked.ts)'];
  const call = async (toolName: string, input: object) => (await h.emit('tool_call', { toolName, input }))[0];
  assert.equal(await call('read', { path: 'source.ts' }), undefined);
  assert.equal(await call('write', { path: 'new.ts' }), undefined);
  assert.equal(await call('edit', { path: 'source.ts' }), undefined);
  assert.equal(await call('NotebookEdit', { notebook_path: 'example.ipynb' }), undefined);
  assert.equal(await call('bash', { command: 'npm test' }), undefined);
  for (const [toolName, input] of [
    ['write', { path: 'outside/new.ts' }],
    ['edit', { path: 'review.ts' }],
    ['bash', { command: 'git status' }],
    ['bash', { command: 'npm test; echo extra' }],
  ] as const) assert.match((await call(toolName, input)).reason, /Approval requires TUI\/RPC UI/);
  assert.match((await call('write', { path: 'blocked.ts' })).reason, /^deny rule:/);
});

test('a redundant cd into the working directory matches rules like the bare command', async () => {
  assert.equal(withoutRedundantCd('cd /tmp && npm test -- --run', '/tmp'), 'npm test -- --run');
  assert.equal(withoutRedundantCd('cd /tmp/../tmp && npm test', '/tmp'), 'npm test');
  assert.equal(withoutRedundantCd('cd /tmp/sub && npm test', '/tmp'), undefined);
  assert.equal(withoutRedundantCd('cd "$PWD" && npm test', '/tmp'), undefined);
  assert.equal((await decide('Bash', { command: 'cd /tmp && npm test -- --run' }, 'auto-accept', config, '/tmp')).action, 'allow');
  const denyConfig: any = { permissions: { allow: [], ask: [], deny: ['Bash(rm -rf:*)'] }, hooks: {} };
  assert.equal((await decide('Bash', { command: 'cd /tmp && rm -rf x' }, 'auto-accept', denyConfig, '/tmp')).action, 'deny');
  assert.equal((await decide('Bash', { command: 'cd /tmp && npm test; touch x' }, 'auto-accept', config, '/tmp')).action, 'ask');
});

test('session wildcards ignore a redundant cd prefix', async t => {
  const h = await harness(install);
  t.after(() => h.close());
  h.answers.push('Allow Bash(echo:*) for session');
  const prefix = `cd '${h.ctx.cwd}' && `;
  await h.emit('tool_call', { toolName: 'bash', input: { command: prefix + 'echo hello world' } });
  assert.ok(h.entries.some(e => e.customType === 'pk:permission-rule' && e.data.rule === 'Bash(echo:*)'));
  h.ctx.hasUI = false;
  assert.equal((await h.emit('tool_call', { toolName: 'bash', input: { command: prefix + 'echo again' } }))[0], undefined);
  assert.equal((await h.emit('tool_call', { toolName: 'bash', input: { command: 'rm -rf x' } }))[0].block, true);
});

test('wildcard session rules approve matching prefixes without touching policy files', async t => {
  const h = await harness(install);
  t.after(() => h.close());
  h.answers.push('Allow Bash(echo:*) for session');
  await h.emit('tool_call', { toolName: 'bash', input: { command: 'echo hello world' } });
  assert.ok(h.entries.some(e => e.customType === 'pk:permission-rule' && e.data.rule === 'Bash(echo:*)'));
  h.ctx.hasUI = false;
  assert.equal((await h.emit('tool_call', { toolName: 'bash', input: { command: 'echo again' } }))[0], undefined);
  assert.equal((await h.emit('tool_call', { toolName: 'bash', input: { command: 'rm -rf x' } }))[0].block, true);
});

test('auto-accept is the canonical default and legacy modes restore compatibly', async t => {
  assert.equal(initialState().mode, 'auto-accept');
  assert.equal(
    restoreState([
      {
        type: 'custom',
        customType: 'code-compat:state',
        data: { version: 1, mode: 'default', plan: { path: '/tmp/plan.md', previousMode: 'default', status: 'draft' } },
      },
    ]).mode,
    'auto-accept',
  );
  assert.equal(
    restoreState([
      {
        type: 'custom',
        customType: 'code-compat:state',
        data: { version: 1, mode: 'plan', plan: { path: '/tmp/plan.md', previousMode: 'safe', status: 'draft' } },
      },
    ]).plan?.previousMode,
    'auto-accept',
  );
  const h = await harness(install);
  t.after(() => h.close());
  assert.equal(h.runtime.state.mode, 'auto-accept');
  await assert.rejects(h.commands.get('permissions').handler('mode default', h.ctx), /Use \/permissions mode auto-accept\|ask\|acceptEdits\|fullAccess\|plan/);
  await h.commands.get('permissions').handler('mode safe', h.ctx);
  assert.equal(h.entries.at(-1).data.mode, 'auto-accept');
  assert.equal(restoreState([{ ...h.entries.at(-1), data: { version: 1, mode: 'safe' } }]).mode, 'auto-accept');
});

test('permissions load from and save to .pi directory instead of .claude', async t => {
  const h = await harness(install);
  t.after(() => h.close());
  await h.commands.get('permissions').handler('allow Bash(ls:*)', h.ctx);
  const saved = JSON.parse(await readFile(join(h.root, '.pi/settings.local.json'), 'utf8'));
  assert.deepEqual(saved.permissions.allow, ['Bash(ls:*)']);

  const home = join(h.root, 'home');
  await mkdir(join(home, '.pi'), { recursive: true });
  await writeFile(join(home, '.pi/settings.json'), JSON.stringify({ permissions: { defaultMode: 'ask' } }));
  const loaded = await loadConfig(h.root, true, home);
  assert.equal(loaded.permissions.defaultMode, 'ask');
  assert.deepEqual(loaded.permissions.allow, ['Bash(ls:*)']);
  for (const defaultMode of ['safe', 'auto-accept']) {
    await writeFile(join(home, '.pi/settings.json'), JSON.stringify({ permissions: { defaultMode } }));
    assert.equal((await loadConfig(h.root, true, home)).permissions.defaultMode, 'auto-accept');
  }
});

const sourceEdit = { toolName: 'write', input: { path: 'source.ts', content: 'changed' } };
const acceptSafe = 'Approve and continue in Auto Accept';

async function draft(h: Awaited<ReturnType<typeof harness>>, body = '## Objective\nVerify the project') {
  const select = h.ctx.ui.select;
  h.ctx.ui.select = async (title: string, options: string[]) => {
    if (title.startsWith('Would you like to start a plan?')) {
      const yes = options.find(option => option.startsWith('Yes, start a plan'));
      assert.ok(yes, `plan start prompt should offer a Yes option: ${options.join(', ')}`);
      return yes;
    }
    return select(title, options);
  };
  let result;
  try {
    result = await h.call('EnterPlanMode', {});
  } finally {
    h.ctx.ui.select = select;
  }
  const { path, planId } = result.details.plan;
  await writeFile(path, body);
  return { path, planId, body };
}

function pendingReview(h: Awaited<ReturnType<typeof harness>>) {
  let open!: () => void;
  let respond!: (answer?: string) => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  const answer = new Promise<string | undefined>(resolve => { respond = resolve; });
  h.ctx.ui.select = () => { open(); return answer; };
  const result = h.call('ExitPlanMode', {});
  return { opened, respond, result };
}

test('agent-initiated plan entry always asks first and starts only on yes', async t => {
  const h = await harness(install);
  t.after(() => h.close());
  const original = h.ctx.ui.select;
  let prompted = 0;
  h.ctx.ui.select = async (title: string, options: string[]) => {
    prompted++;
    assert.equal(title, 'Would you like to start a plan?');
    assert.ok(options.some(option => option.startsWith('Yes, start a plan')));
    assert.ok(options.some(option => option.startsWith('No, not now')));
    return options.find(option => option.startsWith('No, not now'));
  };
  const declined = await h.call('EnterPlanMode', {});
  assert.equal(prompted, 1);
  assert.equal(declined.details.started, false);
  assert.match(declined.content[0].text, /chose not to start a plan/);
  assert.equal(h.runtime.state.mode, 'auto-accept');
  assert.equal(h.runtime.state.plan, undefined);
  const tool = h.tools.get('EnterPlanMode');
  const shown = tool.renderResult(declined, { expanded: true }, {}, { isError: false }).render(200).join('\n');
  assert.match(shown, /chose not to start a plan/);
  assert.doesNotMatch(shown, /Plan mode active/);

  h.ctx.ui.select = async (_title: string, options: string[]) => {
    prompted++;
    return options.find(option => option.startsWith('Yes, start a plan'));
  };
  const accepted = await h.call('EnterPlanMode', {});
  assert.ok(accepted.details.plan.path);
  assert.equal(h.runtime.state.mode, 'plan');
  assert.match(accepted.content[0].text, /Plan mode active/);
  assert.equal(prompted, 2);
  h.ctx.ui.select = async () => { throw Error('already in plan mode must not ask again'); };
  assert.deepEqual((await h.call('EnterPlanMode', {})).details.plan, accepted.details.plan);
  assert.equal(prompted, 2);
  h.ctx.ui.select = original;

  const unattended = await harness(install);
  t.after(() => unattended.close());
  unattended.ctx.hasUI = false;
  await assert.rejects(unattended.call('EnterPlanMode', {}), /TUI or RPC UI/);
  assert.equal(unattended.runtime.state.mode, 'auto-accept');
});

test('TUI plan confirmation renders inline bordered options and starts on yes', async t => {
  const h = await harness(install);
  t.after(() => h.close());
  h.ctx.ui.custom = async (factory: any, config: any) => new Promise(resolve => {
    assert.equal(config.overlay, false);
    const matching: Record<string, string> = {
      '\x1b[B': 'tui.select.down', '\x1b[A': 'tui.select.up', '\r': 'tui.input.submit',
    };
    const terminal = { rows: 24, columns: 80 };
    const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
    let finished = false;
    const panel = factory({ terminal, requestRender() {} }, theme, {
      matches: (data: string, key: string) => matching[data] === key,
    }, (answer: unknown) => { finished = true; resolve(answer); });
    const screen = () => panel.render(78).join('\n');
    const initial = screen();
    assert.match(initial, /Would you like to start a plan\?/);
    assert.match(initial, /┌─+┐/);
    assert.match(initial, /│ › Yes, start a plan/);
    assert.match(initial, /│   No, not now/);
    assert.match(initial, /Enter Plan mode/);
    panel.handleInput('\x1b[B');
    const moved = screen();
    assert.match(moved, /│   Yes, start a plan/);
    assert.match(moved, /│ › No, not now/);
    panel.handleInput('\x1b[A');
    assert.match(screen(), /│ › Yes, start a plan/);
    panel.handleInput('\r');
    assert.equal(finished, true);
  });
  const result = await h.call('EnterPlanMode', {});
  assert.ok(result.details.plan?.path);
  assert.equal(h.runtime.state.mode, 'plan');
});

test('AskUserQuestion renders inline bordered options in the TUI', async t => {
  const h = await harness(install);
  t.after(() => h.close());
  h.ctx.ui.custom = async (factory: any, config: any) => new Promise(resolve => {
    assert.equal(config.overlay, false);
    const terminal = { rows: 24, columns: 80 };
    const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
    const matching: Record<string, string> = {
      '\x1b[B': 'tui.select.down', '\r': 'tui.input.submit',
    };
    const panel = factory({ terminal, requestRender() {} }, theme, {
      matches: (data: string, key: string) => matching[data] === key,
    }, resolve);
    const screen = panel.render(78).join('\n');
    assert.match(screen, /Choose scope\?/);
    assert.match(screen, /│ › Option A/);
    assert.match(screen, /│   Option B/);
    panel.handleInput('\x1b[B');
    panel.handleInput('\r');
  });
  const result = await h.call('AskUserQuestion', {
    questions: [{
      question: 'Choose scope?',
      header: 'Scope',
      options: [
        { label: 'Option A', description: 'First choice' },
        { label: 'Option B', description: 'Second choice' },
      ],
    }],
  });
  assert.equal(result.details.answers['Choose scope?'], 'Option B: Second choice');
});

test('command, tool and configured startup share entry; re-entry keeps the draft but a new task gets a new one', async t => {
  const h = await harness(install);
  t.after(() => h.close());
  h.runtime.config.permissions.defaultMode = 'plan';
  await h.emit('session_start');
  const first = h.runtime.state.plan;
  assert.equal(first.previousMode, 'auto-accept');
  assert.ok(first.planId);
  assert.equal(h.runtime.state.mode, 'plan');
  await h.commands.get('plan').handler('', h.ctx);
  assert.deepEqual(h.prompts, []);
  assert.deepEqual((await h.call('EnterPlanMode', {})).details.plan, first);
  await assert.rejects(h.call('ExitPlanMode', {}), /non-empty plan/);
  await writeFile(first.path, 'First plan');
  h.answers.push(acceptSafe);
  await h.call('ExitPlanMode', {});
  await h.commands.get('plan').handler('  Investigate two files  ', h.ctx);
  assert.deepEqual(h.prompts, ['Investigate two files']);
  assert.equal(h.runtime.state.plan.task, 'Investigate two files');
  assert.notEqual(h.runtime.state.plan.path, first.path);
  assert.notEqual(h.runtime.state.plan.planId, first.planId);
  await assert.rejects(readFile(h.runtime.state.plan.path), { code: 'ENOENT' });
  await assert.rejects(h.commands.get('permissions').handler('mode fullAccess', h.ctx), /ExitPlanMode/);
});

test('/plan enters quietly and /plan-path reveals the full draft path only on request', async t => {
  const h = await harness(install);
  t.after(() => h.close());
  const notices: string[] = [];
  const widgets: string[][] = [];
  h.ctx.ui.notify = (message: string) => notices.push(message);
  h.ctx.ui.setWidget = (_key: string, lines?: string[]) => { if (lines) widgets.push(lines); };
  await h.commands.get('plan-path').handler('', h.ctx);
  assert.match(notices[0], /No plan draft/);
  await h.commands.get('plan').handler('', h.ctx);
  const path = h.runtime.state.plan.path;
  assert.equal(h.runtime.state.mode, 'plan');
  assert.deepEqual(h.prompts, []);
  assert.match(notices[1], /\/plan-path/);
  assert.ok(widgets.length > 0);
  assert.ok(![...notices, ...widgets.flat()].some(line => line.includes(path)));
  const [before] = await h.emit('before_agent_start');
  assert.equal(before.message.display, false);
  assert.ok(before.message.content.includes(path));
  const result = await h.call('EnterPlanMode', {});
  assert.ok(result.content[0].text.includes(path));
  const tool = h.tools.get('EnterPlanMode');
  const shown = tool.renderResult(result, { expanded: true }, {}, { isError: false }).render(200).join('\n');
  assert.match(shown, /\/plan-path/);
  assert.ok(!shown.includes(path));
  await h.commands.get('plan-path').handler('', h.ctx);
  assert.equal(notices.at(-1), path);
});

test('/plan approves the reviewed revision without starting a turn', async t => {
  const h = await harness(install);
  t.after(() => h.close());
  const { path, body } = await draft(h);
  const messages: any[] = [];
  h.pi.sendMessage = (...args: any[]) => messages.push(args);
  h.answers.push(acceptSafe);
  await h.commands.get('plan').handler('', h.ctx);
  assert.equal(h.runtime.state.mode, 'auto-accept');
  assert.equal(h.runtime.state.plan.status, 'approved');
  assert.equal(await readFile(h.runtime.state.plan.approvedRevision.path, 'utf8'), body);
  assert.equal(await readFile(path, 'utf8'), body);
  assert.deepEqual(h.prompts, []);
  assert.equal(messages.length, 1);
  assert.equal(messages[0][0].display, false);
  assert.ok(messages[0][0].content.endsWith(body));
  assert.notEqual(messages[0][1]?.triggerTurn, true);
});

test('/plan explicitly leaves without approving; ExitPlanMode cannot make that choice', async t => {
  const h = await harness(install);
  t.after(() => h.close());
  await h.commands.get('permissions').handler('mode ask', h.ctx);
  const { path, body } = await draft(h);
  const leave = 'Leave without approving (restore Ask Everything)';
  h.ctx.ui.select = async (_question: string, options: string[]) => {
    assert.ok(!options.includes(leave));
    return leave; // A spoofed/unlisted answer cannot exit through the tool.
  };
  assert.equal((await h.call('ExitPlanMode', {})).details.approved, false);
  assert.equal(h.runtime.state.mode, 'plan');
  h.ctx.ui.select = async () => undefined;
  await h.commands.get('plan').handler('', h.ctx);
  assert.equal(h.runtime.state.mode, 'plan');
  h.ctx.ui.select = async (_question: string, options: string[]) => {
    assert.equal(options[0], 'Keep planning');
    assert.ok(options.includes(leave));
    return leave;
  };
  await h.commands.get('plan').handler('', h.ctx);
  assert.equal(h.runtime.state.mode, 'ask');
  assert.equal(h.runtime.state.plan.status, 'rejected');
  assert.equal(h.runtime.state.plan.approvedRevision, undefined);
  assert.equal(await readFile(path, 'utf8'), body);
  assert.deepEqual(h.prompts, []);
});

test('/plan can leave before a draft is written but ignores late answers after a branch change', async t => {
  const h = await harness(install);
  t.after(() => h.close());
  const command = h.commands.get('plan');
  const leave = 'Leave without approving (restore Auto Accept)';
  await command.handler('', h.ctx);
  let finish!: (answer: string) => void;
  let opened!: () => void;
  const dialogOpened = new Promise<void>(resolve => { opened = resolve; });
  h.ctx.ui.select = (_question: string, options: string[]) => new Promise<string>(resolve => {
    assert.deepEqual(options, ['Keep planning', leave]);
    finish = resolve;
    opened();
  });
  const stale = command.handler('', h.ctx);
  await dialogOpened;
  await h.emit('session_tree');
  finish(leave);
  await stale;
  assert.equal(h.runtime.state.mode, 'plan');
  h.ctx.ui.select = async () => leave;
  await command.handler('', h.ctx);
  assert.equal(h.runtime.state.mode, 'auto-accept');
  assert.equal(h.runtime.state.plan.approvedRevision, undefined);
  await assert.rejects(readFile(h.runtime.state.plan.path), { code: 'ENOENT' });
});

test('the mode picker enters planning without sending a prompt', async t => {
  const h = await harness(install);
  t.after(() => h.close());
  h.answers.push('Plan — source edits and shell blocked');
  await h.commands.get('permissions').handler('', h.ctx);
  assert.ok(h.runtime.state.plan.planId);
  assert.equal(h.runtime.state.mode, 'plan');
  assert.deepEqual(h.prompts, []);
});

test('legacy drafts migrate and tree navigation isolates inherited draft writes', async t => {
  const h = await harness(install);
  t.after(() => h.close());
  const legacy = join(h.runtime.store, 'plans', 'plan.md');
  await mkdir(join(h.runtime.store, 'plans'), { recursive: true });
  await writeFile(legacy, 'legacy draft');
  h.pi.appendEntry('code-compat:state', {
    version: 1, mode: 'plan', plan: { path: await realpath(legacy), status: 'rejected', previousMode: 'auto-accept' },
  });
  await h.emit('session_start');
  const original = h.runtime.state.plan;
  assert.equal(original.status, 'draft');
  assert.notEqual(original.path, legacy);
  assert.equal(await readFile(original.path, 'utf8'), 'legacy draft');
  await h.emit('session_tree');
  const branch = h.runtime.state.plan;
  assert.equal(branch.planId, original.planId);
  assert.notEqual(branch.path, original.path);
  assert.equal(await readFile(branch.path, 'utf8'), 'legacy draft');
  await writeFile(branch.path, 'new branch draft');
  assert.equal(await readFile(original.path, 'utf8'), 'legacy draft');
  assert.equal((await h.emit('tool_call', { toolName: 'Write', input: { file_path: original.path } }))[0].block, true);
  await h.emit('session_start');
  assert.equal(h.runtime.state.plan.path, branch.path);
  assert.equal(h.runtime.state.mode, 'plan');
});

test('dispatch allows only draft writes, approved read roles and workflow, and skips executable hooks', async t => {
  const h = await harness(install);
  t.after(() => h.close());
  const { path } = await draft(h);
  h.runtime.config.permissions.allow = ['Write', 'Edit', 'Bash', 'TaskRun', 'Agent', 'Mystery'];
  h.runtime.config.permissions.deny = ['Read(secret.md)', 'grep(secret.md)'];
  const assertCall = async (toolName: string, input: object, blocked: boolean) =>
    assert.equal(!!(await h.emit('tool_call', { toolName, input }))[0]?.block, blocked, toolName);
  h.runtime.hooks.run = () => { throw Error('Hooks must not launch during planning'); };
  for (const [tool, input] of [
    ['write', { path }], ['edit', { path }], ['Write', { file_path: path }], ['Edit', { file_path: path }],
    ['read', { path }], ['Read', { file_path: path }], ['TaskCreate', {}],
    ['Agent', { subagent_type: 'Explore' }], ['AgentBatch', { agents: [{ subagent_type: 'Plan' }] }],
  ] as const) await assertCall(tool, input, false);
  const alias = join(h.root, 'alias.md');
  await symlink(path, alias);
  for (const [tool, input] of [
    ['write', sourceEdit.input], ['Write', { file_path: alias }], ['Write', { file_path: 'source.ts' }],
    ['write', { file_path: path, path: 'source.ts' }], ['Read', { file_path: 'secret.md' }],
    ['read', { path: 'secret.md' }], ['grep', { path: 'secret.md' }], ['bash', { command: 'ls' }],
    ['TaskRun', { command: 'ls' }], ['Mystery', {}], ['Agent', { subagent_type: 'general-purpose' }],
    ['AgentBatch', { agents: [{ subagent_type: 'Plan' }, { subagent_type: 'general-purpose' }] }],
  ] as const) await assertCall(tool, input, true);
  await assert.rejects(h.call('Agent', { subagent_type: 'general-purpose', prompt: 'make edits' }), /Plan mode permits only/);
  assert.equal((await h.emit('user_bash'))[0].result.exitCode, 1);
  await h.emit('input', { text: 'keep investigating' });
  await h.emit('tool_result', { toolName: 'Read' });
  await h.emit('agent_before_settle');
  await rm(path);
  await symlink(join(h.root, 'missing-source.ts'), path);
  await assertCall('write', { path }, true);
  await assertCall('Write', { file_path: path }, true);
  await assert.rejects(h.call('ExitPlanMode', {}), /private regular file/);
});

test('entry and review wait for in-flight writes and entry rejects running background jobs', async t => {
  const h = await harness(install);
  t.after(() => h.close());
  h.runtime.config.permissions.allow = ['Write'];
  assert.equal((await h.emit('tool_call', { ...sourceEdit, toolCallId: 'source' }))[0], undefined);
  await assert.rejects(h.call('EnterPlanMode', {}), /active tools/);
  await h.emit('tool_execution_end', { toolCallId: 'source' });
  const jobs = join(h.runtime.store, 'jobs');
  await mkdir(jobs, { recursive: true });
  const job = join(jobs, `${randomUUID()}.json`);
  await writeFile(job, JSON.stringify({ status: 'running' }));
  await assert.rejects(h.call('EnterPlanMode', {}), /background job/);
  assert.equal(h.runtime.state.mode, 'auto-accept');
  await writeFile(job, JSON.stringify({ status: 'completed' }));
  const { path } = await draft(h);
  const edit = { toolName: 'Edit', toolCallId: 'draft', input: { file_path: path } };
  assert.equal((await h.emit('tool_call', edit))[0], undefined);
  await assert.rejects(h.call('ExitPlanMode', {}), /plan writes to finish/);
  await h.emit('tool_execution_end', { toolCallId: 'draft' });
  const pending = pendingReview(h);
  await pending.opened;
  assert.equal((await h.emit('tool_call', edit))[0].block, true);
  assert.equal((await h.emit('tool_call', sourceEdit))[0].block, true);
  await assert.rejects(h.call('ExitPlanMode', {}), /already open/);
  pending.respond();
  assert.equal((await pending.result).details.approved, false);
  assert.equal((await h.emit('tool_call', sourceEdit))[0].block, true);
});

test('feedback and editor changes require fresh approval; Auto Accept resumes with the reviewed snapshot', async t => {
  const h = await harness(install);
  t.after(() => h.close());
  await h.commands.get('plan').handler('Inspect two files', h.ctx);
  const path = h.runtime.state.plan.path;
  for (const file of ['one.ts', 'two.ts']) {
    assert.equal((await h.emit('tool_call', { toolName: 'read', input: { path: file } }))[0], undefined);
  }
  await writeFile(path, 'Initial proposal');
  h.ctx.ui.input = async () => 'Please add verification';
  h.answers.push('Keep planning');
  assert.equal((await h.call('ExitPlanMode', {})).details.feedback, 'Please add verification');
  assert.equal((await h.emit('tool_call', sourceEdit))[0].block, true);
  const body = 'Updated proposal\nRun tests';
  h.ctx.ui.editor = async (_title: string, prefill: string) => {
    assert.equal(prefill, 'Initial proposal');
    return body;
  };
  h.answers.push('Edit plan');
  assert.equal((await h.call('ExitPlanMode', {})).details.approved, false);
  assert.equal((await h.emit('tool_call', sourceEdit))[0].block, true);
  assert.equal(await readFile(path, 'utf8'), body);
  h.ctx.ui.select = async (title: string, options: string[]) => {
    assert.ok(title.includes(body));
    assert.ok(title.includes('Workspace reads and selected read-only commands are allowed; other operations need approval.'));
    assert.equal(options[0], 'Keep planning');
    return acceptSafe;
  };
  const result = await h.call('ExitPlanMode', {});
  assert.equal(result.details.approved, true);
  assert.ok(result.content[0].text.endsWith(body));
  const approved = h.runtime.state.plan.approvedRevision;
  assert.equal(h.entries.at(-1).data.mode, 'auto-accept');
  assert.deepEqual(h.entries.at(-1).data.plan.approvedRevision, approved);
  await writeFile(path, 'Unreviewed');
  assert.equal(await readFile(approved.path, 'utf8'), body);
  h.ctx.hasUI = false;
  assert.equal((await h.emit('tool_call', sourceEdit))[0].block, true);
  await assert.rejects(h.call('ExitPlanMode', {}), /Enter plan mode first/);
});

test('only a current explicit approval restores Full Access; failure to persist leaves Plan active', async t => {
  const h = await harness(install);
  t.after(() => h.close());
  await h.commands.get('permissions').handler('mode fullAccess', h.ctx);
  await draft(h);
  h.ctx.ui.select = async (title: string, options: string[]) => {
    assert.ok(title.includes('Full Access: Edits and shell can run without approval'));
    assert.ok(options.includes('Approve and continue in Full Access'));
    return 'Approve and continue in Full Access';
  };
  const append = h.pi.appendEntry;
  h.pi.appendEntry = () => { throw Error('session store write failed'); };
  await assert.rejects(h.call('ExitPlanMode', {}), /session store write failed/);
  assert.equal(h.runtime.state.plan.status, 'draft');
  assert.equal((await h.emit('tool_call', sourceEdit))[0].block, true);
  h.pi.appendEntry = append;
  h.ctx.isIdle = () => false;
  assert.equal((await h.call('ExitPlanMode', {})).details.approved, true);
  assert.equal(h.runtime.state.mode, 'fullAccess');
  assert.match((await h.emit('tool_call', sourceEdit))[0].reason, /next turn/);
  await h.emit('turn_end');
  assert.equal((await h.emit('tool_call', sourceEdit))[0], undefined);
});

test('changed bytes, wrong review identities, absent UI and late responses cannot lift restrictions', async t => {
  const h = await harness(install);
  t.after(() => h.close());
  const { path } = await draft(h);
  const stale = pendingReview(h);
  await stale.opened;
  await writeFile(path, 'Changed while the prompt was open');
  stale.respond(acceptSafe);
  await assert.rejects(stale.result, /Plan changed; review the new version/);
  assert.equal((await h.emit('tool_call', sourceEdit))[0].block, true);
  const review = h.runtime.approvals.review;
  h.runtime.approvals.review = async (_ctx: any, request: any) => ({ ...request, requestId: 'old', decision: 'accept' });
  assert.equal((await h.call('ExitPlanMode', {})).details.approved, false);
  assert.equal((await h.emit('tool_call', sourceEdit))[0].block, true);
  h.runtime.approvals.review = review;
  h.ctx.hasUI = false;
  assert.match((await h.call('ExitPlanMode', {})).content[0].text, /approval required/);
  assert.equal((await h.emit('tool_call', sourceEdit))[0].block, true);
  h.ctx.hasUI = true;
  const disconnected = pendingReview(h);
  await disconnected.opened;
  h.ctx.hasUI = false;
  disconnected.respond(acceptSafe);
  assert.equal((await disconnected.result).details.approved, false);
  assert.equal((await h.emit('tool_call', sourceEdit))[0].block, true);
  h.ctx.hasUI = true;
  const restarted = pendingReview(h);
  await restarted.opened;
  await h.emit('session_start');
  restarted.respond(acceptSafe);
  assert.equal((await restarted.result).details.approved, false);
  assert.equal((await h.emit('tool_call', sourceEdit))[0].block, true);
  const switched = pendingReview(h);
  await switched.opened;
  await h.emit('session_tree');
  switched.respond(acceptSafe);
  assert.equal((await switched.result).details.approved, false);
  assert.notEqual(h.runtime.state.plan.path, path);
  assert.equal((await h.emit('tool_call', sourceEdit))[0].block, true);
});

test('aborting a review invalidates its editor reply without waiting for the editor', async t => {
  const h = await harness(install);
  t.after(() => h.close());
  const { path, body } = await draft(h);
  const controller = new AbortController();
  let editorOpened!: () => void;
  let finishEditor!: (value: string) => void;
  const opened = new Promise<void>(resolve => { editorOpened = resolve; });
  h.ctx.ui.editor = () => new Promise<string>(resolve => { finishEditor = resolve; editorOpened(); });
  h.answers.push('Edit plan');
  const review = h.call('ExitPlanMode', {}, controller.signal);
  await opened;
  controller.abort();
  assert.equal((await review).details.approved, false);
  finishEditor('Unaccepted editor response');
  assert.equal(await readFile(path, 'utf8'), body);
  assert.equal((await h.emit('tool_call', sourceEdit))[0].block, true);
  h.answers.push(acceptSafe);
  assert.equal((await h.call('ExitPlanMode', {})).details.approved, true);
});

test('terminal review renders Markdown, keeps source and actions accessible, and dismisses without approval', async t => {
  const h = await harness(install);
  t.after(() => h.close());
  initTheme('dark');
  const capabilities = getCapabilities();
  setCapabilities({ ...capabilities, hyperlinks: true });
  t.after(() => setCapabilities(capabilities));
  const { path, body } = await draft(h, [
    '# Review objective', '', '### Subsection', '', '**Important** [link](https://example.com)\x1b[2J', '',
    ...Array.from({ length: 100 }, (_, i) => `- Plan step ${i + 1}`),
  ].join('\n'));
  h.ctx.ui.custom = async (factory: any, config: any) => new Promise(resolve => {
    assert.equal(config.overlay, true);
    assert.equal(config.overlayOptions.maxHeight, '100%');
    const matching: Record<string, string> = {
      '\t': 'tui.input.tab', 'pgdown': 'tui.select.pageDown', '\r': 'tui.input.submit',
    };
    const terminal = { rows: 24, columns: 82 };
    const theme = {
      fg: (_color: string, text: string) => text,
      bold: (text: string) => text,
    };
    let completed = false;
    const panel = factory({ terminal, requestRender() {} }, theme, {
      matches: (data: string, key: string) => matching[data] === key,
    }, (answer: string | undefined) => { completed = true; resolve(answer); });
    const render = (width = 80) => {
      const lines = panel.render(width);
      assert.ok(lines.length <= terminal.rows);
      return lines.join('\n');
    };
    const initial = render();
    assert.ok(initial.includes('┌'));
    assert.ok(initial.includes('│ › Keep planning'));
    assert.ok(initial.includes('│   Edit plan'));
    assert.match(initial, /Rendered · Lines/);
    assert.match(initial, /Review objective/);
    assert.match(initial, /Subsection/);
    assert.doesNotMatch(initial, /###/);
    assert.match(initial, /Important/);
    assert.match(initial, /Plan step 1/);
    assert.match(initial, /\\u001b\[2J/);
    assert.doesNotMatch(initial, /# Review objective|\*\*Important\*\*|Plan step 100|\x1b(?:\]8|\[2J)/);
    panel.handleInput('r');
    const source = render();
    assert.match(source, /Source · Lines/);
    assert.match(source, /# Review objective/);
    assert.match(source, /### Subsection/);
    assert.match(source, /\*\*Important\*\* \[link\]\(https:\/\/example\.com\)/);
    assert.doesNotMatch(source, /\x1b/);
    panel.handleInput('r');
    terminal.columns = 62;
    assert.match(render(60), /Rendered · Lines/);
    for (let i = 0; i < 20; i++) {
      panel.handleInput('pgdown');
      render(60);
    }
    panel.handleInput('\t');
    panel.handleInput('\t');
    const lastPage = render(60);
    assert.ok(lastPage.includes('Plan step 100'));
    assert.ok(lastPage.includes('› Approve and continue in Auto Accept'));
    terminal.rows = 6;
    panel.handleInput('\r');
    assert.equal(completed, false, 'resize invalidates the previously visible approval');
    assert.match(render(60), /Resize the terminal/);
    panel.handleInput('\r');
    assert.equal(completed, false, 'approval is unavailable while controls do not fit');
    terminal.rows = 20;
    assert.match(render(60), /│ › Approve and continue in Auto Accept/);
    panel.handleInput('\x1b');
    panel.dispose();
  });
  assert.equal((await h.call('ExitPlanMode', {})).details.approved, false);
  assert.equal(await readFile(path, 'utf8'), body);
  assert.equal((await h.emit('tool_call', sourceEdit))[0].block, true);
});


test('Auto Accept approves non-dangerous shell reads and rejects escapes', async t => {
  const h = await harness(install);
  t.after(() => h.close());
  const outside = await mkdtemp(join(tmpdir(), 'pi-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(join(outside, 'secret.txt'), 'outside');
  await writeFile(join(h.root, 'README.md'), 'hello');
  await writeFile(join(h.root, '.env'), 'TOKEN=1');
  await symlink(join(outside, 'secret.txt'), join(h.root, 'outside-link.txt'));
  await symlink(outside, join(h.root, 'outside-dir'));
  const c: any = { permissions: { allow: [], ask: [], deny: [] }, hooks: {} };
  const action = async (command: string) => (await decide('Bash', { command }, 'auto-accept', c, h.root)).action;
  for (const safe of [
    'ls', 'ls -la', 'ls src', 'cat README.md', 'cat -n README.md', 'head -n 5 README.md',
    'tail -n 20 README.md', 'wc -l README.md', 'pwd', 'git status', 'git diff', 'git diff --stat',
    'git log --oneline -5', 'git show HEAD', 'git blame README.md', 'git branch -a', 'git branch --show-current',
    'cd ' + h.root + ' && ls',
  ]) assert.equal(await action(safe), 'allow', safe);
  for (const unsafe of [
    'cat .env', 'cat .git/config', 'cat ../outside.txt', 'cat /etc/passwd', 'cat outside-link.txt',
    'ls outside-dir', 'ls /etc', 'ls ..', 'cat', 'cat -', 'cat -x README.md', 'head -f README.md',
    'tail -f README.md', 'tail --follow README.md', 'ls; touch x', 'ls && touch x', 'ls | cat', 'ls > out',
    'ls $(pwd)', 'ls \`id\`', 'ls *.ts', 'FOO=1 ls', 'env ls', 'git push', 'git branch -D main',
    'git branch new-branch', 'git -c core.pager=less status', 'git diff --output=/tmp/x',
    'git diff --ext-diff', 'git diff --out=/tmp/x', 'git grep -O x', 'git grep -f/etc/passwd x',
    'git blame --contents=/etc/passwd README.md', 'git diff ../outside.txt', 'git diff /etc/passwd',
    'cd /tmp && ls', 'cat "$(id)"', 'rm -rf x', 'echo hi',
  ]) assert.equal(await action(unsafe), 'ask', unsafe);
});

test('selecting Auto Accept skips prompts for workspace reads and routine Git status calls', async t => {
  const h = await harness(install);
  t.after(() => h.close());
  const outside = await mkdtemp(join(tmpdir(), 'pi-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await mkdir(join(h.root, 'nested repo'));
  await writeFile(join(h.root, 'README.md'), 'hello');
  await writeFile(join(outside, 'outside.txt'), 'outside');
  await symlink(outside, join(h.root, 'outside-link'));
  await h.commands.get('permissions').handler('mode ask', h.ctx);
  await h.commands.get('permissions').handler('mode auto-accept', h.ctx);
  const prompts: string[] = [];
  h.ctx.ui.select = async (title: string) => { prompts.push(title); return 'Deny'; };
  const call = async (toolName: string, input: object) => (await h.emit('tool_call', { toolName, input }))[0];
  for (const [toolName, input] of [
    ['read', { path: 'README.md' }], ['Read', { file_path: join(h.root, 'README.md') }],
    ['bash', { command: 'git status' }], ['Bash', { command: 'git status --short' }],
    ['Bash', { command: `git -C '${h.root}' status --short` }],
    ['Bash', { command: "git --no-pager -C 'nested repo' status --short" }],
  ] as const) assert.equal(await call(toolName, input), undefined, JSON.stringify(input));
  assert.deepEqual(prompts, []);

  assert.equal((await call('Read', { file_path: join(h.root, 'outside-link', 'outside.txt') })).block, true);
  assert.match(prompts.at(-1)!, /outside the workspace/);
  for (const command of [
    'git -C outside-link status', 'git -C .. status', `git -C '${outside}' status`, 'git -C . push',
    'git -C . status; git push', 'git --no-pager -c core.pager=less status',
  ]) assert.equal((await call('Bash', { command })).block, true, command);

  h.runtime.config.permissions.ask = ['Bash(git status)'];
  assert.equal((await call('Bash', { command: 'git --no-pager -C . status' })).block, true);
  assert.match(prompts.at(-1)!, /ask rule: Bash\(git status\)/);
  h.runtime.config.permissions.deny = ['Bash(git status:*)'];
  assert.match((await call('bash', { command: 'git -C . status --short' })).reason, /^deny rule:/);
  h.runtime.config.permissions = { allow: ['Bash(git status:*)'], ask: [], deny: [] };
  assert.equal(await call('Bash', { command: 'git status --short' }), undefined);
  assert.equal((await call('Bash', { command: 'git -C outside-link status' })).block, true);
});

test('Auto Accept never overrides ask/deny rules and Ask Everything still asks for safe commands', async () => {
  const c: any = { permissions: { allow: [], ask: [], deny: ['Bash(git status)'] }, hooks: {} };
  assert.equal((await decide('Bash', { command: 'ls' }, 'ask', c, '/tmp')).action, 'ask');
  assert.equal((await decide('Bash', { command: 'ls' }, 'fullAccess', c, '/tmp')).action, 'allow');
  assert.equal((await decide('Bash', { command: 'ls' }, 'plan', c, '/tmp')).action, 'deny');
  assert.equal((await decide('Bash', { command: 'git status' }, 'auto-accept', c, '/tmp')).action, 'deny');
  const askRule: any = { permissions: { allow: [], ask: ['Bash(ls:*)'], deny: [] }, hooks: {} };
  assert.equal((await decide('Bash', { command: 'ls -la' }, 'auto-accept', askRule, '/tmp')).action, 'ask');
  const allowRule: any = { permissions: { allow: ['Bash(npm test:*)'], ask: [], deny: [] }, hooks: {} };
  assert.equal((await decide('Bash', { command: 'npm test' }, 'auto-accept', allowRule, '/tmp')).action, 'allow');
});

test('/permissions inline searchable menu filters modes and rules, selects modes and inspects rules', async t => {
  const h = await harness(install);
  t.after(() => h.close());
  h.runtime.config.permissions.allow = ['Bash(npm test:*)'];
  h.runtime.config.permissions.deny = ['Bash(rm -rf:*)'];
  const notices: string[] = [];
  h.ctx.ui.notify = (message: string) => notices.push(message);
  const push = (panel: any, text: string) => { for (const ch of text) panel.handleInput(ch); };
  const matching: Record<string, string> = { '\x1b[B': 'tui.select.down', '\x1b[A': 'tui.select.up' };
  h.ctx.ui.custom = async (factory: any, config: any) => new Promise(resolve => {
    assert.equal(config.overlay, false);
    const terminal = { rows: 24, columns: 100 };
    const keys = { matches: (data: string, key: string) => matching[data] === key };
    const panel = factory({ terminal, requestRender() {} }, { fg: (_c: string, s: string) => s }, keys, resolve);
    const initial = panel.render(100).join('\n');
    assert.match(initial, /Auto Accept — allow workspace reads and read-only commands; ask before edits/);
    assert.match(initial, /default/);
    assert.match(initial, /Accept Edits/);
    assert.match(initial, /allow: Bash\(npm test:\*\)/);
    assert.match(initial, /deny: Bash\(rm -rf:\*\)/);
    panel.handleInput('\x1b[B');
    assert.match(panel.render(100).join('\n'), /› Ask Everything/);
    panel.handleInput('\x1b[A');
    assert.match(panel.render(100).join('\n'), /› Auto Accept/);
    push(panel, 'full');
    const filtered = panel.render(100).join('\n');
    assert.match(filtered, /› Full Access/);
    assert.doesNotMatch(filtered, /Auto Accept|npm test/);
    panel.handleInput('\r');
  });
  await h.commands.get('permissions').handler('', h.ctx);
  assert.equal(h.runtime.state.mode, 'fullAccess');
  assert.ok(h.entries.some(e => e.customType === 'code-compat:state' && e.data.mode === 'fullAccess'));

  const h2 = await harness(install);
  t.after(() => h2.close());
  h2.runtime.config.permissions.ask = ['Write(src/**)'];
  const notices2: string[] = [];
  h2.ctx.ui.notify = (message: string) => notices2.push(message);
  h2.answers.push('Allow Bash(echo:*) for session');
  await h2.emit('tool_call', { toolName: 'bash', input: { command: 'echo hello' } });
  h2.ctx.ui.custom = async (factory: any, config: any) => new Promise(resolve => {
    assert.equal(config.overlay, false);
    const terminal = { rows: 8, columns: 80 };
    const panel = factory({ terminal, requestRender() {} }, { fg: (_c: string, s: string) => s }, { matches: () => false }, resolve);
    push(panel, 'src');
    const filtered = panel.render(80).join('\n');
    assert.match(filtered, /ask: Write\(src\/\*\*\)/);
    assert.doesNotMatch(filtered, /Auto Accept|echo/);
    for (let i = 0; i < 3; i++) panel.handleInput('\x7f');
    push(panel, 'echo');
    assert.match(panel.render(80).join('\n'), /session allow: Bash\(echo:\*\)/);
    panel.handleInput('\r');
  });
  await h2.commands.get('permissions').handler('', h2.ctx);
  assert.equal(h2.runtime.state.mode, 'auto-accept');
  assert.ok(notices2.some(message => message === 'session allow rule: Bash(echo:*)'));

  const h3 = await harness(install);
  t.after(() => h3.close());
  await h3.commands.get('permissions').handler('mode fullAccess', h3.ctx);
  h3.runtime.config.permissions.allow = Array.from({ length: 20 }, (_, i) => `Read(file-${i})`);
  h3.ctx.ui.custom = async (factory: any) => new Promise(resolve => {
    const terminal = { rows: 24, columns: 40 };
    const keys = { matches: (data: string, key: string) => data === 'pgdn' && key === 'tui.select.pageDown' };
    const panel = factory({ terminal, requestRender() {} }, { fg: (_c: string, s: string) => s }, keys, resolve);
    assert.equal(panel.render(40).length, 11, 'the inline menu caps its visible items');
    panel.handleInput('pgdn');
    assert.match(panel.render(40).join('\n'), /› allow: Read\(file-3\)/);
    terminal.rows = 5;
    assert.match(panel.render(40).join('\n'), /› allow: Read\(file-3\)/);
    assert.equal(panel.render(40).length, 4, 'height-only resize shrinks the list');
    push(panel, 'no-such-permission');
    const empty = panel.render(40);
    assert.ok(empty.length <= 5);
    assert.match(empty.join('\n'), /No matching permissions/);
    panel.handleInput('\x1b');
  });
  await h3.commands.get('permissions').handler('', h3.ctx);
  assert.equal(h3.runtime.state.mode, 'fullAccess');
});
