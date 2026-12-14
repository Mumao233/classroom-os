import { readdir, readFile } from 'node:fs/promises';

const evidence = process.argv.includes('--text-evidence');
const alphaEvidence = process.argv.includes('--alpha-evidence');
const root = new URL(alphaEvidence ? '../../../outputs/pr11b-backend/alpha/site/' : evidence ? '../../../outputs/pr11b-backend/text/site/' : '../../../work/pr09a/dist/', import.meta.url);
async function files(dir) {
  const all = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const child = new URL(`${entry.name}${entry.isDirectory() ? '/' : ''}`, dir);
    if (entry.isDirectory()) all.push(...await files(child));
    else all.push(child);
  }
  return all;
}
const violations = [];
const output = await files(root);
const owner = process.argv.includes('--owner');
const text = process.argv.includes('--text');
const alpha = process.argv.includes('--alpha');
const synthetic = !owner && !text && !alpha && process.env.VITE_CAPTURE_SOURCE === 'synthetic';
if ([text, owner, alpha].filter(Boolean).length > 1) violations.push('Conflicting private modes');
if (evidence && !text) violations.push('--text-evidence requires --text');
if (alphaEvidence && !alpha) violations.push('--alpha-evidence requires --alpha');
const index = await readFile(new URL('index.html', root), 'utf8');
const access = index.match(/<meta\s+name="classroom-access"[^>]*>/g) ?? [];
const expected = alpha ? 'alpha-beta' : text ? 'text-only' : 'owner-only';
if (owner || text || alpha ? access.length !== 1 || access[0] !== `<meta name="classroom-access" content="${expected}">` : access.length !== 0) {
  violations.push('Unexpected access mode in index.html');
}
let buildIdFound = false;
let microphoneFound = false;
if (alpha && (!index.includes('https://beian.miit.gov.cn/') || !index.includes('https://beian.mps.gov.cn/'))) violations.push('Missing filing links');
for (const path of output) {
  if (/mockServiceWorker|MockWorkbench/i.test(path.pathname)) violations.push(`Mock file: ${path.pathname}`);
  if (/\.(?:js|html|css|json)$/.test(path.pathname)) {
    const contents = await readFile(path, 'utf8');
    if (contents.includes('web-alpha-0.1.0-pr09a')) buildIdFound = true;
    // The site only runs scripts of its own origin, so an inlined one could never load.
    if (/data:(?:text|application)\/(?:x-)?javascript/.test(contents)) violations.push(`Inlined script in ${path.pathname}`);
    if (!synthetic && contents.includes('此构建使用合成音频')) violations.push(`Synthetic capture source in ${path.pathname}`);
    if ((owner || text || alpha) && contents.includes('__classroomMock')) violations.push(`Mock access in ${path.pathname}`);
    if (text && /\/capture\/|\/media\/uploads|\/asr-streams|\/generation-plans|\/ws-tickets|\/auth\/register|AudioWorklet|MediaRecorder|indexedDB/.test(contents)) {
      violations.push(`Unexpected capability in ${path.pathname}`);
    }
    // Only the explicit alpha deployment may include its opt-in local microphone.
    if (contents.includes('getUserMedia')) {
      microphoneFound = true;
      if (!alpha) violations.push(`Device input in ${path.pathname}`);
    }
    for (const marker of ['mockServiceWorker.js', 'MOCK-01', '开发模拟数据', 'MOCKING_ENABLED']) {
      if (contents.includes(marker)) violations.push(`${marker} in ${path.pathname}`);
    }
  }
}
if (!output.some(path => path.pathname.endsWith('.js'))) violations.push('No production JavaScript asset');
if (alpha && !microphoneFound) violations.push('No local microphone adapter in alpha deployment');
if ((synthetic || alpha) && !output.some(path => /\/pcm-worklet-[^/]+\.js$/.test(path.pathname))) violations.push('Audio worklet is not a file of its own');
if (!buildIdFound) violations.push('Public build identifier missing');
if (violations.length) { console.error(violations.join('\n')); process.exitCode = 1; }
else console.log(`Production output checked (${output.length} files): no known mock entry markers.`);
