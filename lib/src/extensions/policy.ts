import { isAbsolute, matchesGlob, relative, resolve, sep } from 'node:path';
import type { Settings, Mode } from '../runtime/config.ts';
import { canonical, safePlanFile, within } from '../runtime/utils.ts';

export interface Decision {
  action: 'allow' | 'ask' | 'deny';
  reason: string;
}

const readonly = new Set(['Read', 'Glob', 'Grep', 'TaskGet', 'TaskList', 'TaskOutput']);
const workflow = new Set(['EnterPlanMode', 'ExitPlanMode', 'AskUserQuestion', 'TaskCreate', 'TaskUpdate', 'TodoWrite', 'TaskStop']);

export const isPlanWrite = (name: string) => name === 'Write' || name === 'Edit';
export const mayMutate = (name: string) => !readonly.has(name) && !workflow.has(name);

export async function decide(
  name: string,
  input: Record<string, any>,
  mode: Mode,
  config: Settings,
  cwd: string,
  planPath?: string,
  dispatchedName = name,
): Promise<Decision> {
  const originalName = name;
  if (name === 'TaskRun') name = 'Bash';
  if (name === 'AgentBatch') name = 'Agent';
  if (name === 'NotebookEdit') {
    name = 'Edit';
    input = { ...input, file_path: input.notebook_path };
  }
  const readAgent =
    name === 'Agent' &&
    (originalName === 'AgentBatch'
      ? Array.isArray(input.agents) && input.agents.length > 0 && input.agents.every((a: any) => ['Explore', 'Plan'].includes(a?.subagent_type))
      : ['Explore', 'Plan'].includes(input.subagent_type));
  const planWrite = mode === 'plan' && isPlanWrite(originalName) && !!planPath &&
    input.file_path === planPath && await safePlanFile(planPath);
  if (mode === 'plan' && !readAgent && !readonly.has(name) && !workflow.has(name) && !planWrite) {
    return {
      action: 'deny',
      reason: 'Plan mode permits only reads, workflow tools and the designated plan artifact. Shell and alternate tools are blocked.',
    };
  }
  const supplied = input.file_path ?? input.notebook_path;
  const file = typeof supplied === 'string' ? await canonical(resolve(cwd, supplied)) : undefined;
  const names = [...new Set([name, originalName, dispatchedName])];
  const matches = async (rule: string, kind: 'allow' | 'ask' | 'deny') => {
    for (const alias of names) if (await matchesRule(rule, alias, input, cwd, file, kind)) return true;
    return false;
  };
  if (mode === 'ask' || mode === 'fullAccess') {
    for (const rule of config.permissions.deny) {
      if (await matches(rule, 'deny')) {
        return { action: 'deny', reason: `deny rule: ${rule}` };
      }
    }
    return mode === 'ask'
      ? { action: 'ask', reason: 'Ask Everything mode requires approval for every call' }
      : { action: 'allow', reason: 'Full Access mode' };
  }
  for (const kind of ['deny', 'ask', 'allow'] as const) {
    for (const rule of config.permissions[kind]) {
      if (await matches(rule, kind)) {
        return {
          action: kind === 'deny' || (kind === 'ask' && mode === 'dontAsk') ? 'deny' : kind === 'ask' ? 'ask' : 'allow',
          reason: `${kind} rule: ${rule}`,
        };
      }
    }
  }
  if (mode === 'bypassPermissions') return { action: 'allow', reason: 'Explicit bypassPermissions mode (no sandbox)' };
  if (readonly.has(name)) {
    const target = file ?? (await canonical(resolve(cwd, input.path ?? '.')));
    if (mode === 'plan' && name === 'Read' && planPath && supplied === planPath && await safePlanFile(planPath)) {
      return { action: 'allow', reason: 'Read designated plan artifact' };
    }
    if (within(await canonical(cwd), target)) return { action: 'allow', reason: 'Read inside workspace' };
    if (mode === 'auto-accept') return { action: 'ask', reason: 'Read target resolves outside the workspace' };
  }
  if (readAgent) return { action: 'allow', reason: 'Read-only child context' };
  if (workflow.has(name)) return { action: 'allow', reason: 'Workflow operation; approvals are enforced by its state machine' };
  if (
    (name === 'Write' || name === 'Edit' || name === 'NotebookEdit') &&
    file &&
    ((mode === 'acceptEdits' && within(await canonical(cwd), file)) || planWrite)
  ) {
    return { action: 'allow', reason: 'Allowed file edit in current mode' };
  }
  if (mode === 'auto-accept' && (name === 'Bash' || name === 'bash') && await isSafeShellCommand(String(input.command ?? ''), cwd)) {
    return { action: 'allow', reason: 'Auto Accept: selected read-only command' };
  }
  if (mode === 'dontAsk') return { action: 'deny', reason: 'dontAsk denies operations without an allow decision' };
  return { action: 'ask', reason: 'Operation needs explicit approval' };
}

