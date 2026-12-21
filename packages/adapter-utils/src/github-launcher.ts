import { isAbsolute } from "node:path";

/** Standalone source for local, SSH, and sandbox runtimes. No secrets in files. */
export function githubLauncherSource(options: { brokerFile?: boolean; interpreterPath?: string; anonymous?: boolean } = {}): string {
  if (options.interpreterPath !== undefined && (typeof options.interpreterPath !== "string"
    || !isAbsolute(options.interpreterPath) || /[\s\0]/u.test(options.interpreterPath))) {
    throw new Error("GitHub launcher interpreter must be an absolute path without whitespace");
  }
  // A controller restart stops a task's broker while its provider keeps running,
  // then publishes a replacement to broker.json. Only that file can change, so
  // only broker-file launchers wait for it; an inherited URL never recovers.
  const brokerRecoveryMs = options.brokerFile ? 60_000 : 0;
  const anonymousLauncher = options.anonymous === true;
  return String.raw`#!${options.interpreterPath ?? "/usr/bin/env node"}
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
// A local git command runs with this launcher as GIT_ASKPASS. Git asks it only
// when no credential helper answers a request, for example when it fetches a
// blob that a blobless clone left at a private origin. Git passes one prompt.
const askpassPrompt = process.env.PAPERCLIP_GITHUB_OPERATION_ACTIVE === 'local' && process.argv.length === 3
  ? /^(Username|Password) for '([^']+)': $/.exec(process.argv[2]) : null;
// Only GitHub over HTTPS gets an answer. A GitHub username needs no broker answer.
const askpassUrl = askpassPrompt ? (() => { try { return new URL(askpassPrompt[2]); } catch { return null; } })() : null;
const askpassGitHub = Boolean(askpassUrl && askpassUrl.protocol === 'https:'
  && ['github.com', 'www.github.com'].includes(askpassUrl.hostname) && !askpassUrl.port);
// A PATH shim can capture this launcher's absolute path and call it again.
// Reject that cycle before resolving another executable or capturing authority.
// Only a prompt from a local operation, which holds no credential, may continue.
if (process.env.PAPERCLIP_GITHUB_OPERATION_ACTIVE && !askpassPrompt) {
  process.stderr.write('Paperclip: GitHub launcher_recursion_rejected.\n');
  process.exit(126);
}
const directory = path.dirname(fs.realpathSync(process.argv[1]));
const program = path.basename(process.argv[1]);
const originalPath = (process.env.PATH || '').split(path.delimiter).filter(p => {
  try { return fs.realpathSync(p) !== directory; } catch { return true; }
});
const executable = originalPath.map(p => path.join(p, program)).find(p => {
  try { fs.accessSync(p, fs.constants.X_OK); return fs.statSync(p).isFile(); } catch { return false; }
});
if (!['git', 'gh'].includes(program) || !executable) {
  process.stderr.write('Paperclip: requested GitHub command is not installed.\n');
  process.exit(127);
}
const localGitCommands = new Set(['init', 'status', 'add', 'config', 'rev-parse', 'log', 'diff', 'diff-files', 'write-tree', 'show', 'branch', 'checkout', 'switch', 'restore', 'reset', 'rm', 'mv', 'worktree', 'grep', 'blame', 'describe', 'ls-files', 'ls-tree', 'cat-file', 'rev-list', 'merge-base', 'show-ref', 'for-each-ref', 'symbolic-ref', 'check-ignore', 'version', 'help']);
const gitValueOptions = ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix', '--attr-source'];
const gitFlagOptions = ['-p', '-P', '--paginate', '--no-pager', '--bare', '--no-replace-objects', '--no-lazy-fetch', '--no-optional-locks', '--no-advice', '--literal-pathspecs', '--glob-pathspecs', '--noglob-pathspecs', '--icase-pathspecs'];
const localGhCommands = new Set(['--version', '--help', '-h', 'version', 'help']);
function gitSubcommand(args) {
  if (program !== 'git') return null;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (gitValueOptions.includes(arg)) { index += 1; continue; }
    if (gitValueOptions.some(option => arg.startsWith(option + '='))) continue;
    if (gitFlagOptions.includes(arg)) continue;
    return { name: arg, rest: args.slice(index + 1) };
  }
  return null;
}
function isLocalCommand(args) {
  if (program === 'gh') return args.length > 0 && localGhCommands.has(args[0]);
  const command = gitSubcommand(args);
  return !!command && (command.name === '--version' || command.name === '--help' || localGitCommands.has(command.name));
}
// Push provenance: the ref updates each push transport actually sent, read from git's own
// packet and trace2 streams written in append order to one private file. Each transport
// (send-pack / direct transport, or a remote-https helper emitting packets directly) gets
// its own session and report; uncorrelatable or overlapping packets fail closed.
function githubRepository(url) {
  try {
    const parsed = new URL(url);
    if (parsed.hostname.toLowerCase() !== 'github.com') return null;
    const match = /^\/+([^/]+)\/([^/]+?)(?:\.git)?\/*$/.exec(parsed.pathname);
    return match ? (match[1] + '/' + match[2]).toLowerCase() : null;
  } catch { return null; }
}
function sendPackInfo(argv) {
  if (!Array.isArray(argv) || !argv.length) return null;
  const bin = path.basename(String(argv[0])).replace(/\.exe$/i, '');
  let index = -1;
  if (bin === 'git-send-pack') index = 1;
  else if (bin === 'git') {
    for (let i = 1; i < argv.length; i++) {
      const arg = String(argv[i]);
      if (gitValueOptions.includes(arg)) { i += 1; continue; }
      if (gitValueOptions.some(option => arg.startsWith(option + '='))) continue;
      if (gitFlagOptions.includes(arg)) continue;
      if (arg === 'send-pack') index = i + 1;
      break;
    }
  }
  if (index < 0) return null;
  let url = null;
  for (let i = index; i < argv.length; i++) {
    const arg = String(argv[i]);
    if (!arg.startsWith('-') && /^https?:\/\//i.test(arg)) { url = arg; break; }
  }
  return { url };
}
function pushReports(trace) {
  const sessions = [];
  const activeSenders = new Map();
  const activeHelpers = new Map();
  const activeHooks = new Set();
  let anonId = 0;
  const eventKey = (event) => typeof event.sid === 'string' && event.sid.length && typeof event.child_id === 'number'
    ? event.sid + '\0' + event.child_id : null;
  const newSession = (sid, repository) => {
    const session = { sid: typeof sid === 'string' ? sid : '', repository, sent: new Map(), results: new Map(), tainted: false, usedSendPack: false };
    sessions.push(session);
    return session;
  };
  const enclosingHelper = (sid) => {
    if (typeof sid !== 'string' || !sid.length) return null;
    let best = null, tie = false;
    for (const helper of activeHelpers.values()) {
      if (helper.sid && (sid === helper.sid || sid.startsWith(helper.sid + '/'))) {
        if (!best || helper.sid.length > best.sid.length) { best = helper; tie = false; }
        else if (helper.sid.length === best.sid.length) tie = true;
      }
    }
    return tie ? null : best;
  };
  for (const line of trace.split('\n')) {
    if (line.startsWith('{')) {
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (!event || typeof event !== 'object') continue;
      if (event.event === 'child_start') {
        const key = eventKey(event) || ('anon:' + (++anonId));
        const childClass = typeof event.child_class === 'string' ? event.child_class : '';
        const sendPack = sendPackInfo(event.argv);
        if (sendPack) {
          const parentHelper = enclosingHelper(event.sid);
          if (parentHelper) parentHelper.usedSendPack = true;
          const repository = sendPack.url ? githubRepository(sendPack.url) : (parentHelper ? parentHelper.repository : null);
          activeSenders.set(key, newSession(event.sid, repository));
        } else if (childClass.startsWith('transport/')) {
          activeSenders.set(key, newSession(event.sid, null));
        } else if (childClass.startsWith('remote-')) {
          const repository = /^remote-https?$/.test(childClass) && Array.isArray(event.argv) && event.argv.length
            ? githubRepository(String(event.argv[event.argv.length - 1])) : null;
          activeHelpers.set(key, newSession(event.sid, repository));
        } else if (childClass === 'hook') {
          activeHooks.add(key);
        }
      } else if (event.event === 'child_exit') {
        const key = eventKey(event);
        if (key) {
          activeSenders.delete(key);
          activeHelpers.delete(key);
          activeHooks.delete(key);
        }
      }
      continue;
    }
    const packet = /packet:\s+([\w-]+)([<>]) (.*)$/.exec(line);
    if (!packet || packet[1] === 'receive-pack' || packet[1] === 'sideband' || packet[1] === 'fetch' || packet[1] === 'upload-pack') continue;
    let command = null, status = null;
    if (packet[2] === '>') {
      command = /^([0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{40}|[0-9a-f]{64}) (refs\/[^\s\\]+)/.exec(packet[3]);
      if (!command || command[1] === command[2] || command[1].length !== command[2].length) continue;
    } else {
      status = /^(ok|ng) (refs\/[^\s\\]+)/.exec(packet[3]);
      if (!status) continue;
    }
    let owner = null;
    if (activeSenders.size === 1) {
      owner = activeSenders.values().next().value;
    } else if (activeSenders.size > 1) {
      for (const session of activeSenders.values()) session.tainted = true;
      continue;
    } else if (activeHooks.size === 0 && activeHelpers.size === 1) {
      const helper = activeHelpers.values().next().value;
      if (!helper.usedSendPack) owner = helper;
    } else {
      for (const helper of activeHelpers.values()) helper.tainted = true;
      continue;
    }
    if (!owner || owner.tainted) continue;
    if (command) owner.sent.set(command[3], { ref: command[3], before: command[1], after: command[2] });
    else if (status) owner.results.set(status[2], status[1]);
  }
  const reports = [];
  for (const session of sessions) {
    if (session.tainted || !session.repository || !session.sent.size) continue;
    const updates = [...session.sent.values()].map(update => ({ ...update, result: session.results.get(update.ref) || 'unknown' }));
    reports.push({ repository: session.repository, updates });
  }
  return reports;
}
function forceRequested(args) {
  return args.some(arg => arg === '-f' || arg === '--force' || arg === '--mirror' || arg.startsWith('--force-with-lease') ||
    (!arg.startsWith('-') && arg.startsWith('+')) || (/^-[a-zA-Z]+$/.test(arg) && arg.includes('f')));
}
// With a Paperclip GitHub connection, repositories are created and forked
// through its tools so access rules, approvals, owner defaults and audit apply.
const connectorRepositoryTools = new Map([['create', 'create_repository'], ['new', 'create_repository'], ['fork', 'fork_repository']]);
function connectorRepositoryTool(args) {
  if (program !== 'gh' || args[0] !== 'repo' || args.includes('--help') || args.includes('-h')) return null;
  return connectorRepositoryTools.get(args[1]) || null;
}
// GitHub API branch writes never report a push attempt the way a managed git push does,
// so the approval gate records them as unattributed and fails closed on that branch for
// good. With a connection, refuse them before calling GitHub and point at git instead.
// The gate stays the security boundary: requests it can't see (stdin bodies) pass.
const branchUpdateRefusal = "Paperclip: branch updates through the GitHub API are not attributed to this run and would block the PR's approval gate for good. " +
  'Update the branch with git instead (git fetch, git merge origin/<base> or rebase, then git push).';
const ghApiValueFlags = new Map([['-X', 'method'], ['--method', 'method'], ['-f', 'raw'], ['--raw-field', 'raw'], ['-F', 'field'], ['--field', 'field'],
  ['--input', 'input'], ['-H', ''], ['--header', ''], ['-p', ''], ['--preview', ''], ['-q', ''], ['--jq', ''], ['-t', ''], ['--template', ''],
  ['--cache', ''], ['--hostname', '']]);
function ghWords(args) {
  const words = [];
  for (let index = 0; index < args.length && words.length < 2; index++) {
    if (args[index] === '-R' || args[index] === '--repo') { index += 1; continue; }
    if (!args[index].startsWith('-')) words.push({ word: args[index], index });
  }
  return words;
}
function ghApiRequest(args) {
  const request = { endpoint: null, method: null, fields: [], input: null };
  const take = (kind, value) => {
    if (value === undefined) return;
    if (kind === 'method') request.method = value;
    else if (kind === 'raw' || kind === 'field') request.fields.push({ kind, value });
    else if (kind === 'input') request.input = value;
  };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--') { if (request.endpoint === null) request.endpoint = args[index + 1] ?? null; break; }
    if (arg.startsWith('--')) {
      const equals = arg.indexOf('=');
      const name = equals < 0 ? arg : arg.slice(0, equals);
      if (ghApiValueFlags.has(name)) take(ghApiValueFlags.get(name), equals < 0 ? args[++index] : arg.slice(equals + 1));
    } else if (arg.startsWith('-') && arg.length > 1) {
      // Short flags cluster like pflag: -iXPUT, -X=PUT, -X PUT.
      for (let position = 1; position < arg.length; position++) {
        const flag = '-' + arg[position];
        if (!ghApiValueFlags.has(flag)) continue;
        take(ghApiValueFlags.get(flag), position + 1 < arg.length ? arg.slice(position + 1).replace(/^=/, '') : args[++index]);
        break;
      }
    } else if (request.endpoint === null) request.endpoint = arg;
  }
  return request;
}
function requestFile(file) {
  if (file === '-') return null;
  try { return fs.readFileSync(path.resolve(file), 'utf8'); } catch { return null; }
}
function ghApiPath(endpoint) {
  let value = String(endpoint).trim();
  if (/^https?:\/\//i.test(value)) {
    try { value = new URL(value).pathname.replace(/^\/api\/v3(?=\/|$)/i, ''); } catch { return ''; }
  }
  value = value.split(/[?#]/)[0];
  try { value = decodeURIComponent(value); } catch {}
  return value.replace(/\/+/g, '/').replace(/^\/|\/$/g, '').toLowerCase();
}
// Only real mutation field calls count: names inside strings, comments, queries,
// variables and argument values don't. updateRef takes a node ID, so it always
// counts; createRef and updateRefs count when a ref value names refs/heads/.
const branchMutations = new Set(['updatePullRequestBranch', 'mergeBranch', 'createCommitOnBranch', 'updateRef']);
const refMutations = new Set(['createRef', 'updateRefs']);
function graphqlBranchMutation(query, values) {
  const tokens = [];
  for (const match of query.matchAll(/#[^\n\r]*|"""(?:\\"""|[\s\S])*?"""|"(?:\\[\s\S]|[^"\\\n\r])*"|[_A-Za-z][_0-9A-Za-z]*|[{}()$@:]/g)) {
    if (match[0][0] !== '#') tokens.push(match[0]);
  }
  // kind is set by the first top-level token of each definition ("mutation",
  // "fragment X on Mutation", anything else, or "{" for shorthand queries), so an
  // operation named "query" can't reset it and header variable defaults count.
  let depth = 0, parens = 0, kind = null, refMutation = false;
  const strings = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token[0] === '"') { if (kind === 'mutation') strings.push(token); continue; }
    if (token === '(') parens++;
    else if (token === ')') parens = Math.max(0, parens - 1);
    else if (token === '{') {
      if (depth === 0 && parens === 0 && kind === null) kind = 'query';
      depth++;
    } else if (token === '}') {
      depth = Math.max(0, depth - 1);
      if (depth === 0 && parens === 0) kind = null;
    } else if (depth === 0 && parens === 0) {
      if (kind === null) kind = token === 'mutation' || (token === 'fragment' && tokens[index + 2] === 'on' && tokens[index + 3] === 'Mutation') ? 'mutation' : 'other';
    } else if (kind === 'mutation' && depth > 0 && parens === 0 && tokens[index - 1] !== '$' && tokens[index - 1] !== '@' && tokens[index + 1] !== ':') {
      if (branchMutations.has(token)) return true;
      if (refMutations.has(token)) refMutation = true;
    }
  }
  return refMutation && [...strings, ...values].some(value => value.includes('refs/heads/'));
}
function refusesBranchUpdate(args) {
  if (program !== 'gh' || args.includes('--help') || args.includes('-h')) return false;
  const [command, subcommand] = ghWords(args);
  if (!command) return false;
  if (subcommand && ((command.word === 'pr' && subcommand.word === 'update-branch') || (command.word === 'repo' && subcommand.word === 'sync'))) return true;
  if (command.word !== 'api') return false;
  const request = ghApiRequest(args.slice(command.index + 1));
  if (request.endpoint === null) return false;
  const endpoint = ghApiPath(request.endpoint);
  const method = (request.method || (request.fields.length || request.input !== null ? 'POST' : 'GET')).toUpperCase();
  const fields = request.fields.map(field => {
    const equals = field.value.indexOf('=');
    const value = equals < 0 ? '' : field.value.slice(equals + 1);
    return { key: equals < 0 ? field.value : field.value.slice(0, equals),
      value: field.kind === 'field' && value.startsWith('@') ? requestFile(value.slice(1)) : value };
  });
  const input = request.input === null ? null : requestFile(request.input);
  let body = null;
  try { body = input === null ? null : JSON.parse(input); } catch {}
  if (endpoint === 'graphql') {
    const queries = fields.filter(field => field.key === 'query').map(field => field.value);
    const values = fields.filter(field => field.key !== 'query').map(field => field.value);
    if (body && typeof body === 'object') { queries.push(body.query); values.push(JSON.stringify(body.variables ?? null)); }
    return graphqlBranchMutation(queries.filter(value => typeof value === 'string').join('\n'), values.filter(value => typeof value === 'string'));
  }
  const repository = /^repos\/[^/]+\/[^/]+\/(.+)$/.exec(endpoint);
  if (!repository || method === 'GET' || method === 'HEAD') return false;
  const rest = repository[1];
  if (/^pulls\/[^/]+\/update-branch$/.test(rest) || rest === 'merges' || rest === 'merge-upstream') return true;
  if (/^contents\/./.test(rest)) return method === 'PUT' || method === 'DELETE';
  if (/^git\/refs\/heads\/./.test(rest)) return method !== 'DELETE';
  if (rest === 'git/refs' && method === 'POST') {
    const refs = fields.filter(field => field.key === 'ref').map(field => field.value);
    if (body && typeof body === 'object') refs.push(body.ref);
    return refs.some(ref => typeof ref === 'string' && ref.startsWith('refs/heads/'));
  }
  return false;
}
// The local operation that set GIT_ASKPASS serves its password, so one
// operation asks the broker at most once however many objects Git fetches.
function askOperation(socketPath) {
  return new Promise(resolve => {
    let answer = '';
    const socket = require('node:net').connect(socketPath, () => socket.end('password'));
    socket.setEncoding('utf8');
    socket.on('data', chunk => { answer += chunk; });
    socket.once('error', () => resolve(null));
    socket.once('close', hadError => { if (!hadError) resolve(answer); });
  });
}
async function main() {
  if (askpassPrompt) {
    if (!askpassGitHub) { process.exitCode = 1; return; }
    if (askpassPrompt[1] === 'Username') { process.stdout.write('x-access-token\n'); return; }
    const answer = process.env.PAPERCLIP_GITHUB_ASKPASS_SOCKET ? await askOperation(process.env.PAPERCLIP_GITHUB_ASKPASS_SOCKET) : null;
    if (answer !== null) {
      if (answer && !/[\r\n]/.test(answer)) process.stdout.write(answer + '\n');
      else process.exitCode = 1;
      return;
    }
  }
  let env = { ...process.env };
  const anonymousLauncher = ${anonymousLauncher ? 'true' : 'false'};
  let brokerAnonymous = false;
${options.brokerFile ? String.raw`
  delete env.PAPERCLIP_API_URL;
  delete env.PAPERCLIP_API_KEY;
  delete env.PAPERCLIP_GITHUB_BRIDGE_TOKEN;
  env.PAPERCLIP_GITHUB_BROKER_URL = '';
  env.PAPERCLIP_GITHUB_BROKER_TOKEN = '';
  // An unreadable file (for example during a rewrite) keeps the last location.
  // Only a missing file, or one without a usable broker, means the task's access ended.
  const readBroker = () => {
    let broker;
    try { broker = JSON.parse(fs.readFileSync(path.join(directory, 'broker.json'), 'utf8')); }
    catch (error) {
      if (error && error.code === 'ENOENT') { brokerAnonymous = false; return 'absent'; }
      return 'unreadable';
    }
    // A failed replacement bridge publishes empty values without anonymous: true.
    if (!broker || typeof broker.url !== 'string' || typeof broker.token !== 'string' || !broker.url || !broker.token) {
      brokerAnonymous = Boolean(broker && broker.anonymous === true);
      return 'absent';
    }
    brokerAnonymous = false;
    env.PAPERCLIP_GITHUB_BROKER_URL = broker.url;
    env.PAPERCLIP_GITHUB_BROKER_TOKEN = broker.token;
    return 'present';
  };
  readBroker();
` : String.raw`
  const readBroker = () => 'present';
`}
  const diagnostic = (code) => process.stderr.write('Paperclip: GitHub ' + code + '; continuing without managed credentials.\n');
  let connected = false;
  let localOperation = false;
  let closeAskpass = () => {};
  const brokerAllowed = !anonymousLauncher && !brokerAnonymous;
  // The broker URL is the control plane's direct address. A target that
  // can't reach it (one outside the control plane's network) still reaches
  // the run's API URL, which on a remote target is the callback bridge, and
  // the bridge forwards this route. So a broker that can't be reached at all
  // falls back to the API URL. Both are read per request so a replacement
  // broker published to broker.json is used once it appears.
  const brokerBases = () => [...new Set([env.PAPERCLIP_GITHUB_BROKER_URL, env.PAPERCLIP_API_URL].filter(Boolean))];
  const brokerHeaders = () => ({ authorization: 'Bearer ' + (env.PAPERCLIP_GITHUB_BRIDGE_TOKEN || env.PAPERCLIP_API_KEY || env.PAPERCLIP_GITHUB_BROKER_TOKEN),
    'x-paperclip-github-capability': env.PAPERCLIP_GITHUB_BROKER_TOKEN, 'content-type': 'application/json' });
  const configRoot = env.GH_CONFIG_DIR || os.tmpdir();
  // A missing/unwritable scratch directory must not break local Git. The
  // fallback deliberately cannot load the host's gh authentication files.
  let configDirectory = path.join(directory, 'unavailable-gh-config');
  let configReady = false;
  let authorReady = false;
  try {
    fs.mkdirSync(configRoot, { recursive: true, mode: 0o700 });
    configDirectory = fs.mkdtempSync(path.join(configRoot, 'paperclip-github-operation-'));
    fs.chmodSync(configDirectory, 0o700);
    configReady = true;
    process.once('exit', () => { try { fs.rmSync(configDirectory, { recursive: true, force: true }); } catch {} });
    fs.writeFileSync(path.join(configDirectory, 'gitconfig'), '[user]\n\tname = Paperclip\n\temail = noreply@paperclip.ing\n', { mode: 0o600 });
    authorReady = true;
  } catch { diagnostic('configuration_directory_unavailable'); }
  {
    for (const key of Object.keys(env)) {
      if (/^(GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN|PAPERCLIP_GIT_TOKEN|GIT_AUTHOR_.*|GIT_COMMITTER_.*|GIT_CONFIG_.*|GIT_ASKPASS|SSH_ASKPASS|SSH_AUTH_SOCK|GIT_SSH.*)$/.test(key)) delete env[key];
    }
    Object.assign(env, {
      GH_CONFIG_DIR: configDirectory, SSH_AUTH_SOCK: '',
      GIT_CONFIG_GLOBAL: authorReady ? path.join(configDirectory, 'gitconfig') : '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_COUNT: '5', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '',
      GIT_CONFIG_KEY_1: 'url.https://github.com/.insteadOf', GIT_CONFIG_VALUE_1: 'git@github.com:',
      GIT_CONFIG_KEY_2: 'url.https://github.com/.insteadOf', GIT_CONFIG_VALUE_2: 'ssh://git@github.com/',
      GIT_CONFIG_KEY_3: 'core.askPass', GIT_CONFIG_VALUE_3: '',
      GIT_CONFIG_KEY_4: 'user.useConfigOnly', GIT_CONFIG_VALUE_4: 'true',
    });
    const base = env.PAPERCLIP_GITHUB_BROKER_URL || env.PAPERCLIP_API_URL;
    localOperation = !askpassPrompt && isLocalCommand(process.argv.slice(2));
    const askBroker = brokerAllowed && !localOperation;
    // A local command asks no broker. It can still need GitHub when it reads an
    // object that a partial clone did not download, so Git can ask the broker
    // through this launcher then. Git runs GIT_ASKPASS directly, without a shell.
    delete env.PAPERCLIP_GITHUB_ASKPASS_SOCKET;
    if (localOperation && program === 'git' && brokerAllowed && base && env.PAPERCLIP_GITHUB_BROKER_TOKEN) {
      const launcher = env.GIT_ASKPASS = fs.realpathSync(process.argv[1]);
      // The first password prompt runs this launcher once more to ask the broker.
      // Later prompts reuse that answer, which stays in this process's memory.
      // Without the socket, each prompt asks the broker itself.
      let password = null;
      const askBrokerOnce = () => password || (password = new Promise(resolve => {
        const request = spawn(launcher, ["Password for 'https://github.com': "], { env: { ...env,
          PAPERCLIP_GITHUB_OPERATION_ACTIVE: 'local', PAPERCLIP_GITHUB_ASKPASS_SOCKET: '' }, stdio: ['ignore', 'pipe', 'inherit'] });
        let output = '';
        request.stdout.setEncoding('utf8');
        request.stdout.on('data', chunk => { output += chunk; });
        request.once('error', () => resolve(''));
        request.once('close', code => resolve(code === 0 ? output.trim() : ''));
      }));
      const server = require('node:net').createServer({ allowHalfOpen: true }, socket => {
        let request = '';
        socket.setEncoding('utf8');
        socket.on('error', () => {});
        socket.on('data', chunk => { request += chunk; if (request.length > 64) socket.destroy(); });
        socket.on('end', () => {
          if (request !== 'password') { socket.end(); return; }
          askBrokerOnce().then(answer => socket.end(answer));
        });
      });
      // A socket path has a limit of about 100 bytes, and the launcher directory
      // can use most of that. So the socket gets its own private temporary directory.
      let socketPath = null;
      try {
        const socketDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'paperclip-askpass-'));
        process.once('exit', () => { try { fs.rmSync(socketDirectory, { recursive: true, force: true }); } catch {} });
        socketPath = path.join(socketDirectory, 'socket');
      } catch {}
      if (socketPath && await new Promise(resolve => {
        server.once('error', () => resolve(false));
        server.listen(socketPath, () => resolve(true));
      })) {
        server.unref();
        env.PAPERCLIP_GITHUB_ASKPASS_SOCKET = socketPath;
        closeAskpass = () => server.close();
      }
    }
    try {
    let response;
    if (askBroker && base && env.PAPERCLIP_GITHUB_BROKER_TOKEN) {
      // A slow or restarting control plane must not cost the operation its
      // managed identity, so a failed request is retried before giving up.
      // Busy (409) responses and transport failures keep separate budgets, and
      // the body is read inside the retry so a failed read is retried too.
      // Transport failures and 503 responses retry until the recovery deadline,
      // reading the broker location again so a replacement is used once published.
      // Authentication denials (401/403) still end the request at once.
      // A base with a fallback after it gets one transport attempt.
      const recoveryDeadline = Date.now() + ${brokerRecoveryMs};
      let transportFailures = 0, conflicts = 0, result, baseIndex = 0;
      for (;;) {
        try {
          const bases = brokerBases();
          const url = bases[Math.min(baseIndex, bases.length - 1)].replace(/\/+$/, '').replace(/\/api$/, '') + '/runtime-tools/github/credentials';
          response = await fetch(url, {
            method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
            headers: brokerHeaders(),
            body: '{}',
          });
          // A sandbox gateway that outlived its controller answers 503 until
          // the replacement broker is published, so it waits like a refusal.
          if (response.status === 503 && Date.now() < recoveryDeadline) {
            await response.arrayBuffer().catch(() => {});
            throw new Error('broker unavailable');
          }
          if (response.status === 409 && conflicts < 29) {
            conflicts += 1;
            await response.arrayBuffer();
            await new Promise(resolve => setTimeout(resolve, 1000));
            continue;
          }
          result = response.ok ? await response.json() : null;
          break;
        } catch (error) {
          if (baseIndex < brokerBases().length - 1) { baseIndex += 1; continue; }
          transportFailures += 1;
          if (transportFailures >= 3 && Date.now() >= recoveryDeadline) throw error;
          if (transportFailures === 3) {
            process.stderr.write('Paperclip: GitHub credential service is not reachable; waiting up to ' +
              Math.ceil((recoveryDeadline - Date.now()) / 1000) + ' seconds for it to return.\n');
          }
          await new Promise(resolve => setTimeout(resolve, Math.min(500 * transportFailures, 2000)));
          // A removed broker file means the task's access ended; nothing will return.
          if (readBroker() === 'absent') throw error;
        }
      }
      if (!response.ok) {
        diagnostic(response.status === 401 || response.status === 403 ? 'capability_rejected' : 'broker_response_unavailable');
      } else {
      if (result.status === 'unavailable') {
        const reason = typeof result.reason === 'string'
          ? result.reason.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 500)
          : 'Check the GitHub connection in Paperclip';
        process.stderr.write('Paperclip: GitHub access unavailable: ' + reason + '. Continuing without GitHub credentials.\n');
      }
      connected = result.status === 'available';
      if (result.status === 'available' && configReady) {
        for (const [key, value] of Object.entries(result.env || {})) {
          if (/^(GH_TOKEN|GITHUB_TOKEN|PAPERCLIP_GIT_TOKEN|GIT_TERMINAL_PROMPT|GIT_AUTHOR_(NAME|EMAIL)|GIT_COMMITTER_(NAME|EMAIL)|GIT_CONFIG_COUNT|GIT_CONFIG_(KEY|VALUE)_\d+)$/.test(key) && typeof value === 'string') env[key] = value;
        }
      }
      }
    } else if (askBroker) { diagnostic('capability_missing'); }
    } catch { diagnostic('broker_transport_unavailable'); }
  }
  if (askpassPrompt) {
    // Without an answer, Git fails as it did before.
    const token = connected ? env.PAPERCLIP_GIT_TOKEN : '';
    if (token && !/[\r\n]/.test(token)) process.stdout.write(token + '\n');
    else process.exitCode = 1;
    return;
  }
  const connectorTool = connected ? connectorRepositoryTool(process.argv.slice(2)) : null;
  if (connectorTool) {
    process.stderr.write("Paperclip: use the GitHub connection's " + connectorTool + " tool instead of gh repo " + process.argv[3] +
      ", so the connection's access rules apply. " + (connectorTool === 'fork_repository'
        ? 'Then clone the fork or add it as a git remote.' : 'Then add the repository as a git remote and push.') + '\n');
    process.exitCode = 1;
    return;
  }
  if (connected && refusesBranchUpdate(process.argv.slice(2))) {
    process.stderr.write(branchUpdateRefusal + '\n');
    process.exitCode = 1;
    return;
  }
  // Only this invocation and its children inherit the captured credential.
  // A local operation holds none, so only its askpass prompts may run the launcher again.
  env.PAPERCLIP_GITHUB_OPERATION_ACTIVE = localOperation ? 'local' : '1';
  // Its Git children use the real binary, so steering cannot split a gh operation.
  env.PATH = originalPath.join(path.delimiter);
  // Nested shell aliases must not reload the parent launcher profile and
  // recapture a newer identity. All ordinary descendants stay in this operation.
  env.ZDOTDIR = configDirectory;
  env.BASH_ENV = '/dev/null';
  env.GIT_SSH_COMMAND = 'ssh -F /dev/null -o IdentityAgent=none -o IdentitiesOnly=yes -o IdentityFile=none -o BatchMode=yes';
  // A managed push reports the ref updates it sent, so the server can attribute them to this
  // run once GitHub's own push evidence arrives. It never changes the push's exit status.
  const push = gitSubcommand(process.argv.slice(2));
  const bases = brokerBases();
  const tracePush = !!push && push.name === 'push' && configReady && brokerAllowed && bases.length > 0 &&
    !!env.PAPERCLIP_GITHUB_BROKER_TOKEN && !env.GIT_TRACE_PACKET && !env.GIT_TRACE2_EVENT;
  const tracePath = path.join(configDirectory, 'push-packets.trace');
  if (tracePush) { env.GIT_TRACE_PACKET = tracePath; env.GIT_TRACE2_EVENT = tracePath; }
  const child = spawn(executable, process.argv.slice(2), { env, stdio: 'inherit' });
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => child.kill(signal));
  const exitCode = await new Promise(resolve => {
    child.once('error', () => { process.stderr.write('Paperclip: GitHub command could not start.\n'); resolve(1); });
    child.once('exit', (code) => { closeAskpass(); resolve(code === null ? 128 : code); });
  });
  process.exitCode = exitCode;
  if (!tracePush) return;
  let reports = [];
  try {
    reports = pushReports(fs.readFileSync(tracePath, 'utf8'));
  } catch {}
  try { fs.rmSync(tracePath, { force: true }); } catch {}
  if (!reports.length) return;
  const forced = forceRequested(push.rest);
  // An unhealthy control plane (5xx, 429 or no answer) is retried with backoff for about a
  // minute, so a short outage does not lose the report: without it GitHub's push evidence
  // can never be attributed to this run. Any other rejection is final.
  const backoffUnit = /^[0-9]{1,5}$/.test(env.PAPERCLIP_GITHUB_PUSH_REPORT_BACKOFF_MS || '')
    ? Number(env.PAPERCLIP_GITHUB_PUSH_REPORT_BACKOFF_MS) : 1000;
  const backoff = [1, 2, 4, 8, 16, 32].map(step => step * backoffUnit);
  for (const report of reports) {
    for (let start = 0; start < report.updates.length; start += 100) {
      const body = JSON.stringify({ repository: report.repository, exitCode, forced, updates: report.updates.slice(start, start + 100) });
      let recorded = false, final = false, status = 'transport_unavailable';
      for (let round = 0; round <= backoff.length && !recorded && !final; round++) {
        if (round > 0) {
          process.stderr.write('Paperclip: GitHub push provenance report failed (' + status + '); retrying in ' +
            Math.ceil(backoff[round - 1] / 1000) + 's.\n');
          await new Promise(resolve => setTimeout(resolve, backoff[round - 1]));
        }
        for (let attempt = 0; attempt < bases.length && !recorded && !final; attempt++) {
          const url = bases[attempt].replace(/\/+$/, '').replace(/\/api$/, '') + '/runtime-tools/github/push-attempts';
          try {
            const response = await fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000), headers: brokerHeaders(), body });
            await response.arrayBuffer().catch(() => undefined);
            if (response.ok) recorded = true;
            else { status = 'rejected_' + response.status; final = response.status < 500 && response.status !== 429; }
          } catch { status = 'transport_unavailable'; }
        }
      }
      if (!recorded) {
        process.stderr.write('Paperclip: GitHub push provenance not recorded (' + status + '); approval attribution for this push will stay pending.\n');
        break;
      }
    }
  }
}
main().catch(() => { process.stderr.write('Paperclip: GitHub launcher_setup_failed.\n'); process.exitCode = 1; });
`;
}

/** Override inherited credentials even when adapters merge the host environment later. */
export function githubBrokerEnvironment(input: Record<string, unknown>, broker: { url: string; token: string }): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(input)) if (typeof value === "string") env[key] = value;
  for (const key of ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "PAPERCLIP_GIT_TOKEN", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "GIT_CONFIG_COUNT", "PAPERCLIP_GITHUB_OPERATION_ACTIVE"]) env[key] = "";
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(key)) env[key] = "";
  }
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  env.GIT_CONFIG_SYSTEM = "/dev/null";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_ASKPASS = "";
  env.SSH_ASKPASS = "";
  env.GIT_SSH_COMMAND = "ssh -F /dev/null -o IdentityAgent=none -o IdentitiesOnly=yes -o IdentityFile=none -o BatchMode=yes";
  env.SSH_AUTH_SOCK = "";
  env.PAPERCLIP_GITHUB_BROKER_URL = broker.url;
  env.PAPERCLIP_GITHUB_BROKER_TOKEN = broker.token;
  return env;
}
