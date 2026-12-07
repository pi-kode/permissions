import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { initTheme } from '@earendil-works/pi-coding-agent';
import { getCapabilities, setCapabilities } from '@earendil-works/pi-tui';
import { decide, shellWords, withoutRedundantCd } from '../lib/src/extensions/policy.ts';
import install from '../lib/src/features/permissions.ts';
import { loadConfig } from '../lib/src/runtime/config.ts';
import { initialState, restoreState } from '../lib/src/runtime/governance.ts';
import { harness } from './helper.ts';

const config: any = { permissions: { allow: ['Bash(npm test:*)'], ask: [], deny: [] }, hooks: {} };

test('shell prefix grammar accepts simple arguments and rejects compound/expansion escapes', async () => {
  assert.deepEqual(shellWords(`npm test 'literal value'`), ['npm', 'test', 'literal value']);
  assert.equal((await decide('Bash', { command: 'npm test -- --run' }, 'safe', config, '/tmp')).action, 'allow');
  for (const command of [
    'npm test; touch x',
    'npm test && sh',
    'npm test $(touch x)',
    'npm test `id`',
    'npm test > x',
    'npm test\nsh',
    'env npm test',
  ]) {
    assert.equal((await decide('Bash', { command }, 'safe', config, '/tmp')).action, 'ask', command);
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

test('selectable modes enforce safe defaults, per-call approval and full access', async () => {
  const c: any = { permissions: { allow: ['Bash'], ask: ['Write'], deny: ['Edit'] } };
  assert.equal((await decide('Read', { file_path: '/tmp/example' }, 'safe', c, '/tmp')).action, 'allow');
  assert.equal((await decide('Write', { file_path: '/tmp/example' }, 'safe', config, '/tmp')).action, 'ask');
  assert.equal((await decide('Bash', { command: 'echo hi' }, 'ask', c, '/tmp')).action, 'ask');
  assert.equal((await decide('Read', {}, 'ask', c, '/tmp')).action, 'ask');
  assert.equal((await decide('Write', {}, 'fullAccess', c, '/tmp')).action, 'allow');
  for (const mode of ['safe', 'ask', 'fullAccess'] as const) {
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

test('a redundant cd into the working directory matches rules like the bare command', async () => {
  assert.equal(withoutRedundantCd('cd /tmp && npm test -- --run', '/tmp'), 'npm test -- --run');
  assert.equal(withoutRedundantCd('cd /tmp/../tmp && npm test', '/tmp'), 'npm test');
  assert.equal(withoutRedundantCd('cd /tmp/sub && npm test', '/tmp'), undefined);
  assert.equal(withoutRedundantCd('cd "$PWD" && npm test', '/tmp'), undefined);
  assert.equal((await decide('Bash', { command: 'cd /tmp && npm test -- --run' }, 'safe', config, '/tmp')).action, 'allow');
  const denyConfig: any = { permissions: { allow: [], ask: [], deny: ['Bash(rm -rf:*)'] }, hooks: {} };
  assert.equal((await decide('Bash', { command: 'cd /tmp && rm -rf x' }, 'safe', denyConfig, '/tmp')).action, 'deny');
  assert.equal((await decide('Bash', { command: 'cd /tmp && npm test; touch x' }, 'safe', config, '/tmp')).action, 'ask');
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

test('initial mode is safe, legacy default mode is normalized on restore and rejected as an explicit mode', async t => {
  assert.equal(initialState().mode, 'safe');
  assert.equal(
    restoreState([
      {
        type: 'custom',
        customType: 'code-compat:state',
        data: { version: 1, mode: 'default', plan: { path: '/tmp/plan.md', previousMode: 'default', status: 'draft' } },
      },
    ]).mode,
    'safe',
  );
  assert.equal(
    restoreState([
      {
        type: 'custom',
        customType: 'code-compat:state',
        data: { version: 1, mode: 'plan', plan: { path: '/tmp/plan.md', previousMode: 'default', status: 'draft' } },
      },
    ]).plan?.previousMode,
    'safe',
  );
  const h = await harness(install);
  t.after(() => h.close());
  assert.equal(h.runtime.state.mode, 'safe');
  await assert.rejects(h.commands.get('permissions').handler('mode default', h.ctx), /Use safe, ask or fullAccess/);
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
});

const sourceEdit = { toolName: 'write', input: { path: 'source.ts', content: 'changed' } };
const acceptSafe = 'Approve and continue in Safe';

async function draft(h: Awaited<ReturnType<typeof harness>>, body = '## Objective\nVerify the project') {
  const result = await h.call('EnterPlanMode', {});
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

test('command, tool and configured startup share entry; re-entry keeps the draft but a new task gets a new one', async t => {
  const h = await harness(install);
  t.after(() => h.close());
  h.runtime.config.permissions.defaultMode = 'plan';
  await h.emit('session_start');
  const first = h.runtime.state.plan;
  assert.equal(first.previousMode, 'safe');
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
  assert.equal(h.runtime.state.mode, 'safe');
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
  const leave = 'Leave without approving (restore Safe)';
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
  assert.equal(h.runtime.state.mode, 'safe');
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
    version: 1, mode: 'plan', plan: { path: await realpath(legacy), status: 'rejected', previousMode: 'safe' },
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
  assert.equal(h.runtime.state.mode, 'safe');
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

test('feedback and editor changes require fresh approval; Safe resumes with the reviewed snapshot', async t => {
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
    assert.ok(title.includes('Edits and shell remain subject to your permission rules'));
    assert.equal(options[0], 'Keep planning');
    return acceptSafe;
  };
  const result = await h.call('ExitPlanMode', {});
  assert.equal(result.details.approved, true);
  assert.ok(result.content[0].text.endsWith(body));
  const approved = h.runtime.state.plan.approvedRevision;
  assert.equal(h.entries.at(-1).data.mode, 'safe');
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
    let completed = false;
    const panel = factory({ terminal, requestRender() {} }, {}, {
      matches: (data: string, key: string) => matching[data] === key,
    }, (answer: string | undefined) => { completed = true; resolve(answer); });
    const render = (width = 80) => {
      const lines = panel.render(width);
      assert.ok(lines.length <= terminal.rows);
      return lines.join('\n');
    };
    const initial = render();
    assert.ok(initial.includes('› Keep planning'));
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
    for (let i = 0; i < 10; i++) {
      panel.handleInput('pgdown');
      render(60);
    }
    panel.handleInput('\t');
    panel.handleInput('\t');
    const lastPage = render(60);
    assert.ok(lastPage.includes('Plan step 100'));
    assert.ok(lastPage.includes('› Approve and continue in Safe'));
    terminal.rows = 6;
    panel.handleInput('\r');
    assert.equal(completed, false, 'resize invalidates the previously visible approval');
    assert.match(render(60), /Resize the terminal/);
    panel.handleInput('\r');
    assert.equal(completed, false, 'approval is unavailable while controls do not fit');
    terminal.rows = 14;
    assert.match(render(60), /› Approve and continue in Safe/);
    panel.handleInput('\x1b');
    panel.dispose();
  });
  assert.equal((await h.call('ExitPlanMode', {})).details.approved, false);
  assert.equal(await readFile(path, 'utf8'), body);
  assert.equal((await h.emit('tool_call', sourceEdit))[0].block, true);
});