export async function matchesRule(
  rule: string,
  name: string,
  input: Record<string, any>,
  cwd: string,
  canonicalFile?: string,
  kind: 'allow' | 'ask' | 'deny' = 'allow',
): Promise<boolean> {
  const match = /^([A-Za-z][\w]*)(?:\((.*)\))?$/.exec(rule);
  if (!match || match[1] !== name) return false;
  if (match[2] === undefined || match[2] === '*') return true;
  const pattern = match[2];
  if (['Read', 'Write', 'Edit', 'Glob', 'Grep', 'NotebookEdit', 'read', 'write', 'edit', 'find', 'grep', 'ls'].includes(name)) {
    const supplied = resolve(cwd, input.file_path ?? input.path ?? '.');
    const resolved = canonicalFile ?? (await canonical(supplied));
    const absolutePattern = isAbsolute(pattern) ? pattern : resolve(cwd, pattern);
    const lexicalMatch = matchesGlob(supplied, absolutePattern);
    const resolvedMatch = matchesGlob(resolved, absolutePattern);
    return kind === 'allow' ? lexicalMatch && resolvedMatch : lexicalMatch || resolvedMatch;
  }
  if (name === 'Bash' || name === 'bash') {
    const variants = commandVariants(String(input.command ?? ''), cwd);
    if (!pattern.endsWith(':*') && (pattern.includes('*') || pattern.includes(':'))) return kind !== 'allow';
    const parsed = variants.map(shellWords);
    // Recognize harmless Git prefixes for restrictive rules without widening explicit allow rules.
    const normalized = kind === 'allow' ? [] : parsed.flatMap(words => {
      if (!words) return [];
      const git = gitInvocation(words);
      return git && git.words.length < words.length ? [git.words] : [];
    });
    if (pattern.endsWith(':*')) {
      const prefix = shellWords(pattern.slice(0, -2));
      if (!prefix || !parsed.some(tokens => tokens)) return kind !== 'allow';
      return [...parsed, ...normalized].some(
        tokens => !!tokens && tokens.length >= prefix.length && prefix.every((word, index) => tokens[index] === word),
      );
    }
    if (variants.includes(pattern)) return true;
    const exact = normalized.length ? shellWords(pattern) : undefined;
    return !!exact && normalized.some(tokens => tokens.length === exact.length && tokens.every((word, index) => word === exact[index]));
  }
  return kind !== 'allow';
}

export function withoutRedundantCd(command: string, cwd: string): string | undefined {
  const match = /^\s*cd\s+([^\r\n]+?)\s*&&\s*([^\r\n]*)$/.exec(command);
  if (!match) return;
  const words = shellWords(`cd ${match[1]}`);
  if (!words || words.length !== 2 || words[0] !== 'cd') return;
  if (resolve(cwd, words[1]) !== resolve(cwd)) return;
  return match[2].trim() || undefined;
}

function commandVariants(command: string, cwd: string): string[] {
  const variants = [command];
  let next = withoutRedundantCd(command, cwd);
  while (next && !variants.includes(next)) {
    variants.push(next);
    next = withoutRedundantCd(next, cwd);
  }
  return variants;
}

