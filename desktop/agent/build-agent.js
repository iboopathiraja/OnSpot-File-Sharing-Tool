'use strict';
// Builds the phone-side agent: javac (JDK 17+) against android.jar, then d8 to a dex jar that
// app_process can run. Uses only the local JDK and Android SDK; nothing is downloaded.
//   node agent/build-agent.js                 -> src/desk/agent/onspot-desk-agent.jar
//   node agent/build-agent.js --sync-android  also copies the agent sources into the OnSpot Android
//                                             app (ONSPOT_ANDROID_DIR, default ../android),
//                                             so the app carries the agent and the PC need not push it.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(__dirname, 'src');
const OUT = path.join(ROOT, 'src', 'desk', 'agent', 'onspot-desk-agent.jar');
const MIN_API = 29;
const win = process.platform === 'win32';

const exists = (p) => { try { fs.accessSync(p); return true; } catch { return false; } };
const subdirs = (d) => { try { return fs.readdirSync(d).map((n) => path.join(d, n)).filter((p) => fs.statSync(p).isDirectory()); } catch { return []; } };
const byVersionDesc = (a, b) => path.basename(b).localeCompare(path.basename(a), undefined, { numeric: true });

function sdkRoots() {
  return [
    process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT,
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk'),
    path.join(os.homedir(), 'Android', 'Sdk'),
    path.join(ROOT, '..', '..', 'Android-Build-Tools', 'sdk'),
  ].filter((p) => p && exists(p));
}

function findTool() {
  for (const sdk of sdkRoots()) {
    const platform = subdirs(path.join(sdk, 'platforms')).filter((p) => exists(path.join(p, 'android.jar'))).sort(byVersionDesc)[0];
    const bt = subdirs(path.join(sdk, 'build-tools')).filter((p) => exists(path.join(p, win ? 'd8.bat' : 'd8'))).sort(byVersionDesc)[0];
    if (platform && bt) return { androidJar: path.join(platform, 'android.jar'), d8: path.join(bt, win ? 'd8.bat' : 'd8') };
  }
  throw new Error('Android SDK with platforms/*/android.jar and build-tools/*/d8 not found (set ANDROID_HOME)');
}

function findJavac() {
  const homes = [process.env.JAVA_HOME, ...subdirs(path.join(ROOT, '..', '..', 'Android-Build-Tools', 'jdk'))].filter(Boolean);
  for (const h of homes) {
    const j = path.join(h, 'bin', win ? 'javac.exe' : 'javac');
    if (exists(j)) return { javac: j, home: h };
  }
  return { javac: 'javac', home: process.env.JAVA_HOME };
}

function javaFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? javaFiles(p) : e.name.endsWith('.java') ? [p] : [];
  });
}

function main() {
  const { androidJar, d8 } = findTool();
  const { javac, home } = findJavac();
  const env = { ...process.env, ...(home ? { JAVA_HOME: home } : {}) };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'onspot-agent-'));
  const classes = path.join(tmp, 'classes');
  fs.mkdirSync(classes);
  console.log(`javac: ${javac}\nandroid.jar: ${androidJar}\nd8: ${d8}`);
  execFileSync(javac, ['-source', '11', '-target', '11', '-Xlint:-options', '-encoding', 'UTF-8',
    '-cp', androidJar, '-d', classes, ...javaFiles(SRC)], { stdio: 'inherit', env });
  const all = [];
  (function walk(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (p.endsWith('.class')) all.push(p); } })(classes);
  const dexZip = path.join(tmp, 'agent.zip');
  execFileSync(d8, ['--release', '--min-api', String(MIN_API), '--lib', androidJar, '--output', dexZip, ...all], { stdio: 'inherit', env, shell: win });
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.copyFileSync(dexZip, OUT);
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`built ${path.relative(ROOT, OUT)} (${fs.statSync(OUT).size} bytes)`);
}

function syncAndroid() {
  const appDir = process.env.ONSPOT_ANDROID_DIR || path.join(ROOT, '..', 'android');
  const dest = path.join(appDir, 'app', 'src', 'main', 'java', 'com', 'beyondzero', 'onspot', 'desk');
  if (!exists(path.join(appDir, 'app'))) throw new Error(`OnSpot Android app not found at ${appDir}`);
  fs.mkdirSync(dest, { recursive: true });
  const files = javaFiles(path.join(SRC, 'com', 'beyondzero', 'onspot', 'desk'));
  for (const f of files) {
    const body = fs.readFileSync(f, 'utf8');
    fs.writeFileSync(path.join(dest, path.basename(f)), `// Synced from desktop/agent by build-agent.js --sync-android. Edit it there.\n${body}`);
  }
  const rules = path.join(appDir, 'app', 'proguard-rules.pro');
  const keep = '-keep class com.beyondzero.onspot.desk.** { *; }';
  const cur = exists(rules) ? fs.readFileSync(rules, 'utf8') : '';
  if (!cur.includes(keep)) fs.appendFileSync(rules, `\n# OnSpot Desk agent: started by the PC with app_process, never referenced by the app itself.\n${keep}\n`);
  console.log(`synced ${files.length} agent sources to ${path.relative(ROOT, dest)}`);
}

main();
if (process.argv.includes('--sync-android')) syncAndroid();
