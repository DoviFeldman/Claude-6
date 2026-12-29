/**
 * Sets up and runs everything in this folder. See START-HERE.txt.
 * --service is how the background service on Linux calls it.
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const files = dirname(fileURLToPath(import.meta.url));
const root = dirname(files);
const settingsFile = join(root, 'settings.txt');
const service = process.argv.includes('--service');
const interactive = Boolean(process.stdin.isTTY) && !service;
const data = join(root, 'data');
const UNIT = '/etc/systemd/system/enveloped.service';
const exe = process.platform === 'win32' ? '.exe' : '';

// Only automated tests change these: mail and certificates need the real ports.
const port = (name, normal) => Number(process.env[name] || normal);
const smtpPort = port('SMTP_PORT', 25);
const httpPort = port('HTTP_PORT', 80);
const httpsPort = port('HTTPS_PORT', 443);
const appPort = port('APP_PORT', 8787);
const relayPort = port('RELAY_PORT', 8825);
const RELAY = `http://127.0.0.1:${relayPort}`;
const APP = `http://127.0.0.1:${appPort}`;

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
      fail(`A mail server needs port ${port}, which only an administrator may open.\nRun it like this instead:  sudo ./start.sh`);
      return false;
    }
    if (problem) {
      fail(`Port ${port} is already in use (${problem}). Is Enveloped already running, or another mail or web server?`);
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

async function ask(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  rl.on('SIGINT', () => {
    rl.close();
    stop(0);
  });
  const answer = await rl.question(question);
  rl.close();
  return answer.trim();
}

const cleanDomain = (s) => s.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
const isDomain = (s) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(s);

async function firstRun() {
  let domain = '';
  if (interactive) {
    console.log(`
Welcome to Enveloped!

This sets up your own private chat and mail server. All it needs is a domain
or subdomain that you control, like chat.example.com.
`);
    while (!isDomain(domain)) domain = cleanDomain(await ask('Your domain: '));
  }
  writeFileSync(
    settingsFile,
    `# Restart after changing this file.

# The domain of this server.
DOMAIN=${domain}

# Only if your hosting company blocks outgoing port 25: send through a mail
# provider instead, like smtp://user:password@smtp.example.com:587
RELAY_SMTP_URL=
`,
    { mode: 0o600 },
  );
}

/** Creates the DKIM key the relay signs with, and checks DNS. */
function checkDns(env) {
  return new Promise((resolve) => {
    spawn(process.execPath, [join(files, 'relay/setup-dns.mjs')], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'inherit', 'inherit'],
    }).on('exit', (code) => resolve(code === 0));
  });
}

async function waitFor(url) {
  for (let i = 0; i < 100 && !stopping; i++) {
    if (await fetch(url).then((r) => r.ok, () => false)) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

async function announce(domain) {
  const up = await Promise.all([waitFor(`${APP}/healthz`), waitFor(`${RELAY}/healthz`)]);
  if (!up.every(Boolean)) return false;
  const { setup } = await (await fetch(`${APP}/api/state`)).json();
  const line = '='.repeat(64);
  console.log(`
${line}
Enveloped is running:  ${publicUrl(domain)}
${setup ? '' : `\nOpen it and enter this one-time setup code:  ${setupCode()}\n`}${line}
`);
  return true;
}

const publicUrl = (domain) => `https://${domain}${httpsPort === 443 ? '' : `:${httpsPort}`}`;

/** Kept in a file so it stays the same until setup is finished. */
function setupCode() {
  const file = join(data, 'setup-code.txt');
  if (!existsSync(file)) writeFileSync(file, randomBytes(5).toString('hex'), { mode: 0o600 });
  return readFileSync(file, 'utf8').trim();
}

/** Keep running after logout and reboots. */
async function installService(domain) {
  const quote = (path) => `"${path.replace(/%/g, '%%').replace(/(["\\])/g, '\\$1')}"`;
  writeFileSync(
    UNIT,
    `[Unit]
Description=Enveloped private chat and mail server
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=${quote(process.execPath)} ${quote(join(files, 'launch.mjs'))} --service
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
`,
  );
  for (const args of [['daemon-reload'], ['enable', 'enveloped'], ['restart', 'enveloped']]) {
    if (spawnSync('systemctl', args, { stdio: 'inherit' }).status !== 0) {
      return fail(`systemctl ${args.join(' ')} failed.`);
    }
  }
  if (!(await announce(domain))) return fail('It did not start. See why with:  sudo journalctl -u enveloped');
  console.log(`It keeps running after you log out and after reboots.
  Stop:     sudo systemctl stop enveloped
  Restart:  sudo systemctl restart enveloped
  Logs:     sudo journalctl -u enveloped
  Remove:   sudo systemctl disable --now enveloped
`);
}

function startParts(domain, relayEnv) {
  runNode('mail server', 'relay/index.mjs', relayEnv);
  runNode('app', 'app/server/index.mjs', {
    APP_PORT: String(appPort),
    APP_DATA_DIR: data,
    APP_SETUP_CODE: setupCode(),
    APP_TRUST_PROXY: '1',
    APP_DEFAULT_RELAY_URL: publicUrl(domain),
    APP_PICKUP_URL: RELAY,
  });
  run('web server', join(files, `caddy${exe}`), ['run', '--config', join(files, 'Caddyfile'), '--adapter', 'caddyfile'], {
    DOMAIN: domain,
    HTTP_PORT: String(httpPort),
    HTTPS_PORT: String(httpsPort),
    APP_UPSTREAM: `127.0.0.1:${appPort}`,
    RELAY_UPSTREAM: `127.0.0.1:${relayPort}`,
    XDG_DATA_HOME: data,
    XDG_CONFIG_HOME: data,
  });
}

async function main() {
  // Before any questions, so nobody answers them only to be told to use sudo.
  if (!(await requirePorts([smtpPort, httpPort, httpsPort], '0.0.0.0'))) return;
  if (!(await requirePorts([appPort, relayPort], '127.0.0.1'))) return;
  mkdirSync(data, { recursive: true });
  if (!existsSync(settingsFile)) await firstRun();
  const settings = readSettings();
  const domain = cleanDomain(settings.DOMAIN ?? '');
  if (!isDomain(domain)) return fail('Put your domain in settings.txt, after DOMAIN=, then start again.');

  const relayEnv = {
    RELAY_DOMAIN: domain,
    RELAY_HTTP_HOST: '127.0.0.1',
    RELAY_HTTP_PORT: String(relayPort),
    RELAY_SMTP_PORT: String(smtpPort),
    RELAY_DATA_DIR: join(data, 'relay'),
    ...(settings.RELAY_SMTP_URL ? { RELAY_SMTP_URL: settings.RELAY_SMTP_URL } : {}),
  };
  if (!service) {
    console.log('\nAdd these DNS records where you manage your domain.\n');
    while (!(await checkDns(relayEnv)) && interactive && !stopping) {
      const answer = await ask('\nPress Enter to check again, or type s to start anyway: ');
      if (/^s/i.test(answer)) break;
      console.log('');
    }
  }
  if (stopping) return;
  if (interactive && process.getuid?.() === 0 && existsSync('/run/systemd/system')) {
    const answer = await ask('\nKeep it running in the background, also after reboots? [Y/n] ');
    if (!/^n/i.test(answer)) return installService(domain);
  }
  startParts(domain, relayEnv);
  if (await announce(domain)) console.log('Keep this window open. Press Ctrl+C to stop.\n');
}

await main();