export function shellWords(command: string): string[] | undefined {
  if (/[\r\n]/.test(command)) return;
  const words: string[] = [];
  let word = '';
  let quote = '';
  let started = false;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote === "'") {
      if (c === "'") quote = '';
      else word += c;
      continue;
    }
    if (c === '\\') {
      if (quote === '"') return;
      if (i + 1 >= command.length) return;
      word += command[++i];
      started = true;
      continue;
    }
    if (c === '$' || c === '`') return;
    if (quote === '"') {
      if (c === '"') quote = '';
      else word += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      started = true;
      continue;
    }
    if (/[;&|<>(){}*?!~#]/.test(c)) return;
    if (/\s/.test(c)) {
      if (started) {
        words.push(word);
        word = '';
        started = false;
      }
      continue;
    }
    word += c;
    started = true;
  }
  if (quote) return;
  if (started) words.push(word);
  return words.length ? words : undefined;
}

const sensitivePathPattern =
  /(?:^|\/)(?:\.env(?:\.[^/]*)?|\.npmrc|\.netrc|\.git-credentials|id_rsa(?:\.pub)?|id_dsa(?:\.pub)?|id_ecdsa(?:\.pub)?|id_ed25519(?:\.pub)?|\.?credentials(?:\.json)?|secrets?(?:\.[^/]*)?|\.git)(?:\/|$)|\.(?:pem|key|p12|pfx|jks|keystore)$|(?:^|\/)(?:\.ssh|\.aws|\.gnupg)(?:\/|$)/i;

const safeGitSubcommands = new Set([
  'status', 'diff', 'log', 'show', 'blame', 'rev-parse', 'describe', 'ls-files', 'ls-tree', 'grep', 'shortlog',
]);

const unsafeGitFlags = [
  '--output', '--ext-diff', '--textconv', '--open-files-in-pager', '--pager', '--exec', '--upload-pack',
  '--receive-pack', '--no-index', '--config-env', '--exec-path', '--contents', '--file',
  '--exclude-from', '--exclude-per-directory', '--pathspec-from-file',
];

function unsafeGitFlag(arg: string): boolean {
  if (arg.startsWith('--')) {
    const flag = arg.split('=')[0];
    return flag.length >= 3 && unsafeGitFlags.some(candidate => candidate.startsWith(flag));
  }
  return arg.startsWith('-O') || arg.startsWith('-f');
}

async function safePathToken(
  token: string,
  cwd: string,
  cwdCanonical: string,
  sensitive: boolean,
): Promise<boolean> {
  if (!token || token === '-' || token.includes('\0')) return false;
  let target: string;
  try {
    target = await canonical(resolve(cwd, token));
  } catch {
    return false;
  }
  if (!within(cwdCanonical, target)) return false;
  if (!sensitive) return true;
  const relativePath = relative(cwdCanonical, target).split(sep).join('/');
  return !sensitivePathPattern.test(relativePath);
}

async function safeFileArgs(
  args: string[],
  cwd: string,
  cwdCanonical: string,
  flagPattern: RegExp,
): Promise<boolean> {
  let files = 0;
  let afterTerminator = false;
  for (const arg of args) {
    if (!afterTerminator && arg === '--') {
      afterTerminator = true;
      continue;
    }
    if (!afterTerminator && arg.startsWith('-')) {
      if (arg === '-' || !flagPattern.test(arg)) return false;
      continue;
    }
    if (!(await safePathToken(arg, cwd, cwdCanonical, true))) return false;
    files++;
  }
  return files > 0;
}

async function safeHeadOrTail(args: string[], cwd: string, cwdCanonical: string): Promise<boolean> {
  let files = 0;
  let afterTerminator = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!afterTerminator && arg === '--') {
      afterTerminator = true;
      continue;
    }
    if (!afterTerminator && arg.startsWith('-')) {
      if (arg === '-') return false;
      if (arg === '-n' || arg === '-c') {
        const next = args[++i];
        if (!next || !/^\d+$/.test(next)) return false;
        continue;
      }
      if (/^-[nc]\d+$/.test(arg) || /^-[qv]+$/.test(arg)) continue;
      return false;
    }
    if (!(await safePathToken(arg, cwd, cwdCanonical, true))) return false;
    files++;
  }
  return files > 0;
}

