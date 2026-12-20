// Render an animation page (that exposes window.renderAt(t) and window.DURATION)
// to MP4 with headless Chrome + ffmpeg.
//
//   node render.mjs <page.html> <out.mp4> [--fps 30] [--stills 3,8.5,12 --stills-dir dir]
//
// --stills writes PNG frames at the given times instead of a video (for checking).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const page = path.resolve(args[0]);
const out = args[1] ? path.resolve(args[1]) : null;
const fps = Number(opt('--fps', 30));
const stills = opt('--stills', null);
const stillsDir = path.resolve(opt('--stills-dir', '.'));
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PORT = 9300 + Math.floor(Math.random() * 500);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'anim-chrome-'));

const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
  '--window-size=1920,1080', '--hide-scrollbars', '--force-device-scale-factor=1',
  '--allow-file-access-from-files', '--no-first-run', '--no-default-browser-check', 'about:blank',
], { stdio: 'ignore' });

const sleep = ms => new Promise(r => setTimeout(r, ms));
let target;
for (let i = 0; i < 100 && !target; i++) {
  try { target = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find(t => t.type === 'page'); }
  catch { await sleep(100); }
}
if (!target) { chrome.kill(); throw new Error('Chrome did not start'); }

const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r, { once: true }));
let seq = 0; const waiting = new Map();
ws.addEventListener('message', e => {
  const m = JSON.parse(e.data);
  if (m.id && waiting.has(m.id)) { const { res, rej } = waiting.get(m.id); waiting.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result); }
});
const send = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; waiting.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
const evaluate = async expr => (await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })).result.value;

await send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
await send('Page.navigate', { url: 'file://' + page + '?render' });
for (let i = 0; i < 200; i++) { if (await evaluate('window.ready === true').catch(() => false)) break; await sleep(100); }
const duration = await evaluate('window.DURATION');

const shot = async (t, format) => {
  await evaluate(`renderAt(${t}); new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
  const { data } = await send('Page.captureScreenshot', format === 'png' ? { format: 'png' } : { format: 'jpeg', quality: 94 });
  return Buffer.from(data, 'base64');
};

try {
  if (stills) {
    fs.mkdirSync(stillsDir, { recursive: true });
    for (const t of stills.split(',').map(Number)) {
      const f = path.join(stillsDir, `still-${t.toFixed(2)}.png`);
      fs.writeFileSync(f, await shot(t, 'png'));
      console.log(f);
    }
  } else {
    const frames = Math.round(duration * fps);
    const ff = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(fps), '-i', '-',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '18', '-preset', 'slow', '-movflags', '+faststart', out], { stdio: ['pipe', 'inherit', 'inherit'] });
    const done = new Promise((res, rej) => ff.on('close', c => c === 0 ? res() : rej(new Error('ffmpeg exited ' + c))));
    for (let i = 0; i < frames; i++) {
      const buf = await shot(i / fps, 'jpeg');
      if (!ff.stdin.write(buf)) await new Promise(r => ff.stdin.once('drain', r));
      if (i % 150 === 0) console.log(`frame ${i}/${frames}`);
    }
    ff.stdin.end(); await done;
    console.log('wrote', out);
  }
} finally {
  ws.close();
  const exited = new Promise(r => chrome.once('exit', r));
  chrome.kill(); await Promise.race([exited, sleep(3000)]);
  try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
}
