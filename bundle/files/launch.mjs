/**
 * Starts everything in this folder. See START-HERE.txt.
 *   (no option)   normal start; asks one question the first time
 *   --demo        two people and a relay on this computer, to try it out
 *   --no-open     don't open the browser
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const files = dirname(fileURLToPath(import.meta.url));
const root = dirname(files);
const settingsFile = join(root, 'settings.txt');
const demo = process.argv.includes('--demo');
const data = join(root, 'data', demo ? 'demo' : '');
const exe = process.platform === 'win32' ? '.exe' : '';

const children = new Set();
let stopping = false;
function stop(code) {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill();
  setTimeout(() => process.exit(code), children.size ? 1500 : 0);
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => stop(0));

function fail(message) {
  console.error(`\n${message}\n`);
  stop(1);
}

/** Run one part, restarting it if it dies after having worked for a while. */
function run(name, command, args, env) {
  const started = Date.now();
  const child = spawn(command, args, {
    cwd: root,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  children.add(child);
  child.on('error', (err) => fail(`Could not start the ${name}: ${err.message}`));
  child.on('exit', () => {
    children.delete(child);
    if (stopping) return;
    if (Date.now() - started < 15_000) return fail(`The ${name} stopped. The reason is printed above.`);
    console.error(`The ${name} stopped; starting it again.`);
    setTimeout(() => !stopping && run(name, command, args, env), 2000);
  });
}
const runNode = (name, script, env) => run(name, process.execPath, [join(files, script)], env);

/** null when we can use the port, otherwise the reason we can't. */
function portProblem(port, host) {
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', (err) => resolve(err.code));
    server.listen(port, host, () => server.close(() => resolve(null)));
  });
}

async function requirePorts(ports, host) {
  for (const port of ports) {
    const problem = await portProblem(port, host);
    if (problem === 'EACCES') {
      fail(`Hosting needs port ${port}, which only an administrator may open.\nRun it like this instead:  sudo ./start.sh`);
      return false;
    }
    if (problem) {
      fail(`Port ${port} is already in use (${problem}). Is Enveloped already running, or another server?`);
      return false;
    }
  }
  return true;
}

function readSettings() {
  const settings = {};
  for (const line of readFileSync(settingsFile, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) settings[m[1]] = m[2];
  }
  return settings;
}

async function firstRun() {
  let domain = '';
  if (process.stdin.isTTY) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    console.log(`
Welcome to Enveloped!

  Joining a friend who already hosts it?  Just press Enter.
  Hosting it for yourself and friends?    Type the domain that points to
                                          this computer, like chat.example.com
`);
    domain = (await rl.question('Domain (or Enter to skip): ')).trim();
    rl.close();
  }
  domain = domain.replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase();
  writeFileSync(
    settingsFile,
    `# Fill in DOMAIN only on the computer that hosts Enveloped for everyone.\n# Restart after changing this file.\nDOMAIN=${domain}\n`,
  );
}

async function waitFor(url) {
  for (let i = 0; i < 100 && !stopping; i++) {
    if (await fetch(url).then((r) => r.ok, () => false)) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

function openBrowser(url) {
  if (process.argv.includes('--no-open')) return;
  const [cmd, args] =
    process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => undefined).unref();
}

const RELAY = 'http://127.0.0.1:8825';
const banner = (text) => console.log(`\n${'='.repeat(64)}\n${text}\n${'='.repeat(64)}\n`);

async function startDemo() {
  if (!(await requirePorts([2525, 8825, 8787, 8788], '127.0.0.1'))) return;
  runNode('relay', 'relay/index.mjs', {
    RELAY_DOMAIN: 'demo.test',
    RELAY_HTTP_HOST: '127.0.0.1',
    RELAY_DATA_DIR: join(data, 'relay'),
  });
  for (const [person, port] of [['one', '8787'], ['two', '8788']]) {
    runNode(`app ${person}`, 'app/server/index.mjs', {
      APP_PORT: port,
      APP_DATA_DIR: join(data, `person-${person}`),
      APP_DEFAULT_RELAY_URL: RELAY,
    });
  }
  const up = await Promise.all([RELAY, 'http://127.0.0.1:8787', 'http://127.0.0.1:8788'].map((u) => waitFor(`${u}/healthz`)));
  if (!up.every(Boolean)) return;
  banner(`Demo is running, only on this computer.

  Person one:  http://localhost:8787
  Person two:  http://localhost:8788

Set up both, then invite one from the other. Press Ctrl+C to stop.`);
  openBrowser('http://localhost:8787');
  openBrowser('http://localhost:8788');
}

async function startJoined(settings) {
  const port = settings.APP_PORT || '8787';
  if (!(await requirePorts([Number(port)], '127.0.0.1'))) return;
  runNode('app', 'app/server/index.mjs', { APP_PORT: port, APP_DATA_DIR: data });
  const url = `http://localhost:${port}`;
  if (!(await waitFor(`http://127.0.0.1:${port}/healthz`))) return;
  banner(`Enveloped is running:  ${url}

Keep this window open while you use it. Press Ctrl+C to stop.`);
  openBrowser(url);
}

async function startHosting(domain) {
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(domain)) return fail(`"${domain}" in settings.txt is not a domain name.`);
  if (!(await requirePorts([25, 80, 443], '0.0.0.0')) || !(await requirePorts([8787, 8825], '127.0.0.1'))) return;
  const relayEnv = {
    RELAY_DOMAIN: domain,
    RELAY_HTTP_HOST: '127.0.0.1',
    RELAY_SMTP_PORT: '25',
    RELAY_DATA_DIR: join(data, 'relay'),
  };
  // Creates the DKIM key the relay signs with, and shows what DNS still needs.
  await new Promise((resolve) => {
    spawn(process.execPath, [join(files, 'relay/setup-dns.mjs')], {
      env: { ...process.env, ...relayEnv },
      stdio: 'inherit',
    }).on('exit', resolve);
  });
  if (stopping) return;
  const fresh = !existsSync(join(data, 'app.sqlite'));
  const setupCode = randomBytes(5).toString('hex');
  runNode('relay', 'relay/index.mjs', relayEnv);
  runNode('app', 'app/server/index.mjs', {
    APP_DATA_DIR: data,
    APP_SETUP_CODE: setupCode,
    APP_TRUST_PROXY: '1',
    APP_DEFAULT_RELAY_URL: `https://${domain}`,
    APP_PICKUP_URL: RELAY,
  });
  run('web server', join(files, `caddy${exe}`), ['run', '--config', join(files, 'Caddyfile'), '--adapter', 'caddyfile'], {
    DOMAIN: domain,
    APP_UPSTREAM: '127.0.0.1:8787',
    RELAY_UPSTREAM: '127.0.0.1:8825',
    XDG_DATA_HOME: data,
    XDG_CONFIG_HOME: data,
  });
  const up = await Promise.all([waitFor('http://127.0.0.1:8787/healthz'), waitFor(`${RELAY}/healthz`)]);
  if (!up.every(Boolean)) return;
  banner(`Enveloped is running:  https://${domain}
${fresh ? `\nYour one-time setup code:  ${setupCode}\n` : ''}
Friends run this same folder on their own computer, press Enter at the
domain question, and enter this relay address:  https://${domain}

If any line above is marked with a cross, fix that DNS record first.
Press Ctrl+C to stop.`);
}

mkdirSync(data, { recursive: true });
if (demo) {
  await startDemo();
} else {
  if (!existsSync(settingsFile)) await firstRun();
  const settings = readSettings();
  await (settings.DOMAIN ? startHosting(settings.DOMAIN.toLowerCase()) : startJoined(settings));
}