async function safeLs(args: string[], cwd: string, cwdCanonical: string): Promise<boolean> {
  let afterTerminator = false;
  for (const arg of args) {
    if (!afterTerminator && arg === '--') {
      afterTerminator = true;
      continue;
    }
    if (!afterTerminator && arg.startsWith('-')) {
      if (arg === '-') return false;
      continue;
    }
    if (!(await safePathToken(arg, cwd, cwdCanonical, false))) return false;
  }
  return true;
}

function safeGitBranch(args: string[]): boolean {
  return args.every(arg => /^(?:-a|--all|-r|--remotes|-v|-vv|--verbose|-l|--list|--show-current|--no-color|-i|--ignore-case|--no-abbrev|--color(?:=.*)?|--abbrev(?:=.*)?|--sort=.*|--format=.*)$/.test(arg));
}

function gitInvocation(words: string[]): { words: string[]; directory?: string } | undefined {
  if (words[0] !== 'git') return;
  let index = 1;
  let noPager = false;
  let directory: string | undefined;
  while (index < words.length) {
    if (!noPager && words[index] === '--no-pager') {
      noPager = true;
      index++;
    } else if (directory === undefined && words[index] === '-C' && words[index + 1]) {
      directory = words[index + 1];
      index += 2;
    } else break;
  }
  return { words: ['git', ...words.slice(index)], directory };
}

async function safeGit(args: string[], cwd: string, cwdCanonical: string): Promise<boolean> {
  const subcommand = args[0];
  if (!subcommand || subcommand.startsWith('-')) return false;
  if (subcommand === 'branch') return safeGitBranch(args.slice(1));
  if (!safeGitSubcommands.has(subcommand)) return false;
  let afterTerminator = false;
  for (const arg of args.slice(1)) {
    if (!afterTerminator && arg === '--') {
      afterTerminator = true;
      continue;
    }
    if (!afterTerminator && arg.startsWith('-')) {
      if (arg === '-' || unsafeGitFlag(arg)) return false;
      continue;
    }
    if (!(await safePathToken(arg, cwd, cwdCanonical, false))) return false;
  }
  return true;
}

export async function isSafeShellCommand(command: string, cwd: string): Promise<boolean> {
  if (!command.trim() || /[\r\n\0]/.test(command)) return false;
  let candidate = command;
  for (let i = 0; i < 16; i++) {
    const next = withoutRedundantCd(candidate, cwd);
    if (!next || next === candidate) break;
    candidate = next;
  }
  const words = shellWords(candidate);
  if (!words) return false;
  const [name, ...args] = words;
  const cwdCanonical = await canonical(cwd);
  switch (name) {
    case 'ls':
      return safeLs(args, cwd, cwdCanonical);
    case 'cat':
      return safeFileArgs(args, cwd, cwdCanonical, /^-[nbsETvAetu]+$/);
    case 'wc':
      return safeFileArgs(args, cwd, cwdCanonical, /^-[lwcmL]+$/);
    case 'head':
    case 'tail':
      return safeHeadOrTail(args, cwd, cwdCanonical);
    case 'pwd':
      return args.every(arg => /^-[LP]+$/.test(arg));
    case 'git': {
      const git = gitInvocation(words);
      if (!git) return false;
      if (git.directory === undefined) return safeGit(git.words.slice(1), cwd, cwdCanonical);
      // Only status may change directories, and only to a path inside the workspace.
      if (git.words[1] !== 'status' || git.directory.split(/[\\/]/).includes('..') ||
          !(await safePathToken(git.directory, cwd, cwdCanonical, false))) return false;
      return safeGit(git.words.slice(1), resolve(cwd, git.directory), cwdCanonical);
    }
    default:
      return false;
  }
}
