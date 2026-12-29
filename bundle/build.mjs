/**
 * Builds the all-in-one folder for the platform this runs on, into
 * out/enveloped, plus an archive next to it. Run `pnpm -r build` first.
 * The Node that runs this script is the one that ships in the folder.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const CADDY = '2.10.2';
const PLATFORMS = {
  'linux-x64': ['linux-x64', 'linux_amd64.tar.gz', '747df7ee74de188485157a383633a1a963fd9233b71fbb4a69ddcbcc589ce4e2cc82dacf5dbbe136cb51d17e14c59daeb5d9bc92487610b0f3b93680b2646546'],
  'linux-arm64': ['linux-arm64', 'linux_arm64.tar.gz', '6ce061a690312ab38367df3c5d5f89a2e4a263e7300d300d87356211bb81e79b15933e6d6203e03fbf26f15cc0311f264805f336147dbdd24938d84b57a4421c'],
  'darwin-x64': ['mac-intel', 'mac_amd64.tar.gz', 'd6077f7a35663b1b0436a45341e96828bb8025221b777417c781c30c56931e45209b0e5468cd6eb8ec881728c20f142a4333a878c82a10b49913384cffaf541d'],
  'darwin-arm64': ['mac-apple-silicon', 'mac_arm64.tar.gz', '3b8a4b24054bddd96cae8da5c34e48c19105be29859d6f09e37344b7e188881cfd6b0a91af3f3e8f1d10987153e6bad70d1752c967e1360cc0041fc7736076ec'],
  'win32-x64': ['windows', 'windows_amd64.zip', '88347875f0cd4b5e26bb39cd1f359613f932d54158d560e03244004d1ba6e61aae0cd625ba7c913bd46df096ef973fef2249396b0bb81143414378cb4447aeb8'],
};
const platform = PLATFORMS[`${process.platform}-${process.arch}`];
if (!platform) throw new Error(`No bundle for ${process.platform}-${process.arch}`);
const [label, caddyAsset, caddySha512] = platform;
const windows = process.platform === 'win32';
const exe = windows ? '.exe' : '';

const here = dirname(fileURLToPath(import.meta.url));
const repo = dirname(here);
const out = join(repo, 'out');
const folder = join(out, 'enveloped');
const files = join(folder, 'files');
const licenses = join(files, 'licenses');
rmSync(out, { recursive: true, force: true });
mkdirSync(licenses, { recursive: true });

// Windows' own tar also reads and writes zip; Git's does not.
const tar = windows ? join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
function sh(cmd, args, cwd) {
  const r = spawnSync(cmd, args, { cwd, stdio: 'inherit' });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed`);
}

cpSync(join(here, 'folder'), folder, { recursive: true });
cpSync(join(here, 'files'), files, { recursive: true });
for (const script of windows ? ['start.sh', 'start-docker.sh'] : ['start.bat', 'start-docker.bat']) {
  rmSync(join(folder, script));
}
if (windows) {
  for (const f of ['start.bat', 'start-docker.bat', 'START-HERE.txt']) {
    const path = join(folder, f);
    writeFileSync(path, readFileSync(path, 'utf8').replace(/\r?\n/g, '\r\n'));
  }
} else {
  for (const f of ['start.sh', 'start-docker.sh']) chmodSync(join(folder, f), 0o755);
}

const common = {
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: ['better-sqlite3'],
  legalComments: 'eof',
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
};
const relay = join(repo, 'packages/relay/dist');
const app = join(repo, 'packages/app');
await build({ ...common, entryPoints: [join(app, 'dist/server/index.js')], outfile: join(files, 'app/server/index.mjs') });
await build({ ...common, entryPoints: [join(relay, 'index.js')], outfile: join(files, 'relay/index.mjs') });
await build({ ...common, entryPoints: [join(relay, 'setup-dns.js')], outfile: join(files, 'relay/setup-dns.mjs') });
cpSync(join(app, 'dist/public'), join(files, 'app/public'), { recursive: true });

// The one native dependency, with just what it needs to load.
const sqlite = realpathSync(join(app, 'node_modules/better-sqlite3'));
const requireSqlite = createRequire(join(sqlite, 'package.json'));
const bindings = dirname(requireSqlite.resolve('bindings/package.json'));
const fileUri = dirname(createRequire(join(bindings, 'package.json')).resolve('file-uri-to-path/package.json'));
const modules = join(files, 'node_modules');
for (const part of ['package.json', 'LICENSE', 'lib', 'build/Release/better_sqlite3.node']) {
  cpSync(join(sqlite, part), join(modules, 'better-sqlite3', part), { recursive: true });
}
cpSync(bindings, join(modules, 'bindings'), { recursive: true, dereference: true });
cpSync(fileUri, join(modules, 'file-uri-to-path'), { recursive: true, dereference: true });

const node = realpathSync(process.execPath);
cpSync(node, join(files, `node${exe}`));
chmodSync(join(files, `node${exe}`), 0o755);
const nodeLicense = [join(dirname(node), 'LICENSE'), join(dirname(node), '..', 'LICENSE')].find(existsSync);
if (nodeLicense) cpSync(nodeLicense, join(licenses, 'node.txt'));

const url = `https://github.com/caddyserver/caddy/releases/download/v${CADDY}/caddy_${CADDY}_${caddyAsset}`;
const res = await fetch(url);
if (!res.ok) throw new Error(`${url}: ${res.status}`);
const archive = Buffer.from(await res.arrayBuffer());
if (createHash('sha512').update(archive).digest('hex') !== caddySha512) throw new Error('Caddy checksum mismatch');
const tmp = join(out, 'caddy');
mkdirSync(tmp);
writeFileSync(join(tmp, caddyAsset), archive);
sh(tar, ['-xf', caddyAsset], tmp);
cpSync(join(tmp, `caddy${exe}`), join(files, `caddy${exe}`));
chmodSync(join(files, `caddy${exe}`), 0o755);
cpSync(join(tmp, 'LICENSE'), join(licenses, 'caddy.txt'));
rmSync(tmp, { recursive: true });

const name = `enveloped-${label}.${windows ? 'zip' : 'tar.gz'}`;
sh(tar, windows ? ['-a', '-cf', name, 'enveloped'] : ['-czf', name, 'enveloped'], out);
console.log(`Built out/${name}`);
