/* QuickRequest — a tiny, account-free API client. All data lives in localStorage. */
(() => {
  'use strict';

  // ---------- helpers ----------
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const uid = () => Math.random().toString(36).slice(2, 10);
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const h = (tag, attrs = {}, ...kids) => {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'html') el.innerHTML = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k in el && typeof v !== 'string') el[k] = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : String(kid));
    return el;
  };
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const escText = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const fmtBytes = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(2)} KB` : `${(n / 1048576).toFixed(2)} MB`);
  const fmtMs = (n) => (n < 1000 ? `${Math.round(n)} ms` : `${(n / 1000).toFixed(2)} s`);
  const xIcon = (size = 8) => h('span', { class: 'x-icon', html: `<svg width="${size}" height="${size}" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M1.5 1.5l7 7M8.5 1.5l-7 7"/></svg>` });
  const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => t.classList.remove('show'), 1800);
  }

  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); }
    catch {
      const ta = h('textarea', { style: 'position:fixed;opacity:0' });
      ta.value = text; document.body.append(ta); ta.select(); document.execCommand('copy'); ta.remove();
    }
  }

  const b64encode = (bytes) => {
    let s = ''; const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) s += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    return btoa(s);
  };
  const b64decode = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const b64urlEncodeStr = (str) => b64encode(new TextEncoder().encode(str)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const b64urlDecodeStr = (s) => new TextDecoder().decode(b64decode(s.replace(/-/g, '+').replace(/_/g, '/')));

  // ---------- model ----------
  const emptyRow = () => ({ enabled: true, key: '', value: '', description: '' });
  const newRequest = (over = {}) => ({
    id: uid(),
    name: 'Untitled Request',
    method: 'GET',
    url: '',
    params: [],
    headers: [],
    auth: { type: 'none', token: '', username: '', password: '', key: '', value: '', addTo: 'header' },
    body: { mode: 'none', rawType: 'json', raw: '', urlencoded: [], formdata: [] },
    settings: { proxy: true, followRedirects: true, timeout: 30000 },
    response: null,
    reqTab: 'params',
    savedId: null,
    ...over,
  });

  const LS_KEY = 'quickrequest:v1';
  let state = {
    tabs: [], activeId: null, saved: [], history: [],
    ui: { sidebar: true, sbTab: 'saved', split: 260, resTab: 'body', bodyView: 'pretty', wrap: false },
  };

  // ---------- storage (IndexedDB, falls back to localStorage) ----------
  const DB_NAME = 'quickrequest';
  const STORE = 'kv';
  let dbPromise = null;
  function db() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        if (!window.indexedDB) return reject(new Error('IndexedDB unavailable'));
        const open = indexedDB.open(DB_NAME, 1);
        open.onupgradeneeded = () => open.result.createObjectStore(STORE);
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
    }
    return dbPromise;
  }
  async function idb(mode, fn) {
    const d = await db();
    return new Promise((resolve, reject) => {
      const tx = d.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req && req.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }
  const idbGet = (key) => idb('readonly', (st) => st.get(key));
  const idbSet = (key, val) => idb('readwrite', (st) => st.put(val, key));
  let useLocalStorage = false;

  async function load() {
    let s = null;
    try {
      s = await idbGet('state');
      if (!s) {
        // one-time migration from the old localStorage format
        const old = localStorage.getItem(LS_KEY);
        if (old) {
          s = JSON.parse(old);
          await idbSet('state', s);
          localStorage.removeItem(LS_KEY);
        }
      }
    } catch {
      useLocalStorage = true;
      try { s = JSON.parse(localStorage.getItem(LS_KEY)); } catch { /* ignore */ }
    }
    if (s && Array.isArray(s.tabs)) state = { ...state, ...s, ui: { ...state.ui, ...(s.ui || {}) } };
    delete state.envs; delete state.activeEnv;
    state.tabs = state.tabs.map((t) => normalize({ ...t, response: null }));
    if (!state.tabs.length) state.tabs.push(newRequest());
    if (!state.tabs.find((t) => t.id === state.activeId)) state.activeId = state.tabs[0].id;
    // ask the browser not to evict our data when the disk gets full
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  }
  function normalize(r) {
    const base = newRequest();
    return {
      ...base, ...r,
      auth: { ...base.auth, ...(r.auth || {}) },
      body: { ...base.body, ...(r.body || {}) },
      settings: { ...base.settings, ...(r.settings || {}) },
    };
  }
  let saveTimer;
  function storedCopy() {
    // Responses are never stored: only the requests themselves are kept.
    return JSON.parse(JSON.stringify({ ...state, tabs: state.tabs.map((t) => ({ ...t, response: null })) }));
  }
  async function writeNow() {
    clearTimeout(saveTimer); saveTimer = null;
    const copy = storedCopy();
    if (!useLocalStorage) {
      try { await idbSet('state', copy); return; } catch { useLocalStorage = true; }
    }
    try { localStorage.setItem(LS_KEY, JSON.stringify(copy)); }
    catch { toast('Storage is full — export your data and clear history'); }
  }
  function persist() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(writeNow, 250);
  }
  // flush pending changes when the page is hidden or closed
  const flush = () => { if (saveTimer) writeNow(); };
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });
  window.addEventListener('pagehide', flush);

  const cur = () => state.tabs.find((t) => t.id === state.activeId);
  const snapshot = (r) => {
    const s = clone({ ...r, response: null });
    s.body.formdata = (s.body.formdata || []).map((f) => (f.type === 'file' ? { ...f, data: '' } : f));
    return s;
  };

  // ---------- URL <-> params ----------
  function parseQuery(url) {
    const noHash = url.split('#')[0];
    const qi = noHash.indexOf('?');
    if (qi < 0) return [];
    return noHash.slice(qi + 1).split('&').filter((p) => p !== '').map((p) => {
      const i = p.indexOf('=');
      return { ...emptyRow(), key: i < 0 ? p : p.slice(0, i), value: i < 0 ? '' : p.slice(i + 1) };
    });
  }
  function syncParamsFromUrl(req) {
    const parsed = parseQuery(req.url);
    const old = req.params.filter((p) => p.key || p.value || p.description);
    const disabled = old.filter((p) => !p.enabled);
    const enabledOld = old.filter((p) => p.enabled);
    parsed.forEach((p, i) => { if (enabledOld[i] && enabledOld[i].key === p.key) p.description = enabledOld[i].description; });
    req.params = [...parsed, ...disabled];
  }
  function syncUrlFromParams(req) {
    const [beforeHash, ...hashParts] = req.url.split('#');
    const base = beforeHash.split('?')[0];
    const q = req.params.filter((p) => p.enabled && (p.key || p.value)).map((p) => (p.value !== '' || req.url.includes(`${p.key}=`) ? `${p.key}=${p.value}` : p.key)).join('&');
    req.url = base + (q ? `?${q}` : '') + (hashParts.length ? `#${hashParts.join('#')}` : '');
  }

  // ---------- building the request ----------
  const RAW_TYPES = {
    text: 'text/plain', json: 'application/json', xml: 'application/xml',
    html: 'text/html', javascript: 'application/javascript',
  };
  function autoHeaders(req) {
    const out = [];
    const userHas = (name) => req.headers.some((r) => r.enabled && r.key.trim().toLowerCase() === name);
    const m = req.body.mode;
    if (!['GET', 'HEAD'].includes(req.method)) {
      if (m === 'raw' && !userHas('content-type')) out.push(['Content-Type', RAW_TYPES[req.body.rawType] || 'text/plain']);
      if (m === 'urlencoded' && !userHas('content-type')) out.push(['Content-Type', 'application/x-www-form-urlencoded']);
      if (m === 'formdata') out.push(['Content-Type', 'multipart/form-data; boundary=<calculated when request is sent>']);
    }
    const a = req.auth;
    if (a.type === 'bearer' && a.token && !userHas('authorization')) out.push(['Authorization', `Bearer ${a.token}`]);
    if (a.type === 'basic' && (a.username || a.password) && !userHas('authorization')) {
      const raw = `${a.username}:${a.password}`;
      out.push(['Authorization', `Basic ${b64encode(new TextEncoder().encode(raw))}`]);
    }
    if (a.type === 'apikey' && a.addTo === 'header' && a.key) out.push([a.key, a.value]);
    if (!userHas('accept')) out.push(['Accept', '*/*']);
    return out;
  }

  function buildRequest(req) {
    let url = req.url.trim();
    if (!url) throw new Error('Enter a URL to send the request.');
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
      url = (/^(localhost|127\.|\[::1\]|0\.0\.0\.0)/i.test(url) ? 'http://' : 'https://') + url;
    }
    let u;
    try { u = new URL(url); } catch { throw new Error(`Invalid URL: ${url}`); }
    if (!/^https?:$/.test(u.protocol)) throw new Error('Only http:// and https:// URLs are supported.');
    if (req.auth.type === 'apikey' && req.auth.addTo === 'query' && req.auth.key) {
      u.searchParams.append(req.auth.key, req.auth.value);
    }
    const headers = req.headers.filter((r) => r.enabled && r.key.trim()).map((r) => [r.key.trim(), r.value]);
    for (const [k, v] of autoHeaders(req)) {
      if (/^multipart\/form-data/.test(v) && k === 'Content-Type') continue; // set by fetch
      if (!headers.some(([hk]) => hk.toLowerCase() === k.toLowerCase())) headers.push([k, v]);
    }
    let body = { type: 'none' };
    if (!['GET', 'HEAD'].includes(req.method)) {
      const b = req.body;
      if (b.mode === 'raw') body = { type: 'text', text: b.raw };
      else if (b.mode === 'urlencoded') {
        const text = b.urlencoded.filter((r) => r.enabled && r.key)
          .map((r) => `${encodeURIComponent(r.key)}=${encodeURIComponent(r.value)}`).join('&');
        body = { type: 'text', text };
      } else if (b.mode === 'formdata') {
        body = {
          type: 'formdata',
          fields: b.formdata.filter((r) => r.enabled && r.key).map((r) => (r.type === 'file'
            ? { key: r.key, type: 'file', fileName: r.fileName || 'file', fileType: r.fileType || 'application/octet-stream', data: r.data || '' }
            : { key: r.key, type: 'text', value: r.value })),
        };
      }
    }
    return { method: req.method, url: u.toString(), headers, body };
  }

  // ---------- sending ----------
  let inflight = null;

  async function send() {
    const req = cur();
    if (inflight) { inflight.abort(); return; }
    let built;
    try { built = buildRequest(req); }
    catch (e) { req.response = { error: e.message }; renderResponse(); return; }

    const ctrl = new AbortController();
    inflight = ctrl;
    const reqId = req.id;
    req.response = { loading: true };
    renderResponse(); updateSendBtn();
    const started = performance.now();
    let result;
    try {
      result = req.settings.proxy ? await viaProxy(built, req.settings, ctrl.signal) : await direct(built, req.settings, ctrl.signal);
      if (!result.time) result.time = performance.now() - started;
    } catch (e) {
      if (e.name === 'AbortError') result = { error: 'Request cancelled.' };
      else if (!req.settings.proxy) {
        result = { error: `Could not send request: ${e.message}`, hint: 'Direct (browser) mode is subject to CORS. Turn on "Send via proxy" in Settings, or make sure the API allows this origin.' };
      } else result = { error: `Could not reach the proxy: ${e.message}` };
    }
    inflight = null;
    const target = state.tabs.find((t) => t.id === reqId);
    if (target) target.response = { ...result, at: Date.now() };
    state.history.unshift({
      id: uid(), at: Date.now(), status: result.status || 0, time: result.time || 0,
      request: snapshot(target || req),
    });
    state.history = state.history.slice(0, 500);
    persist();
    if (reqId === state.activeId) renderResponse();
    updateSendBtn();
    if (state.ui.sbTab === 'history') renderSidebar();
  }

  async function viaProxy(built, settings, signal) {
    const res = await fetch('/api/proxy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...built, followRedirects: settings.followRedirects, timeout: Number(settings.timeout) || 30000 }),
      signal,
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { throw new Error(`Proxy returned ${res.status}: ${text.slice(0, 200)}`); }
    return data;
  }

  const TEXTY = /^(text\/|application\/([\w.+-]*\+)?(json|xml|javascript|ecmascript|x-www-form-urlencoded|graphql|yaml|x-yaml|csv)|image\/svg\+xml)/i;

  async function direct(built, settings, signal) {
    const t0 = performance.now();
    const headers = new Headers();
    for (const [k, v] of built.headers) headers.append(k, v);
    let body;
    if (built.body.type === 'text') body = built.body.text;
    else if (built.body.type === 'formdata') {
      body = new FormData();
      for (const f of built.body.fields) {
        if (f.type === 'file') body.append(f.key, new Blob([b64decode(f.data)], { type: f.fileType }), f.fileName);
        else body.append(f.key, f.value);
      }
    }
    const timeout = AbortSignal.timeout ? AbortSignal.timeout(Number(settings.timeout) || 30000) : null;
    const sig = timeout && AbortSignal.any ? AbortSignal.any([signal, timeout]) : signal;
    const res = await fetch(built.url, { method: built.method, headers, body, signal: sig, redirect: settings.followRedirects ? 'follow' : 'manual' });
    const buf = new Uint8Array(await res.arrayBuffer());
    const ct = res.headers.get('content-type') || '';
    const isText = TEXTY.test(ct) || (!ct && !buf.slice(0, 1024).includes(0));
    return {
      status: res.status, statusText: res.statusText, url: res.url,
      headers: [...res.headers], time: performance.now() - t0, size: buf.length,
      isText, body: isText ? new TextDecoder().decode(buf) : b64encode(buf),
      direct: true,
    };
  }

  // ---------- cURL ----------
  function tokenize(cmd) {
    cmd = cmd.replace(/\\\r?\n/g, ' ').replace(/\^\r?\n/g, ' ');
    const out = []; let cur = ''; let has = false;
    for (let i = 0; i < cmd.length; i++) {
      const c = cmd[i];
      if (c === "'" ) {
        has = true; i++;
        while (i < cmd.length && cmd[i] !== "'") cur += cmd[i++];
      } else if (c === '$' && cmd[i + 1] === "'") {
        has = true; i += 2;
        const map = { n: '\n', t: '\t', r: '\r', '\\': '\\', "'": "'", '"': '"' };
        while (i < cmd.length && cmd[i] !== "'") {
          if (cmd[i] === '\\' && i + 1 < cmd.length) { const n = cmd[++i]; cur += map[n] ?? `\\${n}`; i++; }
          else cur += cmd[i++];
        }
      } else if (c === '"') {
        has = true; i++;
        while (i < cmd.length && cmd[i] !== '"') {
          if (cmd[i] === '\\' && '"\\$`'.includes(cmd[i + 1])) { cur += cmd[i + 1]; i += 2; }
          else cur += cmd[i++];
        }
      } else if (/\s/.test(c)) {
        if (has) { out.push(cur); cur = ''; has = false; }
      } else if (c === '\\' && i + 1 < cmd.length) { cur += cmd[++i]; has = true; }
      else { cur += c; has = true; }
    }
    if (has) out.push(cur);
    return out;
  }

  function parseCurl(cmd) {
    const t = tokenize(cmd.trim());
    if (!t.length || t[0].toLowerCase() !== 'curl') return null;
    const r = { method: null, url: '', headers: [], data: [], form: [], user: null, get: false, urlencodeData: false };
    const withArg = {
      '-X': 'method', '--request': 'method', '-H': 'header', '--header': 'header',
      '-d': 'data', '--data': 'data', '--data-raw': 'data', '--data-binary': 'data', '--data-ascii': 'data',
      '--data-urlencode': 'dataenc', '--json': 'json', '-F': 'form', '--form': 'form', '--form-string': 'form',
      '-u': 'user', '--user': 'user', '-b': 'cookie', '--cookie': 'cookie', '-A': 'ua', '--user-agent': 'ua',
      '-e': 'referer', '--referer': 'referer', '--url': 'url',
      '-o': null, '--output': null, '-m': null, '--max-time': null, '--connect-timeout': null, '-w': null,
      '--write-out': null, '-x': null, '--proxy': null, '--retry': null, '-E': null, '--cert': null, '--cacert': null,
      '-c': null, '--cookie-jar': null, '-T': null, '--resolve': null, '-r': null, '--range': null,
    };
    for (let i = 1; i < t.length; i++) {
      let tok = t[i]; let val;
      if (tok.startsWith('--') && tok.includes('=')) { val = tok.slice(tok.indexOf('=') + 1); tok = tok.slice(0, tok.indexOf('=')); }
      else if (/^-[XHdFuAbe]./.test(tok)) { val = tok.slice(2); tok = tok.slice(0, 2); }
      if (tok in withArg) {
        if (val === undefined) val = t[++i] ?? '';
        const kind = withArg[tok];
        if (kind === 'method') r.method = val.toUpperCase();
        else if (kind === 'header') {
          const ci = val.indexOf(':');
          if (ci > 0) r.headers.push([val.slice(0, ci).trim(), val.slice(ci + 1).trim()]);
        } else if (kind === 'data') r.data.push(val);
        else if (kind === 'dataenc') {
          const ei = val.indexOf('=');
          r.data.push(ei < 0 ? encodeURIComponent(val) : `${val.slice(0, ei)}=${encodeURIComponent(val.slice(ei + 1))}`);
        } else if (kind === 'json') {
          r.data.push(val);
          r.headers.push(['Content-Type', 'application/json'], ['Accept', 'application/json']);
        } else if (kind === 'form') r.form.push(val);
        else if (kind === 'user') r.user = val;
        else if (kind === 'cookie') r.headers.push(['Cookie', val]);
        else if (kind === 'ua') r.headers.push(['User-Agent', val]);
        else if (kind === 'referer') r.headers.push(['Referer', val]);
        else if (kind === 'url') r.url = val;
      } else if (tok === '-G' || tok === '--get') r.get = true;
      else if (tok.startsWith('-')) { /* flag without argument (-L, -k, -s, --compressed, ...) */ }
      else if (!r.url) r.url = tok;
    }

    const req = newRequest();
    req.url = r.url;
    req.method = r.method || (r.data.length || r.form.length ? (r.get ? 'GET' : 'POST') : 'GET');
    const ctHeader = r.headers.find(([k]) => k.toLowerCase() === 'content-type');
    req.headers = r.headers.map(([k, v]) => ({ ...emptyRow(), key: k, value: v }));
    if (r.user != null) {
      const ci = r.user.indexOf(':');
      req.auth = { ...req.auth, type: 'basic', username: ci < 0 ? r.user : r.user.slice(0, ci), password: ci < 0 ? '' : r.user.slice(ci + 1) };
    }
    if (r.data.length) {
      const data = r.data.join('&');
      if (r.get) req.url += (req.url.includes('?') ? '&' : '?') + data;
      else {
        const ct = ctHeader ? ctHeader[1].toLowerCase() : '';
        let isJson = ct.includes('json');
        if (!ct) { try { JSON.parse(data); isJson = /^\s*[{[]/.test(data); } catch { /* not json */ } }
        if (ct.includes('x-www-form-urlencoded') || (!ct && !isJson && /^[^=&\s]+=/.test(data))) {
          req.body.mode = 'urlencoded';
          req.body.urlencoded = data.split('&').filter(Boolean).map((p) => {
            const ei = p.indexOf('=');
            const dec = (s) => { try { return decodeURIComponent(s.replace(/\+/g, ' ')); } catch { return s; } };
            return { ...emptyRow(), key: dec(ei < 0 ? p : p.slice(0, ei)), value: dec(ei < 0 ? '' : p.slice(ei + 1)) };
          });
        } else {
          req.body.mode = 'raw';
          req.body.rawType = isJson ? 'json' : ct.includes('xml') ? 'xml' : ct.includes('html') ? 'html' : 'text';
          req.body.raw = data;
          if (isJson) { try { req.body.raw = JSON.stringify(JSON.parse(data), null, 2); } catch { /* keep */ } }
        }
      }
    }
    if (r.form.length) {
      req.body.mode = 'formdata';
      req.body.formdata = r.form.map((f) => {
        const ei = f.indexOf('=');
        const key = ei < 0 ? f : f.slice(0, ei); const value = ei < 0 ? '' : f.slice(ei + 1);
        if (value.startsWith('@')) return { ...emptyRow(), key, type: 'file', fileName: value.slice(1).split(';')[0], data: '' };
        return { ...emptyRow(), key, type: 'text', value };
      });
    }
    syncParamsFromUrl(req);
    return req;
  }


  // ---------- rendering: tabs ----------
  function renderTabs() {
    const wrap = $('#tabs');
    wrap.innerHTML = '';
    for (const t of state.tabs) {
      const el = h('div', {
        class: `tab${t.id === state.activeId ? ' active' : ''}`, title: t.url || t.name,
        onclick: () => switchTab(t.id),
        onauxclick: (e) => { if (e.button === 1) closeTab(t.id); },
      },
      h('span', { class: `m m-${t.method}` }, t.method === 'DELETE' ? 'DEL' : t.method === 'OPTIONS' ? 'OPT' : t.method),
      h('span', { class: 'n' }, t.name),
      h('span', { class: 'close', title: 'Close', onclick: (e) => { e.stopPropagation(); closeTab(t.id); } }, xIcon(8)));
      wrap.append(el);
    }
    const active = $('.tab.active', wrap);
    if (active) active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  function switchTab(id) {
    if (id === state.activeId) return;
    state.activeId = id; persist(); renderAll();
  }
  function openTab(req) {
    state.tabs.push(req); state.activeId = req.id; persist(); renderAll();
  }
  function closeTab(id) {
    const i = state.tabs.findIndex((t) => t.id === id);
    if (i < 0) return;
    state.tabs.splice(i, 1);
    if (!state.tabs.length) state.tabs.push(newRequest());
    if (state.activeId === id) state.activeId = (state.tabs[i] || state.tabs[i - 1]).id;
    persist(); renderAll();
  }

  // ---------- rendering: request ----------
  function renderRequestHead() {
    const r = cur();
    $('#reqName').textContent = r.name;
    const m = $('#method');
    m.value = r.method;
    m.className = `method-select m-${r.method}`;
    const u = $('#url');
    if (document.activeElement !== u || u.value !== r.url) u.value = r.url;
    updateCounts();
    updateSendBtn();
  }
  function updateCounts() {
    const r = cur();
    const pc = r.params.filter((p) => p.enabled && p.key).length;
    const hc = r.headers.filter((p) => p.enabled && p.key).length + autoHeaders(r).length;
    $('[data-count=params]').textContent = pc || '';
    $('[data-count=headers]').textContent = hc || '';
    const bodyBtn = $('[data-tab=body]');
    bodyBtn.classList.toggle('dot-on', r.body.mode !== 'none');
    const authBtn = $('[data-tab=auth]');
    authBtn.classList.toggle('dot-on', r.auth.type !== 'none');
  }
  function updateSendBtn() {
    const b = $('#sendBtn');
    const loading = !!inflight;
    b.textContent = loading ? 'Cancel' : 'Send';
    b.classList.toggle('cancel', loading);
  }

  function kvTable(rows, { onChange, desc = true, withType = false, keyPh = 'Key', valPh = 'Value' }) {
    if (!rows.length || rows[rows.length - 1].key || rows[rows.length - 1].value || rows[rows.length - 1].description) rows.push(emptyRow());
    const wrap = h('div', { class: `kv${desc ? '' : ' no-desc'}${withType ? ' with-type' : ''}` });
    wrap.append(h('div', { class: 'kv-row kv-head' },
      h('div'), h('div', {}, 'Key'), withType && h('div'), h('div', {}, 'Value'), desc && h('div', { class: 'kv-desc' }, 'Description'), h('div')));
    const isLast = (row) => rows[rows.length - 1] === row;
    const isEmpty = (row) => !row.key && !row.value && !row.description && !row.fileName;
    const addRow = (row) => {
      const el = h('div', { class: `kv-row${isLast(row) && isEmpty(row) ? ' ghost' : ''}${row.enabled ? '' : ' disabled'}` });
      const grow = () => {
        if (isLast(row) && !isEmpty(row)) {
          el.classList.remove('ghost');
          const n = emptyRow(); if (withType) n.type = 'text';
          rows.push(n); addRow(n);
        }
      };
      const input = (field, ph) => h('input', {
        type: 'text', value: row[field] || '', placeholder: ph, spellcheck: false,
        oninput: (e) => { row[field] = e.target.value; grow(); onChange(); },
      });
      const cb = h('input', { type: 'checkbox', checked: row.enabled, onchange: (e) => { row.enabled = e.target.checked; el.classList.toggle('disabled', !row.enabled); onChange(); } });
      el.append(h('div', { class: 'kv-cb' }, cb), input('key', keyPh));
      let valueCell;
      const renderValueCell = () => {
        let cell;
        if (withType && row.type === 'file') {
          const fi = h('input', {
            type: 'file',
            onchange: async (e) => {
              const f = e.target.files[0]; if (!f) return;
              if (f.size > 3 * 1024 * 1024) { toast('File too large (max 3 MB)'); return; }
              row.fileName = f.name; row.fileType = f.type || 'application/octet-stream';
              row.data = b64encode(new Uint8Array(await f.arrayBuffer()));
              grow(); onChange(); swap();
            },
          });
          cell = h('div', { class: 'kv-file' }, h('label', {}, fi, 'Select file'),
            h('span', {}, row.fileName ? (row.data ? row.fileName : `${row.fileName} (reselect)`) : 'No file'));
        } else cell = input('value', valPh);
        return cell;
      };
      const swap = () => { const n = renderValueCell(); valueCell.replaceWith(n); valueCell = n; };
      if (withType) {
        el.append(h('div', {}, h('select', {
          onchange: (e) => { row.type = e.target.value; swap(); onChange(); },
        }, h('option', { value: 'text', selected: row.type !== 'file' }, 'Text'), h('option', { value: 'file', selected: row.type === 'file' }, 'File'))));
      }
      valueCell = renderValueCell();
      el.append(valueCell);
      if (desc) { const d = input('description', 'Description'); el.append(h('div', { class: 'kv-desc' }, d)); }
      el.append(h('button', {
        class: 'kv-del', title: 'Delete',
        onclick: () => { if (isLast(row)) return; rows.splice(rows.indexOf(row), 1); el.remove(); onChange(); },
      }, h('span', { html: '<svg width="12" height="12" viewBox="0 0 12 12" stroke="currentColor" stroke-width="1.3" fill="none"><path d="M2 3h8M4.5 3V2h3v1M3 3l.5 7h5L9 3"/></svg>' })));
      wrap.append(el);
    };
    rows.forEach(addRow);
    return wrap;
  }

  function renderReqPane() {
    const r = cur();
    const pane = $('#reqPane');
    pane.innerHTML = '';
    $$('#reqTabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === r.reqTab));
    const changed = () => { updateCounts(); persist(); };

    if (r.reqTab === 'params') {
      pane.append(h('div', { class: 'pane-label' }, 'Query Params'));
      pane.append(kvTable(r.params, {
        onChange: () => { syncUrlFromParams(r); $('#url').value = r.url; changed(); },
      }));
    }

    if (r.reqTab === 'headers') {
      pane.append(h('div', { class: 'pane-label' }, 'Headers'));
      const auto = h('div', { class: 'auto-headers' });
      const renderAuto = () => {
        auto.innerHTML = '';
        const list = autoHeaders(r);
        if (!list.length) return;
        auto.append(h('div', { class: 'pane-label' }, 'Auto-generated headers'));
        for (const [k, v] of list) auto.append(h('div', { class: 'auto-row' }, h('span', {}, k), h('span', {}, v)));
      };
      pane.append(kvTable(r.headers, { onChange: () => { renderAuto(); changed(); } }), auto);
      renderAuto();
    }

    if (r.reqTab === 'auth') {
      const a = r.auth;
      const side = h('div', { class: 'form-side' });
      const main = h('div');
      const typeSel = h('select', { class: 'sel', onchange: (e) => { a.type = e.target.value; changed(); renderReqPane(); } },
        ...[['none', 'No Auth'], ['bearer', 'Bearer Token'], ['basic', 'Basic Auth'], ['apikey', 'API Key']]
          .map(([v, l]) => h('option', { value: v, selected: a.type === v }, l)));
      side.append(h('div', { class: 'field' }, h('label', {}, 'Auth Type'), typeSel),
        h('div', { class: 'hint' }, 'The authorization header will be automatically generated when you send the request.'));
      const field = (label, key, type = 'text', ph = '') => h('div', { class: 'field' }, h('label', {}, label),
        h('input', { class: 'inp', type, value: a[key] || '', placeholder: ph, spellcheck: false, autocomplete: 'off', oninput: (e) => { a[key] = e.target.value; changed(); } }));
      if (a.type === 'none') main.append(h('div', { class: 'hint', style: 'padding-top:24px' }, 'This request does not use any authorization.'));
      if (a.type === 'bearer') main.append(field('Token', 'token', 'text', 'Token'));
      if (a.type === 'basic') main.append(field('Username', 'username'), field('Password', 'password', 'password'));
      if (a.type === 'apikey') {
        main.append(field('Key', 'key', 'text', 'X-API-Key'), field('Value', 'value'),
          h('div', { class: 'field' }, h('label', {}, 'Add to'),
            h('select', { class: 'sel', onchange: (e) => { a.addTo = e.target.value; changed(); } },
              h('option', { value: 'header', selected: a.addTo === 'header' }, 'Header'),
              h('option', { value: 'query', selected: a.addTo === 'query' }, 'Query Params'))));
      }
      pane.append(h('div', { class: 'form-grid' }, side, main));
    }

    if (r.reqTab === 'body') {
      const b = r.body;
      const modes = h('div', { class: 'body-modes' });
      for (const [v, l] of [['none', 'none'], ['formdata', 'form-data'], ['urlencoded', 'x-www-form-urlencoded'], ['raw', 'raw']]) {
        modes.append(h('label', {}, h('input', { type: 'radio', name: 'bodymode', checked: b.mode === v, onchange: () => { b.mode = v; changed(); renderReqPane(); } }), l));
      }
      if (b.mode === 'raw') {
        modes.append(h('select', { class: 'sel', onchange: (e) => { b.rawType = e.target.value; changed(); } },
          ...[['text', 'Text'], ['json', 'JSON'], ['xml', 'XML'], ['html', 'HTML'], ['javascript', 'JavaScript']]
            .map(([v, l]) => h('option', { value: v, selected: b.rawType === v }, l))));
        modes.append(h('button', {
          class: 'link-btn',
          onclick: () => {
            try { b.raw = JSON.stringify(JSON.parse(b.raw), null, 2); $('.code-editor', pane).value = b.raw; changed(); }
            catch (e) { toast(`Invalid JSON: ${e.message}`); }
          },
        }, 'Beautify'));
      }
      pane.append(modes);
      if (['GET', 'HEAD'].includes(r.method) && b.mode !== 'none') {
        pane.append(h('div', { class: 'note', style: 'margin:0 0 8px' }, `Body is not sent with ${r.method} requests.`));
      }
      if (b.mode === 'none') pane.append(h('div', { class: 'hint', style: 'text-align:center;padding:30px' }, 'This request does not have a body'));
      if (b.mode === 'raw') {
        const ta = h('textarea', {
          class: 'code-editor', spellcheck: false, placeholder: b.rawType === 'json' ? '{\n  "key": "value"\n}' : '',
          oninput: (e) => { b.raw = e.target.value; persist(); },
          onkeydown: (e) => {
            if (e.key === 'Tab' && !e.shiftKey) {
              e.preventDefault();
              const t = e.target; const s = t.selectionStart;
              t.setRangeText('  ', s, t.selectionEnd, 'end'); b.raw = t.value; persist();
            }
          },
        });
        ta.value = b.raw;
        pane.append(ta);
      }
      if (b.mode === 'urlencoded') pane.append(kvTable(b.urlencoded, { onChange: changed }));
      if (b.mode === 'formdata') {
        b.formdata.forEach((f) => { if (!f.type) f.type = 'text'; });
        pane.append(kvTable(b.formdata, { onChange: changed, withType: true }));
      }
    }

    if (r.reqTab === 'settings') {
      const s = r.settings;
      const toggle = (key, title, d) => h('div', { class: 'settings-row' },
        h('div', {}, h('div', {}, title), h('div', { class: 'd' }, d)),
        h('label', { class: 'switch' }, h('input', { type: 'checkbox', checked: s[key], onchange: (e) => { s[key] = e.target.checked; changed(); } }), h('span')));
      pane.append(
        toggle('proxy', 'Send via proxy', 'Route the request through this site\'s server so CORS does not block it. Turn off to send straight from your browser (useful for localhost APIs).'),
        toggle('followRedirects', 'Automatically follow redirects', 'Follow HTTP 3xx responses as redirects.'),
        h('div', { class: 'settings-row' },
          h('div', {}, h('div', {}, 'Request timeout (ms)'), h('div', { class: 'd' }, 'How long to wait for a response. The proxy caps this at 55 000 ms.')),
          h('input', { class: 'inp', type: 'number', min: 1000, step: 1000, style: 'width:120px', value: s.timeout, oninput: (e) => { s.timeout = Number(e.target.value) || 30000; changed(); } })),
      );
    }
  }

  // ---------- rendering: response ----------
  function highlightJson(str) {
    return escText(str).replace(/("(\\u[a-fA-F0-9]{4}|\\[^u]|[^\\"])*"(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)/g, (m) => {
      let cls = 'num';
      if (m[0] === '"') cls = /:$/.test(m) ? 'key' : 'str';
      else if (m === 'true' || m === 'false') cls = 'bool';
      else if (m === 'null') cls = 'null';
      return `<span class="j-${cls}">${m}</span>`;
    });
  }
  function prettyXml(xml) {
    if (xml.length > 500000) return xml;
    let out = ''; let pad = 0;
    xml.replace(/>\s*</g, '>\n<').split('\n').forEach((line) => {
      if (/^<\/\w/.test(line)) pad = Math.max(0, pad - 1);
      out += `${'  '.repeat(pad)}${line}\n`;
      if (/^<\w[^>]*[^/]>.*$/.test(line) && !/<\/\w[^>]*>\s*$/.test(line) && !/^<(meta|link|br|img|input|hr)\b/i.test(line)) pad++;
    });
    return out.trimEnd();
  }

  // ---------- collapsible JSON viewer ----------
  // Own parser so number literals stay exactly as sent (no precision loss on big IDs).
  function parseJsonTree(text) {
    let i = 0; let count = 0;
    const len = text.length;
    const fail = () => { throw new Error(`Invalid JSON at ${i}`); };
    const ws = () => { while (i < len) { const c = text.charCodeAt(i); if (c === 32 || c === 10 || c === 13 || c === 9) i++; else break; } };
    const str = () => {
      const s = i++;
      while (i < len) {
        const c = text[i];
        if (c === '\\') i += 2;
        else if (c === '"') { i++; return text.slice(s, i); }
        else i++;
      }
      return fail();
    };
    const lit = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/y;
    const val = () => {
      ws(); count++;
      const c = text[i];
      if (c === '{' || c === '[') {
        const isObj = c === '{'; const close = isObj ? '}' : ']';
        i++; const kids = []; ws();
        if (text[i] === close) { i++; return { t: isObj ? 'obj' : 'arr', kids }; }
        for (;;) {
          if (isObj) {
            ws(); if (text[i] !== '"') fail();
            const k = str(); ws(); if (text[i++] !== ':') fail();
            kids.push([k, val()]);
          } else kids.push(val());
          ws();
          const d = text[i++];
          if (d === close) return { t: isObj ? 'obj' : 'arr', kids };
          if (d !== ',') fail();
        }
      }
      if (c === '"') return { t: 'str', raw: str() };
      lit.lastIndex = i;
      const m = lit.exec(text);
      if (!m) fail();
      i = lit.lastIndex;
      return { t: m[0] === 'null' ? 'null' : m[0] === 'true' || m[0] === 'false' ? 'bool' : 'num', raw: m[0] };
    };
    const root = val(); ws();
    if (i < len) fail();
    return { root, count };
  }
  const normStr = (raw) => { try { return JSON.stringify(JSON.parse(raw)); } catch { return raw; } };

  function renderJsonTree(root) {
    let n = 0;
    const out = [];
    const line = (depth, inner, foldable, p) => `<div class="ln"${p ? ` data-p="${esc(p)}"` : ''}><span class="no">${++n}</span><span class="fd">${foldable ? '<span class="tg"></span>' : ''}</span><span class="tx">${'  '.repeat(depth)}${inner}</span></div>`;
    const walk = (node, depth, prefix, comma, path) => {
      if (node.t === 'obj' || node.t === 'arr') {
        const [o, c] = node.t === 'obj' ? ['{', '}'] : ['[', ']'];
        const k = node.kids.length;
        if (!k) { out.push(line(depth, `${prefix}<span class="j-p">${o}${c}</span>${comma}`, false, path)); return; }
        const label = node.t === 'obj' ? `${k} ${k === 1 ? 'key' : 'keys'}` : `${k} ${k === 1 ? 'item' : 'items'}`;
        out.push(`<div class="node" data-path="${esc(path)}">`);
        out.push(line(depth, `${prefix}<span class="j-p">${o}</span><span class="ph">…${c}${comma}<span class="cnt">${label}</span></span>`, true, path));
        out.push('<div class="kids">');
        node.kids.forEach((kid, idx) => {
          const sep = idx === k - 1 ? '' : ',';
          if (node.t === 'obj') walk(kid[1], depth + 1, `<span class="j-key">${escText(normStr(kid[0]))}</span>: `, sep, `${path}.${kid[0]}`);
          else walk(kid, depth + 1, '', sep, `${path}[${idx}]`);
        });
        out.push(line(depth, `<span class="j-p">${c}</span>${comma}`));
        out.push('</div></div>');
        return;
      }
      const cls = node.t === 'str' ? 'j-str' : node.t === 'num' ? 'j-num' : node.t === 'null' ? 'j-null' : 'j-bool';
      out.push(line(depth, `${prefix}<span class="${cls}">${escText(node.t === 'str' ? normStr(node.raw) : node.raw)}</span>${comma}`, false, path));
    };
    walk(root, 0, '', '', '$');
    return { html: out.join(''), lines: n };
  }

  function ensureTree(res) {
    if (res._parsed === undefined) {
      try {
        const parsed = parseJsonTree((res.body || '').replace(/^\uFEFF/, ''));
        res._parsed = parsed;
        res._tree = parsed.count <= 60000 ? renderJsonTree(parsed.root) : null;
      } catch { res._parsed = null; res._tree = null; }
      res._collapsed = new Set();
    }
    return res._tree;
  }
  function treeElement(rendered, collapsedSet) {
    const el = h('div', { class: 'jt', html: rendered.html });
    el.style.setProperty('--nw', `${String(rendered.lines).length + 1}ch`);
    el._set = collapsedSet;
    for (const node of el.querySelectorAll('.node')) if (collapsedSet.has(node.dataset.path)) node.classList.add('collapsed');
    el.addEventListener('click', (e) => {
      const t = e.target.closest('.tg, .ph');
      if (!t) return;
      const node = t.closest('.node');
      const collapse = !node.classList.contains('collapsed');
      // Alt/Option-click also folds or unfolds everything inside
      const targets = e.altKey ? [node, ...node.querySelectorAll('.node')] : [node];
      for (const nd of targets) {
        nd.classList.toggle('collapsed', collapse);
        if (collapse) collapsedSet.add(nd.dataset.path); else collapsedSet.delete(nd.dataset.path);
      }
    });
    return el;
  }
  function setAllFolds(collapse) {
    const jt = $('#resBody .jt');
    if (!jt) return;
    $$('.node', jt).forEach((nd, i) => {
      const c = collapse && i > 0; // keep the root open so top-level keys stay visible
      nd.classList.toggle('collapsed', c);
      if (c) jt._set.add(nd.dataset.path); else jt._set.delete(nd.dataset.path);
    });
  }
  function treeToText(node, depth = 0) {
    const pad = '  '.repeat(depth + 1); const end = '  '.repeat(depth);
    if (node.t === 'obj') return node.kids.length ? `{\n${node.kids.map(([k, v]) => `${pad}${normStr(k)}: ${treeToText(v, depth + 1)}`).join(',\n')}\n${end}}` : '{}';
    if (node.t === 'arr') return node.kids.length ? `[\n${node.kids.map((v) => `${pad}${treeToText(v, depth + 1)}`).join(',\n')}\n${end}]` : '[]';
    return node.t === 'str' ? normStr(node.raw) : node.raw;
  }

  // ---------- JSONPath (subset) on the raw tree ----------
  // Supports: $ .key ['key'] [n] [-n] [*] .* ..key ..* [a,b] [start:end:step] [?(@.x > 1 && @.y == 'a')] =~ /re/i, .length
  const nodeKey = (raw) => { try { return JSON.parse(raw); } catch { return raw; } };
  const toJs = (n) => (n == null ? undefined : n.t === 'str' ? nodeKey(n.raw) : n.t === 'num' ? Number(n.raw) : n.t === 'bool' ? n.raw === 'true' : n.t === 'null' ? null : n);
  function childByKey(node, key) {
    if (!node) return undefined;
    if (node.t === 'obj') { for (const [k, v] of node.kids) if (nodeKey(k) === key) return v; return undefined; }
    if (node.t === 'arr') {
      if (key === 'length') return { t: 'num', raw: String(node.kids.length) };
      if (/^-?\d+$/.test(key)) { const i = Number(key); return node.kids[i < 0 ? node.kids.length + i : i]; }
    }
    if (node.t === 'str' && key === 'length') return { t: 'num', raw: String(nodeKey(node.raw).length) };
    return undefined;
  }
  const childrenOf = (n) => (n.t === 'obj' ? n.kids.map((k) => k[1]) : n.t === 'arr' ? n.kids : []);
  const descendants = (n, out = []) => { out.push(n); for (const c of childrenOf(n)) descendants(c, out); return out; };

  function parsePath(expr) {
    let src = expr.trim();
    if (!src.startsWith('$') && !src.startsWith('@')) src = `$${/^[[.]/.test(src) ? '' : '.'}${src}`;
    let i = 1; const steps = [];
    const err = (m) => { throw new Error(m || `Unexpected "${src[i] || 'end'}" at ${i + 1}`); };
    const name = () => { const m = /^[^.[\]\s()=!<>&|,]+/.exec(src.slice(i)); if (!m) err(); i += m[0].length; return m[0]; };
    const bracketContent = () => {
      let depth = 0; let q = null; const start = i;
      for (; i < src.length; i++) {
        const c = src[i];
        if (q) { if (c === '\\') i++; else if (c === q) q = null; continue; }
        if (c === '"' || c === "'") q = c;
        else if (c === '[' || c === '(') depth++;
        else if (c === ')') depth--;
        else if (c === ']') { if (depth === 0) { const out = src.slice(start, i); i++; return out; } depth--; }
      }
      return err('Missing "]"');
    };
    const parseBracket = (inner) => {
      const t = inner.trim();
      if (t === '*') return { type: 'wild' };
      if (t.startsWith('?')) {
        const m = /^\?\s*\(([\s\S]*)\)\s*$/.exec(t);
        if (!m) err('Filter must look like [?(...)]');
        return { type: 'filter', expr: parseFilter(m[1]) };
      }
      if (/^-?\d*\s*:\s*-?\d*(\s*:\s*-?\d*)?$/.test(t)) {
        const [a, b, c] = t.split(':').map((x) => (x.trim() === '' ? undefined : Number(x)));
        return { type: 'slice', a, b, c };
      }
      const parts = []; const re = /\s*(?:'((?:\\.|[^'])*)'|"((?:\\.|[^"])*)"|(-?\d+))\s*(?:,|$)/y; let m;
      while (re.lastIndex < t.length && (m = re.exec(t))) parts.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : m[2] !== undefined ? JSON.parse(`"${m[2]}"`) : m[3]);
      if (!parts.length || re.lastIndex < t.length) err(`Can't read [${inner}]`);
      return { type: 'keys', keys: parts };
    };
    while (i < src.length) {
      if (src.startsWith('..', i)) {
        i += 2;
        if (src[i] === '*') { i++; steps.push({ type: 'deep', sel: { type: 'wild' } }); }
        else if (src[i] === '[') { i++; steps.push({ type: 'deep', sel: parseBracket(bracketContent()) }); }
        else steps.push({ type: 'deep', sel: { type: 'keys', keys: [name()] } });
      } else if (src[i] === '.') {
        i++;
        if (src[i] === '*') { i++; steps.push({ type: 'wild' }); } else steps.push({ type: 'keys', keys: [name()] });
      } else if (src[i] === '[') { i++; steps.push(parseBracket(bracketContent())); }
      else if (/\s/.test(src[i])) i++;
      else err();
    }
    return steps;
  }
  function applyStep(nodes, step) {
    const out = [];
    for (const n of nodes) {
      if (step.type === 'deep') { out.push(...applyStep(descendants(n), step.sel)); continue; }
      if (step.type === 'wild') out.push(...childrenOf(n));
      else if (step.type === 'keys') for (const k of step.keys) { const c = childByKey(n, String(k)); if (c !== undefined) out.push(c); }
      else if (step.type === 'slice' && n.t === 'arr') {
        const L = n.kids.length; const st = step.c || 1;
        const norm = (x, d) => (x === undefined ? d : x < 0 ? Math.max(L + x, 0) : Math.min(x, L));
        if (st > 0) for (let i = norm(step.a, 0); i < norm(step.b, L); i += st) out.push(n.kids[i]);
        else for (let i = norm(step.a, L - 1); i > norm(step.b, -1); i += st) out.push(n.kids[i]);
      } else if (step.type === 'filter') for (const c of childrenOf(n)) { if (step.expr(c)) out.push(c); }
    }
    return out;
  }
  const evalPath = (root, steps) => steps.reduce((acc, st) => applyStep(acc, st), [root]);

  function parseFilter(src) {
    const toks = []; let i = 0;
    const re = /\s*(?:(@(?:\.[^\s.[\]()=!<>&|]+|\[[^\]]*\]|\.\.?[^\s.[\]()=!<>&|]*)*)|('(?:\\.|[^'])*'|"(?:\\.|[^"])*")|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|(true|false|null)|(\/(?:\\.|[^/])+\/[a-z]*)|(===|!==|==|!=|>=|<=|=~|&&|\|\||[<>!()]))/y;
    while (i < src.length) {
      re.lastIndex = i; const m = re.exec(src);
      if (!m) { if (/^\s*$/.test(src.slice(i))) break; throw new Error(`Can't read filter near "${src.slice(i, i + 12)}"`); }
      i = re.lastIndex;
      if (m[1] !== undefined) toks.push({ k: 'path', steps: parsePath(m[1].replace(/^@/, '$')) });
      else if (m[2] !== undefined) toks.push({ k: 'lit', v: m[2][0] === '"' ? JSON.parse(m[2]) : m[2].slice(1, -1).replace(/\\'/g, "'") });
      else if (m[3] !== undefined) toks.push({ k: 'lit', v: Number(m[3]) });
      else if (m[4] !== undefined) toks.push({ k: 'lit', v: m[4] === 'null' ? null : m[4] === 'true' });
      else if (m[5] !== undefined) { const ri = m[5].lastIndexOf('/'); toks.push({ k: 'lit', v: new RegExp(m[5].slice(1, ri), m[5].slice(ri + 1)) }); }
      else toks.push({ k: 'op', v: m[6] });
    }
    let p = 0;
    const peek = () => toks[p]; const isOp = (v) => peek() && peek().k === 'op' && peek().v === v;
    const operand = () => {
      const t = toks[p++];
      if (!t) throw new Error('Filter is incomplete');
      if (t.k === 'lit') return () => t.v;
      if (t.k === 'path') return (n) => { const r = evalPath(n, t.steps); return r.length ? toJs(r[0]) : undefined; };
      throw new Error(`Unexpected "${t.v}" in filter`);
    };
    const comparison = () => {
      if (isOp('!')) { p++; const inner = comparison(); return (n) => !inner(n); }
      if (isOp('(')) { p++; const e = or(); if (!isOp(')')) throw new Error('Missing ")" in filter'); p++; return e; }
      const left = operand();
      const t = peek();
      if (t && t.k === 'op' && ['==', '===', '!=', '!==', '>', '>=', '<', '<=', '=~'].includes(t.v)) {
        p++; const right = operand();
        const op = t.v;
        return (n) => {
          const a = left(n); const b = right(n);
          if (op === '=~') return b instanceof RegExp && typeof a === 'string' && b.test(a);
          if (a === undefined || (typeof a === 'object' && a !== null)) return op === '!=' || op === '!==' ? b !== undefined : false;
          switch (op) {
            case '==': case '===': return a === b;
            case '!=': case '!==': return a !== b;
            case '>': return a > b; case '>=': return a >= b;
            case '<': return a < b; default: return a <= b;
          }
        };
      }
      return (n) => { const v = left(n); return v !== undefined && v !== false && v !== null; };
    };
    const and = () => { let l = comparison(); while (isOp('&&')) { p++; const a = l; const b = comparison(); l = (n) => a(n) && b(n); } return l; };
    const or = () => { let l = and(); while (isOp('||')) { p++; const a = l; const b = and(); l = (n) => a(n) || b(n); } return l; };
    const fn = or();
    if (p < toks.length) throw new Error(`Unexpected "${toks[p].v ?? ''}" in filter`);
    return fn;
  }

  // ---------- simple (no-code) filter ----------
  const ROOT_LIST = '@root';
  const segsToPath = (segs) => '$' + segs.map((s) => {
    if (s === '*') return '[*]';
    if (typeof s === 'number') return `[${s}]`;
    return /^[A-Za-z_$][\w$]*$/.test(s) ? `.${s}` : `['${String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}']`;
  }).join('');
  const lineSegs = (p) => {
    const segs = []; const re = /\.("(?:\\.|[^"\\])*")|\[(\d+)\]/g; let m;
    while ((m = re.exec(p))) segs.push(m[1] !== undefined ? nodeKey(m[1]) : Number(m[2]));
    return segs;
  };
  const getField = (node, keys) => keys.reduce((n, k) => (n === undefined ? undefined : childByKey(n, String(k))), node);
  const fieldLabel = (keys) => (keys && keys.length ? keys.join('.') : '(value)');
  const listLabel = (path) => (path === ROOT_LIST ? 'Whole response' : path === '$' ? 'Root list' : path.replace(/^\$\.?/, '').replace(/^\[\*\]\.?/, 'each item › ').replace(/\[\*\]\.?/g, ' › '));

  function listItems(root, path) {
    if (path === ROOT_LIST) return [root];
    try { return evalPath(root, parsePath(path)).flatMap((n) => (n.t === 'arr' ? n.kids : [])); } catch { return []; }
  }
  function findLists(root) {
    const out = []; const seen = new Set();
    const walk = (node, segs, depth) => {
      if (depth > 12 || out.length >= 80) return;
      if (node.t === 'arr') {
        const path = segsToPath(segs);
        if (!seen.has(path)) { seen.add(path); out.push({ path }); }
        for (const kid of node.kids.slice(0, 50)) walk(kid, [...segs, '*'], depth + 1);
      } else if (node.t === 'obj') for (const [k, v] of node.kids) walk(v, [...segs, nodeKey(k)], depth + 1);
    };
    walk(root, [], 0);
    for (const l of out) l.count = listItems(root, l.path).length;
    const lists = out.filter((l) => l.count > 0 || l.path === '$');
    if (root.t === 'obj') lists.push({ path: ROOT_LIST, count: 1 });
    return lists;
  }
  function defaultList(lists) {
    if (!lists.length) return ROOT_LIST;
    const real = lists.filter((l) => l.path !== ROOT_LIST);
    if (!real.length) return ROOT_LIST;
    // prefer top-level lists (not nested inside other lists), then the biggest one
    const top = real.filter((l) => !l.path.includes('[*]'));
    return (top.length ? top : real).reduce((a, b) => (b.count > a.count ? b : a)).path;
  }
  function fieldsOf(items) {
    const map = new Map();
    const add = (keys) => { const id = JSON.stringify(keys); if (!map.has(id)) map.set(id, keys); };
    const walk = (node, keys, depth) => {
      if (node.t !== 'obj' || depth > 4) return;
      for (const [k, v] of node.kids) {
        const next = [...keys, nodeKey(k)];
        add(next);
        if (v.t === 'obj') walk(v, next, depth + 1);
        if (map.size > 300) return;
      }
    };
    for (const it of items.slice(0, 300)) {
      if (it.t === 'obj') walk(it, [], 0); else add([]);
    }
    return [...map.values()];
  }

  const OPS = [
    ['eq', 'equals'], ['neq', 'does not equal'], ['contains', 'contains'], ['not_contains', 'does not contain'],
    ['starts', 'starts with'], ['ends', 'ends with'], ['gt', 'is greater than'], ['gte', 'is at least'],
    ['lt', 'is less than'], ['lte', 'is at most'], ['empty', 'is empty'], ['notempty', 'is not empty'],
  ];
  const NO_VALUE_OPS = new Set(['empty', 'notempty']);

  function testCond(item, c) {
    const n = getField(item, c.field || []);
    const v = toJs(n);
    const isEmpty = v === undefined || v === null || v === '' || (n && (n.t === 'arr' || n.t === 'obj') && !n.kids.length);
    if (c.op === 'empty') return isEmpty;
    if (c.op === 'notempty') return !isEmpty;
    if (v === undefined) return c.op === 'neq' || c.op === 'not_contains';
    const text = v !== null && typeof v === 'object' ? treeToText(n) : String(v);
    const q = String(c.value ?? '').trim();
    const num = q !== '' && !Number.isNaN(Number(q)) ? Number(q) : null;
    const a = text.toLowerCase(); const b = q.toLowerCase();
    const eq = () => (typeof v === 'number' && num !== null ? v === num : a === b);
    const cmp = () => {
      const tn = Number(text);
      if (num !== null && text.trim() !== '' && !Number.isNaN(tn)) return tn - num;
      return a < b ? -1 : a > b ? 1 : 0;
    };
    switch (c.op) {
      case 'eq': return eq();
      case 'neq': return !eq();
      case 'contains': return a.includes(b);
      case 'not_contains': return !a.includes(b);
      case 'starts': return a.startsWith(b);
      case 'ends': return a.endsWith(b);
      case 'gt': return cmp() > 0;
      case 'gte': return cmp() >= 0;
      case 'lt': return cmp() < 0;
      case 'lte': return cmp() <= 0;
      default: return true;
    }
  }
  function project(item, show) {
    if (item.t !== 'obj' || !show.length) return item;
    const out = { t: 'obj', kids: [], proj: true };
    for (const keys of show) {
      const v = getField(item, keys);
      if (v === undefined || !keys.length) continue;
      let curObj = out;
      for (let i = 0; i < keys.length; i++) {
        const raw = JSON.stringify(keys[i]);
        let entry = curObj.kids.find(([rk]) => rk === raw);
        if (i === keys.length - 1) {
          if (entry) entry[1] = v; else curObj.kids.push([raw, v]);
        } else {
          if (!entry) { entry = [raw, { t: 'obj', kids: [], proj: true }]; curObj.kids.push(entry); }
          if (!entry[1].proj) { curObj = null; break; } // a parent is already shown in full
          curObj = entry[1];
        }
      }
    }
    return out;
  }
  function runSimple(root, sf) {
    const items = listItems(root, sf.list);
    const conds = (sf.conds || []).filter((c) => c.op && (NO_VALUE_OPS.has(c.op) || String(c.value ?? '').trim() !== ''));
    const pass = (it) => (!conds.length ? true : sf.match === 'any' ? conds.some((c) => testCond(it, c)) : conds.every((c) => testCond(it, c)));
    const kept = items.filter(pass);
    const show = sf.show || [];
    return { total: items.length, results: kept.map((it) => project(it, show)) };
  }
  // best-effort JSONPath for the same filter (shown when switching to JSONPath mode)
  function simpleToJsonPath(sf) {
    const base = sf.list === ROOT_LIST ? '$' : sf.list;
    const lit = (q) => (q !== '' && !Number.isNaN(Number(q)) ? q : `'${q.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`);
    const reEsc = (q) => q.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    const parts = (sf.conds || []).filter((c) => NO_VALUE_OPS.has(c.op) || String(c.value ?? '').trim() !== '').map((c) => {
      const f = `@${segsToPath(c.field || []).slice(1)}`;
      const q = String(c.value ?? '').trim();
      switch (c.op) {
        case 'eq': return `${f} == ${lit(q)}`;
        case 'neq': return `${f} != ${lit(q)}`;
        case 'contains': return `${f} =~ /${reEsc(q)}/i`;
        case 'not_contains': return `!(${f} =~ /${reEsc(q)}/i)`;
        case 'starts': return `${f} =~ /^${reEsc(q)}/i`;
        case 'ends': return `${f} =~ /${reEsc(q)}$/i`;
        case 'gt': return `${f} > ${lit(q)}`;
        case 'gte': return `${f} >= ${lit(q)}`;
        case 'lt': return `${f} < ${lit(q)}`;
        case 'lte': return `${f} <= ${lit(q)}`;
        case 'empty': return `!${f}`;
        default: return f;
      }
    });
    if (sf.list === ROOT_LIST) return base;
    return parts.length ? `${base}[?(${parts.join(sf.match === 'any' ? ' || ' : ' && ')})]` : `${base}[*]`;
  }

  // ---------- right-click menu on the JSON tree ----------
  function closeCtxMenu() { const m = $('.ctx-menu'); if (m) m.remove(); }
  function openCtxMenu(x, y, items) {
    closeCtxMenu();
    const menu = h('div', { class: 'ctx-menu' }, ...items.map((it) => (it === '-' ? h('div', { class: 'ctx-sep' })
      : h('button', { onclick: () => { closeCtxMenu(); it.run(); } }, h('span', {}, it.label), it.hint && h('span', { class: 'ctx-hint' }, it.hint)))));
    document.body.append(menu);
    const r = menu.getBoundingClientRect();
    menu.style.left = `${Math.min(x, window.innerWidth - r.width - 8)}px`;
    menu.style.top = `${Math.min(y, window.innerHeight - r.height - 8)}px`;
    setTimeout(() => {
      const off = (e) => { if (!menu.contains(e.target)) { closeCtxMenu(); cleanup(); } };
      const key = (e) => { if (e.key === 'Escape') { closeCtxMenu(); cleanup(); } };
      const cleanup = () => { document.removeEventListener('mousedown', off, true); document.removeEventListener('keydown', key, true); window.removeEventListener('blur', blurOff); };
      const blurOff = () => { closeCtxMenu(); cleanup(); };
      document.addEventListener('mousedown', off, true); document.addEventListener('keydown', key, true); window.addEventListener('blur', blurOff);
    }, 0);
  }
  const clip = (s, n = 28) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

  function treeContextMenu(e, r, res) {
    const ln = e.target.closest('.ln[data-p]');
    if (!ln || !res._parsed) return;
    e.preventDefault();
    const segs = lineSegs(ln.dataset.p);
    const root = res._parsed.root;
    const node = segs.reduce((n, s) => (n === undefined ? undefined : childByKey(n, String(s))), root);
    if (node === undefined) return;
    let idx = -1;
    segs.forEach((s, i) => { if (typeof s === 'number') idx = i; });
    const list = idx < 0 ? ROOT_LIST : segsToPath(segs.slice(0, idx).map((s) => (typeof s === 'number' ? '*' : s)));
    const field = idx < 0 ? segs : segs.slice(idx + 1);
    const isLeaf = node.t !== 'obj' && node.t !== 'arr';
    const value = isLeaf ? String(toJs(node)) : '';
    const fr = r.resFilter;
    // only build on the current filter if it is open and on the same list; otherwise start fresh
    const sameList = !!(fr.open && fr.mode === 'simple' && fr.simple && fr.simple.list === list);
    const apply = (simple) => {
      r.resFilter = { ...fr, open: true, mode: 'simple', simple };
      persist(); renderResponse();
    };
    const items = [];
    if (isLeaf && (field.length || idx >= 0) && list !== ROOT_LIST) {
      const cond = { field, op: 'eq', value };
      items.push({
        label: `Filter where ${clip(fieldLabel(field), 20)} = "${clip(value, 18)}"`,
        run: () => apply({ list, match: 'all', show: sameList ? fr.simple.show || [] : [], conds: [...(sameList ? fr.simple.conds || [] : []), cond] }),
      });
    }
    if (field.length) {
      items.push({
        label: `Show only ${clip(fieldLabel(field))}`,
        hint: sameList && (fr.simple.show || []).length ? 'adds to shown fields' : '',
        run: () => {
          const prev = sameList ? fr.simple.show || [] : [];
          const has = prev.some((k) => JSON.stringify(k) === JSON.stringify(field));
          apply({ list, match: (sameList && fr.simple.match) || 'all', conds: sameList ? fr.simple.conds || [] : [], show: has ? prev : [...prev, field] });
        },
      });
    }
    if (items.length) items.push('-');
    items.push({ label: 'Copy value', run: () => { copyText(isLeaf ? value : treeToText(node)); toast('Value copied'); } });
    items.push({ label: 'Copy path', hint: clip(segsToPath(segs), 24), run: () => { copyText(segsToPath(segs)); toast('Path copied'); } });
    openCtxMenu(e.clientX, e.clientY, items);
  }

  // ---------- find in response ----------
  const find = { open: false, q: '', cs: false, re: false, idx: 0, matches: [], error: '' };
  const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  function clearMarks(root) {
    for (const m of root.querySelectorAll('mark.hit')) {
      const p = m.parentNode; m.replaceWith(...m.childNodes); p.normalize();
    }
  }
  function applyFind() {
    const viewer = $('#resBody .viewer');
    const counter = $('#findCount');
    find.matches = []; find.error = '';
    if (!viewer) return;
    clearMarks(viewer);
    if (!find.open || !find.q) { updateFindUi(); return; }
    let rx;
    try { rx = new RegExp(find.re ? find.q : escRe(find.q), find.cs ? 'g' : 'gi'); }
    catch (e) { find.error = 'Invalid regex'; updateFindUi(); return; }
    const containers = viewer.querySelectorAll('.jt .tx, .code pre, .hdr-table td');
    const LIMIT = 5000;
    let total = 0;
    const perContainer = [];
    for (const c of containers) {
      const walker = document.createTreeWalker(c, NodeFilter.SHOW_TEXT, {
        acceptNode: (n) => (n.parentElement.closest('.ph') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
      });
      const nodes = []; let text = ''; let tn;
      while ((tn = walker.nextNode())) { nodes.push([tn, text.length]); text += tn.data; }
      if (!text) continue;
      rx.lastIndex = 0; let m; const found = [];
      while ((m = rx.exec(text)) && total < LIMIT) {
        if (!m[0].length) { rx.lastIndex++; continue; }
        found.push([m.index, m.index + m[0].length, total++]);
      }
      if (found.length) perContainer.push([nodes, found]);
      if (total >= LIMIT) break;
    }
    const matches = Array.from({ length: total }, () => []);
    const range = document.createRange();
    for (const [nodes, found] of perContainer) {
      // wrap from the end so earlier offsets stay valid
      for (let f = found.length - 1; f >= 0; f--) {
        const [s, e, id] = found[f];
        for (let k = nodes.length - 1; k >= 0; k--) {
          const [node, off] = nodes[k];
          const a = Math.max(s, off); const b = Math.min(e, off + node.data.length);
          if (a >= b) continue;
          range.setStart(node, a - off); range.setEnd(node, b - off);
          const mark = document.createElement('mark'); mark.className = 'hit';
          range.surroundContents(mark);
          matches[id].unshift(mark);
        }
      }
    }
    find.matches = matches;
    find.capped = total >= LIMIT;
    if (find.idx >= total) find.idx = 0;
    if (total) gotoMatch(find.idx, false); else updateFindUi();
  }
  function gotoMatch(i, scroll = true) {
    const n = find.matches.length;
    if (!n) return;
    $$('#resBody mark.cur').forEach((m) => m.classList.remove('cur'));
    find.idx = ((i % n) + n) % n;
    const marks = find.matches[find.idx];
    marks.forEach((m) => m.classList.add('cur'));
    // open folded parents so the match is visible
    let node = marks[0].closest('.node.collapsed');
    while (node) {
      node.classList.remove('collapsed');
      const jt = node.closest('.jt'); if (jt && jt._set) jt._set.delete(node.dataset.path);
      node = node.parentElement.closest('.node.collapsed');
    }
    if (scroll) marks[0].scrollIntoView({ block: 'center', inline: 'nearest' });
    updateFindUi();
  }
  function updateFindUi() {
    const c = $('#findCount');
    if (!c) return;
    const n = find.matches.length;
    c.textContent = find.error || (!find.q ? '' : n ? `${find.idx + 1}/${n}${find.capped ? '+' : ''}` : 'No results');
    c.classList.toggle('bad', !!find.error || (!!find.q && !n));
  }
  function openFind() {
    const r = cur();
    if (!r.response || r.response.loading || r.response.error) return false;
    if (state.ui.resTab === 'body' && (state.ui.bodyView === 'preview' || !r.response.isText)) state.ui.bodyView = 'pretty';
    find.open = true;
    renderResponse();
    const inp = $('#findInput');
    if (inp) { inp.focus(); inp.select(); }
    return true;
  }
  function closeFind() { find.open = false; renderResponse(); }

  function renderResponse() {
    const r = cur();
    const meta = $('#resMeta');
    const body = $('#resBody');
    meta.innerHTML = ''; body.innerHTML = '';
    const res = r.response;

    if (!res) {
      body.append(h('div', { class: 'empty' },
        h('div', { html: '<svg width="56" height="56" viewBox="0 0 64 64" fill="none" stroke="#555" stroke-width="2"><path d="M12 40l14-14 10 10 16-16"/><path d="M42 20h10v10"/><rect x="6" y="8" width="52" height="48" rx="6"/></svg>' }),
        h('div', {}, 'Enter the URL and click Send to get a response'),
        h('div', { class: 'tip' }, h('span', { class: 'kbd' }, navigator.platform.includes('Mac') ? '⌘' : 'Ctrl'), ' + ', h('span', { class: 'kbd' }, 'Enter'), ' to send · paste a cURL command into the URL bar to import it')));
      return;
    }
    if (res.loading) {
      body.append(h('div', { class: 'loading' }, h('div', { class: 'spinner' }), h('div', {}, 'Sending request...'),
        h('button', { class: 'btn-secondary', onclick: () => inflight && inflight.abort() }, 'Cancel')));
      return;
    }
    if (res.error) {
      body.append(h('div', { class: 'error-box' }, h('h4', {}, 'Could not send request'), h('p', {}, res.error), res.hint && h('p', {}, res.hint)));
      return;
    }

    const sc = String(res.status)[0];
    meta.append(
      h('span', {}, 'Status: ', h('b', { class: `st-${sc}` }, `${res.status} ${res.statusText || ''}`.trim())),
      h('span', {}, 'Time: ', h('b', { class: 'st-2' }, fmtMs(res.time || 0))),
      h('span', {}, 'Size: ', h('b', { class: 'st-2' }, fmtBytes(res.size || 0))),
    );

    const ct = ((res.headers || []).find(([k]) => k.toLowerCase() === 'content-type') || [])[1] || '';
    const isJson = /json/i.test(ct) || (res.isText && /^\s*[{[]/.test(res.body || '') && (() => { try { JSON.parse(res.body); return true; } catch { return false; } })());
    const isHtml = /html/i.test(ct);
    const isXml = /xml/i.test(ct) && !isHtml;
    const isImage = /^image\//i.test(ct);

    const ui = state.ui;
    const tabs = h('div', { class: 'res-tabs' });
    const mk = (key, label, group) => h('button', {
      class: (group === 'res' ? ui.resTab : ui.bodyView) === key ? 'active' : '',
      onclick: () => { if (group === 'res') ui.resTab = key; else ui.bodyView = key; persist(); renderResponse(); },
    }, label);
    tabs.append(mk('body', 'Body', 'res'), mk('headers', `Headers (${(res.headers || []).length})`, 'res'));
    const isJsonPretty = isJson && ui.bodyView === 'pretty' && res.isText;
    const searchable = ui.resTab === 'headers' || (res.isText && ui.bodyView !== 'preview');
    if (!r.resFilter) r.resFilter = { open: false, q: '' };
    const filterOn = isJsonPretty && r.resFilter.open;
    const ICON = {
      search: '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5L14 14"/></svg>',
      filter: '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="M2 3h12l-4.5 5.5V13l-3 1.5V8.5z"/></svg>',
    };
    let filtered = null;
    if (ui.resTab === 'body') {
      tabs.append(h('span', { class: 'sep' }), mk('pretty', 'Pretty'), mk('raw', 'Raw'), mk('preview', 'Preview'));
      const right = h('div', { class: 'right' },
        isJsonPretty && h('button', { title: 'Filter with JSONPath', class: `ic${filterOn ? ' active' : ''}`, html: `${ICON.filter} Filter`, onclick: () => { r.resFilter.open = !r.resFilter.open; persist(); renderResponse(); if (r.resFilter.open) setTimeout(() => $('#filterInput') && $('#filterInput').focus(), 0); } }),
        searchable && h('button', { title: `Search (${navigator.platform.includes('Mac') ? '⌘' : 'Ctrl'}+F)`, class: `ic${find.open ? ' active' : ''}`, html: `${ICON.search} Search`, onclick: () => (find.open ? closeFind() : openFind()) }),
        isJsonPretty && h('span', { class: 'sep' }),
        isJsonPretty && h('button', { title: 'Expand all', onclick: () => setAllFolds(false) }, 'Expand all'),
        isJsonPretty && h('button', { title: 'Collapse all (Alt/Option-click an arrow to fold just that part)', onclick: () => setAllFolds(true) }, 'Collapse all'),
        h('span', { class: 'sep' }),
        h('button', { title: 'Wrap lines', class: ui.wrap ? 'active' : '', onclick: () => { ui.wrap = !ui.wrap; persist(); renderResponse(); } }, 'Wrap'),
        h('button', {
          title: 'Copy body (filtered result when a filter is active)',
          onclick: () => {
            if (filtered) { copyText(treeToText({ t: 'arr', kids: filtered })); toast('Filtered result copied'); return; }
            copyText(res.isText ? res.body : '(binary)'); toast('Response copied');
          },
        }, 'Copy'),
        h('button', {
          title: 'Download body',
          onclick: () => {
            const blob = res.isText ? new Blob([res.body], { type: ct || 'text/plain' }) : new Blob([b64decode(res.body)], { type: ct });
            const a = h('a', { href: URL.createObjectURL(blob), download: `response${isJson ? '.json' : isHtml ? '.html' : isXml ? '.xml' : ''}` });
            a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
          },
        }, 'Download'));
      tabs.append(right);
    } else {
      tabs.append(h('div', { class: 'right' },
        h('button', { title: 'Search', class: `ic${find.open ? ' active' : ''}`, html: `${ICON.search} Search`, onclick: () => (find.open ? closeFind() : openFind()) })));
    }
    body.append(tabs);
    if (res.truncated) body.append(h('div', { class: 'note' }, 'Response was larger than the proxy limit and has been truncated.'));
    if (res.redirected && res.url) body.append(h('div', { class: 'note', style: 'color:var(--text-2)' }, `Redirected to ${res.url}`));
    if (res.direct) body.append(h('div', { class: 'note', style: 'color:var(--muted)' }, 'Sent directly from the browser — only CORS-exposed headers are visible.'));

    // --- filter panel (Simple / JSONPath) ---
    let filterStatus;
    let sidePanel = null;
    let findPop = null;
    if (filterOn) {
      const fr = r.resFilter;
      if (!fr.mode) fr.mode = fr.q ? 'jsonpath' : 'simple';
      if (fr.q == null) fr.q = '';
      filterStatus = h('span', { class: 'bar-status' });
      ensureTree(res);
      const root = res._parsed && res._parsed.root;
      const closeFilter = () => { fr.open = false; persist(); renderResponse(); };
      const setMode = (m) => {
        if (m === fr.mode) return;
        if (m === 'jsonpath' && fr.simple && root) {
          const gen = simpleToJsonPath(fr.simple);
          if (!fr.q || fr.q === fr.gen) fr.q = gen;
          fr.gen = gen;
        }
        fr.mode = m; persist(); renderResponse();
        if (m === 'jsonpath') setTimeout(() => { const i = $('#filterInput'); if (i) i.focus(); }, 0);
      };
      const panel = h('div', {
        class: 'fpanel',
        onkeydown: (e) => { if (e.key === 'Escape' && e.target.tagName !== 'SELECT') { e.preventDefault(); closeFilter(); } },
      });
      panel.append(h('div', { class: 'fp-head' },
        h('span', { class: 'bar-icon', html: ICON.filter }),
        h('span', { class: 'fp-title' }, 'Filter'),
        h('div', { class: 'seg' }, ...[['simple', 'Simple'], ['jsonpath', 'JSONPath']].map(([m, l]) => h('button', { class: fr.mode === m ? 'on' : '', onclick: () => setMode(m) }, l))),
        h('div', { class: 'spacer' }),
        h('button', { class: 'bar-x', title: 'Close filter (Esc)', onclick: closeFilter }, xIcon(9))),
        h('div', { class: 'fp-statusrow' }, filterStatus));

      if (fr.mode === 'jsonpath') {
        let t;
        const fi = h('input', {
          id: 'filterInput', class: 'bar-input', value: fr.q, spellcheck: false, autocomplete: 'off',
          placeholder: 'e.g. $.data[*].name  ·  $..products[?(@.price > 100)]',
          oninput: (e) => { fr.q = e.target.value; persist(); clearTimeout(t); t = setTimeout(fillViewer, 200); },
        });
        panel.append(h('div', { class: 'fp-row' }, h('label', {}, 'Path'),
          h('div', { class: 'fp-path' }, fi,
            h('a', { class: 'bar-link', href: 'https://goessner.net/articles/JsonPath/', target: '_blank', rel: 'noopener', title: 'JSONPath syntax' }, '?'))));
      } else if (!root) {
        panel.append(h('div', { class: 'fp-row' }, h('div', { class: 'hint' }, "This response isn't valid JSON, so it can't be filtered.")));
      } else {
        const lists = res._lists || (res._lists = findLists(root));
        if (!fr.simple || !fr.simple.list) fr.simple = { list: defaultList(lists), conds: [], match: 'all', show: [] };
        const sf = fr.simple;
        sf.conds = sf.conds || []; sf.show = sf.show || [];
        const fid = (k) => JSON.stringify(k || []);
        const listOpts = [...lists];
        if (!listOpts.some((l) => l.path === sf.list)) listOpts.unshift({ path: sf.list, count: listItems(root, sf.list).length });
        const fields = fieldsOf(listItems(root, sf.list));
        for (const k of [...sf.conds.map((c) => c.field || []), ...sf.show]) if (!fields.some((f) => fid(f) === fid(k))) fields.push(k);
        let t;
        const refresh = () => { persist(); clearTimeout(t); t = setTimeout(fillViewer, 120); };
        const rebuild = () => { persist(); renderResponse(); };

        // List
        panel.append(h('div', { class: 'fp-row' }, h('label', {}, 'List'),
          h('select', {
            class: 'sel fp-sel', title: 'Which list in the response to filter',
            onchange: (e) => { fr.simple = { list: e.target.value, conds: [], match: 'all', show: [] }; rebuild(); },
          }, ...listOpts.map((l) => h('option', { value: l.path, selected: l.path === sf.list },
            l.path === ROOT_LIST ? 'Whole response' : `${listLabel(l.path)}  (${l.count} ${l.count === 1 ? 'item' : 'items'})`)))));

        // Where
        const condsWrap = h('div', { class: 'fp-conds' });
        sf.conds.forEach((c, i) => {
          const valInp = h('input', {
            class: 'inp fp-val', value: c.value ?? '', placeholder: 'value', spellcheck: false,
            oninput: (e) => { c.value = e.target.value; refresh(); },
          });
          valInp.style.display = NO_VALUE_OPS.has(c.op) ? 'none' : '';
          condsWrap.append(h('div', { class: 'fp-cond' },
            h('select', { class: 'sel fp-sel', onchange: (e) => { c.field = JSON.parse(e.target.value); refresh(); } },
              ...fields.map((f) => h('option', { value: fid(f), selected: fid(f) === fid(c.field) }, fieldLabel(f)))),
            h('select', {
              class: 'sel fp-sel fp-op',
              onchange: (e) => { c.op = e.target.value; valInp.style.display = NO_VALUE_OPS.has(c.op) ? 'none' : ''; refresh(); if (!NO_VALUE_OPS.has(c.op)) valInp.focus(); },
            }, ...OPS.map(([v, l]) => h('option', { value: v, selected: c.op === v }, l))),
            valInp,
            h('button', { class: 'bar-x', title: 'Remove condition', onclick: () => { sf.conds.splice(i, 1); rebuild(); } }, xIcon(9))));
        });
        const addRow = h('div', { class: 'fp-add' },
          h('button', {
            class: 'link-btn fp-addbtn',
            onclick: () => {
              sf.conds.push({ field: fields.find((f) => f.length) || fields[0] || [], op: 'eq', value: '' });
              rebuild();
              setTimeout(() => { const v = $$('.fp-val'); if (v.length) v[v.length - 1].focus(); }, 0);
            },
          }, '+ Add condition'));
        if (sf.conds.length > 1) {
          addRow.append(h('span', { class: 'fp-match' }, 'Match',
            ...[['all', 'all'], ['any', 'any']].map(([v, l]) => h('label', {},
              h('input', { type: 'radio', name: 'fpmatch', checked: (sf.match || 'all') === v, onchange: () => { sf.match = v; refresh(); } }), l)),
            'conditions'));
        }
        condsWrap.append(addRow);
        panel.append(h('div', { class: 'fp-row' }, h('label', {}, 'Where'), condsWrap));

        // Show
        const objFields = fields.filter((f) => f.length);
        if (objFields.length) {
          const chips = h('div', { class: 'fp-chips' });
          const isOn = (f) => sf.show.some((k) => fid(k) === fid(f));
          const order = (k) => fields.findIndex((x) => fid(x) === fid(k));
          const allChip = h('button', { class: `chip all${sf.show.length ? '' : ' on'}` }, 'All fields');
          const sync = () => {
            allChip.classList.toggle('on', !sf.show.length);
            for (const ch of chips.querySelectorAll('.chip[data-f]')) ch.classList.toggle('on', sf.show.some((k) => fid(k) === ch.dataset.f));
          };
          allChip.onclick = () => { sf.show = []; sync(); refresh(); };
          chips.append(allChip);
          for (const f of objFields) {
            chips.append(h('button', {
              class: `chip${isOn(f) ? ' on' : ''}`, 'data-f': fid(f), title: fieldLabel(f),
              onclick: () => {
                sf.show = isOn(f) ? sf.show.filter((k) => fid(k) !== fid(f)) : [...sf.show, f].sort((a, b) => order(a) - order(b));
                sync(); refresh();
              },
            }, fieldLabel(f)));
          }
          panel.append(h('div', { class: 'fp-row' }, h('label', {}, 'Show'), chips));
        }
      }
      sidePanel = panel;
    }

    // --- search bar ---
    if (searchable && find.open) {
      let t;
      const inp = h('input', {
        id: 'findInput', class: 'bar-input', value: find.q, placeholder: 'Search in response', spellcheck: false, autocomplete: 'off',
        oninput: (e) => { find.q = e.target.value; find.idx = 0; clearTimeout(t); t = setTimeout(applyFind, 120); },
        onkeydown: (e) => {
          if (e.key === 'Enter') { e.preventDefault(); clearTimeout(t); if (find.matches.length) gotoMatch(find.idx + (e.shiftKey ? -1 : 1)); else applyFind(); }
          if (e.key === 'Escape') { e.preventDefault(); closeFind(); }
        },
      });
      const opt = (key, label, title) => h('button', {
        class: `bar-opt${find[key] ? ' on' : ''}`, title,
        onclick: (e) => { find[key] = !find[key]; e.currentTarget.classList.toggle('on', find[key]); applyFind(); inp.focus(); },
      }, label);
      findPop = h('div', { class: 'res-bar2 find-pop' },
        h('span', { class: 'bar-icon', html: ICON.search }), inp,
        opt('cs', 'Aa', 'Match case'), opt('re', '.*', 'Use regular expression'),
        h('span', { id: 'findCount', class: 'bar-status' }),
        h('button', { class: 'bar-nav', title: 'Previous (Shift+Enter)', onclick: () => gotoMatch(find.idx - 1), html: '<svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M2 6.5l3-3 3 3"/></svg>' }),
        h('button', { class: 'bar-nav', title: 'Next (Enter)', onclick: () => gotoMatch(find.idx + 1), html: '<svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M2 3.5l3 3 3-3"/></svg>' }),
        h('button', { class: 'bar-x', title: 'Close (Esc)', onclick: closeFind }, xIcon(9)));
    }

    const viewer = h('div', { class: `viewer${ui.wrap ? ' wrap' : ''}` });
    // response on the left, filter panel on the right; search floats over the response
    body.append(h('div', { class: 'res-main' }, h('div', { class: 'vwrap' }, viewer, findPop), sidePanel));

    function fillViewer() {
      viewer.innerHTML = '';
      filtered = null;
      if (ui.resTab === 'headers') {
        const tbl = h('table', { class: 'hdr-table' });
        for (const [k, v] of res.headers || []) tbl.append(h('tr', {}, h('td', {}, k), h('td', {}, v)));
        viewer.append(tbl);
        return applyFind();
      }
      if (ui.bodyView === 'preview') {
        if (isImage) {
          viewer.append(h('div', { class: 'preview-img' }, h('img', { src: `data:${ct};base64,${res.isText ? b64encode(new TextEncoder().encode(res.body)) : res.body}` })));
        } else if (res.isText) {
          const frame = h('iframe', { class: 'preview-frame', sandbox: '' });
          frame.srcdoc = isHtml ? res.body : `<pre style="font:12px monospace;white-space:pre-wrap">${esc(res.body)}</pre>`;
          viewer.append(frame);
        } else viewer.append(h('div', { class: 'hint', style: 'padding:16px' }, 'Binary response — use Download to save it.'));
        return undefined;
      }
      if (!res.isText) {
        if (isImage) viewer.append(h('div', { class: 'preview-img' }, h('img', { src: `data:${ct};base64,${res.body}` })));
        else viewer.append(h('div', { class: 'hint', style: 'padding:16px' }, `Binary response (${ct || 'unknown type'}, ${fmtBytes(res.size)}). Use Download to save it.`));
        return undefined;
      }

      let text = res.body || '';
      if (isJsonPretty) {
        const tree = ensureTree(res);
        if (filterOn && filterStatus) {
          filterStatus.classList.remove('bad'); filterStatus.textContent = '';
          const fr = r.resFilter;
          const root = res._parsed && res._parsed.root;
          let results = null;
          try {
            if (!root) {
              if (fr.mode === 'jsonpath' && fr.q.trim()) throw new Error('Response is not valid JSON');
            } else if (fr.mode === 'simple' && fr.simple) {
              const sf = fr.simple;
              const activeConds = (sf.conds || []).filter((c) => c.op && (NO_VALUE_OPS.has(c.op) || String(c.value ?? '').trim() !== ''));
              // nothing chosen yet → keep showing the whole response
              if (activeConds.length || (sf.show || []).length) {
                const out = runSimple(root, sf);
                results = out.results;
                filterStatus.textContent = `${out.results.length} of ${out.total} ${out.total === 1 ? 'item' : 'items'}`;
                if (!out.results.length) filterStatus.classList.add('bad');
              } else filterStatus.textContent = 'No filter applied';
            } else if (fr.mode === 'jsonpath' && fr.q.trim()) {
              results = evalPath(root, parsePath(fr.q.trim()));
              filterStatus.textContent = `${results.length} ${results.length === 1 ? 'result' : 'results'}`;
              if (!results.length) filterStatus.classList.add('bad');
            }
          } catch (e) {
            results = null; filterStatus.textContent = e.message; filterStatus.classList.add('bad');
          }
          if (results) {
            filtered = results;
            const key = JSON.stringify([fr.mode, fr.q, fr.simple]);
            if (!res._fcollapsed || res._fkey !== key) { res._fcollapsed = new Set(); res._fkey = key; }
            viewer.append(treeElement(renderJsonTree({ t: 'arr', kids: results }), res._fcollapsed));
            return applyFind();
          }
        }
        if (tree) {
          const el = treeElement(tree, res._collapsed);
          el.addEventListener('contextmenu', (e) => treeContextMenu(e, r, res));
          viewer.append(el);
          return applyFind();
        }
      }
      let html;
      if (ui.bodyView === 'pretty') {
        if (isJson) {
          try { text = JSON.stringify(JSON.parse(text), null, 2); } catch { /* keep raw */ }
          html = text.length < 800000 ? highlightJson(text) : escText(text);
        } else if (isXml || isHtml) { text = isXml ? prettyXml(text) : text; html = escText(text); }
      }
      if (html == null) html = escText(text);
      const lines = text ? text.split('\n').length : 1;
      const gutter = h('div', { class: 'gutter' });
      gutter.textContent = Array.from({ length: Math.min(lines, 200000) }, (_, i) => i + 1).join('\n');
      viewer.append(h('div', { class: 'code' }, gutter, h('pre', { html: html || ' ' })));
      return applyFind();
    }
    fillViewer();
  }

  // ---------- sidebar ----------
  function renderSidebar() {
    const list = $('#sbList');
    const q = $('#sbSearch').value.trim().toLowerCase();
    $$('.sb-tabs button').forEach((b) => b.classList.toggle('active', b.dataset.sb === state.ui.sbTab));
    $('#sbClear').style.display = state.ui.sbTab === 'history' && state.history.length ? '' : 'none';
    list.innerHTML = '';
    const shortUrl = (u) => (u || '').replace(/^https?:\/\//, '');
    const item = (req, onclick, onx) => {
      const named = req.name && req.name !== 'Untitled Request';
      return h('div', { class: 'sb-item', title: `${req.method} ${req.url}`, onclick },
        h('span', { class: `m m-${req.method}` }, req.method),
        h('span', { class: 'sb-text' },
          h('span', { class: 't' }, named ? req.name : shortUrl(req.url) || 'Untitled Request'),
          named && req.url && h('span', { class: 'u' }, shortUrl(req.url))),
        onx && h('span', { class: 'x', title: 'Remove', onclick: (e) => { e.stopPropagation(); onx(); } }, xIcon(8)));
    };
    const match = (r) => !q || (r.name || '').toLowerCase().includes(q) || (r.url || '').toLowerCase().includes(q);

    if (state.ui.sbTab === 'saved') {
      const items = state.saved.filter((s) => match(s.request));
      if (!items.length) {
        list.append(h('div', { class: 'sb-empty' }, q ? 'No matches' : 'No saved requests yet. Use Save to keep a request here.'));
        return;
      }
      for (const s of items) {
        list.append(item(s.request, () => {
          const open = state.tabs.find((t) => t.savedId === s.id);
          if (open) return switchTab(open.id);
          openTab(normalize({ ...clone(s.request), id: uid(), savedId: s.id, response: null }));
        }, () => {
          state.saved = state.saved.filter((x) => x.id !== s.id);
          state.tabs.forEach((t) => { if (t.savedId === s.id) t.savedId = null; });
          persist(); renderSidebar();
        }));
      }
    } else {
      const items = state.history.filter((x) => match(x.request));
      if (!items.length) { list.append(h('div', { class: 'sb-empty' }, q ? 'No matches' : 'Requests you send will appear here.')); return; }
      let lastDay = '';
      for (const x of items) {
        const d = new Date(x.at);
        const day = d.toDateString() === new Date().toDateString() ? 'Today' : d.toLocaleDateString();
        if (day !== lastDay) { list.append(h('div', { class: 'sb-group' }, day)); lastDay = day; }
        list.append(item(x.request, () => openTab(normalize({ ...clone(x.request), id: uid(), savedId: null, response: null })),
          () => { state.history = state.history.filter((y) => y.id !== x.id); persist(); renderSidebar(); }));
      }
    }
  }

  // ---------- modal ----------
  function modal({ title, body, buttons = [], size = '' }) {
    const back = $('#modal');
    back.innerHTML = '';
    const close = () => { back.hidden = true; back.innerHTML = ''; document.removeEventListener('keydown', onKey); };
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey);
    const foot = h('div', { class: 'modal-foot' }, ...buttons.map((b) => h('button', { class: b.primary ? 'btn-primary' : 'btn-secondary', onclick: () => (b.onclick ? b.onclick(close) : close()) }, b.label)));
    back.append(h('div', { class: `modal ${size}`, onclick: (e) => e.stopPropagation() },
      h('div', { class: 'modal-head' }, title, h('button', { class: 'icon-btn', title: 'Close', onclick: close }, xIcon(10))),
      h('div', { class: 'modal-body' }, body), buttons.length ? foot : null));
    back.onclick = close;
    back.hidden = false;
    const first = $('input, textarea', back);
    if (first) setTimeout(() => first.focus(), 0);
    return close;
  }

  function saveCurrent() {
    const r = cur();
    const existing = r.savedId && state.saved.find((s) => s.id === r.savedId);
    if (existing) {
      existing.request = snapshot(r); persist(); renderSidebar(); toast('Saved'); return;
    }
    const hasName = r.name && r.name !== 'Untitled Request';
    const err = h('div', { class: 'field-error' });
    const inp = h('input', {
      class: 'inp', value: hasName ? r.name : '', maxlength: 120,
      placeholder: 'e.g. Search event – per2',
      oninput: () => { inp.classList.remove('invalid'); err.textContent = ''; },
    });
    const doSave = (close) => {
      const name = inp.value.trim();
      if (!name) {
        inp.classList.add('invalid'); err.textContent = 'Give this request a name so you can find it later.';
        inp.focus(); return;
      }
      r.name = name;
      const s = { id: uid(), request: snapshot(r) };
      state.saved.unshift(s); r.savedId = s.id;
      state.ui.sbTab = 'saved'; state.ui.sidebar = true;
      persist(); applyLayout(); renderTabs(); renderRequestHead(); renderSidebar(); close(); toast('Saved');
    };
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doSave(closeFn); } });
    const closeFn = modal({
      title: 'Save request', size: 'sm',
      body: h('div', {},
        h('div', { class: 'field' }, h('label', {}, 'Request name'), inp, err),
        r.url && h('div', { class: 'hint save-url' }, h('span', { class: `m-${r.method}`, style: 'font-weight:700' }, r.method), ' ', r.url)),
      buttons: [{ label: 'Cancel' }, { label: 'Save', primary: true, onclick: doSave }],
    });
    setTimeout(() => inp.select(), 0);
  }

  // ---------- code snippets ----------
  function snippetRequest(req) {
    const b = buildRequest(req);
    // the auto "Accept: */*" is only noise in generated code
    const userAccept = req.headers.some((r) => r.enabled && r.key.trim().toLowerCase() === 'accept');
    b.headers = b.headers.filter(([k, v]) => userAccept || !(k.toLowerCase() === 'accept' && v === '*/*'));
    const ct = (b.headers.find(([k]) => k.toLowerCase() === 'content-type') || [])[1] || '';
    b.json = null;
    if (b.body.type === 'text' && /json/i.test(ct)) { try { b.json = JSON.parse(b.body.text); } catch { /* keep text */ } }
    b.follow = req.settings.followRedirects;
    return b;
  }
  const jsStr = (s) => JSON.stringify(String(s));
  const indentLines = (text, pad) => text.split('\n').map((l, i) => (i ? pad + l : l)).join('\n');
  const prettyJson = (v) => JSON.stringify(v, null, 2);
  const hasBody = (b) => (b.body.type === 'text' && b.body.text !== '') || b.body.type === 'formdata';

  const SNIPPETS = {
    curl: { label: 'cURL', gen: (b) => {
      const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
      const parts = [`curl${b.follow ? ' --location' : ''}${b.method !== 'GET' ? ` --request ${b.method}` : ''} ${q(b.url)}`];
      for (const [k, v] of b.headers) parts.push(`--header ${q(`${k}: ${v}`)}`);
      if (b.body.type === 'text' && b.body.text) parts.push(`--data-raw ${q(b.json ? prettyJson(b.json) : b.body.text)}`);
      if (b.body.type === 'formdata') for (const f of b.body.fields) parts.push(`--form ${q(f.type === 'file' ? `${f.key}=@"/path/to/${f.fileName}"` : `${f.key}=${f.value}`)}`);
      return parts.join(' \\\n');
    } },

    http: { label: 'HTTP', gen: (b) => {
      const u = new URL(b.url);
      const lines = [`${b.method} ${u.pathname}${u.search} HTTP/1.1`, `Host: ${u.host}`];
      for (const [k, v] of b.headers) lines.push(`${k}: ${v}`);
      let body = '';
      if (b.body.type === 'text' && b.body.text) {
        body = b.json ? prettyJson(b.json) : b.body.text;
        lines.push(`Content-Length: ${new TextEncoder().encode(body).length}`);
      } else if (b.body.type === 'formdata') {
        const bd = '----QuickRequestBoundary7MA4YWxkTrZu0gW';
        lines.push(`Content-Type: multipart/form-data; boundary=${bd}`);
        body = b.body.fields.map((f) => (f.type === 'file'
          ? `--${bd}\nContent-Disposition: form-data; name="${f.key}"; filename="${f.fileName}"\nContent-Type: ${f.fileType}\n\n(data)`
          : `--${bd}\nContent-Disposition: form-data; name="${f.key}"\n\n${f.value}`)).join('\n') + `\n--${bd}--`;
      }
      return lines.join('\n') + (body ? `\n\n${body}` : '');
    } },

    fetch: { label: 'JavaScript - Fetch', gen: (b) => {
      const out = [];
      if (b.headers.length) {
        out.push('const myHeaders = new Headers();');
        for (const [k, v] of b.headers) out.push(`myHeaders.append(${jsStr(k)}, ${jsStr(v)});`);
        out.push('');
      }
      if (b.body.type === 'text' && b.body.text) {
        out.push(b.json ? `const raw = JSON.stringify(${prettyJson(b.json)});` : `const raw = ${jsStr(b.body.text)};`, '');
      } else if (b.body.type === 'formdata') {
        out.push('const formdata = new FormData();');
        for (const f of b.body.fields) out.push(f.type === 'file' ? `formdata.append(${jsStr(f.key)}, fileInput.files[0], ${jsStr(f.fileName)});` : `formdata.append(${jsStr(f.key)}, ${jsStr(f.value)});`);
        out.push('');
      }
      const opts = [`  method: ${jsStr(b.method)}`];
      if (b.headers.length) opts.push('  headers: myHeaders');
      if (b.body.type === 'text' && b.body.text) opts.push('  body: raw');
      if (b.body.type === 'formdata') opts.push('  body: formdata');
      opts.push(`  redirect: ${jsStr(b.follow ? 'follow' : 'manual')}`);
      out.push('const requestOptions = {', opts.join(',\n'), '};', '',
        `fetch(${jsStr(b.url)}, requestOptions)`,
        '  .then((response) => response.text())',
        '  .then((result) => console.log(result))',
        '  .catch((error) => console.error(error));');
      return out.join('\n');
    } },

    jquery: { label: 'JavaScript - jQuery', gen: (b) => {
      const out = [];
      if (b.body.type === 'formdata') {
        out.push('const form = new FormData();');
        for (const f of b.body.fields) out.push(f.type === 'file' ? `form.append(${jsStr(f.key)}, fileInput.files[0], ${jsStr(f.fileName)});` : `form.append(${jsStr(f.key)}, ${jsStr(f.value)});`);
        out.push('');
      }
      const s = [`  url: ${jsStr(b.url)}`, `  method: ${jsStr(b.method)}`, '  timeout: 0'];
      if (b.headers.length) s.push(`  headers: {\n${b.headers.map(([k, v]) => `    ${jsStr(k)}: ${jsStr(v)}`).join(',\n')}\n  }`);
      if (b.body.type === 'text' && b.body.text) s.push(`  data: ${b.json ? `JSON.stringify(${indentLines(prettyJson(b.json), '  ')})` : jsStr(b.body.text)}`);
      if (b.body.type === 'formdata') s.push('  processData: false', '  mimeType: "multipart/form-data"', '  contentType: false', '  data: form');
      out.push('const settings = {', s.join(',\n'), '};', '',
        '$.ajax(settings).done(function (response) {', '  console.log(response);', '});');
      return out.join('\n');
    } },

    xhr: { label: 'JavaScript - XHR', gen: (b) => {
      const out = [];
      if (b.body.type === 'text' && b.body.text) out.push(b.json ? `const data = JSON.stringify(${prettyJson(b.json)});` : `const data = ${jsStr(b.body.text)};`, '');
      else if (b.body.type === 'formdata') {
        out.push('const data = new FormData();');
        for (const f of b.body.fields) out.push(f.type === 'file' ? `data.append(${jsStr(f.key)}, fileInput.files[0], ${jsStr(f.fileName)});` : `data.append(${jsStr(f.key)}, ${jsStr(f.value)});`);
        out.push('');
      }
      out.push('const xhr = new XMLHttpRequest();', '',
        'xhr.addEventListener("readystatechange", function () {',
        '  if (this.readyState === 4) {', '    console.log(this.responseText);', '  }', '});', '',
        `xhr.open(${jsStr(b.method)}, ${jsStr(b.url)});`);
      for (const [k, v] of b.headers) out.push(`xhr.setRequestHeader(${jsStr(k)}, ${jsStr(v)});`);
      out.push('', `xhr.send(${hasBody(b) ? 'data' : ''});`);
      return out.join('\n');
    } },

    axios: { label: 'Node.js - Axios', gen: (b) => {
      const out = ["const axios = require('axios');"];
      if (b.body.type === 'formdata') {
        out.push("const FormData = require('form-data');");
        if (b.body.fields.some((f) => f.type === 'file')) out.push("const fs = require('fs');");
        out.push('', 'const data = new FormData();');
        for (const f of b.body.fields) out.push(f.type === 'file' ? `data.append(${jsStr(f.key)}, fs.createReadStream(${jsStr(`/path/to/${f.fileName}`)}));` : `data.append(${jsStr(f.key)}, ${jsStr(f.value)});`);
      } else if (b.body.type === 'text' && b.body.text) {
        out.push('', b.json ? `const data = JSON.stringify(${prettyJson(b.json)});` : `const data = ${jsStr(b.body.text)};`);
      }
      const c = [`  method: ${jsStr(b.method.toLowerCase())}`, '  maxBodyLength: Infinity', `  url: ${jsStr(b.url)}`];
      const hdrs = b.headers.map(([k, v]) => `    ${jsStr(k)}: ${jsStr(v)}`);
      if (b.body.type === 'formdata') hdrs.push('    ...data.getHeaders()');
      if (hdrs.length) c.push(`  headers: {\n${hdrs.join(',\n')}\n  }`);
      if (hasBody(b)) c.push('  data: data');
      if (!b.follow) c.push('  maxRedirects: 0');
      out.push('', 'const config = {', c.join(',\n'), '};', '',
        'axios.request(config)',
        '  .then((response) => {', '    console.log(JSON.stringify(response.data));', '  })',
        '  .catch((error) => {', '    console.log(error);', '  });');
      return out.join('\n');
    } },

    python: { label: 'Python - Requests', gen: (b) => {
      const py = (s) => JSON.stringify(String(s)); // a JSON string is a valid Python string literal
      const out = ['import requests', '', `url = ${py(b.url)}`, ''];
      let args = '';
      if (b.body.type === 'text' && b.body.text) { out.push(`payload = ${py(b.json ? JSON.stringify(b.json) : b.body.text)}`); args = ', data=payload'; }
      else if (b.body.type === 'formdata') {
        const texts = b.body.fields.filter((f) => f.type !== 'file');
        const files = b.body.fields.filter((f) => f.type === 'file');
        out.push(`payload = {${texts.map((f) => `${py(f.key)}: ${py(f.value)}`).join(', ')}}`);
        if (files.length) {
          out.push(`files = [\n${files.map((f) => `  (${py(f.key)}, (${py(f.fileName)}, open(${py(`/path/to/${f.fileName}`)}, 'rb'), ${py(f.fileType)}))`).join(',\n')}\n]`);
          args = ', data=payload, files=files';
        } else args = ', data=payload';
      } else { out.push('payload = {}'); args = ', data=payload'; }
      out.push(`headers = {${b.headers.length ? `\n${b.headers.map(([k, v]) => `  ${py(k)}: ${py(v)}`).join(',\n')}\n` : ''}}`, '',
        `response = requests.request(${py(b.method)}, url, headers=headers${args}${b.follow ? '' : ', allow_redirects=False'})`, '',
        'print(response.text)');
      return out.join('\n');
    } },

    php: { label: 'PHP - cURL', gen: (b) => {
      const ps = (s) => `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
      const o = [`  CURLOPT_URL => ${ps(b.url)}`, '  CURLOPT_RETURNTRANSFER => true', "  CURLOPT_ENCODING => ''", '  CURLOPT_MAXREDIRS => 10',
        '  CURLOPT_TIMEOUT => 0', `  CURLOPT_FOLLOWLOCATION => ${b.follow ? 'true' : 'false'}`, '  CURLOPT_HTTP_VERSION => CURL_HTTP_VERSION_1_1',
        `  CURLOPT_CUSTOMREQUEST => ${ps(b.method)}`];
      if (b.body.type === 'text' && b.body.text) o.push(`  CURLOPT_POSTFIELDS => ${ps(b.json ? prettyJson(b.json) : b.body.text)}`);
      if (b.body.type === 'formdata') o.push(`  CURLOPT_POSTFIELDS => array(${b.body.fields.map((f) => (f.type === 'file' ? `${ps(f.key)} => new CURLFILE(${ps(`/path/to/${f.fileName}`)})` : `${ps(f.key)} => ${ps(f.value)}`)).join(', ')})`);
      if (b.headers.length) o.push(`  CURLOPT_HTTPHEADER => array(\n${b.headers.map(([k, v]) => `    ${ps(`${k}: ${v}`)}`).join(',\n')}\n  )`);
      return ['<?php', '', '$curl = curl_init();', '', 'curl_setopt_array($curl, array(', o.join(',\n'), '));', '',
        '$response = curl_exec($curl);', '', 'curl_close($curl);', 'echo $response;'].join('\n');
    } },

    go: { label: 'Go - Native', gen: (b) => {
      const gs = (s) => JSON.stringify(String(s)); // JSON strings are valid Go string literals
      const imports = ['"fmt"', '"io"', '"net/http"'];
      const pre = []; let payloadArg = 'nil';
      if (b.body.type === 'text' && b.body.text) {
        imports.push('"strings"');
        const text = b.json ? prettyJson(b.json) : b.body.text;
        pre.push(`  payload := strings.NewReader(${text.includes('`') ? gs(text) : `\`${text}\``})`, '');
        payloadArg = 'payload';
      } else if (b.body.type === 'formdata') {
        imports.push('"bytes"', '"mime/multipart"');
        const hasFile = b.body.fields.some((f) => f.type === 'file');
        if (hasFile) imports.push('"os"', '"path/filepath"');
        pre.push('  payload := &bytes.Buffer{}', '  writer := multipart.NewWriter(payload)');
        for (const f of b.body.fields) {
          if (f.type === 'file') {
            pre.push(`  file, errFile := os.Open(${gs(`/path/to/${f.fileName}`)})`, '  if errFile != nil {', '    fmt.Println(errFile)', '    return', '  }', '  defer file.Close()',
              `  part, errPart := writer.CreateFormFile(${gs(f.key)}, filepath.Base(${gs(`/path/to/${f.fileName}`)}))`, '  if errPart != nil {', '    fmt.Println(errPart)', '    return', '  }', '  io.Copy(part, file)');
          } else pre.push(`  _ = writer.WriteField(${gs(f.key)}, ${gs(f.value)})`);
        }
        pre.push('  if err := writer.Close(); err != nil {', '    fmt.Println(err)', '    return', '  }', '');
        payloadArg = 'payload';
      }
      const lines = ['package main', '', 'import (', ...imports.sort().map((i) => `  ${i}`), ')', '', 'func main() {', '',
        `  url := ${gs(b.url)}`, `  method := ${gs(b.method)}`, '', ...pre,
        '  client := &http.Client{}'];
      if (!b.follow) lines.push('  client.CheckRedirect = func(req *http.Request, via []*http.Request) error {', '    return http.ErrUseLastResponse', '  }');
      lines.push(`  req, err := http.NewRequest(method, url, ${payloadArg})`, '', '  if err != nil {', '    fmt.Println(err)', '    return', '  }');
      for (const [k, v] of b.headers) lines.push(`  req.Header.Add(${gs(k)}, ${gs(v)})`);
      if (b.body.type === 'formdata') lines.push('  req.Header.Set("Content-Type", writer.FormDataContentType())');
      lines.push('', '  res, err := client.Do(req)', '  if err != nil {', '    fmt.Println(err)', '    return', '  }', '  defer res.Body.Close()', '',
        '  body, err := io.ReadAll(res.Body)', '  if err != nil {', '    fmt.Println(err)', '    return', '  }', '  fmt.Println(string(body))', '}');
      return lines.join('\n');
    } },
  };

  function showCode() {
    let b;
    try { b = snippetRequest(cur()); } catch (e) { toast(e.message); return; }
    let lang = SNIPPETS[state.ui.snippetLang] ? state.ui.snippetLang : 'curl';
    let code = '';
    const gutter = h('div', { class: 'gutter' });
    const pre = h('pre');
    const draw = () => {
      try { code = SNIPPETS[lang].gen(b); } catch (e) { code = `// Could not generate this snippet: ${e.message}`; }
      pre.textContent = code;
      gutter.textContent = code.split('\n').map((_, i) => i + 1).join('\n');
    };
    const sel = h('select', {
      class: 'sel snip-sel',
      onchange: (e) => { lang = e.target.value; state.ui.snippetLang = lang; persist(); draw(); },
    }, ...Object.entries(SNIPPETS).map(([k, v]) => h('option', { value: k, selected: k === lang }, v.label)));
    const copyBtn = h('button', {
      class: 'btn-primary snip-copy',
      onclick: () => { copyText(code); copyBtn.textContent = 'Copied ✓'; setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1400); },
    }, 'Copy');
    draw();
    modal({
      title: 'Code snippet', size: 'lg',
      body: h('div', { class: 'snip' },
        h('div', { class: 'snip-bar' }, sel, h('div', { class: 'spacer' }), copyBtn),
        h('div', { class: 'snip-code' }, h('div', { class: 'code' }, gutter, pre)),
        h('div', { class: 'hint' }, 'Generated from the current request. File fields use a placeholder path — replace it with your own file.')),
    });
    setTimeout(() => sel.focus(), 0);
  }

  // ---------- export / import ----------
  function openExport() {
    const parts = { saved: true, history: false };
    const row = (key, label, count) => h('label', {},
      h('input', { type: 'checkbox', checked: parts[key], onchange: (e) => { parts[key] = e.target.checked; } }),
      label, h('span', { class: 'c' }, String(count)));
    modal({
      title: 'Export data', size: 'sm',
      body: h('div', {},
        h('div', { class: 'check-list' },
          row('saved', 'Saved requests', state.saved.length),
          row('history', 'History', state.history.length)),
        h('div', { class: 'hint', style: 'margin-top:10px' }, 'The file can contain tokens and passwords from your requests. Keep it somewhere safe.')),
      buttons: [{ label: 'Cancel' }, {
        label: 'Download', primary: true,
        onclick: (close) => {
          const data = { app: 'quickrequest', version: 1, exportedAt: new Date().toISOString() };
          if (parts.saved) data.saved = state.saved;
          if (parts.history) data.history = state.history;
          const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
          const a = h('a', { href: URL.createObjectURL(blob), download: `quickrequest-${new Date().toISOString().slice(0, 10)}.json` });
          a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
          close(); toast('Export downloaded');
        },
      }],
    });
  }

  async function importFile(file) {
    let data;
    try { data = JSON.parse(await file.text()); } catch { toast('This file is not valid JSON'); return; }
    if (!data || data.app !== 'quickrequest') { toast('This is not a QuickRequest export file'); return; }
    const merge = (target, items, fix = (x) => x) => {
      if (!Array.isArray(items)) return 0;
      const ids = new Set(target.map((x) => x.id));
      let n = 0;
      for (const it of items) {
        if (!it || !it.id || ids.has(it.id)) continue;
        target.push(fix(it)); ids.add(it.id); n++;
      }
      return n;
    };
    const fixReq = (x) => (x.request ? { ...x, request: normalize({ ...x.request, response: null }) } : x);
    const ns = merge(state.saved, data.saved, fixReq);
    const nh = merge(state.history, data.history, fixReq);
    state.history.sort((a, b) => b.at - a.at);
    state.history = state.history.slice(0, 500);
    persist(); renderSidebar();
    toast(`Imported ${ns} saved requests and ${nh} history items`);
  }

  // ---------- share links ----------
  // New links: #z=<base64url(deflate-raw(json))>. Old links (#r=<base64url(json)>) still open.
  const MAX_LINK = 60000;
  const canCompress = typeof CompressionStream === 'function' && typeof DecompressionStream === 'function';
  const toB64url = (bytes) => b64encode(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const fromB64url = (s) => b64decode(s.replace(/-/g, '+').replace(/_/g, '/'));
  async function pipeBytes(bytes, stream) {
    const out = new Response(new Blob([bytes]).stream().pipeThrough(stream));
    return new Uint8Array(await out.arrayBuffer());
  }
  function sharePayload(r) {
    const s = snapshot(r);
    const rows = (list) => (list || []).filter((x) => x.key || x.value || x.description || x.fileName)
      .map(({ enabled, key, value, description, type, fileName }) => {
        const o = { key, value };
        if (!enabled) o.enabled = false;
        if (description) o.description = description;
        if (type === 'file') { o.type = 'file'; o.fileName = fileName; }
        return o;
      });
    const out = { name: s.name, method: s.method, url: s.url };
    if (rows(s.headers).length) out.headers = rows(s.headers);
    const disabledParams = rows(s.params).filter((p) => p.enabled === false);
    if (disabledParams.length) out.params = disabledParams; // enabled ones are already in the URL
    if (s.auth.type !== 'none') out.auth = s.auth;
    if (s.body.mode !== 'none') {
      out.body = { mode: s.body.mode };
      if (s.body.mode === 'raw') Object.assign(out.body, { rawType: s.body.rawType, raw: s.body.raw });
      if (s.body.mode === 'urlencoded') out.body.urlencoded = rows(s.body.urlencoded);
      if (s.body.mode === 'formdata') out.body.formdata = rows(s.body.formdata);
    }
    return out;
  }
  function fromPayload(p) {
    const fill = (list) => (list || []).map((x) => ({ ...emptyRow(), ...x, enabled: x.enabled !== false }));
    const r = normalize({ ...p, id: uid(), savedId: null, response: null });
    r.headers = fill(p.headers);
    r.body.urlencoded = fill(p.body && p.body.urlencoded);
    r.body.formdata = fill(p.body && p.body.formdata);
    r.params = [];
    syncParamsFromUrl(r);
    r.params.push(...fill(p.params).filter((x) => !x.enabled));
    return r;
  }
  async function buildShareLink() {
    const json = JSON.stringify(sharePayload(cur()));
    const base = `${location.origin}${location.pathname}`;
    const link = canCompress
      ? `${base}#z=${toB64url(await pipeBytes(new TextEncoder().encode(json), new CompressionStream('deflate-raw')))}`
      : `${base}#r=${b64urlEncodeStr(json)}`;
    if (link.length > MAX_LINK) throw new Error('too-large');
    return link;
  }
  async function share() {
    const linkPromise = buildShareLink();
    try {
      // Safari only allows clipboard writes during the click itself, so hand it a promise.
      if (window.ClipboardItem && navigator.clipboard && navigator.clipboard.write) {
        await navigator.clipboard.write([new ClipboardItem({ 'text/plain': linkPromise.then((l) => new Blob([l], { type: 'text/plain' })) })]);
      } else await copyText(await linkPromise);
    } catch (e) {
      let link;
      try { link = await linkPromise; } catch { toast('Request is too large to share as a link'); return; }
      await copyText(link);
    }
    const len = (await linkPromise).length;
    toast(`Share link copied (${len.toLocaleString()} chars) — anyone with it can open this request`);
  }
  async function importFromHash() {
    const m = location.hash.match(/^#([rz])=(.+)$/);
    if (!m) return false;
    history.replaceState(null, '', location.pathname + location.search);
    try {
      const json = m[1] === 'z'
        ? new TextDecoder().decode(await pipeBytes(fromB64url(m[2]), new DecompressionStream('deflate-raw')))
        : b64urlDecodeStr(m[2]);
      const p = JSON.parse(json);
      const r = m[1] === 'z' ? fromPayload(p) : normalize({ ...p, id: uid(), savedId: null, response: null });
      state.tabs.push(r); state.activeId = r.id;
      toast('Shared request opened');
    } catch { toast('Could not open shared link'); }
    return true;
  }

  // ---------- layout ----------
  function applyLayout() {
    $('#app').classList.toggle('sb-collapsed', !state.ui.sidebar);
    $('#reqPane').style.height = `${state.ui.split}px`;
  }

  function renderAll() {
    applyLayout();
    renderTabs();
    renderRequestHead();
    renderReqPane();
    renderResponse();
    renderSidebar();
  }

  // ---------- events ----------
  function bind() {
    $('#newTab').onclick = () => openTab(newRequest());
    $('#toggleSidebar').onclick = () => { state.ui.sidebar = !state.ui.sidebar; persist(); applyLayout(); };
    $('#historyBtn').onclick = () => { state.ui.sidebar = true; state.ui.sbTab = 'history'; persist(); applyLayout(); renderSidebar(); };
    $$('.sb-tabs button').forEach((b) => { b.onclick = () => { state.ui.sbTab = b.dataset.sb; persist(); renderSidebar(); }; });
    $('#sbSearch').oninput = renderSidebar;
    $('#sbClear').onclick = () => { state.history = []; persist(); renderSidebar(); };
    $('#exportBtn').onclick = openExport;
    $('#importBtn').onclick = () => $('#importFile').click();
    $('#importFile').onchange = (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) importFile(f); };

    $('#method').onchange = (e) => {
      const r = cur(); r.method = e.target.value; persist();
      e.target.className = `method-select m-${r.method}`;
      renderTabs(); updateCounts();
      if (r.reqTab === 'body' || r.reqTab === 'headers') renderReqPane();
    };
    const url = $('#url');
    url.oninput = () => {
      const r = cur(); r.url = url.value; syncParamsFromUrl(r); persist();
      if (r.reqTab === 'params') renderReqPane();
      updateCounts();
      const t = $('.tab.active'); if (t) t.title = r.url;
    };
    url.addEventListener('paste', (e) => {
      const text = (e.clipboardData || window.clipboardData).getData('text');
      if (!/^\s*curl\s/i.test(text)) return;
      const parsed = parseCurl(text);
      if (!parsed) return;
      e.preventDefault();
      const r = cur();
      const keep = { id: r.id, name: r.name, savedId: r.savedId, settings: r.settings };
      const i = state.tabs.indexOf(r);
      state.tabs[i] = { ...parsed, ...keep, reqTab: parsed.body.mode !== 'none' ? 'body' : parsed.headers.length ? 'headers' : 'params' };
      persist(); renderAll(); toast('cURL imported');
    });
    url.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); send(); } });
    $('#sendBtn').onclick = send;

    const name = $('#reqName');
    name.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); name.blur(); } if (e.key === 'Escape') { name.textContent = cur().name; name.blur(); } });
    name.addEventListener('blur', () => {
      const v = name.textContent.trim() || 'Untitled Request';
      name.textContent = v; cur().name = v; persist(); renderTabs();
    });
    name.addEventListener('paste', (e) => { e.preventDefault(); document.execCommand('insertText', false, e.clipboardData.getData('text').replace(/\s+/g, ' ')); });

    $$('#reqTabs button').forEach((b) => { b.onclick = () => { cur().reqTab = b.dataset.tab; persist(); renderReqPane(); }; });
    $('#saveBtn').onclick = saveCurrent;
    $('#codeBtn').onclick = showCode;
    $('#shareBtn').onclick = share;

    document.addEventListener('keydown', (e) => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key === 'Enter') { e.preventDefault(); send(); }
      if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); saveCurrent(); }
      if (mod && !e.shiftKey && e.key.toLowerCase() === 'f') {
        // search the response; inside the body editor keep the browser's own find
        if (document.activeElement && document.activeElement.classList.contains('code-editor')) return;
        if (find.open && $('#findInput')) { e.preventDefault(); $('#findInput').focus(); $('#findInput').select(); return; }
        if (openFind()) e.preventDefault();
      }
    });

    // splitter
    const sp = $('#splitter');
    sp.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      sp.classList.add('drag'); sp.setPointerCapture(e.pointerId);
      const startY = e.clientY; const startH = $('#reqPane').offsetHeight;
      const move = (ev) => {
        const max = window.innerHeight - 260;
        state.ui.split = Math.max(80, Math.min(max, startH + ev.clientY - startY));
        $('#reqPane').style.height = `${state.ui.split}px`;
      };
      const up = () => { sp.classList.remove('drag'); sp.removeEventListener('pointermove', move); sp.removeEventListener('pointerup', up); persist(); };
      sp.addEventListener('pointermove', move); sp.addEventListener('pointerup', up);
    });

    window.addEventListener('hashchange', async () => { if (await importFromHash()) { persist(); renderAll(); } });
    if (window.innerWidth < 760) state.ui.sidebar = false;
  }

  // ---------- boot ----------
  load().then(async () => {
    await importFromHash();
    bind();
    renderAll();
    persist();
  });

  // exposed for debugging
  window.QuickRequest = { parseCurl, buildRequest, snippet: (lang, req) => SNIPPETS[lang].gen(snippetRequest(req)), get state() { return state; } };
})();
