// Zero-dependency smoke test for WikiGlobe using Node 22 + Chromium CDP.
// Tests desktop (1280x800), mobile (390x844), file:// mode, search, tours, deep-links, i18n, and xr.html.
// Run: node scripts/smoke-test.mjs
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

function findBrowser() {
  const candidates = [
    process.env.CHROME_BIN,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const c of candidates) if (fs.existsSync(c)) return c;
  for (const cmd of ['google-chrome', 'chromium', 'chromium-browser']) {
    try {
      const p = execFileSync('which', [cmd], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (p && fs.existsSync(p)) return p;
    } catch {}
  }
  const pwDir = path.join(os.homedir(), 'AppData', 'Local', 'ms-playwright');
  if (fs.existsSync(pwDir)) {
    for (const d of fs.readdirSync(pwDir).sort().reverse()) {
      if (d.startsWith('chromium-')) {
        const exe = path.join(pwDir, d, 'chrome-win64', 'chrome.exe');
        if (fs.existsSync(exe)) return exe;
      }
    }
  }
  throw new Error('No Chrome/Chromium binary found (set CHROME_BIN)');
}

function startStaticServer() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const reqPath = (req.url || '/').split('?')[0];
      const rel = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
      const full = path.resolve(ROOT, rel);
      if (!full.startsWith(ROOT) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
        res.writeHead(404); res.end('not found'); return;
      }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
      fs.createReadStream(full).pipe(res);
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}

class CDPClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.events = [];
    this.ready = new Promise((res, rej) => {
      this.ws.addEventListener('open', res, { once: true });
      this.ws.addEventListener('error', rej, { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { res, rej } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message));
        else res(msg.result);
      } else if (msg.method) {
        this.events.push(msg);
      }
    });
  }
  async send(method, params = {}) {
    await this.ready;
    const id = ++this.id;
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evalJS(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error('JS exception: ' + JSON.stringify(r.exceptionDetails));
    return r.result ? r.result.value : undefined;
  }
  close() { this.ws.close(); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const assert = (cond, msg) => { if (!cond) throw new Error('Assertion failed: ' + msg); };

const browserExe = findBrowser();
const { srv, port } = await startStaticServer();
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-smoke-'));
const dbgPort = 9220 + Math.floor(Math.random() * 500);
const chromeStderr = [];
const glFlags = process.platform === 'win32'
  ? ['--disable-gpu', '--enable-unsafe-swiftshader']
  : ['--use-gl=angle', '--use-angle=swiftshader', '--enable-webgl', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'];
const proc = spawn(browserExe, [
  '--headless=new',
  '--no-sandbox',
  '--disable-dev-shm-usage',
  ...glFlags,
  `--remote-debugging-port=${dbgPort}`,
  `--user-data-dir=${userDataDir}`,
  'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] });
proc.stderr.on('data', (d) => chromeStderr.push(d.toString()));

let cdp;
try {
  let wsUrl = '';
  for (let i = 0; i < 40; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${dbgPort}/json/list`)).json();
      const page = list.find((t) => t.type === 'page');
      if (page) { wsUrl = page.webSocketDebuggerUrl; break; }
    } catch {}
    await sleep(250);
  }
  if (!wsUrl) throw new Error('Timed out waiting for CDP target. Chrome stderr:\n' + chromeStderr.join('').slice(-1500));
  cdp = new CDPClient(wsUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');

  const navigateAndWait = async (url, width, height) => {
    cdp.events.length = 0;
    await cdp.send('Page.navigate', { url: 'about:blank' });
    await sleep(100);
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor: 1, mobile: width < 500,
    });
    await cdp.send('Page.navigate', { url });
    for (let i = 0; i < 40; i++) {
      const ready = await cdp.evalJS('document.readyState');
      if (ready === 'complete') break;
      await sleep(150);
    }
    if (url.includes('index.html')) {
      let mapReady = false;
      for (let i = 0; i < 80; i++) {
        if (cdp.events.some((e) => e.method === 'Runtime.exceptionThrown')) break;
        mapReady = await cdp.evalJS("typeof map !== 'undefined' && !!map.getSource('tour')");
        if (mapReady) break;
        await sleep(250);
      }
      const earlyErrs = cdp.events
        .filter((e) => e.method === 'Runtime.exceptionThrown')
        .map((e) => e.params.exceptionDetails?.exception?.description || e.params.exceptionDetails?.text || 'exception');
      assert(earlyErrs.length === 0, `Uncaught exceptions on ${url}: ${earlyErrs.join('; ')}`);
      assert(mapReady, `MapLibre style/sources did not initialize on ${url}`);
    } else if (url.includes('xr.html')) {
      for (let i = 0; i < 40; i++) {
        if (cdp.events.some((e) => e.method === 'Runtime.exceptionThrown')) break;
        const xrReady = await cdp.evalJS("!!document.querySelector('canvas') && !!(window.WIKIGLOBE_CITIES)");
        if (xrReady) break;
        await sleep(250);
      }
    }
    await sleep(600);
    const runtimeErrs = cdp.events
      .filter((e) => e.method === 'Runtime.exceptionThrown')
      .map((e) => {
        const d = e.params.exceptionDetails || {};
        return `${d.text || 'exception'} @ ${d.url || ''}:${d.lineNumber}:${d.columnNumber} — ${d.exception?.description || ''}`;
      });
    assert(runtimeErrs.length === 0, `Uncaught exceptions on ${url}: ${runtimeErrs.join('; ')}`);
  };

  const base = `http://127.0.0.1:${port}`;
  console.log('1) Desktop index.html check...');
  await navigateAndWait(`${base}/index.html`, 1280, 800);
  const metaCheck = await cdp.evalJS(`(() => {
    const keys = Object.keys(I18N.vi);
    const parity = ['en','fr','ja'].every(l => keys.every(k => typeof I18N[l][k] === 'string' && I18N[l][k].length > 0));
    const ogImg = document.querySelector('meta[property="og:image"]')?.content || '';
    const twCard = document.querySelector('meta[name="twitter:card"]')?.content || '';
    const rect = (el) => { const r = el.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width), height: Math.round(r.height) }; };
    return {
      cities: (window.WIKIGLOBE_CITIES?.cities || []).length,
      places: (window.WIKIGLOBE_PLACES?.places || []).length,
      people: (window.WIKIGLOBE_PEOPLE?.people || []).length,
      globalCount: lastGlobalCount,
      parity, keys: keys.length, ogImg, twCard,
      tours: TOURS.length,
      hintRect: rect(document.getElementById('hint')),
      legendRect: rect(document.getElementById('legend')),
    };
  })()`);
  console.log('  meta:', metaCheck);
  assert(metaCheck.cities > 3000, 'cities loaded');
  assert(metaCheck.places > 20000, 'places loaded');
  assert(metaCheck.globalCount > 3000, 'global tier populated immediately');
  assert(metaCheck.hintRect.bottom <= metaCheck.legendRect.top || metaCheck.hintRect.left >= metaCheck.legendRect.right, 'hint does not overlap legend');
  assert(metaCheck.parity, 'I18N 4-locale parity');
  assert(metaCheck.ogImg.includes('og-image.png'), 'og:image present');
  assert(metaCheck.twCard === 'summary_large_image', 'twitter:card present');
  assert(metaCheck.tours === 4, '4 guided tours defined');

  console.log('2) Instant local search check...');
  const searchRes = await cdp.evalJS(`(() => {
    const q = document.getElementById('q');
    q.value = 'angkor';
    q.dispatchEvent(new Event('input', { bubbles: true }));
    const rows = [...document.querySelectorAll('#results .row[data-i]')].map(r => r.textContent);
    const vnHits = searchLocal('tay an').map(h => h.title);
    return { count: rows.length, first: rows[0] || '', vnHits };
  })()`);
  console.log('  search:', searchRes);
  assert(searchRes.count >= 1, 'local search rendered immediately');
  assert(searchRes.vnHits.length >= 1, 'diacritic-folded search works');

  console.log('3) Guided tour UI & navigation check...');
  const tourRes = await cdp.evalJS(`(async () => {
    startTour('vietnam', 0);
    const step1 = document.getElementById('tourstep').textContent;
    const stop1 = document.getElementById('tourstop').textContent;
    document.getElementById('tournext').click();
    await new Promise(r => setTimeout(r, 650));
    const step2 = document.getElementById('tourstep').textContent;
    const stop2 = document.getElementById('tourstop').textContent;
    const hash = location.hash;
    const tourOn = document.getElementById('tourbar').classList.contains('on');
    const panelOn = document.getElementById('panel').classList.contains('open');
    const rect = (el) => { const r = el.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right), height: Math.round(r.height) }; };
    const tourRect = rect(document.getElementById('tourbar'));
    const panelRect = rect(document.getElementById('panel'));
    const h1Rect = rect(document.getElementById('p-title'));
    const bodyRect = rect(document.querySelector('#panel .body'));
    const legStyle = getComputedStyle(document.getElementById('legend'));
    const legOp = parseFloat(legStyle.opacity);
    const legPe = legStyle.pointerEvents;
    stopTour();
    return { step1, stop1, step2, stop2, hash, tourOn, panelOn, tourRect, panelRect, h1Rect, bodyRect, legOp, legPe };
  })()`);
  console.log('  tour:', { step1: tourRes.step1, stop1: tourRes.stop1, step2: tourRes.step2, stop2: tourRes.stop2, tourRight: Math.round(tourRes.tourRect.right), panelLeft: Math.round(tourRes.panelRect.left), h1Top: Math.round(tourRes.h1Rect.top), bodyTop: Math.round(tourRes.bodyRect.top), legOp: tourRes.legOp });
  assert(tourRes.tourOn && tourRes.panelOn, 'tour bar & article panel opened');
  assert(tourRes.stop1 !== tourRes.stop2, 'tournext advances stop');
  assert(tourRes.hash.includes('/tour=vietnam/1'), 'hash updated with tour & step');
  assert(tourRes.tourRect.right <= tourRes.panelRect.left + 1, 'tourbar clears panel on desktop');
  assert(tourRes.h1Rect.height >= 20 && tourRes.h1Rect.top >= tourRes.bodyRect.top - 2, 'article h1 is visible and unclipped');
  assert(tourRes.legPe === 'none' && tourRes.legOp <= 0.1, 'legend hides during tour');

  console.log('3b) GIS / HCMC planning overlay check...');
  const gisRes = await cdp.evalJS(`(() => {
    setGisOpen(true);
    const n = loadGeoJsonOverlay({
      type: 'FeatureCollection',
      features: [{
        type: 'Feature',
        properties: { name: 'Khu do thi Thu Thiem', qh: '2040' },
        geometry: { type: 'Polygon', coordinates: [[[106.71,10.76],[106.73,10.76],[106.73,10.78],[106.71,10.78],[106.71,10.76]]] }
      }]
    });
    const open = document.getElementById('gisbar').classList.contains('on');
    const clearShown = document.getElementById('gisclear').style.display !== 'none';
    clearGisOverlay();
    setGisOpen(false);
    return { n, open, clearShown };
  })()`);
  console.log('  gis:', gisRes);
  assert(gisRes.n === 1 && gisRes.open && gisRes.clearShown, 'GIS overlay loaded GeoJSON');

  console.log('4) Shareable article deep-link check...');
  await navigateAndWait(`${base}/index.html#12.00/13.4125/103.8670/en/a=Angkor%20Wat`, 1280, 800);
  const deepRes = await cdp.evalJS(`({
    lang: LANG,
    panelOpen: document.getElementById('panel').classList.contains('open'),
    title: document.getElementById('p-title').textContent,
    onboardHidden: document.getElementById('onboard').classList.contains('hide'),
  })`);
  console.log('  deep-link:', deepRes);
  assert(deepRes.lang === 'en' && deepRes.panelOpen && deepRes.onboardHidden, 'deep-link opened article in EN');

  console.log('5) Mobile 390x844 layout check...');
  await navigateAndWait(`${base}/index.html`, 390, 844);
  const mobRes = await cdp.evalJS(`(async () => {
    startTour('silk', 0);
    await new Promise(r => setTimeout(r, 450));
    const tb = document.getElementById('tourbar').getBoundingClientRect();
    const pn = document.getElementById('panel').getBoundingClientRect();
    document.getElementById('gisbtn').click();
    await new Promise(r => setTimeout(r, 450));
    const gb = document.getElementById('gisbar').getBoundingClientRect();
    const panelClosedOnGis = !document.getElementById('panel').classList.contains('open');
    const gisState = gisOpen;
    setGisOpen(false);
    return {
      docW: document.documentElement.scrollWidth,
      winW: window.innerWidth,
      winH: window.innerHeight,
      tourTop: Math.round(tb.top), tourBottom: Math.round(tb.bottom), tourW: Math.round(tb.width),
      panelTop: Math.round(pn.top),
      gisTop: Math.round(gb.top), gisBottom: Math.round(gb.bottom), gisW: Math.round(gb.width),
      panelClosedOnGis, gisState,
    };
  })()`);
  console.log('  mobile:', mobRes);
  assert(mobRes.docW <= mobRes.winW, 'no horizontal overflow on 390px');
  assert(mobRes.tourW <= mobRes.winW && mobRes.tourTop >= 45 && mobRes.tourBottom <= mobRes.panelTop + 2, 'tourbar docked cleanly above panel on 390px');
  assert(mobRes.gisState && mobRes.panelClosedOnGis && mobRes.gisW <= mobRes.winW && mobRes.gisTop > 0 && mobRes.gisBottom <= mobRes.winH, 'gisbar opens visibly on 390px');

  console.log('6) file:// compatibility check...');
  const fileUrl = pathToFileURL(path.join(ROOT, 'index.html')).href;
  await navigateAndWait(fileUrl, 1280, 800);
  const fileRes = await cdp.evalJS(`({
    cities: (window.WIKIGLOBE_CITIES?.cities || []).length,
    places: (window.WIKIGLOBE_PLACES?.places || []).length,
  })`);
  console.log('  file://:', fileRes);
  assert(fileRes.cities > 3000 && fileRes.places > 20000, 'static JS globals work over file://');

  console.log('7) xr.html check...');
  await navigateAndWait(`${base}/xr.html`, 1280, 800);
  const xrRes = await cdp.evalJS(`({
    cities: (window.WIKIGLOBE_CITIES?.cities || []).length,
    community: (window.WIKIGLOBE_COMMUNITY || []).length,
    canvas: !!document.querySelector('canvas'),
  })`);
  console.log('  xr.html:', xrRes);
  assert(xrRes.cities > 3000 && xrRes.community > 0 && xrRes.canvas, 'xr.html initialized');

  console.log('ALL SMOKE TESTS PASSED');
} catch (err) {
  console.error('SMOKE TEST FAILED:', err);
  process.exitCode = 1;
} finally {
  if (cdp) cdp.close();
  proc.kill();
  srv.close();
  await sleep(300);
  try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
}
