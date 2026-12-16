// Bakery till: browser app for the laptop and the phone.
(function () {
  'use strict';
  const C = window.PosCalc;
  const R = window.Receipt;

  // ---------- tiny helpers ----------
  // Let append() and replaceChildren() take arrays and skip null/false,
  // so views can write "cond ? node : null".
  for (const name of ['append', 'replaceChildren']) {
    const orig = Element.prototype[name];
    Element.prototype[name] = function (...kids) {
      return orig.apply(this, kids.flat(Infinity).filter((k) => k !== null && k !== undefined && k !== false));
    };
  }
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === null || v === undefined || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
        else if (k.startsWith('on') && typeof v === 'function') { el.addEventListener(k.slice(2), v); if (k === 'onsubmit') el.dataset.submits = '1'; }
        else if (k === 'html') el.innerHTML = v;
        else if (['value', 'checked', 'disabled', 'selected', 'multiple'].includes(k)) el[k] = v;
        else el.setAttribute(k, v === true ? '' : v);
      }
    }
    const add = (k) => {
      if (k === null || k === undefined || k === false) return;
      if (Array.isArray(k)) k.forEach(add);
      else el.append(k instanceof Node ? k : document.createTextNode(String(k)));
    };
    kids.forEach(add);
    return el;
  }
  const LS = {
    get(k, d) { try { const v = localStorage.getItem('till.' + k); return v == null ? d : JSON.parse(v); } catch (_) { return d; } },
    set(k, v) { try { localStorage.setItem('till.' + k, JSON.stringify(v)); } catch (_) { /* full */ } },
    del(k) { localStorage.removeItem('till.' + k); },
  };
  function newId() {
    const b = new Uint8Array(16);
    crypto.getRandomValues(b); // works on plain http, unlike randomUUID
    b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
    const x = [...b].map((n) => n.toString(16).padStart(2, '0')).join('');
    return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
  }
  function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }
  const pad2 = (n) => String(n).padStart(2, '0');
  function localDate(d = new Date()) { return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; }
  function timeOf(iso) { const d = new Date(iso); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`; }
  function niceDate(ymd) {
    if (!ymd) return '';
    const d = new Date(ymd + 'T12:00:00');
    return d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
  }
  // The open selling day, if it was opened on an earlier date and never closed.
  // Its sales, cash count and order numbers then run on across several dates.
  function staleDay(day = S.data && S.data.day) {
    return day && !day.closed_at && day.business_date < localDate() ? day : null;
  }
  function staleDayBox(day, { goTo = true } = {}) {
    return h('div', { class: 'warnbox stale-day' },
      `The selling day from ${niceDate(day.business_date)} is still open. Sales made since then went into it, so its cash count and order numbers run on. Close it under Day when you count the cash, and the next sale starts a new day.`,
      goTo ? h('div', { style: { marginTop: '8px' } }, h('button', { class: 'btn small', onclick: () => show('day') }, 'Go to Day')) : null);
  }
  function minsSince(iso) { return Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 60000)); }
  function b64(bytes) { let s = ''; for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]); return btoa(s); }
  const money = (c) => C.formatMoney(c, cur());
  const cur = () => (S.data && S.data.settings && S.data.settings.currency) || '€';
  const moneyInput = (cents) => (cents == null || cents === '' ? '' : (cents / 100).toFixed(2));
  const J = (s, d) => { try { return JSON.parse(s); } catch (_) { return d; } };

  // ---------- state ----------
  const dev = Object.assign({
    theme: 'light', size: 'normal', printMode: 'browser', paper: '58', dots: 384, page: 'receipt',
    printStyle: 'image', printSize: 'large', darkness: 'normal', heat: false, logo: 'large',
    receiptLength: 'standard', saverLogo: 'off',
    autoPrint: false, cut: false, sound: true,
  }, LS.get('device', {}));
  // Devices set up before the print settings existed: keep their paper, print larger and darker.
  if (!dev.printSize) Object.assign(dev, { printStyle: 'image', printSize: 'large', darkness: 'dark', heat: false });
  if (!dev.dots) dev.dots = (window.Receipt.PAPER[dev.paper] || window.Receipt.PAPER['58']).dots;
  delete dev.chars;
  // 40 mm paper used to print 32 mm wide; it now prints 39 mm wide unless someone chose another width.
  if (!dev.wide39) { if (dev.paper === '40' && Number(dev.dots) === 256) dev.dots = 312; dev.wide39 = true; LS.set('device', dev); }
  // The printer is an SK58 on 58 mm paper (the 40 mm was the roll's diameter). Move once
  // to 58 mm, regular-weight letters, and a print window that offers portrait/landscape.
  if (!dev.sk58) {
    if (dev.paper === '40') { dev.paper = '58'; dev.dots = 384; }
    if (dev.darkness === 'dark') dev.darkness = 'normal';
    if (!dev.page) dev.page = 'printer';
    dev.sk58 = true;
    LS.set('device', dev);
  }
  // Long receipts split over several sheets on the printer's own paper size. Move once
  // to one page as long as the receipt.
  if (!dev.onePage) { dev.page = 'receipt'; dev.onePage = true; LS.set('device', dev); }
  if (!dev.logo) dev.logo = 'large';
  const S = {
    token: LS.get('token', null),
    deviceId: LS.get('deviceId', null) || newId(),
    deviceTrusted: LS.get('deviceTrusted', false),
    deviceName: LS.get('deviceName', null),
    data: LS.get('cache', null),
    online: false,
    view: new URLSearchParams(location.search).get('view') || LS.get('view', 'order'),
    cart: LS.get('cart', null) || newCart(),
    history: [],
    outbox: LS.get('outbox', []),
    failed: LS.get('failed', []),
    localSales: LS.get('localSales', []), // offline sales this device made, for the queue and receipts
    offlineSeq: LS.get('offlineSeq', { key: '', n: 0 }),
    queue: [],
    cat: 'all',
    search: '',
    soldOutMode: false,
    myRecent: new Set(),
    es: null,
  };
  LS.set('deviceId', S.deviceId);
  if (!S.deviceName) {
    S.deviceName = /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent) ? 'Phone' : 'Laptop';
    LS.set('deviceName', S.deviceName);
  }
  function newCart() { return { lines: [], discount: null, customer: '' }; }
  function saveCart() { LS.set('cart', S.cart); }
  function saveDev() { LS.set('device', dev); }

  function settings() { return (S.data && S.data.settings) || {}; }
  function categories() { return J(settings().categories, ['food', 'drinks', 'extras']); }
  function allergenList() { return J(settings().allergens, []); }
  function vatOn() { return settings().vat_on === '1'; }
  function defaultRate() { return vatOn() ? Number(settings().default_tax_rate) || 0 : 0; }
  // The fee added to a card payment, in cents. 0 when the owner has it switched off.
  function cardFee() { return settings().card_fee_on === '1' ? Math.max(0, Number(settings().card_fee) || 0) : 0; }
  function lineRate(r) { return !vatOn() ? 0 : r == null ? defaultRate() : r; }
  function isOwner() { return S.data && S.data.me && S.data.me.role === 'owner'; }
  function itemById(id) { return (S.data.items || []).find((i) => i.id === id); }

  // ---------- network ----------
  async function api(method, path, body, opts = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), opts.timeout || 8000);
    let res;
    try {
      const isRaw = body instanceof Blob || body instanceof ArrayBuffer;
      res = await fetch(path, {
        method,
        headers: Object.assign({ 'x-token': S.token || '' }, isRaw ? { 'Content-Type': 'application/octet-stream' } : { 'Content-Type': 'application/json' }),
        body: body === undefined ? undefined : isRaw ? body : JSON.stringify(body),
        signal: ctrl.signal,
        cache: 'no-store',
      });
    } catch (e) {
      clearTimeout(timer);
      setOnline(false);
      const err = new Error('No connection to the laptop.');
      err.network = true;
      throw err;
    }
    clearTimeout(timer);
    let data = null;
    try { data = await res.json(); } catch (_) { /* not json */ }
    setOnline(true);
    if (res.status === 401 && !opts.noAuthRedirect) { signOutLocal('Please sign in again.'); }
    if (!res.ok) {
      let msg = (data && data.error) || `Error ${res.status}`;
      // A till still running the version from before an update does not know new settings.
      if (res.status === 400 && /^Unknown setting/.test(msg) && tillUpdateState()) {
        msg = 'The laptop has not loaded the update yet, so this cannot be saved. Restart the till first, as the orange bar at the top says.';
      }
      const err = new Error(msg);
      err.status = res.status;
      err.field = data && data.field;
      throw err;
    }
    return data;
  }

  function setOnline(v) {
    if (S.online === v) return;
    S.online = v;
    updateStatus();
    if (v) flushOutbox();
  }

  async function loadBoot() {
    const d = await api('GET', '/api/bootstrap');
    S.data = d;
    LS.set('cache', d);
    adoptLaptopPrinter();
    applyTheme();
    rememberOfflineKey();
  }
  const reloadBoot = debounce(async () => {
    try { await loadBoot(); refreshView('data'); } catch (_) { /* offline */ }
  }, 150);

  function connectStream() {
    if (S.es) S.es.close();
    const es = new EventSource('/api/stream?token=' + encodeURIComponent(S.token));
    S.es = es;
    es.onopen = () => { setOnline(true); reloadBoot(); refreshQueue(); };
    es.onerror = () => {
      setOnline(false);
      // EventSource retries by itself; if the token became invalid, check once.
      if (es.readyState === EventSource.CLOSED) setTimeout(connectStream, 3000);
    };
    es.onmessage = (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch (_) { return; }
      setOnline(true);
      if (m.topic === 'reload') { location.reload(); return; }
      if (m.topic === 'menu' || m.topic === 'settings' || m.topic === 'day') reloadBoot();
      if (m.topic === 'sales' && (m.event === 'delete' || m.event === 'reset')) {
        const sending = new Set(S.outbox.filter((o) => o.kind === 'sale').map((o) => o.body.id));
        S.localSales = S.localSales.filter((x) => sending.has(x.id) && (m.event === 'reset' || x.id !== m.id));
        LS.set('localSales', S.localSales);
      }
      if (m.topic === 'sales' || m.topic === 'day') {
        if (m.event === 'new' && !S.myRecent.has(m.id)) beep();
        refreshQueue();
        refreshView('sales');
      }
    };
  }

  // ---------- offline outbox ----------
  function saveOutbox() { LS.set('outbox', S.outbox); updateStatus(); }
  function queueOp(op) { S.outbox.push(op); saveOutbox(); }
  async function flushOutbox() {
    if (S.flushing || !S.outbox.length) return;
    S.flushing = true;
    let sent = 0;
    try {
      while (S.outbox.length) {
        const op = S.outbox[0];
        try {
          if (op.kind === 'sale') {
            const r = await api('POST', '/api/sales', op.body, { timeout: 10000 });
            S.localSales = S.localSales.filter((s) => s.id !== op.body.id);
            LS.set('localSales', S.localSales);
            if (r && r.sale) S.myRecent.add(r.sale.id);
          } else if (op.kind === 'status') {
            await api('POST', `/api/sales/${op.id}/status`, { status: op.status });
          }
          sent++;
        } catch (e) {
          if (e.network || e.status === 401 || e.status >= 500) break;
          // The laptop refused it. Keep a copy so the sale is never lost.
          S.failed.push({ op, error: e.message, at: new Date().toISOString() });
          LS.set('failed', S.failed);
          toast('A saved sale could not be sent: ' + e.message, 'bad');
        }
        S.outbox.shift();
        saveOutbox();
      }
    } finally {
      S.flushing = false;
      updateStatus();
    }
    if (sent) { toast(`Sent ${sent} saved ${sent === 1 ? 'change' : 'changes'} to the laptop`, 'good'); refreshQueue(); refreshView('sales'); }
  }
  setInterval(() => { if (S.token && S.outbox.length) flushOutbox(); }, 8000);
  setInterval(async () => {
    // a light check so the online badge is honest even without events
    if (!S.token) return;
    try { await api('GET', '/api/status', undefined, { timeout: 4000, noAuthRedirect: true }); } catch (_) { /* offline */ }
  }, 15000);
  window.addEventListener('online', () => flushOutbox());

  function rememberOfflineKey() {
    const key = S.data && S.data.day ? 'day' + S.data.day.id : 'date' + localDate();
    if (S.offlineSeq.key !== key) { S.offlineSeq = { key, n: 0 }; LS.set('offlineSeq', S.offlineSeq); }
  }
  function nextOfflineLabel() {
    const reg = (S.data && S.data.device && S.data.device.reg_no) || 1;
    const letter = String.fromCharCode(64 + (((reg - 1) % 26) + 1));
    S.offlineSeq.n += 1;
    LS.set('offlineSeq', S.offlineSeq);
    return letter + S.offlineSeq.n;
  }

  // ---------- UI feedback ----------
  function toast(msg, kind) {
    const root = document.getElementById('toast-root');
    const t = h('div', { class: 'toast ' + (kind || '') }, msg);
    root.append(t);
    setTimeout(() => t.remove(), kind === 'bad' ? 5000 : 2600);
  }
  let audioCtx = null;
  document.addEventListener('pointerdown', () => {
    if (!audioCtx) { try { audioCtx = new (window.AudioContext || window.webkitAudioContext)(); } catch (_) { /* none */ } }
    if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume();
  }, { passive: true });
  function beep() {
    if (!dev.sound || !audioCtx) return;
    const t0 = audioCtx.currentTime;
    [0, 0.18, 0.36].forEach((d, i) => {
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.frequency.value = [880, 1175, 1568][i];
      g.gain.setValueAtTime(0.0001, t0 + d);
      g.gain.exponentialRampToValueAtTime(0.4, t0 + d + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + d + 0.16);
      o.connect(g).connect(audioCtx.destination);
      o.start(t0 + d); o.stop(t0 + d + 0.18);
    });
    if (navigator.vibrate) navigator.vibrate(200);
  }

  function modal(build, opts = {}) {
    const root = document.getElementById('modal-root');
    const box = h('div', { class: 'modal ' + (opts.cls || '') });
    const back = h('div', { class: 'backdrop' }, box);
    // Close by tapping outside only when the whole tap was outside the box, and never
    // once something was typed: a press that starts in a box and ends just outside it
    // (touch screens, the on-screen keyboard moving things) must not lose the form.
    let downOutside = false;
    let typed = false;
    back.addEventListener('pointerdown', (e) => { downOutside = e.target === back; });
    box.addEventListener('input', () => { typed = true; });
    back.addEventListener('click', (e) => { if (e.target === back && downOutside && !typed && !opts.locked) close(); downOutside = false; });
    let closed = false;
    function close() {
      if (closed) return;
      closed = true;
      back.remove();
      if (opts.onClose) opts.onClose();
    }
    root.append(back);
    build(box, close);
    // A dialog with boxes to fill in closes only with its own buttons: tapping outside it,
    // or a browser pop-up over it, must not throw away what was typed.
    if (box.querySelector('input:not([type=checkbox]):not([type=radio]), textarea')) opts.locked = true;
    return { close, box };
  }
  function head(title, close) {
    return h('div', { class: 'modal-head' }, h('h2', null, title), close ? h('button', { class: 'btn small', onclick: close }, 'Close') : null);
  }
  function confirmBox(message, { ok = 'Yes', cancel = 'No, go back', danger = true, detail } = {}) {
    return new Promise((resolve) => {
      let answered = false;
      modal((box, close) => {
        box.append(
          h('h2', null, message),
          detail ? h('p', { class: 'muted' }, detail) : null,
          h('div', { class: 'grid2', style: { marginTop: '14px' } },
            h('button', { class: 'btn big', onclick: () => { answered = true; close(); resolve(false); } }, cancel),
            h('button', { class: 'btn big ' + (danger ? 'danger solid' : 'primary'), onclick: () => { answered = true; close(); resolve(true); } }, ok)),
        );
      }, { onClose: () => { if (!answered) resolve(false); } });
    });
  }
  function promptBox(title, { label, value = '', placeholder = '', ok = 'Save', inputmode } = {}) {
    return new Promise((resolve) => {
      let done = false;
      modal((box, close) => {
        const inp = h('input', { value, placeholder, inputmode });
        const finish = () => { done = true; close(); resolve(inp.value); };
        inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') finish(); });
        box.append(head(title), label ? h('label', null, label) : null, inp,
          h('div', { class: 'grid2', style: { marginTop: '14px' } },
            h('button', { class: 'btn big', onclick: () => { done = true; close(); resolve(null); } }, 'Cancel'),
            h('button', { class: 'btn big primary', onclick: finish }, ok)));
        setTimeout(() => inp.focus(), 50);
      }, { onClose: () => { if (!done) resolve(null); } });
    });
  }
  // Point at the box the laptop says is wrong (inputs carry data-field).
  function markField(field) {
    const scopes = [...document.querySelectorAll('.backdrop')].reverse().concat([document]);
    for (const sc of scopes) {
      const el = sc.querySelector(`[data-field="${CSS.escape(field)}"]`);
      if (el) {
        el.classList.add('invalid');
        el.focus();
        el.addEventListener('input', () => el.classList.remove('invalid'), { once: true });
        el.addEventListener('change', () => el.classList.remove('invalid'), { once: true });
        return;
      }
    }
  }
  async function guard(fn, okMsg) {
    try {
      const r = await fn();
      if (okMsg) toast(okMsg, 'good');
      return r;
    } catch (e) {
      toast(e.network ? 'No connection to the laptop. Try again when the link is back.' : e.message, 'bad');
      if (e.field) markField(e.field);
      return undefined;
    }
  }

  function applyTheme() {
    document.documentElement.dataset.theme = dev.theme;
    document.documentElement.dataset.size = dev.size;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = dev.theme === 'dark' ? '#171114' : dev.theme === 'contrast' ? '#000000' : '#b0174e';
  }

  // ---------- install as an app (laptop) ----------
  // Chrome and Edge offer to install the till as a desktop app when it is
  // opened at http://localhost. We keep the browser's prompt and show our
  // own Install button, so it is easy to find.
  let installPrompt = null;
  const isInstalled = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    installPrompt = e;
    drawInstallButton();
  });
  window.addEventListener('appinstalled', () => {
    installPrompt = null;
    drawInstallButton();
    toast('Installed. Open the till from its icon on the desktop or Start menu.', 'good');
  });
  async function installApp() {
    if (!installPrompt) { installHelp(); return; }
    installPrompt.prompt();
    const choice = await installPrompt.userChoice;
    if (choice.outcome === 'accepted') installPrompt = null;
    drawInstallButton();
  }
  let installBtn = null;
  function drawInstallButton() {
    if (!installBtn) return;
    installBtn.classList.toggle('hidden', !installPrompt || isInstalled());
  }
  function installHelp() {
    modal((box, close) => {
      box.append(head('Install the till on this laptop', close),
        isInstalled() ? h('div', { class: 'goodbox' }, 'The till is already running as an installed app.') : null,
        !window.isSecureContext ? h('div', { class: 'warnbox' }, 'Install from the laptop itself: open http://localhost:8080 there. Phones use the home screen shortcut instead.') : null,
        h('p', null, 'In Edge, open the ... menu, then Apps, then "Install this site as an app". In Chrome, click the install icon at the right end of the address bar, or open the menu, then Cast, save and share, then "Install page as app".'),
        h('p', null, 'The till then opens in its own window from the desktop and the Start menu, like any other Windows program. You can pin it to the taskbar.'),
        h('p', { class: 'small muted' }, 'The till server must be running for the app to work. Run "Install Till (Windows)" once so the server starts by itself whenever Windows starts.'));
    });
  }

  // ---------- forms with field checks ----------
  // The same rules the laptop uses, so people see mistakes before sending.
  const RULES = {
    required: (label, max = 60) => (v) => (!v.trim() ? `${label} is required.` : v.trim().length > max ? `${label} must be ${max} characters or fewer.` : ''),
    username: (v) => {
      const s = v.trim().toLowerCase();
      if (!s) return 'Username is required.';
      if (s.length < 3 || s.length > 30) return 'Username must be 3 to 30 characters.';
      if (!/^[a-z0-9][a-z0-9._-]*$/.test(s)) return 'Use lowercase letters, numbers, dots, dashes and underscores.';
      return '';
    },
    password: (getName) => (v) => {
      if (!v) return 'Password is required.';
      if (v.length < 8) return 'Password must be at least 8 characters.';
      if (v.length > 128) return 'Password must be 128 characters or fewer.';
      if (!/[A-Za-z]/.test(v) || !/\d/.test(v)) return 'Use at least one letter and one number.';
      const n = getName ? getName().trim().toLowerCase() : '';
      if (n && v.toLowerCase().includes(n)) return 'The password must not contain your username.';
      return '';
    },
    pin: (v) => {
      if (!/^\d{4,8}$/.test(v)) return 'The PIN must be 4 to 8 digits.';
      if (/^(\d)\1+$/.test(v) || '0123456789'.includes(v) || '9876543210'.includes(v)) return 'Too easy to guess. Avoid repeated or sequential digits.';
      return '';
    },
    email: (v) => (v.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v.trim()) ? 'Enter an email like name@example.com.' : ''),
    same: (other, msg) => (v) => (v !== other().value ? msg : ''),
    joinCode: (v) => (!/^\d{6}$/.test(v.trim()) ? 'The join code is 6 digits. Ask the owner.' : ''),
  };

  // defs: [key, label, attrs, check, hint]
  // PIN boxes are plain text boxes that show dots, not password boxes, so browsers do not
  // offer saved passwords or "suggested" strong passwords in them.
  const PIN_BOX = { type: 'text', class: 'pin-input', inputmode: 'numeric', pattern: '[0-9]*', maxlength: 8, autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', 'data-lpignore': 'true', 'data-1p-ignore': 'true' };
  function makeForm(defs) {
    const fields = {};
    const els = defs.map(([key, label, attrs, check, hint]) => {
      const input = attrs && attrs.type === 'checkbox' ? h('input', attrs) : h('input', Object.assign({ autocomplete: 'off' }, attrs || {}));
      input.dataset.field = key;
      const err = h('div', { class: 'field-error' });
      const f = { key, input, err, check };
      fields[key] = f;
      input.addEventListener('input', () => { if (input.classList.contains('invalid')) setError(f, ''); });
      input.addEventListener('blur', () => { if (check && input.value) setError(f, check(input.value)); });
      if (input.type === 'checkbox') return h('label', { class: 'check' }, input, label);
      return h('div', { class: 'field' }, h('label', { for: 'f-' + key }, label), Object.assign(input, { id: 'f-' + key }),
        hint ? h('div', { class: 'small muted' }, hint) : null, err);
    });
    function setError(f, msg) {
      f.err.textContent = msg || '';
      f.input.classList.toggle('invalid', !!msg);
      f.input.setAttribute('aria-invalid', msg ? 'true' : 'false');
    }
    const general = h('div');
    return {
      fields,
      els,
      general,
      value: (k) => (fields[k].input.type === 'checkbox' ? fields[k].input.checked : fields[k].input.value),
      validate() {
        general.replaceChildren();
        let first = null;
        for (const f of Object.values(fields)) {
          const msg = f.check ? f.check(f.input.value) : '';
          setError(f, msg);
          if (msg && !first) first = f;
        }
        if (first) first.input.focus();
        return !first;
      },
      // Show an error from the laptop next to the field it names.
      showError(e) {
        const f = e.field && fields[e.field];
        if (f) { setError(f, e.message); f.input.focus(); return; }
        general.replaceChildren(h('div', { class: 'badbox' }, e.network ? 'Cannot reach the laptop. Check the Wi-Fi.' : e.message));
      },
    };
  }

  // Show the recovery code once and make sure it was written down.
  function showRecoveryCode(code) {
    return new Promise((resolve) => {
      modal((box, close) => {
        const ok = h('input', { type: 'checkbox' });
        const btn = h('button', { class: 'btn primary big block', disabled: true, onclick: () => { close(); resolve(); } }, 'Continue');
        ok.addEventListener('change', () => { btn.disabled = !ok.checked; });
        box.append(h('h2', null, 'Your recovery code'),
          h('p', null, 'If you forget your password, this code lets you set a new one. Write it down and keep it somewhere safe. It is shown only now.'),
          h('div', { class: 'recovery-code' }, code),
          h('label', { class: 'check' }, ok, 'I have written down my recovery code'),
          btn);
      }, { locked: true });
    });
  }

  // ---------- first run, sign up, sign in ----------
  const app = document.getElementById('app');
  const shopTitle = () => (S.data && S.data.settings && S.data.settings.shop_name) || S.shopName || 'Ceylon Delights';
  const brandLogo = () => h('img', { class: 'brand-logo', src: '/brand/logo-256.webp', alt: 'Ceylonin Herkut / Ceylon Delights' });
  const linkBtn = (text, onclick) => h('button', { type: 'button', class: 'btn link', onclick }, text);

  function deviceBody() { return { device_id: S.deviceId, device_name: S.deviceName }; }

  async function finishSignIn(r) {
    S.token = r.token;
    LS.set('token', r.token);
    S.deviceTrusted = true;
    LS.set('deviceTrusted', true);
    await loadBoot();
    connectStream();
    renderApp();
    flushOutbox();
  }

  // first = true creates the shop and its owner account.
  function renderSignup(first) {
    const F = makeForm([
      ...(first ? [['shop_name', 'Shop name', { value: 'Ceylonin Herkut / Ceylon Delights', maxlength: 60 }, RULES.required('Shop name', 60)]] : [
        ['join_code', 'Join code', { inputmode: 'numeric', maxlength: 6, placeholder: '6 digits' }, RULES.joinCode, 'The owner finds it in Settings, under People.']]),
      ['name', 'Your name (printed on each sale you take)', { placeholder: 'e.g. Sam', maxlength: 30, autocomplete: 'given-name' }, RULES.required('Your name', 30)],
      ['username', 'Username', { placeholder: 'e.g. sam', maxlength: 30, autocapitalize: 'none', autocomplete: 'username' }, RULES.username, 'Lowercase letters and numbers. You sign in with this.'],
      ['email', 'Email (optional)', { type: 'email', maxlength: 120, autocomplete: 'email' }, RULES.email, 'You can also sign in with your email.'],
      ['password', 'Password', { type: 'password', maxlength: 128, autocomplete: 'new-password' }, RULES.password(() => F.fields.username.input.value), 'At least 8 characters, with a letter and a number.'],
      ['password_confirm', 'Type the password again', { type: 'password', maxlength: 128, autocomplete: 'new-password' }, RULES.same(() => F.fields.password.input, 'The two passwords do not match.')],
      ['pin', 'Quick PIN', { ...PIN_BOX, autocomplete: 'off' }, RULES.pin, '4 to 8 digits. Unlocks the till on devices you have signed in on.'],
      ...(first ? [['sample', 'Add a sample bakery menu to try things out', { type: 'checkbox', checked: true }]] : []),
    ]);
    const btn = h('button', { type: 'button', class: 'btn primary big block', style: { marginTop: '14px' } }, first ? 'Create shop and account' : 'Ask to join');
    btn.onclick = async () => {
      if (!F.validate()) return;
      btn.disabled = true;
      try {
        const body = Object.assign({
          name: F.value('name'), username: F.value('username').trim().toLowerCase(), email: F.value('email'),
          password: F.value('password'), password_confirm: F.value('password_confirm'), pin: F.value('pin'),
        }, deviceBody());
        if (first) Object.assign(body, { shop_name: F.value('shop_name'), sample: F.value('sample') });
        else body.join_code = F.value('join_code').trim();
        const r = await api('POST', '/api/signup', body, { noAuthRedirect: true });
        await showRecoveryCode(r.recovery_code);
        if (r.pending) renderPasswordLogin({ info: 'Thanks. The owner needs to approve your account. Then sign in here.', username: body.username });
        else await finishSignIn(r);
      } catch (e) { F.showError(e); } finally { btn.disabled = false; }
    };
    app.replaceChildren(h('form', { class: 'login', onsubmit: (e) => { e.preventDefault(); btn.click(); } },
      brandLogo(),
      h('h1', null, first ? 'Set up your till' : 'Create your account'),
      h('p', { class: 'muted' }, first ? 'You will be the owner. Everything is saved on this laptop.' : `Join ${shopTitle()}. The owner approves new accounts.`),
      ...F.els, F.general, btn,
      first ? null : h('div', { class: 'row center', style: { marginTop: '12px' } }, linkBtn('I already have an account', () => renderPasswordLogin()))));
    (first ? F.fields.shop_name : F.fields.join_code).input.focus();
  }

  function renderPasswordLogin(opts = {}) {
    const F = makeForm([
      ['username', 'Username or email', { maxlength: 120, autocapitalize: 'none', autocomplete: 'username', value: opts.username || LS.get('lastUser', '') }, RULES.required('Username', 120)],
      ['password', 'Password', { type: 'password', maxlength: 128, autocomplete: 'current-password' }, (v) => (v ? '' : 'Password is required.')],
      ['device_name', 'Name of this device', { maxlength: 40, value: S.deviceName }, RULES.required('Device name', 40)],
    ]);
    const btn = h('button', { type: 'button', class: 'btn primary big block', style: { marginTop: '14px' } }, 'Sign in');
    btn.onclick = async () => {
      if (!F.validate()) return;
      btn.disabled = true;
      S.deviceName = F.value('device_name').trim();
      LS.set('deviceName', S.deviceName);
      try {
        const user = F.value('username').trim().toLowerCase();
        const r = await api('POST', '/api/login', Object.assign({ username: user, password: F.value('password') }, deviceBody()), { noAuthRedirect: true });
        LS.set('lastUser', user);
        await finishSignIn(r);
      } catch (e) {
        F.fields.password.input.value = '';
        F.showError(e);
      } finally { btn.disabled = false; }
    };
    app.replaceChildren(h('form', { class: 'login', onsubmit: (e) => { e.preventDefault(); btn.click(); } },
      brandLogo(),
      h('h1', { style: { textAlign: 'center' } }, shopTitle()),
      h('p', { class: 'muted', style: { textAlign: 'center' } }, 'Sign in to this device'),
      opts.info ? h('div', { class: 'goodbox' }, opts.info) : null,
      opts.message ? h('div', { class: 'badbox' }, opts.message) : null,
      ...F.els, F.general, btn,
      h('div', { class: 'row center wrap', style: { marginTop: '12px' } },
        linkBtn('Forgot password?', () => renderForgot(F.value('username'))),
        linkBtn('Create an account', () => renderSignup(false)),
        S.deviceTrusted ? linkBtn('Use my PIN', () => renderLogin()) : null)));
    (F.value('username') ? F.fields.password : F.fields.username).input.focus();
  }

  function renderForgot(username) {
    const F = makeForm([
      ['username', 'Username', { maxlength: 30, autocapitalize: 'none', autocomplete: 'username', value: username && !username.includes('@') ? username : '' }, RULES.username],
      ['recovery_code', 'Recovery code', { maxlength: 20, autocapitalize: 'characters', placeholder: 'XXXX-XXXX-XXXX' }, (v) => (v.replace(/[^A-Za-z0-9]/g, '').length !== 12 ? 'The recovery code has 12 letters and numbers.' : '')],
      ['new_password', 'New password', { type: 'password', maxlength: 128, autocomplete: 'new-password' }, RULES.password(() => F.fields.username.input.value)],
      ['password_confirm', 'Type the new password again', { type: 'password', maxlength: 128, autocomplete: 'new-password' }, RULES.same(() => F.fields.new_password.input, 'The two passwords do not match.')],
    ]);
    const btn = h('button', { type: 'button', class: 'btn primary big block', style: { marginTop: '14px' } }, 'Set new password');
    btn.onclick = async () => {
      if (!F.validate()) return;
      btn.disabled = true;
      try {
        const user = F.value('username').trim().toLowerCase();
        const r = await api('POST', '/api/forgot', { username: user, recovery_code: F.value('recovery_code'), new_password: F.value('new_password') }, { noAuthRedirect: true });
        await showRecoveryCode(r.recovery_code);
        renderPasswordLogin({ info: 'Password changed. Sign in with the new password.', username: user });
      } catch (e) { F.showError(e); } finally { btn.disabled = false; }
    };
    app.replaceChildren(h('form', { class: 'login', onsubmit: (e) => { e.preventDefault(); btn.click(); } },
      brandLogo(),
      h('h1', null, 'Forgot password'),
      h('p', { class: 'muted' }, 'Use the recovery code you wrote down when you signed up. No code? Ask the owner to set a new password for you in Settings, under People.'),
      ...F.els, F.general, btn,
      h('div', { class: 'row center', style: { marginTop: '12px' } }, linkBtn('Back to sign in', () => renderPasswordLogin()))));
    F.fields.username.input.focus();
  }

  // Quick PIN unlock. Only offered on devices someone signed in on with a password.
  function renderLogin(message) {
    if (!S.deviceTrusted) { renderPasswordLogin({ message }); return; }
    let pin = '';
    const dots = h('div', { class: 'pindots' });
    const msg = h('div', { style: { minHeight: '48px' } }, message ? h('div', { class: 'badbox' }, message) : null);
    const draw = () => dots.replaceChildren(...Array.from({ length: Math.max(4, pin.length) }, (_, i) => h('span', { class: i < pin.length ? 'f' : '' })));
    const submit = async () => {
      if (pin.length < 4) { msg.replaceChildren(h('div', { class: 'badbox' }, 'The PIN has at least 4 digits.')); return; }
      const p = pin;
      pin = ''; draw();
      try {
        const r = await api('POST', '/api/login/pin', Object.assign({ pin: p }, deviceBody()), { noAuthRedirect: true });
        await finishSignIn(r);
      } catch (e) {
        if (e.field === 'device') { S.deviceTrusted = false; LS.set('deviceTrusted', false); renderPasswordLogin({ message: e.message }); return; }
        msg.replaceChildren(h('div', { class: 'badbox' }, e.network ? 'Cannot reach the laptop. Check the Wi-Fi.' : e.message));
      }
    };
    const key = (k) => h('button', { class: 'btn', onclick: () => {
      if (k === 'del') pin = pin.slice(0, -1);
      else if (k === 'ok') return submit();
      else if (pin.length < 8) pin += k;
      draw();
    } }, k === 'del' ? 'Del' : k === 'ok' ? 'OK' : k);
    draw();
    app.replaceChildren(h('div', { class: 'login' },
      brandLogo(),
      h('h1', { style: { textAlign: 'center' } }, shopTitle()),
      h('p', { class: 'muted', style: { textAlign: 'center' } }, 'Enter your PIN'),
      dots, msg,
      h('div', { class: 'pinpad' }, ...['1', '2', '3', '4', '5', '6', '7', '8', '9', 'del', '0', 'ok'].map(key)),
      h('div', { class: 'row center wrap', style: { marginTop: '18px' } },
        linkBtn('Sign in with username and password', () => renderPasswordLogin()),
        linkBtn('Create an account', () => renderSignup(false)))));
    const onKey = (e) => {
      if (!document.body.contains(dots)) { document.removeEventListener('keydown', onKey); return; }
      if (/^\d$/.test(e.key) && pin.length < 8) { pin += e.key; draw(); }
      else if (e.key === 'Backspace') { pin = pin.slice(0, -1); draw(); }
      else if (e.key === 'Enter') submit();
    };
    document.addEventListener('keydown', onKey);
  }

  function signOutLocal(message) {
    S.token = null;
    LS.del('token');
    if (S.es) { S.es.close(); S.es = null; }
    renderLogin(typeof message === 'string' ? message : undefined);
  }

  // ---------- app shell ----------
  const ICONS = {
    order: '<path d="M4 6h16M4 12h16M4 18h10" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round"/>',
    queue: '<rect x="3" y="4" width="18" height="16" rx="2" stroke="currentColor" stroke-width="2" fill="none"/><path d="M7 9h10M7 13h6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
    sales: '<path d="M6 3h12v18l-3-2-3 2-3-2-3 2z" stroke="currentColor" stroke-width="2" fill="none" stroke-linejoin="round"/><path d="M9 8h6M9 12h6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
    reports: '<path d="M4 20V10M10 20V4M16 20v-7M21 20H3" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round"/>',
    menu: '<circle cx="12" cy="12" r="8" stroke="currentColor" stroke-width="2" fill="none"/><path d="M9 10c1-2 5-2 6 0M9 14h6" stroke="currentColor" stroke-width="2" stroke-linecap="round" fill="none"/>',
    day: '<rect x="3" y="5" width="18" height="16" rx="2" stroke="currentColor" stroke-width="2" fill="none"/><path d="M3 10h18M8 3v4M16 3v4" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
    settings: '<circle cx="12" cy="12" r="3" stroke="currentColor" stroke-width="2" fill="none"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M5 19l2-2M17 7l2-2" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
  };
  const VIEWS = [
    ['order', 'Order'], ['queue', 'Queue'], ['sales', 'Sales'], ['reports', 'Reports'],
    ['menu', 'Menu'], ['day', 'Day'], ['settings', 'Settings'],
  ];
  let statusEl, mainEl, navEl, titleEl, updateEl;

  // The laptop runs the till code it loaded when it started, but sends these screens
  // fresh from disk. After an update the screens are new at once, while the laptop
  // needs a restart before the new parts work there.
  function tillUpdateState() {
    if (!S.data || !S.online) return null;
    if (!S.data.server) return 'old'; // a till from before this check
    return S.data.server.code_changed ? 'changed' : null;
  }
  function drawUpdateBar() {
    if (!updateEl) return;
    const state = tillUpdateState();
    if (updateEl.parentNode) updateEl.parentNode.classList.toggle('has-update', !!state);
    updateEl.classList.toggle('hidden', !state);
    if (!state) { updateEl.replaceChildren(); return; }
    const owner = isOwner();
    updateEl.replaceChildren(
      h('span', null, state === 'old'
        ? 'The laptop still runs the till from before the update, so some new settings cannot be saved. To finish the update, double-click Restart Till (Windows).bat in the till folder on the laptop, or restart the laptop.'
        : owner ? 'The till was updated. Restart it to finish the update.' : 'The till was updated and needs a restart. An owner can restart it from this bar.'),
      state === 'changed' && owner ? h('button', { class: 'btn small', onclick: restartTill }, 'Restart now') : null);
  }
  async function restartTill() {
    if (!(await confirmBox('Restart the till now?', { ok: 'Restart', danger: false, detail: 'It takes a few seconds. A phone that takes a sale meanwhile keeps it and sends it when the till is back.' }))) return;
    const before = S.data.server && S.data.server.started_at;
    try { await api('POST', '/api/restart'); } catch (e) { toast(e.network ? 'No connection to the laptop.' : e.message, 'bad'); return; }
    toast('Restarting the till...');
    for (let i = 0; i < 45; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      let d = null;
      try { d = await api('GET', '/api/bootstrap', undefined, { timeout: 2500 }); } catch (_) { continue; }
      if (!d || !d.server) continue;
      if (d.server.started_at !== before) {
        await loadBoot();
        refreshView('data');
        toast(d.server.code_changed ? 'The till restarted, but its files changed again. Restart once more.' : 'The till restarted with the update', 'good');
        return;
      }
      if (d.server.restart_error) {
        toast(`The till could not restart (${d.server.restart_error}). It is still running the old version. Restart the laptop.`, 'bad');
        return;
      }
    }
    toast('The till did not restart. Double-click Restart Till (Windows).bat on the laptop, or restart the laptop.', 'bad');
  }

  function renderApp() {
    applyTheme();
    statusEl = h('span', { class: 'status' });
    titleEl = h('div', { class: 'title grow' });
    mainEl = h('main', { class: 'main' });
    navEl = h('nav', { class: 'nav' });
    const who = h('button', { class: 'btn small', onclick: switchUser, title: 'Switch person' }, S.data.me.name);
    installBtn = h('button', { class: 'btn small primary hidden', onclick: installApp }, 'Install app');
    updateEl = h('div', { class: 'update-bar hidden', role: 'status' });
    app.replaceChildren(h('div', { class: 'shell' },
      h('header', { class: 'topbar' }, h('img', { class: 'brand-mini', src: '/brand/logo-256.webp', alt: '' }), titleEl, statusEl, installBtn, who, updateEl),
      navEl, mainEl));
    drawNav();
    updateStatus();
    drawInstallButton();
    show(S.view);
  }
  function drawNav() {
    const openCount = S.queue.filter((s) => s.status === 'open').length;
    navEl.replaceChildren(...VIEWS.map(([k, label]) => h('button', {
      class: S.view === k ? 'active' : '', onclick: () => show(k),
    }, h('span', { html: `<svg viewBox="0 0 24 24">${ICONS[k]}</svg>` }), label,
    k === 'queue' && openCount ? h('span', { class: 'badge' }, openCount) : null)));
  }
  function updateStatus() {
    if (!statusEl) return;
    drawUpdateBar();
    const waiting = S.outbox.length;
    statusEl.className = 'status ' + (S.online ? 'online' : 'offline');
    statusEl.textContent = S.online ? (waiting ? `Sending ${waiting}` : 'Connected') : (waiting ? `Offline, ${waiting} to send` : 'Offline');
    if (titleEl && S.data) {
      const day = S.data.day;
      const ev = day && day.event_id ? (S.data.events || []).find((e) => e.id === day.event_id) : null;
      titleEl.textContent = S.data.settings.shop_name + (ev ? ' · ' + ev.name : '');
    }
  }
  async function switchUser() {
    if (!(await confirmBox('Lock the till and switch person?', { ok: 'Lock', danger: false }))) return;
    try { await api('POST', '/api/logout'); } catch (_) { /* offline is fine */ }
    signOutLocal();
  }
  function show(view) {
    if (!VIEWS.find((v) => v[0] === view)) view = 'order';
    S.view = view;
    LS.set('view', view);
    drawNav();
    mainEl.replaceChildren();
    mainEl.scrollTop = 0;
    const fn = { order: viewOrder, queue: viewQueue, sales: viewSales, reports: viewReports, menu: viewMenu, day: viewDay, settings: viewSettings }[view];
    fn(mainEl);
  }
  // Called when data changes. Order view updates in place so typing is not lost.
  function refreshView(reason) {
    if (!mainEl || !S.data) return;
    updateStatus();
    if (S.view === 'order') { if (orderUi) { orderUi.drawCats(); orderUi.drawTiles(); orderUi.drawCart(); } return; }
    if (document.querySelector('.backdrop')) return; // do not disturb an open form
    const a = document.activeElement;
    if (a && mainEl.contains(a) && /INPUT|SELECT|TEXTAREA/.test(a.tagName)) return;
    if (S.view === 'queue') return drawQueue();
    if (reason === 'sales' && !['sales', 'reports', 'day'].includes(S.view)) return;
    const st = mainEl.scrollTop;
    show(S.view);
    mainEl.scrollTop = st;
  }

  // ======================================================================
  // ORDER SCREEN
  // ======================================================================
  let orderUi = null;

  function activeCatalog() {
    const d = S.data;
    let items = d.items.filter((i) => i.active);
    let deals = d.deals.filter((x) => x.active);
    const menuId = Number(d.settings.active_menu_id || 0);
    const menu = d.menus.find((m) => m.id === menuId);
    if (menu) {
      items = items.filter((i) => menu.item_ids.includes(i.id));
      deals = deals.filter((x) => menu.deal_ids.includes(x.id));
    }
    return { items, deals, menu };
  }
  function dealSoldOut(deal) {
    return deal.sold_out || deal.item_ids.some((id) => { const it = itemById(id); return !it || it.sold_out; });
  }

  function addItem(item) {
    if (item.sold_out) { toast(item.name + ' is sold out', 'bad'); return; }
    const lines = S.cart.lines;
    const same = lines.find((l) => l.kind === 'item' && l.ref_id === item.id && !l.addons.length && !l.note && !l.free);
    if (same) { same.qty += 1; S.history.push(same.uid); }
    else {
      const l = { uid: newId(), kind: 'item', ref_id: item.id, name: item.name, qty: 1, base_price: item.price, unit_price: item.price,
        addons: [], note: '', free: false, tax_rate: lineRate(item.tax_rate), category: item.category, components: [] };
      lines.push(l);
      S.history.push(l.uid);
    }
    warnLowStock(item, 1);
    cartChanged();
  }
  function addDeal(deal) {
    if (dealSoldOut(deal)) { toast(deal.name + ' is not available (an item is sold out)', 'bad'); return; }
    const lines = S.cart.lines;
    const same = lines.find((l) => l.kind === 'deal' && l.ref_id === deal.id && !l.addons.length && !l.note && !l.free);
    if (same) { same.qty += 1; S.history.push(same.uid); }
    else {
      const l = { uid: newId(), kind: 'deal', ref_id: deal.id, name: deal.name, qty: 1, base_price: deal.price, unit_price: deal.price,
        addons: [], note: '', free: false, tax_rate: lineRate(deal.tax_rate), category: 'deal', components: deal.item_ids.slice() };
      lines.push(l);
      S.history.push(l.uid);
    }
    cartChanged();
  }
  function warnLowStock(item, adding) {
    if (!item.track_stock) return;
    const inCart = S.cart.lines.reduce((n, l) => n + ((l.kind === 'item' && l.ref_id === item.id) || (l.kind === 'deal' && l.components.includes(item.id)) ? l.qty : 0), 0);
    const left = item.stock - inCart;
    if (left < 0) toast(`Only ${item.stock} ${item.name} left in stock`, 'bad');
    else if (adding && left <= item.low_stock) toast(`${item.name}: ${left} left`);
  }
  function cartChanged() {
    saveCart();
    if (orderUi) orderUi.drawCart();
  }
  function undoLast() {
    const uid = S.history.pop() || (S.cart.lines.length ? S.cart.lines[S.cart.lines.length - 1].uid : null);
    if (!uid) return;
    const l = S.cart.lines.find((x) => x.uid === uid);
    if (!l) return undoLast();
    if (l.qty > 1) l.qty -= 1;
    else S.cart.lines = S.cart.lines.filter((x) => x.uid !== uid);
    cartChanged();
  }
  async function cancelOrder() {
    if (!S.cart.lines.length && !S.cart.customer) return;
    if (!(await confirmBox('Cancel this order?', { ok: 'Cancel order', detail: 'All items in the order will be removed.' }))) return;
    S.cart = newCart();
    S.history = [];
    cartChanged();
  }
  function totals() { return C.computeTotals(S.cart.lines, S.cart.discount); }

  function viewOrder(root) {
    const search = h('input', { type: 'search', placeholder: 'Search name or scan barcode', value: S.search, autocomplete: 'off', enterkeyhint: 'go' });
    const cats = h('div', { class: 'cats' });
    const tiles = h('div', { class: 'tiles' });
    const cartBox = h('aside', { class: 'pos-cart' });
    const bar = h('div', { class: 'posbar' });
    const soldBtn = h('button', { class: 'btn small' + (S.soldOutMode ? ' on' : ''), onclick: () => {
      S.soldOutMode = !S.soldOutMode;
      soldBtn.className = 'btn small' + (S.soldOutMode ? ' on' : '');
      soldBtn.textContent = S.soldOutMode ? 'Done' : 'Sold out';
      drawTiles();
      if (S.soldOutMode) toast('Tap an item to switch sold out on or off');
    } }, S.soldOutMode ? 'Done' : 'Sold out');
    const scanBtn = 'BarcodeDetector' in window && navigator.mediaDevices ? h('button', { class: 'btn small', onclick: cameraScan }, 'Scan') : null;

    search.addEventListener('input', () => { S.search = search.value; drawTiles(); });
    search.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      const q = search.value.trim();
      if (!q) return;
      if (addByCode(q) || addSingleMatch()) { search.value = ''; S.search = ''; drawTiles(); }
    });

    function addSingleMatch() {
      const list = filtered();
      if (list.length === 1) { list[0].deal ? addDeal(list[0].deal) : addItem(list[0].item); return true; }
      return false;
    }

    function filtered() {
      const { items, deals } = activeCatalog();
      const q = S.search.trim().toLowerCase();
      const out = [];
      if (S.cat === 'all' || S.cat === 'deals') {
        for (const d of deals) if (!q || d.name.toLowerCase().includes(q)) out.push({ deal: d });
      }
      if (S.cat !== 'deals') {
        for (const i of items) {
          if (S.cat !== 'all' && i.category !== S.cat) continue;
          if (q && !i.name.toLowerCase().includes(q) && !(i.barcode && i.barcode.toLowerCase().startsWith(q))) continue;
          out.push({ item: i });
        }
      }
      return out;
    }

    function drawCats() {
      const { items, deals } = activeCatalog();
      const used = categories().filter((c) => items.some((i) => i.category === c));
      const extra = [...new Set(items.map((i) => i.category))].filter((c) => !used.includes(c));
      const list = ['all', ...(deals.length ? ['deals'] : []), ...used, ...extra];
      if (!list.includes(S.cat)) S.cat = 'all';
      cats.replaceChildren(...list.map((c) => h('button', {
        class: 'btn' + (S.cat === c ? ' on' : ''), onclick: () => { S.cat = c; drawCats(); drawTiles(); },
      }, c === 'all' ? 'All' : c === 'deals' ? 'Meal deals' : c)), soldBtn, ...(scanBtn ? [scanBtn] : []));
    }

    function drawTiles() {
      const list = filtered();
      if (!list.length) {
        tiles.replaceChildren(h('div', { class: 'muted', style: { gridColumn: '1/-1', padding: '20px' } },
          S.data.items.length ? 'Nothing matches.' : 'No items yet. Add them under Menu.'));
        return;
      }
      tiles.replaceChildren(...list.map((x) => {
        if (x.deal) {
          const d = x.deal;
          const so = dealSoldOut(d);
          return h('button', { class: 'tile deal' + (so ? ' soldout' : '') + (S.soldOutMode ? ' editmode' : ''), onclick: () => {
            if (S.soldOutMode) return guard(() => api('POST', `/api/deals/${d.id}/soldout`, { sold_out: !d.sold_out }));
            addDeal(d);
          } },
          h('div', { class: 'name' }, d.name),
          h('div', { class: 'allergens' }, d.item_ids.map((id) => (itemById(id) || {}).name).filter(Boolean).join(' + ')),
          h('div', { class: 'price' }, money(d.price)));
        }
        const i = x.item;
        const low = i.track_stock && !i.sold_out && i.stock <= i.low_stock;
        return h('button', { class: 'tile' + (i.sold_out ? ' soldout' : '') + (S.soldOutMode ? ' editmode' : ''), onclick: () => {
          if (S.soldOutMode) return guard(() => api('POST', `/api/items/${i.id}/soldout`, { sold_out: !i.sold_out }));
          addItem(i);
        } },
        i.has_photo ? h('div', { class: 'photo', style: { backgroundImage: `url(/api/photo/${i.id}?v=${i.photo_v})` } }) : null,
        h('div', { class: 'name' }, i.name),
        i.allergens.length ? h('div', { class: 'allergens' }, 'Contains: ' + i.allergens.join(', ')) : null,
        h('div', { class: 'price row' }, h('span', { class: 'grow' }, money(i.price)),
          i.track_stock ? h('span', { class: 'chip ' + (i.stock <= 0 ? 'bad' : low ? 'warn' : '') }, `${i.stock} left`) : null));
      }));
    }

    function cartPanel(inSheet, closeSheet) {
      const t = totals();
      const cust = h('input', { value: S.cart.customer, placeholder: 'Customer name (optional)', autocomplete: 'off' });
      cust.addEventListener('input', () => { S.cart.customer = cust.value; saveCart(); });
      const lines = S.cart.lines.map((l) => {
        const sub = [
          l.kind === 'deal' ? l.components.map((id) => (itemById(id) || {}).name).filter(Boolean).join(', ') : null,
          ...l.addons.map((a) => '+ ' + a.name),
          l.note ? 'Note: ' + l.note : null,
          l.free ? 'FREE' : null,
        ].filter(Boolean);
        return h('div', { class: 'cline' },
          h('div', { class: 'qty' },
            h('button', { class: 'btn', 'aria-label': 'Less', onclick: () => {
              if (l.qty > 1) l.qty -= 1; else S.cart.lines = S.cart.lines.filter((x) => x !== l);
              cartChanged();
            } }, '−'),
            h('span', { class: 'n' }, l.qty),
            h('button', { class: 'btn', 'aria-label': 'More', onclick: () => {
              l.qty += 1; S.history.push(l.uid);
              if (l.kind === 'item') { const it = itemById(l.ref_id); if (it) warnLowStock(it, 1); }
              cartChanged();
            } }, '+')),
          h('div', { class: 'info', onclick: () => editLine(l) },
            h('div', { class: 'nm' }, l.name),
            sub.length ? h('div', { class: 'sub' }, sub.join(' · ')) : h('div', { class: 'sub' }, 'Tap for add-ons or a note')),
          h('div', { class: 'amt num' }, l.free ? 'FREE' : money(l.qty * l.unit_price)));
      });
      const hasLines = S.cart.lines.length > 0;
      return h('div', { class: 'cart' },
        h('div', { class: 'cart-head' }, inSheet ? h('div', { class: 'row', style: { marginBottom: '8px' } }, h('h2', { class: 'grow', style: { margin: 0 } }, 'Order'), h('button', { class: 'btn small', onclick: closeSheet }, 'Back to items')) : null, cust),
        h('div', { class: 'cart-lines' }, hasLines ? lines : h('div', { class: 'cart-empty' }, 'Tap items to add them to the order.')),
        h('div', { class: 'cart-foot' },
          h('div', { class: 'totrow muted' }, h('span', null, 'Subtotal'), h('span', { class: 'num' }, money(t.subtotal))),
          S.cart.discount ? h('div', { class: 'totrow', style: { color: 'var(--good)' } },
            h('span', null, 'Discount' + (S.cart.discount.type === 'percent' ? ` ${S.cart.discount.value}%` : '') + (S.cart.discount.note ? ` (${S.cart.discount.note})` : '')),
            h('span', { class: 'num' }, '-' + money(t.discountAmount))) : null,
          h('div', { class: 'totrow grand' }, h('span', null, 'Total'), h('span', { class: 'num' }, money(t.total))),
          cardFee() && hasLines ? h('div', { class: 'small muted card-fee-hint', style: { textAlign: 'right' } }, `By card ${money(t.total + cardFee())}, with the ${money(cardFee())} card fee`) : null,
          h('div', { class: 'cart-actions' },
            h('button', { class: 'btn', disabled: !hasLines, onclick: undoLast }, 'Undo'),
            h('button', { class: 'btn', disabled: !hasLines, onclick: discountDialog }, 'Discount'),
            h('button', { class: 'btn danger', disabled: !hasLines && !S.cart.customer, onclick: cancelOrder }, 'Cancel')),
          h('button', { class: 'btn primary big block', disabled: !hasLines, onclick: () => { if (closeSheet) closeSheet(); payDialog(); } }, 'Charge ' + money(t.total))));
    }

    let sheet = null;
    function openSheet() {
      sheet = modal((box, close) => { box.append(cartPanel(true, close)); }, { cls: 'sheet', onClose: () => { sheet = null; } });
    }
    function drawCart() {
      const t = totals();
      const n = S.cart.lines.reduce((s, l) => s + l.qty, 0);
      cartBox.replaceChildren(cartPanel(false));
      bar.replaceChildren(
        h('div', { class: 'sum', onclick: openSheet },
          h('div', { class: 't num' }, money(t.total)),
          h('div', { class: 'small muted' }, n ? `${n} item${n === 1 ? '' : 's'} · tap to view order` : 'No items yet')),
        h('button', { class: 'btn', disabled: !n, onclick: undoLast }, 'Undo'),
        h('button', { class: 'btn primary', disabled: !n, onclick: payDialog }, 'Charge'));
      if (sheet) { sheet.box.replaceChildren(cartPanel(true, sheet.close)); }
    }

    const staleEl = h('div');
    function drawStale() {
      const day = staleDay();
      staleEl.replaceChildren(...(day ? [h('div', { class: 'warnbox stale-line' },
        `The selling day from ${niceDate(day.business_date)} is still open. `,
        h('button', { class: 'linkbtn', onclick: () => show('day') }, 'Close it under Day'))] : []));
    }
    orderUi = { drawCats: () => { drawStale(); drawCats(); }, drawTiles, drawCart };
    root.append(h('div', { class: 'pos' },
      h('section', { class: 'pos-products' }, staleEl, h('div', { class: 'pos-tools' }, search, cats), tiles, bar),
      cartBox));
    drawStale(); drawCats(); drawTiles(); drawCart();
    if (!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches)) search.focus();
  }

  function addByCode(code) {
    const it = (S.data.items || []).find((i) => i.active && i.barcode && i.barcode === code);
    if (it) { addItem(it); return true; }
    return false;
  }
  document.addEventListener('input', (e) => {
    const t = e.target;
    if (t && t.classList && t.classList.contains('pin-input') && /\D/.test(t.value)) t.value = t.value.replace(/\D/g, '');
  });
  // Enter in a text box sends its form, also in forms that have more than one box and
  // only type="button" buttons (browsers do not do that by themselves).
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing || e.defaultPrevented) return;
    const t = e.target;
    if (!t || t.tagName !== 'INPUT' || /^(checkbox|radio|button|submit|file)$/.test(t.type)) return;
    const f = t.form;
    if (!f || !f.dataset.submits || f.querySelector('button[type=submit], input[type=submit]')) return;
    e.preventDefault();
    f.requestSubmit();
  });
  // Keyboard-style barcode scanners type fast and end with Enter.
  (function scannerListener() {
    let buf = '';
    let last = 0;
    document.addEventListener('keydown', (e) => {
      if (S.view !== 'order' || !S.data) return;
      const t = e.target;
      if (t && /INPUT|TEXTAREA|SELECT/.test(t.tagName)) return;
      if (document.querySelector('.backdrop')) return;
      const now = Date.now();
      if (now - last > 80) buf = '';
      last = now;
      if (e.key === 'Enter') {
        if (buf.length >= 3 && !addByCode(buf)) toast('No item with barcode ' + buf, 'bad');
        buf = '';
      } else if (e.key.length === 1) buf += e.key;
    });
  })();

  async function cameraScan() {
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
    } catch (e) { toast('Camera not available: ' + e.message, 'bad'); return; }
    const det = new window.BarcodeDetector();
    const video = h('video', { class: 'scan', autoplay: true, playsinline: true, muted: true });
    video.srcObject = stream;
    let running = true;
    const m = modal((box, close) => {
      box.append(head('Scan a barcode', close), video, h('p', { class: 'muted' }, 'Hold the barcode in front of the camera.'));
    }, { onClose: () => { running = false; stream.getTracks().forEach((t) => t.stop()); } });
    const loop = async () => {
      if (!running) return;
      try {
        const codes = await det.detect(video);
        if (codes.length) {
          const code = codes[0].rawValue;
          if (addByCode(code)) { m.close(); return; }
          toast('No item with barcode ' + code, 'bad');
          await new Promise((r) => setTimeout(r, 1200));
        }
      } catch (_) { /* frame not ready */ }
      requestAnimationFrame(loop);
    };
    video.addEventListener('loadeddata', loop);
  }

  function editLine(line) {
    const item = line.kind === 'item' ? itemById(line.ref_id) : null;
    const cat = item ? item.category : 'deal';
    const addons = S.data.addons.filter((a) => a.active && (!a.categories.length || a.categories.includes(cat)));
    const draft = { qty: line.qty, addons: line.addons.slice(), note: line.note, free: line.free };
    modal((box, close) => {
      const qtyN = h('span', { class: 'n', style: { fontSize: '1.6em', fontWeight: 800, minWidth: '40px', textAlign: 'center' } }, draft.qty);
      const note = h('input', { value: draft.note, placeholder: 'e.g. no onion, extra spicy', maxlength: 120 });
      const quick = ['No onion', 'Extra spicy', 'No sauce', 'Gluten free', 'Takeaway', 'Warm it up'].map((q) =>
        h('button', { class: 'btn small', onclick: () => { note.value = note.value ? note.value + ', ' + q.toLowerCase() : q.toLowerCase(); } }, q));
      const addonBox = h('div', { class: 'chipset' });
      const drawAddons = () => addonBox.replaceChildren(...addons.map((a) => {
        const on = draft.addons.some((x) => x.id === a.id);
        return h('button', { class: 'btn' + (on ? ' on' : ''), onclick: () => {
          draft.addons = on ? draft.addons.filter((x) => x.id !== a.id) : [...draft.addons, { id: a.id, name: a.name, price: a.price }];
          drawAddons();
        } }, `${a.name} +${money(a.price)}`);
      }));
      drawAddons();
      const free = h('input', { type: 'checkbox', checked: draft.free });
      const allergens = item ? item.allergens : [...new Set(line.components.flatMap((id) => (itemById(id) || { allergens: [] }).allergens))];
      box.append(head(line.name, close),
        h('div', { class: allergens.length ? 'warnbox' : 'muted' }, allergens.length ? 'Allergens: ' + allergens.join(', ') : 'No allergens listed for this item.'),
        h('div', { class: 'row', style: { justifyContent: 'center', margin: '10px 0' } },
          h('button', { class: 'btn big', onclick: () => { if (draft.qty > 1) { draft.qty--; qtyN.textContent = draft.qty; } } }, '−'),
          qtyN,
          h('button', { class: 'btn big', onclick: () => { draft.qty++; qtyN.textContent = draft.qty; } }, '+')),
        addons.length ? [h('label', null, 'Add-ons'), addonBox] : null,
        h('label', null, 'Note for the kitchen'), note,
        h('div', { class: 'chipset', style: { marginTop: '8px' } }, quick),
        h('label', { class: 'check', style: { marginTop: '10px' } }, free, 'Give this item free'),
        h('div', { class: 'grid2', style: { marginTop: '14px' } },
          h('button', { class: 'btn big danger', onclick: () => {
            S.cart.lines = S.cart.lines.filter((x) => x !== line); cartChanged(); close();
          } }, 'Remove'),
          h('button', { class: 'btn big primary', onclick: () => {
            line.qty = draft.qty;
            line.addons = draft.addons;
            line.note = note.value.trim();
            line.free = free.checked;
            line.unit_price = line.base_price + line.addons.reduce((s, a) => s + a.price, 0);
            cartChanged(); close();
          } }, 'Save')));
    });
  }

  function discountDialog() {
    const d = S.cart.discount || { type: 'percent', value: '', note: '' };
    let type = d.type;
    modal((box, close) => {
      const val = h('input', { inputmode: 'decimal', value: d.value === '' ? '' : type === 'amount' ? moneyInput(d.value) : d.value });
      const note = h('input', { value: d.note || '', placeholder: 'Reason, e.g. staff, loyalty card' });
      const tabs = h('div', { class: 'grid2' });
      const quick = h('div', { class: 'chipset', style: { marginTop: '8px' } });
      const draw = () => {
        tabs.replaceChildren(
          h('button', { class: 'btn' + (type === 'percent' ? ' on' : ''), onclick: () => { type = 'percent'; val.value = ''; draw(); } }, 'Percent %'),
          h('button', { class: 'btn' + (type === 'amount' ? ' on' : ''), onclick: () => { type = 'amount'; val.value = ''; draw(); } }, 'Amount ' + cur()));
        const opts = type === 'percent' ? [5, 10, 15, 20, 50] : [0.5, 1, 2, 5];
        quick.replaceChildren(...opts.map((o) => h('button', { class: 'btn small', onclick: () => { val.value = type === 'percent' ? o : o.toFixed(2); } }, type === 'percent' ? o + '%' : money(o * 100))));
      };
      draw();
      box.append(head('Discount', close), tabs, h('label', null, 'Value'), val, quick, h('label', null, 'Note'), note,
        h('p', { class: 'small muted' }, 'To give one item free, tap the item in the order and tick "Give this item free".'),
        h('div', { class: 'grid2', style: { marginTop: '12px' } },
          h('button', { class: 'btn big', onclick: () => { S.cart.discount = null; cartChanged(); close(); } }, 'No discount'),
          h('button', { class: 'btn big primary', onclick: () => {
            const v = type === 'amount' ? C.parseMoney(val.value) : C.parseNumber(val.value);
            if (!(v > 0)) { toast('Enter a value', 'bad'); return; }
            if (type === 'percent' && v > 100) { toast('Percent must be 100 or less', 'bad'); return; }
            S.cart.discount = { type, value: v, note: note.value.trim() };
            cartChanged(); close();
          } }, 'Apply')));
      setTimeout(() => val.focus(), 50);
    });
  }

  // ---------- payment ----------
  function noteButtons(total) {
    // Common notes: next round amounts above the total
    const notes = [5, 10, 20, 50, 100].map((n) => n * 100);
    const out = [total];
    for (const n of notes) if (n > total && !out.includes(n)) out.push(n);
    const roundUp = Math.ceil(total / 100) * 100;
    if (roundUp > total && !out.includes(roundUp)) out.splice(1, 0, roundUp);
    return out.slice(0, 6);
  }
  function payDialog() {
    if (!S.cart.lines.length) return;
    const t = totals();
    // The card fee as it is when the payment starts, so the screen, the card reader
    // and the receipt all show the same amount.
    const fee = cardFee();
    let method = 'cash';
    const due = () => (method === 'card' ? t.total + fee : t.total);
    modal((box, close) => {
      const big = h('div', { class: 'paybig num' });
      const feeNote = h('div');
      const tendered = h('input', { inputmode: 'decimal', placeholder: 'Cash received' });
      const changeBox = h('div');
      const cashPart = h('div');
      const methodsBox = h('div', { class: 'methods' });
      const done = h('button', { class: 'btn good big block', style: { marginTop: '12px' } });
      const drawChange = () => {
        const got = C.parseMoney(tendered.value);
        if (!tendered.value) changeBox.replaceChildren(h('div', { class: 'muted', style: { textAlign: 'center' } }, 'Type the cash received or tap a note.'));
        else if (!(got >= t.total)) changeBox.replaceChildren(h('div', { class: 'change short' }, `${money(t.total - (got || 0))} still to pay`));
        else changeBox.replaceChildren(h('div', { class: 'change' }, 'Change ' + money(got - t.total)));
        done.disabled = method === 'cash' && tendered.value !== '' && !(got >= t.total);
      };
      const drawMethods = () => {
        methodsBox.replaceChildren(...[['cash', 'Cash'], ['card', fee ? `Card +${money(fee)}` : 'Card'], ['mobile', 'Mobile pay']].map(([k, l]) =>
          h('button', { class: 'btn big' + (method === k ? ' on' : ''), onclick: () => { method = k; drawMethods(); } }, l)));
        big.textContent = money(due());
        feeNote.replaceChildren(...(method === 'card' && fee
          ? [h('div', { class: 'muted fee-note', style: { textAlign: 'center', marginTop: '-6px', marginBottom: '8px' } }, `${money(t.total)} and a ${money(fee)} card fee`)] : []));
        if (method === 'cash') {
          cashPart.replaceChildren(h('label', null, 'Cash received'), tendered,
            h('div', { class: 'notes' }, noteButtons(t.total).map((v) => h('button', { class: 'btn', onclick: () => { tendered.value = moneyInput(v); drawChange(); } }, v === t.total ? 'Exact' : money(v)))),
            changeBox);
          drawChange();
          done.textContent = 'Done, cash taken';
        } else {
          cashPart.replaceChildren(h('div', { class: 'warnbox' }, method === 'card'
            ? `Take ${money(due())} on your card reader${fee ? `, including the ${money(fee)} card fee` : ''}. Tap Done when it is approved.`
            : `Take ${money(t.total)} by mobile payment. Tap Done when it has arrived.`));
          done.disabled = false;
          done.textContent = 'Done, payment approved';
        }
      };
      tendered.addEventListener('input', drawChange);
      done.onclick = async () => {
        done.disabled = true;
        const got = method === 'cash' && tendered.value !== '' ? C.parseMoney(tendered.value) : null;
        const ok = await completeSale(method, got, method === 'card' ? fee : 0);
        if (ok) close(); else done.disabled = false;
      };
      box.append(head('Payment', close), big, feeNote, methodsBox, cashPart, done);
      drawMethods();
    });
  }

  async function completeSale(method, tendered, fee = 0) {
    const t = totals();
    const body = {
      id: newId(),
      lines: S.cart.lines.map((l) => ({ kind: l.kind, ref_id: l.ref_id, name: l.name, qty: l.qty, unit_price: l.unit_price,
        addons: l.addons, note: l.note, free: l.free, tax_rate: l.tax_rate, components: l.components, category: l.category })),
      discount: S.cart.discount,
      customer_name: S.cart.customer.trim(),
      payment_method: method,
      tendered: method === 'cash' ? (tendered == null ? t.total : tendered) : null,
      card_fee: method === 'card' ? fee : 0,
      created_at: new Date().toISOString(),
    };
    S.myRecent.add(body.id);
    let sale;
    try {
      const r = await api('POST', '/api/sales', body, { timeout: 5000 });
      sale = r.sale;
    } catch (e) {
      if (!e.network && !(e.status >= 500)) { toast(e.message, 'bad'); return false; }
      // Laptop not reachable: keep the sale on this device and send it later.
      body.offline = true;
      body.order_label = nextOfflineLabel();
      body.day_id = S.data.day ? S.data.day.id : null;
      queueOp({ kind: 'sale', body });
      sale = localSale(body);
      S.localSales.push(sale);
      LS.set('localSales', S.localSales.slice(-200));
      toast('Saved on this device. It will be sent when the link is back.');
    }
    S.cart = newCart();
    S.history = [];
    cartChanged();
    refreshQueue();
    receiptDialog(sale, { fresh: true });
    if (dev.autoPrint) printSale(sale);
    return true;
  }
  function localSale(body) {
    const t = C.computeTotals(body.lines, body.discount, body.card_fee);
    return {
      id: body.id, pending: true, order_no: null, order_label: body.order_label, invoice_no: null,
      created_at: body.created_at, staff_name: S.data.me.name, reg_no: S.data.device.reg_no, customer_name: body.customer_name,
      subtotal: t.subtotal, discount_type: body.discount ? body.discount.type : null, discount_value: body.discount ? body.discount.value : null,
      discount_amount: t.discountAmount, discount_note: body.discount ? body.discount.note : null, total: t.total, tax_total: t.taxTotal,
      taxes: t.taxes, payment_method: body.payment_method, tendered: body.tendered, card_fee: t.fee,
      change_given: body.tendered != null ? Math.max(0, body.tendered - t.total) : null,
      status: 'open', refunded: false, lines: body.lines.map((l) => ({ ...l })),
    };
  }
  const orderLabel = (s) => s.order_label || s.order_no || '?';

  // ---------- receipts ----------
  function forPrint(sale) {
    const s = Object.assign({}, sale, { order_no: orderLabel(sale) });
    s.lines = sale.lines.map((l) => Object.assign({}, l, {
      component_names: l.kind === 'deal' ? (l.components || []).map((id) => (itemById(id) || {}).name).filter(Boolean) : [],
    }));
    return s;
  }
  // compact: the paper saver layout, as chosen for this device.
  function receiptRows(sale, copy, compact = dev.receiptLength === 'short') {
    return R.build(forPrint(sale), settings(), { copy, compact });
  }
  function receiptText(sale) { return R.toText(receiptRows(sale, false, false), 32); }

  // Print settings of this device, as the receipt code wants them.
  function printOpts() {
    const paper = R.PAPER[dev.paper] ? dev.paper : '58';
    return {
      paper, dots: Number(dev.dots) || R.PAPER[paper].dots, style: dev.printStyle, size: dev.printSize,
      darkness: dev.darkness, heat: !!dev.heat, cut: !!dev.cut, page: dev.page || 'receipt',
      // The paper saver has its own logo choice, off unless someone turns it on.
      compact: dev.receiptLength === 'short', logo: dev.receiptLength === 'short' ? (dev.saverLogo || 'off') : dev.logo,
    };
  }
  // Send a picture (canvas) or receipt rows to the printer chosen for this device.
  async function sendToPrinter({ rows, canvas }) {
    const P = printOpts();
    if (dev.printMode === 'none') { toast('Printing is off on this device. Change it in Settings.'); return; }
    if (P.logo !== 'off') await R.logoReady();
    if (adoptLaptopPrinter()) toast('This device now prints straight to the printer. You can change it in the print settings.');
    if (dev.printMode === 'browser') { await R.printHtml(R.canvasToHtml(canvas || R.toCanvas(rows, P), P)); return; }
    const bytes = canvas ? R.canvasToEscPos(canvas, P) : R.toPrinterBytes(rows, P);
    if (dev.printMode === 'laptop') await api('POST', '/api/print', { data: b64(bytes) }, { timeout: 60000 });
    else if (dev.printMode === 'bluetooth') await R.blePrint(bytes);
    else if (dev.printMode === 'serial') await R.serialPrint(bytes);
    toast('Printed', 'good');
  }
  // Once the owner has chosen the printer on the laptop, a device still on the print window
  // moves once to printing straight to it: the Windows print window fits the receipt to the
  // paper size Windows has for the printer, which turns it on its side, shrinks it or cuts it
  // into pages. A device that picks the print window again keeps it.
  function adoptLaptopPrinter() {
    const tgt = (S.data && S.data.settings && S.data.settings.printer_target) || '';
    if (dev.printMode !== 'browser' || !tgt.startsWith('printer:') || dev.autoLaptop === tgt) return false;
    dev.printMode = 'laptop'; dev.autoLaptop = tgt; saveDev();
    return true;
  }
  // The printers installed in Windows on the laptop, for the owner to tap one. Receipts then
  // go straight to it as printer data, and this device prints that way.
  const LIKELY_RECEIPT_PRINTER = /sk ?58|pos|58 ?mm|thermal|receipt|sinmark/i;
  // Asking Windows takes a second, so the list is kept for a minute between screens.
  let printerList = { at: 0, r: null };
  function printerChooser() {
    const box = h('div', { class: 'chipset' });
    const again = () => h('button', { type: 'button', class: 'btn small', onclick: () => find(true) }, 'Find printers');
    const say = (text, retry) => box.replaceChildren(h('span', { class: 'small muted' }, text), retry ? again() : null);
    async function pick(name) {
      const v = 'printer:' + name;
      if (!(await guard(() => api('PUT', '/api/settings', { printer_target: v }), 'Saved'))) return;
      dev.printMode = 'laptop'; dev.autoLaptop = v; saveDev();
      try { await loadBoot(); } catch (_) { /* the next reload catches up */ }
      toast(`Receipts now go straight to ${name}. Press Test print.`, 'good');
      box.dispatchEvent(new CustomEvent('printer-picked', { bubbles: true }));
    }
    async function find(fresh) {
      let r = !fresh && Date.now() - printerList.at < 60000 ? printerList.r : null;
      if (!r) {
        say('Looking for printers on the laptop...');
        r = await guard(() => api('GET', '/api/printers', undefined, { timeout: 40000 }));
        if (!r) return say('Could not ask the laptop for its printers.', true);
        printerList = { at: Date.now(), r };
      }
      if (!r.windows) return say('The printer list works when the till runs on Windows. Type the printer port or command under Settings, Printer on the laptop.');
      if (!r.printers.length) return say('Windows shows no printers. Plug in and switch on the SK58, then press Find printers.', true);
      const cur = S.data.settings.printer_target || '';
      const list = [...r.printers].sort((a, b) => LIKELY_RECEIPT_PRINTER.test(b) - LIKELY_RECEIPT_PRINTER.test(a));
      box.replaceChildren(...list.map((n) => h('button', {
        type: 'button', class: 'btn' + (cur === 'printer:' + n ? ' on' : LIKELY_RECEIPT_PRINTER.test(n) ? ' likely' : ''), onclick: () => pick(n),
      }, n)), again());
    }
    find();
    return box;
  }
  // What the printer on the laptop is called, for people to read.
  function laptopPrinterName() {
    const t = (S.data && S.data.settings.printer_target) || '';
    if (t.startsWith('printer:')) return t.slice(8);
    const m = t.match(/^cmd:copy \/b \{file\} (\S+)$/i);
    return m ? m[1] : t;
  }

  // A made-up order for test prints and the preview in Settings.
  function sampleSale() {
    return {
      id: 'test', order_no: 165, invoice_no: 65, reg_no: (S.data.device || {}).reg_no || 1, created_at: new Date().toISOString(), staff_name: S.data.me.name,
      lines: [{ kind: 'item', name: 'Soft serve cone', qty: 1, unit_price: 60, addons: [] }, { kind: 'item', name: 'Hot apple pie', qty: 1, unit_price: 230, addons: [] },
        { kind: 'item', name: 'Small coffee frappe', qty: 1, unit_price: 395, addons: [] }],
      subtotal: 685, discount_amount: 0, total: 685, tax_total: 84, taxes: [{ rate: 14, gross: 685, tax: 84, net: 601 }], payment_method: 'card',
    };
  }

  // Every printing setting of this device, with a preview at real size. Used in Settings
  // and in the print dialog. sale: the receipt to preview (a sample when left out).
  function printPanel(sale, copy) {
    const shown = sale || sampleSale();
    const wrap = h('div', { class: 'print-panel' });
    const choice = (key, opts, after) => {
      const box = h('div', { class: 'chipset' });
      const draw = () => box.replaceChildren(...opts.map(([v, l]) => h('button', { type: 'button', class: 'btn' + (String(dev[key]) === String(v) ? ' on' : ''), onclick: () => {
        dev[key] = v; saveDev(); draw(); if (after) after();
      } }, l)));
      draw();
      box.redraw = draw;
      return box;
    };
    const check = (key, label, after) => {
      const c = h('input', { type: 'checkbox', checked: !!dev[key] });
      c.addEventListener('change', () => { dev[key] = c.checked; saveDev(); if (after) after(); });
      return h('label', { class: 'check' }, c, label);
    };
    const dots = h('input', { type: 'number', inputmode: 'numeric', value: dev.dots, min: 128, max: 832, step: 8, style: { maxWidth: '120px' } });
    dots.addEventListener('change', () => {
      dev.dots = Math.max(128, Math.min(832, Math.round((Number(dots.value) || R.PAPER[dev.paper].dots) / 8) * 8));
      dots.value = dev.dots; saveDev(); drawPreview();
    });
    const preview = h('div', { class: 'print-preview' });
    const help = h('p', { class: 'small muted' });
    const pageBox = h('div');
    const btBox = h('div');
    const laptopBox = h('div');
    let modeChips = null;
    const drawLaptopBox = () => {
      const tgt = S.data.settings.printer_target || '';
      const name = laptopPrinterName();
      const onWindows = !!(S.data.laptop && S.data.laptop.windows);
      let kids = null;
      if (dev.printMode === 'laptop') {
        if (tgt) {
          kids = [h('p', { class: 'small' }, 'Printer: ', h('b', null, name)),
            isOwner() ? h('details', null, h('summary', null, 'Choose another printer'), printerChooser()) : null];
        } else if (isOwner()) {
          kids = [h('label', null, 'Tap the receipt printer (the SK58)'), printerChooser()];
        } else {
          kids = h('p', { class: 'warnbox small' }, 'No printer is chosen on the laptop yet. The owner chooses it once in Settings, Printer on the laptop.');
        }
      } else if (dev.printMode === 'browser' && onWindows) {
        kids = h('div', { class: 'warnbox' },
          h('p', { class: 'small', style: { margin: '0 0 8px' } }, 'The print window fits the receipt to the paper size Windows has for the printer. On the SK58 that can turn the receipt on its side and shrink it, or cut it into pages. Straight to the printer prints it upright, across the paper, and as long as the order.'),
          tgt.startsWith('printer:')
            ? h('button', { type: 'button', class: 'btn primary', onclick: () => { dev.printMode = 'laptop'; saveDev(); modeChips.redraw(); redraw(); drawPreview(); } }, `Print straight to ${name}`)
            : isOwner() ? [h('label', null, 'Tap the receipt printer (the SK58) to print straight to it'), printerChooser()]
              : h('p', { class: 'small', style: { margin: 0 } }, 'The owner can set this up once in Settings, Printer on the laptop.'));
      }
      laptopBox.replaceChildren(...[kids].flat().filter(Boolean));
    };
    wrap.addEventListener('printer-picked', () => { if (modeChips) modeChips.redraw(); redraw(); drawPreview(); });
    const redraw = () => {
      help.textContent = {
        browser: 'Opens the print window of this laptop or phone. Choose the SK58 printer there, with Margins None and Scale 100%.',
        laptop: 'The laptop sends the receipt to the printer as printer data, line by line across the paper. It comes out upright, at full size, and as long as the order: more items, longer receipt. Windows paper size and portrait or landscape play no part. Works from phones too.',
        bluetooth: 'Connects straight to a Bluetooth (BLE) printer with Chrome. Works on the laptop. On a phone it needs a secure (https) address, so use "Straight to the printer" there.',
        serial: 'For a printer that shows up as a COM or serial port (USB or paired Bluetooth). Chrome or Edge on the laptop only.',
        none: 'No printing on this device.',
      }[dev.printMode] || '';
      pageBox.replaceChildren(dev.printMode === 'browser' ? [
        h('label', null, 'Page in the print window'),
        choice('page', [['receipt', 'One page, as long as the receipt (best)'], ['printer', "Printer's paper size (portrait or landscape)"]]),
        h('p', { class: 'small muted' }, "Both follow the paper size Windows has for the printer. If that paper is shorter than it is wide, a one-page receipt comes out on its side and small, and Printer's paper size cuts it into pages. To keep using the print window, open Printing preferences for the SK58 in Windows and choose its longest paper size (often 58 x 3276 mm)."),
      ] : []);
      drawLaptopBox();
      btBox.replaceChildren(dev.printMode === 'bluetooth' ? h('button', { type: 'button', class: 'btn', onclick: () => guard(() => R.bleConnect(), 'Printer connected') }, 'Connect printer') : null);
    };
    const lengthNote = h('p', { class: 'small muted' });
    function drawPreview() {
      const P = printOpts();
      const rows = receiptRows(shown, copy);
      if (P.style === 'text') {
        preview.replaceChildren(h('pre', { class: 'receipt-pre' }, R.toText(rows, R.textChars(P))));
        lengthNote.textContent = '';
        return;
      }
      const cv = R.toCanvas(rows, P);
      cv.style.width = (cv.width / 8) + 'mm';
      // the paper around the print, so the margins show as they come out
      const paperMm = (R.PAPER[P.paper] || R.PAPER['58']).mm;
      preview.replaceChildren(h('div', { class: 'paper', style: { width: paperMm + 'mm' } }, cv));
      // The other layout too, so the saving shows.
      const other = R.toCanvas(receiptRows(shown, copy, !P.compact), Object.assign({}, P, { compact: !P.compact, logo: P.compact ? dev.logo : (dev.saverLogo || 'off') }));
      const mm = (c) => Math.round(c.height / 8);
      lengthNote.textContent = P.compact
        ? `This receipt prints ${mm(cv)} mm long. Standard: ${mm(other)} mm.`
        : `This receipt prints ${mm(cv)} mm long. Paper saver: ${mm(other)} mm.`;
    }
    const logoBox = h('div');
    const drawLogoChoice = () => logoBox.replaceChildren(dev.receiptLength === 'short'
      ? choice('saverLogo', [['small', 'Small'], ['off', 'Off']], drawPreview)
      : choice('logo', [['large', 'Large'], ['small', 'Small'], ['off', 'Off']], drawPreview));
    drawLogoChoice();
    redraw();
    wrap.append(
      h('label', null, 'How to print'),
      modeChips = choice('printMode', [['laptop', 'Straight to the printer (best)'], ['browser', 'Print window'], ['bluetooth', 'Bluetooth'], ['serial', 'USB / serial'], ['none', 'Off']], () => { redraw(); drawPreview(); }),
      help, laptopBox, pageBox,
      h('label', null, 'Paper width'), choice('paper', [['58', '58 mm (SK58)'], ['80', '80 mm'], ['40', '40 mm']], () => { dev.dots = R.PAPER[dev.paper].dots; dots.value = dev.dots; saveDev(); drawPreview(); }),
      h('label', null, 'Receipt length'), choice('receiptLength', [['standard', 'Standard'], ['short', 'Paper saver']], () => { drawLogoChoice(); drawPreview(); }),
      h('p', { class: 'small muted' }, 'Paper saver prints the same order on fewer, tighter lines: the shop details on one line, a smaller order number, no blank lines, and no logo unless you turn it on below. A short order takes about a third of the paper. The preview below shows both lengths.'),
      h('label', null, 'Letter size'), choice('printSize', [['normal', 'Normal'], ['large', 'Large'], ['xlarge', 'Extra large']], drawPreview),
      h('label', null, 'Letter weight'), choice('darkness', [['normal', 'Regular'], ['dark', 'Bold'], ['darkest', 'Extra bold']], drawPreview),
      h('label', null, 'Logo at the top'), logoBox,
      h('label', null, 'Print as'), choice('printStyle', [['image', 'Sharp picture (best)'], ['text', 'Printer letters (older printers)']], drawPreview),
      h('details', null, h('summary', null, 'Advanced'),
        h('label', null, 'Print width in dots (8 dots = 1 mm). 58 mm paper: 384 (48 mm). 80 mm: 576. 40 mm: 312.'), dots,
        check('heat', 'Ask the printer to heat more (darker on many small printers; turn off if odd symbols print)')),
      check('autoPrint', 'Print a receipt after every sale'),
      check('cut', 'Cut the paper (only for printers with a cutter)'),
      h('div', { class: 'row wrap', style: { marginTop: '8px' } },
        h('button', { type: 'button', class: 'btn', onclick: () => printSale(sampleSale()) }, 'Test print'),
        h('button', { type: 'button', class: 'btn', onclick: () => guard(() => sendToPrinter({ canvas: R.widthTestCanvas(printOpts()) })) }, 'Width test'),
        btBox),
      h('label', null, 'Preview at real size, on the paper'), lengthNote, preview);
    drawPreview();
    R.logoReady().then(() => { if (document.body.contains(preview)) drawPreview(); });
    return wrap;
  }

  // The print dialog: this receipt, every print setting, and Print.
  function printDialog(sale, copy) {
    modal((box, close) => {
      box.append(head(`Print order ${orderLabel(sale)}`, close),
        h('button', { type: 'button', class: 'btn primary big block', onclick: () => printSale(sale, copy) }, 'Print'),
        h('p', { class: 'small muted' }, 'Changes below are saved for this device and used for every receipt.'),
        printPanel(sale, copy),
        h('button', { type: 'button', class: 'btn primary big block', style: { marginTop: '12px' }, onclick: () => printSale(sale, copy) }, 'Print'));
    }, { cls: 'wide' });
  }
  async function printSale(sale, copy) {
    try {
      await sendToPrinter({ rows: receiptRows(sale, copy) });
    } catch (e) {
      toast('Print failed: ' + (e.network ? 'no connection to the laptop' : e.message), 'bad');
    }
  }
  function qrDialog(sale) {
    modal((box, close) => {
      const text = receiptText(sale);
      let svg = '';
      try {
        const q = window.qrcode(0, 'L');
        q.addData(text);
        q.make();
        svg = q.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
      } catch (e) { svg = '<p>Receipt is too long for a QR code. Use email instead.</p>'; }
      box.append(head('Receipt QR code', close),
        h('p', { class: 'muted' }, 'The customer scans this with their phone camera to keep the receipt.'),
        h('div', { class: 'qr', html: svg }));
    });
  }
  function emailReceipt(sale) {
    const sub = `Receipt from ${settings().shop_name} - order ${orderLabel(sale)}`;
    location.href = `mailto:?subject=${encodeURIComponent(sub)}&body=${encodeURIComponent(receiptText(sale))}`;
  }
  function receiptDialog(sale, { fresh } = {}) {
    modal((box, close) => {
      box.append(
        fresh ? null : head('Order ' + orderLabel(sale), close),
        fresh ? h('div', { class: 'ordernum' }, h('div', { class: 'muted' }, 'Order number'), h('div', { class: 'n' }, orderLabel(sale)),
          sale.customer_name ? h('div', { style: { fontSize: '1.3em', fontWeight: 700 } }, sale.customer_name) : null) : null,
        fresh && sale.payment_method === 'cash' && sale.change_given ? h('div', { class: 'change', style: { margin: '10px 0' } }, 'Give change ' + money(sale.change_given)) : null,
        sale.pending ? h('div', { class: 'warnbox' }, 'Saved on this device only. It goes to the laptop when the link is back.') : null,
        sale.refunded ? h('div', { class: 'badbox' }, `Refunded by ${sale.refunded_by || ''}: ${sale.refund_reason || ''}`) : null,
        h('div', { class: 'grid3', style: { margin: '12px 0' } },
          h('button', { class: 'btn', onclick: () => printDialog(sale, !fresh) }, 'Print'),
          h('button', { class: 'btn', onclick: () => qrDialog(sale) }, 'QR code'),
          h('button', { class: 'btn', onclick: () => emailReceipt(sale) }, 'Email')),
        h('div', { class: 'receipt-pre' }, receiptText(sale)),
        !fresh && !sale.refunded && !sale.pending ? h('button', { class: 'btn danger block', style: { marginTop: '8px' }, onclick: () => { close(); refundDialog(sale); } }, 'Refund this sale') : null,
        fresh ? h('button', { class: 'btn primary big block', style: { marginTop: '8px' }, onclick: close }, 'New order') : null,
        !sale.pending ? h('button', { class: 'btn link block', style: { marginTop: '6px' }, onclick: () => { close(); deleteOrderDialog(sale); } }, 'Delete this order (mistake or test)') : null,
      );
    }, { cls: '' });
  }
  // Remove an order taken by mistake or for testing. An owner approves with their PIN.
  function deleteOrderDialog(sale) {
    modal((box, close) => {
      const F = makeForm([
        ['reason', 'Reason', { maxlength: 200, placeholder: 'Why is this order deleted?' }, (v) => (v.trim().length < 3 ? 'Enter a reason (at least 3 letters).' : '')],
        ['restock', 'Put the items back in stock', { type: 'checkbox', checked: !sale.refunded }],
        ['approver_pin', 'Owner PIN to approve', { ...PIN_BOX, autocomplete: 'off' }, (v) => (/^\d{4,8}$/.test(v) ? '' : 'An owner types their PIN here.')],
      ]);
      const quick = ['Test order', 'Entered by mistake', 'Duplicate order', 'Customer left before paying'].map((q) => h('button', { type: 'button', class: 'btn small', onclick: () => { F.fields.reason.input.value = q; F.fields.reason.input.dispatchEvent(new Event('input')); } }, q));
      const btn = h('button', { type: 'button', class: 'btn danger solid big block', style: { marginTop: '12px' } }, 'Delete order');
      btn.onclick = async () => {
        if (!F.validate()) return;
        btn.disabled = true;
        try {
          const r = await api('POST', `/api/sales/${sale.id}/delete`, { reason: F.value('reason').trim(), restock: F.value('restock'), approver_pin: F.value('approver_pin') });
          toast(`Order ${orderLabel(sale)} deleted. Approved by ${r.approved_by}.`, 'good');
          close();
          // off the queue at once, before the laptop's answer comes back
          S.queue = S.queue.filter((x) => x.id !== sale.id);
          S.localSales = S.localSales.filter((x) => x.id !== sale.id);
          LS.set('localSales', S.localSales);
          drawQueue();
          refreshQueue();
          refreshView('sales');
        } catch (e) {
          F.fields.approver_pin.input.value = '';
          F.showError(e);
        } finally { btn.disabled = false; }
      };
      box.append(head(`Delete order ${orderLabel(sale)}`, close),
        h('div', { class: 'warnbox' }, `This removes the order (${money(sale.total)}) from sales, reports and the queue for good. Use Refund instead if the customer paid and gets the money back.`),
        h('form', { onsubmit: (e) => { e.preventDefault(); btn.click(); } },
          F.els[0], h('div', { class: 'chipset', style: { margin: '4px 0 8px' } }, quick), ...F.els.slice(1), F.general, btn),
        h('p', { class: 'small muted' }, 'The deletion is saved in the log under Settings, with who asked, who approved and why.'));
    });
  }

  function refundDialog(sale) {
    modal((box, close) => {
      const reason = h('input', { placeholder: 'Reason for the refund', maxlength: 200 });
      const restock = h('input', { type: 'checkbox' });
      const quick = ['Wrong order', 'Customer changed mind', 'Quality problem', 'Charged twice'].map((q) => h('button', { class: 'btn small', onclick: () => { reason.value = q; } }, q));
      box.append(head(`Refund order ${orderLabel(sale)}`, close),
        h('p', null, `Give back ${money(sale.total)} by ${sale.payment_method === 'card' ? 'card on your card reader' : sale.payment_method === 'mobile' ? 'mobile payment' : 'cash'}.`),
        h('label', null, 'Reason'), reason, h('div', { class: 'chipset', style: { marginTop: '8px' } }, quick),
        h('label', { class: 'check' }, restock, 'Put the items back in stock'),
        h('button', { class: 'btn danger solid big block', style: { marginTop: '12px' }, onclick: async () => {
          if (!reason.value.trim()) { toast('Enter a reason', 'bad'); return; }
          if (!(await confirmBox(`Refund ${money(sale.total)}?`, { ok: 'Refund' }))) return;
          const r = await guard(() => api('POST', `/api/sales/${sale.id}/refund`, { reason: reason.value.trim(), restock: restock.checked }), 'Refund saved');
          if (r) { close(); refreshView('sales'); }
        } }, 'Refund'));
    });
  }

  // ======================================================================
  // ORDER QUEUE
  // ======================================================================
  let queueRoot = null;
  const refreshQueue = debounce(async () => {
    try {
      S.queue = await api('GET', '/api/sales?queue=1');
    } catch (_) { /* offline: keep what we have */ }
    drawNav();
    if (S.view === 'queue') drawQueue();
  }, 120);

  function viewQueue(root) {
    queueRoot = h('div', { class: 'page', style: { maxWidth: '1400px' } });
    root.append(queueRoot);
    drawQueue();
    refreshQueue();
  }
  function setStatus(sale, status) {
    sale.status = status;
    const local = S.localSales.find((s) => s.id === sale.id);
    if (local) { local.status = status; LS.set('localSales', S.localSales); }
    drawQueue();
    drawNav();
    if (sale.pending) { queueOp({ kind: 'status', id: sale.id, status }); return; }
    api('POST', `/api/sales/${sale.id}/status`, { status }).catch((e) => {
      if (e.network) queueOp({ kind: 'status', id: sale.id, status });
      else toast(e.message, 'bad');
    });
  }
  function drawQueue() {
    if (!queueRoot || S.view !== 'queue') return;
    const serverIds = new Set(S.queue.map((s) => s.id));
    const all = [...S.queue, ...S.localSales.filter((s) => !serverIds.has(s.id) && s.status !== 'collected')];
    const col = (status) => all.filter((s) => s.status === status).sort((a, b) => a.created_at.localeCompare(b.created_at));
    const card = (s) => {
      const mins = minsSince(s.created_at);
      return h('div', { class: `qcard ${s.status}${s.pending ? ' pending' : ''}` },
        h('div', { class: 'row' },
          h('div', { class: 'qn grow' }, orderLabel(s), s.customer_name ? h('span', { style: { fontSize: '.55em', fontWeight: 700 } }, ' ' + s.customer_name) : null),
          h('div', { class: 'wait' + (mins >= 10 && s.status === 'open' ? ' late' : ''), 'data-since': s.created_at }, mins + ' min')),
        h('div', { class: 'small muted' }, `${timeOf(s.created_at)} · ${s.staff_name || ''}${s.pending ? ' · not sent yet' : ''}`),
        h('ul', null, s.lines.map((l) => h('li', null, h('b', null, l.qty + ' × '), l.name,
          l.kind === 'deal' ? h('span', { class: 'add' }, (l.components || []).map((id) => (itemById(id) || {}).name).filter(Boolean).join(', ')) : null,
          (l.addons || []).map((a) => h('span', { class: 'add' }, '+ ' + a.name)),
          l.note ? h('span', { class: 'note' }, l.note) : null))),
        s.status === 'open' ? h('button', { class: 'btn good big block', onclick: () => setStatus(s, 'ready') }, 'Ready') : null,
        s.status === 'ready' ? h('div', { class: 'grid2' },
          h('button', { class: 'btn', onclick: () => setStatus(s, 'open') }, 'Back'),
          h('button', { class: 'btn primary', onclick: () => setStatus(s, 'collected') }, 'Collected')) : null,
        s.status === 'collected' ? h('button', { class: 'btn small', onclick: () => setStatus(s, 'ready') }, 'Undo collected') : null);
    };
    const open = col('open');
    const ready = col('ready');
    const done = col('collected').reverse().slice(0, 12);
    queueRoot.replaceChildren(
      h('div', { class: 'row', style: { marginBottom: '10px' } },
        h('h2', { class: 'grow', style: { margin: 0 } }, 'Order queue'),
        h('button', { class: 'btn small' + (dev.sound ? ' on' : ''), onclick: () => { dev.sound = !dev.sound; saveDev(); if (dev.sound) beep(); drawQueue(); } }, dev.sound ? 'Sound on' : 'Sound off')),
      h('div', { class: 'qcols' },
        h('div', null, h('h3', null, `Waiting (${open.length})`), open.length ? open.map(card) : h('p', { class: 'muted' }, 'No orders waiting.')),
        h('div', null, h('h3', null, `Ready to collect (${ready.length})`), ready.map(card)),
        h('div', null, h('h3', null, 'Collected (last 15 min)'), done.map(card))));
  }
  // The queue also asks the laptop every 20 seconds, in case a live update was missed
  // (a phone that slept, or Wi-Fi that dropped for a moment).
  setInterval(() => { if (S.token && S.view === 'queue' && !document.hidden) refreshQueue(); }, 20000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && S.token && S.view === 'queue') refreshQueue(); });
  setInterval(() => {
    document.querySelectorAll('.wait[data-since]').forEach((el) => {
      const m = minsSince(el.dataset.since);
      el.textContent = m + ' min';
    });
  }, 15000);

  // ======================================================================
  // SALES LIST
  // ======================================================================
  function viewSales(root) {
    const page = h('div', { class: 'page' });
    root.append(page);
    const date = h('input', { type: 'date', value: S.salesDate || localDate(), style: { maxWidth: '200px' } });
    const find = h('input', { type: 'search', placeholder: 'Order no, name or item', style: { maxWidth: '260px' } });
    const list = h('div');
    let rows = [];
    const draw = () => {
      const q = find.value.trim().toLowerCase();
      const pend = date.value === localDate() ? S.localSales.filter((s) => S.outbox.some((o) => o.kind === 'sale' && o.body.id === s.id)) : [];
      const all = [...pend, ...rows].filter((s) => !q || String(orderLabel(s)).toLowerCase() === q || (s.customer_name || '').toLowerCase().includes(q)
        || s.lines.some((l) => l.name.toLowerCase().includes(q)) || String(s.invoice_no) === q);
      if (!all.length) { list.replaceChildren(h('p', { class: 'muted' }, 'No sales.')); return; }
      list.replaceChildren(h('div', { class: 'list' }, all.map((s) => h('div', { class: 'li click', onclick: () => receiptDialog(s) },
        h('div', { style: { fontSize: '1.4em', fontWeight: 800, minWidth: '54px' } }, orderLabel(s)),
        h('div', { class: 'grow' },
          h('div', null, s.lines.map((l) => `${l.qty} ${l.name}`).join(', ')),
          h('div', { class: 'small muted' }, `${timeOf(s.created_at)} · ${s.staff_name || ''} · ${s.payment_method}${s.customer_name ? ' · ' + s.customer_name : ''}`)),
        h('div', { class: 'right' },
          h('div', { class: 'num', style: { fontWeight: 700, textDecoration: s.refunded ? 'line-through' : 'none' } }, money(s.total)),
          s.refunded ? h('span', { class: 'chip bad' }, 'refunded') : s.pending ? h('span', { class: 'chip warn' }, 'not sent') : h('span', { class: 'chip' }, s.status))))));
    };
    const load = async () => {
      S.salesDate = date.value;
      list.replaceChildren(h('p', { class: 'muted' }, 'Loading...'));
      try { rows = await api('GET', `/api/sales?from=${date.value}&to=${date.value}`); } catch (e) { rows = []; list.replaceChildren(h('div', { class: 'badbox' }, e.message)); }
      draw();
    };
    date.addEventListener('change', load);
    find.addEventListener('input', draw);
    page.append(h('div', { class: 'row', style: { marginBottom: '12px' } }, h('h2', { class: 'grow', style: { margin: 0 } }, 'Sales'), date, find),
      staleDay() ? staleDayBox(staleDay()) : null,
      S.failed.length ? h('div', { class: 'badbox' }, `${S.failed.length} sale(s) taken offline were refused by the laptop. `,
        h('button', { class: 'btn small', onclick: showFailed }, 'Show')) : null,
      list);
    load();
  }
  function showFailed() {
    modal((box, close) => {
      box.append(head('Sales the laptop refused', close),
        h('p', { class: 'muted' }, 'These were kept on this device. Check them, enter them again if needed, then clear the list.'),
        h('div', { class: 'list' }, S.failed.map((f) => h('div', { class: 'li' }, h('div', { class: 'grow' },
          h('div', null, f.op.kind === 'sale' ? `${f.op.body.order_label || ''} ${f.op.body.lines.map((l) => l.qty + ' ' + l.name).join(', ')}` : `${f.op.kind} ${f.op.id}`),
          h('div', { class: 'small muted' }, `${new Date(f.at).toLocaleString()} · ${f.error}`))))),
        h('button', { class: 'btn danger block', style: { marginTop: '12px' }, onclick: async () => {
          if (!(await confirmBox('Clear this list?'))) return;
          S.failed = []; LS.set('failed', []); close(); show('sales');
        } }, 'Clear list'));
    });
  }

  // ======================================================================
  // REPORTS
  // ======================================================================
  function statBox(k, v, sub) { return h('div', { class: 'stat' }, h('div', { class: 'k' }, k), h('div', { class: 'v num' }, v), sub ? h('div', { class: 'small muted' }, sub) : null); }
  function bestTable(best) {
    if (!best.length) return h('p', { class: 'muted' }, 'No sales yet.');
    const max = Math.max(...best.map((b) => b.qty));
    return h('div', { class: 'tablewrap' }, h('table', null,
      h('tr', null, h('th', null, 'Item'), h('th', { class: 'r' }, 'Sold'), h('th', { style: { width: '35%' } }), h('th', { class: 'r' }, 'Takings')),
      best.map((b) => h('tr', null, h('td', null, b.name, b.kind === 'deal' ? h('span', { class: 'chip', style: { marginLeft: '6px' } }, 'deal') : null),
        h('td', { class: 'r num' }, b.qty), h('td', null, h('div', { class: 'bar', style: { width: (b.qty / max) * 100 + '%' } })), h('td', { class: 'r num' }, money(b.amount))))));
  }
  function taxTable(taxes) {
    const tn = settings().tax_name || 'Tax';
    if (!taxes.length) return h('p', { class: 'muted' }, 'No sales yet.');
    return h('div', { class: 'tablewrap' }, h('table', null,
      h('tr', null, h('th', null, `${tn} rate`), h('th', { class: 'r' }, `Sales incl. ${tn}`), h('th', { class: 'r' }, tn), h('th', { class: 'r' }, `Sales excl. ${tn}`)),
      taxes.map((t) => h('tr', null, h('td', null, t.rate + '%'), h('td', { class: 'r num' }, money(t.gross)), h('td', { class: 'r num' }, money(t.tax)), h('td', { class: 'r num' }, money(t.net)))),
      taxes.length > 1 ? h('tr', null, h('th', null, 'Total'), h('th', { class: 'r num' }, money(taxes.reduce((s, t) => s + t.gross, 0))),
        h('th', { class: 'r num' }, money(taxes.reduce((s, t) => s + t.tax, 0))), h('th', { class: 'r num' }, money(taxes.reduce((s, t) => s + t.net, 0)))) : null));
  }
  function summaryBlock(sum, expected) {
    return [
      h('div', { class: 'stats' },
        statBox('Takings', money(sum.total), `${sum.orders} orders`),
        statBox('Average order', money(sum.average)),
        statBox('Cash', money(sum.by_method.cash), `${sum.count_by_method.cash || 0} sales`),
        statBox('Card', money(sum.by_method.card), `${sum.count_by_method.card || 0} sales`),
        statBox('Mobile pay', money(sum.by_method.mobile), `${sum.count_by_method.mobile || 0} sales`),
        statBox('Refunds', money(sum.refund_total), `${sum.refunds} refunded`),
        statBox('Discounts given', money(sum.discounts)),
        sum.card_fees ? statBox('Card fees', money(sum.card_fees), `on ${sum.card_fee_count} card sales, in the card total`) : null,
        expected != null ? statBox('Cash that should be in the box', money(expected), 'float + cash sales') : null),
    ];
  }
  function periodPresets(set) {
    const today = new Date();
    const d = (x) => localDate(x);
    const mon = new Date(today); mon.setDate(today.getDate() - ((today.getDay() + 6) % 7));
    const first = new Date(today.getFullYear(), today.getMonth(), 1);
    const lastMonthStart = new Date(today.getFullYear(), today.getMonth() - 1, 1);
    const lastMonthEnd = new Date(today.getFullYear(), today.getMonth(), 0);
    const ago = (n) => { const x = new Date(today); x.setDate(x.getDate() - n); return x; };
    return h('div', { class: 'chipset' },
      h('button', { class: 'btn small', onclick: () => set(d(mon), d(today), 'day') }, 'This week'),
      h('button', { class: 'btn small', onclick: () => set(d(ago(6)), d(today), 'day') }, 'Last 7 days'),
      h('button', { class: 'btn small', onclick: () => set(d(first), d(today), 'day') }, 'This month'),
      h('button', { class: 'btn small', onclick: () => set(d(lastMonthStart), d(lastMonthEnd), 'day') }, 'Last month'),
      h('button', { class: 'btn small', onclick: () => set(d(ago(7 * 12)), d(today), 'week') }, 'Weekly, 12 weeks'),
      h('button', { class: 'btn small', onclick: () => set(`${today.getFullYear()}-01-01`, d(today), 'month') }, 'Monthly, this year'));
  }
  function viewReports(root) {
    const page = h('div', { class: 'page' });
    root.append(page);
    const tab = S.reportTab || 'today';
    const tabs = [['today', 'Today'], ['period', 'Weekly & monthly'], ['events', 'Events'], ['tax', 'Tax summary'], ['export', 'Export']];
    const body = h('div');
    page.append(h('div', { class: 'tabs' }, tabs.map(([k, l]) => h('button', { class: 'btn' + (tab === k ? ' on' : ''), onclick: () => { S.reportTab = k; show('reports'); } }, l))), body);
    S.rangeFrom = S.rangeFrom || localDate(new Date(Date.now() - 6 * 86400000));
    S.rangeTo = S.rangeTo || localDate();
    S.rangeGroup = S.rangeGroup || 'day';
    const rangeForm = (onChange, withGroup) => {
      const from = h('input', { type: 'date', value: S.rangeFrom });
      const to = h('input', { type: 'date', value: S.rangeTo });
      const group = h('select', null, ['day', 'week', 'month'].map((g) => h('option', { value: g, selected: S.rangeGroup === g }, 'By ' + g)));
      const apply = () => { S.rangeFrom = from.value; S.rangeTo = to.value; S.rangeGroup = group.value; onChange(); };
      [from, to, group].forEach((x) => x.addEventListener('change', apply));
      return h('div', { class: 'card' },
        h('div', { class: 'grid3' }, h('div', null, h('label', null, 'From'), from), h('div', null, h('label', null, 'To'), to), withGroup ? h('div', null, h('label', null, 'Group'), group) : h('div')),
        h('div', { style: { marginTop: '10px' } }, periodPresets((f, t, g) => { from.value = f; to.value = t; group.value = g; apply(); })));
    };

    if (tab === 'today') {
      (async () => {
        let r;
        try { r = await api('GET', '/api/day'); } catch (e) { body.append(h('div', { class: 'badbox' }, e.message)); return; }
        if (!r) { body.append(h('p', { class: 'muted' }, 'No sales yet. The day starts with the first sale.')); return; }
        const ev = r.event;
        const stale = staleDay(r.day);
        body.append(
          h('h2', null, (r.day.closed_at ? 'Last selling day: ' : stale ? 'Open selling day: ' : 'Today: ') + niceDate(r.day.business_date) + (ev ? ' · ' + ev.name : '')),
          r.day.closed_at ? h('div', { class: 'warnbox' }, 'This day is closed. A new day starts with the next sale.')
            : stale ? staleDayBox(stale) : h('p', { class: 'muted small' }, 'Updates live with each sale.'),
          stale ? h('p', { class: 'muted small' }, 'For the sales of one date, use Weekly & monthly and pick that date.') : null,
          ...summaryBlock(r.summary, r.expected_cash),
          h('div', { class: 'section-title' }, h('h3', null, 'Best sellers')), bestTable(r.summary.best),
          h('div', { class: 'section-title' }, h('h3', null, 'Tax')), taxTable(r.summary.taxes));
      })();
    } else if (tab === 'period') {
      const out = h('div');
      const load = async () => {
        out.replaceChildren(h('p', { class: 'muted' }, 'Loading...'));
        try {
          const r = await api('GET', `/api/reports/period?from=${S.rangeFrom}&to=${S.rangeTo}&group=${S.rangeGroup}`);
          const label = (p) => S.rangeGroup === 'month' ? new Date(p + '-15').toLocaleDateString(undefined, { month: 'long', year: 'numeric' })
            : S.rangeGroup === 'week' ? 'Week of ' + niceDate(p) : niceDate(p);
          out.replaceChildren(...summaryBlock(r.summary),
            h('div', { class: 'section-title' }, h('h3', null, 'Totals')),
            r.rows.length ? h('div', { class: 'tablewrap' }, h('table', null,
              h('tr', null, ['Period', 'Days', 'Orders', 'Takings', 'Cash', 'Card', 'Mobile', 'Refunds', 'Costs'].map((x, i) => h('th', { class: i ? 'r' : '' }, x))),
              r.rows.map((x) => h('tr', null, h('td', null, label(x.period)), h('td', { class: 'r' }, x.days), h('td', { class: 'r' }, x.orders),
                ...[x.total, x.cash, x.card, x.mobile, x.refunds, x.costs].map((v) => h('td', { class: 'r num' }, money(v))))))) : h('p', { class: 'muted' }, 'No sales in this period.'),
            h('div', { class: 'section-title' }, h('h3', null, 'Best sellers')), bestTable(r.summary.best));
        } catch (e) { out.replaceChildren(h('div', { class: 'badbox' }, e.message)); }
      };
      body.append(rangeForm(load, true), h('div', { style: { height: '12px' } }), out);
      load();
    } else if (tab === 'events') {
      const out = h('div');
      const load = async () => {
        try {
          const rows = await api('GET', `/api/reports/events?from=${S.rangeFrom}&to=${S.rangeTo}`);
          out.replaceChildren(rows.length ? h('div', { class: 'tablewrap' }, h('table', null,
            h('tr', null, ['Event', 'Days', 'Orders', 'Takings', 'Avg per day', settings().tax_name || 'Tax', 'Costs', 'Profit'].map((x, i) => h('th', { class: i ? 'r' : '' }, x))),
            rows.map((x) => h('tr', null, h('td', null, x.name, x.location ? h('div', { class: 'small muted' }, x.location) : null), h('td', { class: 'r' }, x.days), h('td', { class: 'r' }, x.orders),
              ...[x.total, x.average_per_day, x.tax, x.costs].map((v) => h('td', { class: 'r num' }, money(v))),
              h('td', { class: 'r num', style: { fontWeight: 700, color: x.profit < 0 ? 'var(--bad)' : 'var(--good)' } }, money(x.profit)))))) : h('p', { class: 'muted' }, 'No sales in this period.'),
          h('p', { class: 'small muted' }, `Profit is takings without ${settings().tax_name || 'tax'}, minus the costs you entered for each day (pitch fee, fuel, ingredients). Add costs under Day.`));
        } catch (e) { out.replaceChildren(h('div', { class: 'badbox' }, e.message)); }
      };
      body.append(rangeForm(load, false), h('div', { style: { height: '12px' } }), out);
      load();
    } else if (tab === 'tax') {
      const out = h('div');
      const load = async () => {
        try {
          const r = await api('GET', `/api/reports/period?from=${S.rangeFrom}&to=${S.rangeTo}&group=month`);
          out.replaceChildren(h('h3', null, `${settings().tax_name || 'Tax'} per rate, ${niceDate(S.rangeFrom)} to ${niceDate(S.rangeTo)}`), taxTable(r.summary.taxes),
            h('p', { class: 'small muted' }, 'Refunded sales are left out. Discounts are shared across the tax rates of the items in each order.'));
        } catch (e) { out.replaceChildren(h('div', { class: 'badbox' }, e.message)); }
      };
      body.append(rangeForm(load, false), h('div', { style: { height: '12px' } }), out);
      load();
    } else {
      const dl = (fmt, what) => {
        const url = `/api/export.${fmt}?from=${S.rangeFrom}&to=${S.rangeTo}&what=${what || ''}&token=${encodeURIComponent(S.token)}`;
        const a = h('a', { href: url, download: '' });
        document.body.append(a); a.click(); a.remove();
      };
      body.append(rangeForm(() => {}, false),
        h('div', { class: 'card' },
          h('h3', null, 'Excel'),
          h('p', { class: 'muted' }, 'One file with three sheets: sales, items sold and the tax summary.'),
          h('button', { class: 'btn primary', onclick: () => dl('xlsx') }, 'Download Excel file'),
          h('h3', { style: { marginTop: '18px' } }, 'CSV'),
          h('div', { class: 'chipset' },
            h('button', { class: 'btn', onclick: () => dl('csv', 'sales') }, 'Sales CSV'),
            h('button', { class: 'btn', onclick: () => dl('csv', 'lines') }, 'Items sold CSV'),
            h('button', { class: 'btn', onclick: () => dl('csv', 'tax') }, 'Tax summary CSV'))));
    }
  }

  // ======================================================================
  // SELLING DAY: open, costs, close with cash count
  // ======================================================================
  function eventSelect(value) {
    return h('select', null, h('option', { value: '' }, 'No event'),
      (S.data.events || []).filter((e) => e.active || e.id === value).map((e) => h('option', { value: e.id, selected: e.id === value }, e.name + (e.location ? ' (' + e.location + ')' : ''))));
  }
  function editEvent(ev) {
    ev = ev || {};
    modal((box, close) => {
      const name = h('input', { value: ev.name || '', placeholder: 'e.g. Saturday farmers market', 'data-field': 'name', maxlength: 60 });
      const loc = h('input', { value: ev.location || '', placeholder: 'Place', 'data-field': 'location', maxlength: 80 });
      const notes = h('textarea', { value: ev.notes || '', 'data-field': 'notes', maxlength: 300 });
      box.append(head(ev.id ? 'Edit event' : 'New event or location', close),
        h('label', null, 'Name'), name, h('label', null, 'Location'), loc, h('label', null, 'Notes'), notes,
        h('button', { type: 'button', class: 'btn primary big block', style: { marginTop: '12px' }, onclick: async () => {
          const r = await guard(() => api('POST', '/api/events' + (ev.id ? '/' + ev.id : ''), { name: name.value, location: loc.value, notes: notes.value }), 'Saved');
          if (r) { close(); await loadBoot(); show('day'); }
        } }, 'Save'));
    });
  }
  function cashCounter(onTotal) {
    const denoms = [10000, 5000, 2000, 1000, 500, 200, 100, 50, 20, 10, 5];
    const inputs = denoms.map((d) => h('input', { type: 'number', inputmode: 'numeric', min: 0, placeholder: '0', style: { minHeight: '40px' } }));
    const totalEl = h('b', { class: 'num' }, money(0));
    const calc = () => {
      const t = denoms.reduce((s, d, i) => s + d * (Number(inputs[i].value) || 0), 0);
      totalEl.textContent = money(t);
      onTotal(t);
    };
    inputs.forEach((i) => i.addEventListener('input', calc));
    return h('div', null,
      h('div', { class: 'grid3' }, denoms.map((d, i) => h('div', null, h('label', null, money(d) + ' ×'), inputs[i]))),
      h('p', null, 'Counted: ', totalEl));
  }
  function viewDay(root) {
    const page = h('div', { class: 'page' });
    root.append(page);
    (async () => {
      let r = null;
      try { r = await api('GET', '/api/day'); } catch (e) { page.append(h('div', { class: 'badbox' }, e.message)); return; }
      const open = r && !r.day.closed_at ? r : null;
      if (!open) {
        const ev = eventSelect(S.data.settings.last_event_id ? Number(S.data.settings.last_event_id) : null);
        const float = h('input', { inputmode: 'decimal', placeholder: '0.00', 'data-field': 'opening_float' });
        page.append(h('div', { class: 'card' },
          h('h2', null, 'Start a selling day'),
          h('p', { class: 'muted' }, 'Order numbers start again from 1. If you skip this, the day opens by itself with the first sale.'),
          h('label', null, 'Event or location'), h('div', { class: 'row' }, h('div', { class: 'grow' }, ev), h('button', { class: 'btn', onclick: () => editEvent() }, 'New')),
          h('label', null, 'Cash float in the box at the start'), float,
          h('div', { class: 'row', style: { marginTop: '12px' } },
            h('button', { class: 'btn primary big grow', onclick: async () => {
              const ok = await guard(() => api('POST', '/api/day/open', { event_id: ev.value || null, opening_float: C.parseMoney(float.value) || 0 }), 'Day opened');
              if (ok) { await loadBoot(); show('day'); }
            } }, 'Open day'),
            h('button', { class: 'btn big', onclick: () => { S.menuTab = 'stock'; show('menu'); } }, 'Set starting stock'))));
      } else {
        const d = open.day;
        const ev = eventSelect(d.event_id);
        const float = h('input', { inputmode: 'decimal', value: moneyInput(d.opening_float), 'data-field': 'opening_float' });
        const saveDay = () => guard(() => api('POST', '/api/day/update', { event_id: ev.value || null, opening_float: C.parseMoney(float.value) || 0 }), 'Saved');
        ev.addEventListener('change', saveDay);
        float.addEventListener('change', saveDay);
        const costDesc = h('input', { placeholder: 'e.g. Pitch fee', 'data-field': 'description', maxlength: 80 });
        const costAmt = h('input', { inputmode: 'decimal', placeholder: '0.00', 'data-field': 'amount' });
        const counted = h('input', { inputmode: 'decimal', placeholder: '0.00', 'data-field': 'counted_cash' });
        const note = h('input', { placeholder: 'Note (optional)', 'data-field': 'note', maxlength: 300 });
        const diffEl = h('div');
        const showDiff = () => {
          const c = C.parseMoney(counted.value);
          if (!Number.isFinite(c)) { diffEl.replaceChildren(); return; }
          const diff = c - open.expected_cash;
          diffEl.replaceChildren(h('div', { class: diff === 0 ? 'goodbox' : 'warnbox' },
            diff === 0 ? 'The cash matches.' : diff > 0 ? `${money(diff)} more than expected.` : `${money(-diff)} less than expected.`));
        };
        counted.addEventListener('input', showDiff);
        const counter = h('div', { class: 'hidden' }, cashCounter((t) => { counted.value = moneyInput(t); showDiff(); }));
        const s = open.summary;
        page.append(
          h('div', { class: 'card' },
            h('h2', null, 'Selling day ' + niceDate(d.business_date)),
            h('p', { class: 'muted' }, `Opened ${timeOf(d.opened_at)} by ${d.opened_by || ''}. Next order number: ${d.next_order_no}.`),
            staleDay(d) ? staleDayBox(d, { goTo: false }) : null,
            h('div', { class: 'grid2' },
              h('div', null, h('label', null, 'Event or location'), h('div', { class: 'row' }, h('div', { class: 'grow' }, ev), h('button', { class: 'btn', onclick: () => editEvent() }, 'New'))),
              h('div', null, h('label', null, 'Cash float at the start'), float))),
          h('div', { class: 'card' },
            h('h3', null, 'Costs for this day'),
            open.costs.length ? h('div', { class: 'list' }, open.costs.map((c) => h('div', { class: 'li' }, h('div', { class: 'grow' }, c.description), h('b', { class: 'num' }, money(c.amount)),
              h('button', { class: 'btn small danger', onclick: async () => {
                if (!(await confirmBox(`Delete cost "${c.description}"?`, { ok: 'Delete' }))) return;
                if (await guard(() => api('DELETE', '/api/costs/' + c.id))) show('day');
              } }, 'Delete')))) : h('p', { class: 'muted' }, 'No costs yet.'),
            h('div', { class: 'chipset', style: { marginTop: '10px' } }, ['Pitch fee', 'Fuel', 'Ingredients', 'Packaging'].map((x) => h('button', { class: 'btn small', onclick: () => { costDesc.value = x; costAmt.focus(); } }, x))),
            h('div', { class: 'row', style: { marginTop: '8px' } }, h('div', { class: 'grow' }, costDesc), h('div', { style: { width: '120px' } }, costAmt),
              h('button', { class: 'btn primary', onclick: async () => {
                if (await guard(() => api('POST', '/api/costs', { description: costDesc.value, amount: C.parseMoney(costAmt.value) }), 'Cost added')) show('day');
              } }, 'Add'))),
          h('div', { class: 'card' },
            h('h3', null, 'Close the day'),
            ...summaryBlock(s, open.expected_cash),
            h('label', null, 'Cash counted in the box'),
            h('div', { class: 'row' }, h('div', { class: 'grow' }, counted), h('button', { class: 'btn', onclick: () => counter.classList.toggle('hidden') }, 'Count notes and coins')),
            counter, diffEl, h('label', null, 'Note'), note,
            h('p', { class: 'small muted' }, 'Check the card total against your card reader\'s own end-of-day report. Closing saves the leftover stock counts and makes a backup.'),
            h('button', { class: 'btn primary big block', onclick: async () => {
              const c = C.parseMoney(counted.value);
              if (!Number.isFinite(c)) { toast('Enter the cash you counted', 'bad'); return; }
              if (!(await confirmBox('Close the selling day?', { ok: 'Close day', danger: false, detail: 'Open orders are marked collected and the next sale starts at order number 1.' }))) return;
              const res = await guard(() => api('POST', '/api/day/close', { counted_cash: c, note: note.value }));
              if (res) { await loadBoot(); dayReportDialog(res.report, res.backup); show('day'); }
            } }, 'Close day')));
      }
      // past days
      let days = [];
      try { days = await api('GET', '/api/days?limit=60'); } catch (_) { /* ignore */ }
      const closed = days.filter((x) => x.closed_at);
      page.append(h('div', { class: 'section-title' }, h('h3', null, 'Past days')),
        closed.length ? h('div', { class: 'list' }, closed.map((x) => h('div', { class: 'li click', onclick: async () => {
          const rep = await guard(() => api('GET', '/api/day/' + x.id));
          if (rep) dayReportDialog(rep);
        } }, h('div', { class: 'grow' }, h('div', null, niceDate(x.business_date)), h('div', { class: 'small muted' }, (x.event_name || 'No event') + ` · ${x.orders} orders`)),
        h('div', { class: 'right' }, h('div', { class: 'num', style: { fontWeight: 700 } }, money(x.total)),
          x.cash_difference ? h('span', { class: 'chip warn' }, `cash ${x.cash_difference > 0 ? '+' : ''}${money(x.cash_difference)}`) : h('span', { class: 'chip good' }, 'cash ok'))))) : h('p', { class: 'muted' }, 'No closed days yet.'));
    })();
  }
  function dayReportDialog(rep, backup) {
    modal((box, close) => {
      const d = rep.day;
      const left = d.leftovers || [];
      const span = rep.first_sale_date && rep.last_sale_date && rep.first_sale_date !== rep.last_sale_date;
      box.append(head('Day report ' + niceDate(d.business_date), close),
        span ? h('p', { class: 'muted' }, `This day was open from ${niceDate(rep.first_sale_date)} to ${niceDate(rep.last_sale_date)}, and the report covers the sales of all those dates.`) : null,
        rep.event ? h('p', null, 'Event: ', h('b', null, rep.event.name)) : null,
        backup ? (backup.error ? h('div', { class: 'badbox' }, 'Backup failed: ' + backup.error) : h('div', { class: backup.warning ? 'warnbox' : 'goodbox' }, backup.warning || 'Backup saved: ' + backup.file)) : null,
        ...summaryBlock(rep.summary),
        d.closed_at ? h('div', { class: 'card', style: { marginTop: '12px' } },
          h('div', { class: 'totrow' }, h('span', null, 'Float at start'), h('span', { class: 'num' }, money(d.opening_float))),
          h('div', { class: 'totrow' }, h('span', null, 'Expected cash'), h('span', { class: 'num' }, money(d.expected_cash))),
          h('div', { class: 'totrow' }, h('span', null, 'Counted cash'), h('span', { class: 'num' }, money(d.counted_cash))),
          h('div', { class: 'totrow', style: { fontWeight: 800 } }, h('span', null, 'Difference'), h('span', { class: 'num' }, money(d.cash_difference))),
          d.close_note ? h('p', { class: 'muted' }, d.close_note) : null,
          h('p', { class: 'small muted' }, `Closed ${new Date(d.closed_at).toLocaleString()} by ${d.closed_by || ''}`)) : null,
        rep.costs.length ? [h('h3', { style: { marginTop: '14px' } }, 'Costs'), h('table', null, rep.costs.map((c) => h('tr', null, h('td', null, c.description), h('td', { class: 'r num' }, money(c.amount)))))] : null,
        left.length ? [h('h3', { style: { marginTop: '14px' } }, 'Leftover stock'), h('table', null,
          h('tr', null, h('th', null, 'Item'), h('th', { class: 'r' }, 'Start'), h('th', { class: 'r' }, 'Sold'), h('th', { class: 'r' }, 'Left')),
          left.map((x) => h('tr', null, h('td', null, x.name), h('td', { class: 'r' }, x.start_stock), h('td', { class: 'r' }, x.start_stock - x.stock), h('td', { class: 'r' }, x.stock))))] : null,
        h('h3', { style: { marginTop: '14px' } }, 'Best sellers'), bestTable(rep.summary.best),
        h('h3', { style: { marginTop: '14px' } }, 'Tax'), taxTable(rep.summary.taxes));
    }, { cls: 'wide' });
  }

  // ======================================================================
  // MENU: items, add-ons, deals, saved menus, stock
  // ======================================================================
  function viewMenu(root) {
    const page = h('div', { class: 'page' });
    root.append(page);
    const tab = S.menuTab || 'items';
    const tabs = [['items', 'Items'], ['addons', 'Add-ons'], ['deals', 'Meal deals'], ['menus', 'Saved menus'], ['stock', 'Stock']];
    page.append(h('div', { class: 'tabs' }, tabs.map(([k, l]) => h('button', { class: 'btn' + (tab === k ? ' on' : ''), onclick: () => { S.menuTab = k; show('menu'); } }, l))));
    const d = S.data;
    const activeMenu = d.menus.find((m) => m.id === Number(d.settings.active_menu_id || 0));
    if (tab === 'items') {
      const q = h('input', { type: 'search', placeholder: 'Find an item', value: S.menuFind || '' });
      const list = h('div');
      const draw = () => {
        S.menuFind = q.value;
        const f = q.value.trim().toLowerCase();
        const items = d.items.filter((i) => i.active && (!f || i.name.toLowerCase().includes(f) || (i.barcode || '').includes(f)));
        list.replaceChildren(items.length ? h('div', { class: 'list' }, items.map((i) => h('div', { class: 'li' },
          h('div', { class: 'thumb', style: i.has_photo ? { backgroundImage: `url(/api/photo/${i.id}?v=${i.photo_v})` } : {} }),
          h('div', { class: 'grow click', style: { cursor: 'pointer' }, onclick: () => editItem(i) },
            h('div', { style: { fontWeight: 600 } }, i.name),
            h('div', { class: 'small muted' }, [i.category, money(i.price), i.barcode ? 'code ' + i.barcode : null, i.track_stock ? `${i.stock} in stock` : null, i.allergens.length ? i.allergens.join(', ') : null].filter(Boolean).join(' · '))),
          h('button', { class: 'btn small' + (i.sold_out ? ' danger' : ''), onclick: () => guard(() => api('POST', `/api/items/${i.id}/soldout`, { sold_out: !i.sold_out })) }, i.sold_out ? 'Sold out' : 'Available')))) : h('p', { class: 'muted' }, 'No items.'));
      };
      q.addEventListener('input', draw);
      page.append(h('div', { class: 'row', style: { marginBottom: '10px' } }, h('div', { class: 'grow' }, q), h('button', { class: 'btn primary', onclick: () => editItem(null) }, 'Add item')),
        activeMenu ? h('p', { class: 'small muted' }, `The order screen shows the "${activeMenu.name}" menu. Change it under Saved menus.`) : null, list);
      draw();
    } else if (tab === 'addons') {
      page.append(h('div', { class: 'row', style: { marginBottom: '10px' } }, h('p', { class: 'muted grow', style: { margin: 0 } }, 'Extras with their own price. Pick them by tapping an item in the order.'),
        h('button', { class: 'btn primary', onclick: () => editAddon(null) }, 'Add add-on')),
      d.addons.length ? h('div', { class: 'list' }, d.addons.map((a) => h('div', { class: 'li click', onclick: () => editAddon(a) },
        h('div', { class: 'grow' }, h('div', { style: { fontWeight: 600 } }, a.name, a.active ? null : h('span', { class: 'chip', style: { marginLeft: '6px' } }, 'hidden')),
          h('div', { class: 'small muted' }, a.categories.length ? 'For ' + a.categories.join(', ') : 'For all items')),
        h('b', { class: 'num' }, '+' + money(a.price))))) : h('p', { class: 'muted' }, 'No add-ons yet.'));
    } else if (tab === 'deals') {
      const deals = d.deals.filter((x) => x.active);
      page.append(h('div', { class: 'row', style: { marginBottom: '10px' } }, h('p', { class: 'muted grow', style: { margin: 0 } }, 'A set of items sold together at one price.'),
        h('button', { class: 'btn primary', onclick: () => editDeal(null) }, 'Add meal deal')),
      deals.length ? h('div', { class: 'list' }, deals.map((x) => h('div', { class: 'li' },
        h('div', { class: 'grow', style: { cursor: 'pointer' }, onclick: () => editDeal(x) }, h('div', { style: { fontWeight: 600 } }, x.name),
          h('div', { class: 'small muted' }, x.item_ids.map((id) => (itemById(id) || {}).name || '?').join(' + '))),
        h('b', { class: 'num' }, money(x.price)),
        h('button', { class: 'btn small' + (x.sold_out ? ' danger' : ''), onclick: () => guard(() => api('POST', `/api/deals/${x.id}/soldout`, { sold_out: !x.sold_out })) }, x.sold_out ? 'Sold out' : 'Available')))) : h('p', { class: 'muted' }, 'No meal deals yet.'));
    } else if (tab === 'menus') {
      const useMenu = (id) => guard(() => api('POST', `/api/menus/${id}/activate`), 'Menu switched');
      page.append(h('div', { class: 'row', style: { marginBottom: '10px' } }, h('p', { class: 'muted grow', style: { margin: 0 } }, 'Save a menu for each kind of event and switch with one tap.'),
        h('button', { class: 'btn primary', onclick: () => editMenu(null) }, 'New menu')),
      h('div', { class: 'list' },
        h('div', { class: 'li' }, h('div', { class: 'grow' }, h('div', { style: { fontWeight: 600 } }, 'All items'), h('div', { class: 'small muted' }, 'Every item and meal deal')),
          !activeMenu ? h('span', { class: 'chip good' }, 'in use') : h('button', { class: 'btn small primary', onclick: () => useMenu(0) }, 'Use')),
        d.menus.map((m) => h('div', { class: 'li' },
          h('div', { class: 'grow', style: { cursor: 'pointer' }, onclick: () => editMenu(m) }, h('div', { style: { fontWeight: 600 } }, m.name),
            h('div', { class: 'small muted' }, `${m.item_ids.length} items, ${m.deal_ids.length} deals · tap to edit`)),
          activeMenu && activeMenu.id === m.id ? h('span', { class: 'chip good' }, 'in use') : h('button', { class: 'btn small primary', onclick: () => useMenu(m.id) }, 'Use')))));
    } else if (tab === 'stock') {
      const rows = d.items.filter((i) => i.active).map((i) => ({ i, track: h('input', { type: 'checkbox', checked: i.track_stock }),
        stock: h('input', { type: 'number', inputmode: 'numeric', value: i.stock, style: { minHeight: '40px', maxWidth: '90px' } }),
        low: h('input', { type: 'number', inputmode: 'numeric', value: i.low_stock, style: { minHeight: '40px', maxWidth: '80px' } }) }));
      page.append(
        h('p', { class: 'muted' }, 'Tick the items that can run out and type how many you have, for example 80 burger buns. The count goes down with each sale. You get a warning when it is low, and the item shows sold out at zero.'),
        h('div', { class: 'tablewrap' }, h('table', null,
          h('tr', null, h('th', null, 'Track'), h('th', null, 'Item'), h('th', null, 'Count now'), h('th', null, 'Warn at'), h('th', { class: 'r' }, 'Sold since count')),
          rows.map((r) => h('tr', null, h('td', null, r.track), h('td', null, r.i.name), h('td', null, r.stock), h('td', null, r.low),
            h('td', { class: 'r' }, r.i.track_stock ? Math.max(0, r.i.start_stock - r.i.stock) : ''))))),
        h('button', { type: 'button', class: 'btn primary big block', style: { marginTop: '12px' }, onclick: async () => {
          const items = rows.map((r) => ({ id: r.i.id, track_stock: r.track.checked, stock: Number(r.stock.value) || 0, low_stock: Number(r.low.value) || 0 }));
          if (await guard(() => api('POST', '/api/stock', { items }), 'Stock counts saved')) { await loadBoot(); show('menu'); }
        } }, 'Save stock counts'),
        h('p', { class: 'small muted' }, 'Saving sets these as the starting counts. The leftover counts are kept with each closed day under Day.'));
    }
  }

  function resizePhoto(file) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => {
        const max = 360;
        const scale = Math.min(1, max / Math.max(img.width, img.height));
        const c = document.createElement('canvas');
        c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url);
        resolve(c.toDataURL('image/jpeg', 0.8));
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not read that picture.')); };
      img.src = url;
    });
  }

  function editItem(item) {
    const it = item || { name: '', price: 0, category: categories()[0] || 'food', barcode: '', allergens: [], tax_rate: null, track_stock: false, stock: 0, low_stock: 5, sold_out: false };
    modal((box, close) => {
      const name = h('input', { value: it.name, placeholder: 'e.g. Cheese scone', 'data-field': 'name', maxlength: 60 });
      const price = h('input', { inputmode: 'decimal', value: item ? moneyInput(it.price) : '', placeholder: '0.00', 'data-field': 'price' });
      const cats = [...new Set([...categories(), it.category])];
      const cat = h('select', { 'data-field': 'category' }, cats.map((c) => h('option', { value: c, selected: c === it.category }, c)));
      const code = h('input', { value: it.barcode || '', placeholder: 'Scan or type (optional)', 'data-field': 'barcode', maxlength: 40 });
      const rate = h('input', { inputmode: 'decimal', value: it.tax_rate == null ? '' : it.tax_rate, placeholder: `Default ${defaultRate()}%`, 'data-field': 'tax_rate' });
      let allergens = it.allergens.slice();
      const algBox = h('div', { class: 'chipset' });
      const drawAlg = () => algBox.replaceChildren(...allergenList().map((a) => h('button', { class: 'btn small' + (allergens.includes(a) ? ' on' : ''), onclick: () => {
        allergens = allergens.includes(a) ? allergens.filter((x) => x !== a) : [...allergens, a]; drawAlg();
      } }, a)));
      drawAlg();
      const track = h('input', { type: 'checkbox', checked: it.track_stock });
      const stock = h('input', { type: 'number', inputmode: 'numeric', value: it.stock, 'data-field': 'stock' });
      const low = h('input', { type: 'number', inputmode: 'numeric', value: it.low_stock, 'data-field': 'low_stock' });
      const soldOut = h('input', { type: 'checkbox', checked: it.sold_out });
      const photoIn = h('input', { type: 'file', accept: 'image/*', 'data-field': 'photo' });
      let photoData;
      const prev = h('div', { class: 'thumb', style: { width: '72px', height: '72px', borderRadius: '10px', backgroundSize: 'cover', backgroundPosition: 'center', background: 'var(--panel2)' } });
      if (item && item.has_photo) prev.style.backgroundImage = `url(/api/photo/${item.id}?v=${item.photo_v})`;
      photoIn.addEventListener('change', async () => {
        if (!photoIn.files[0]) return;
        try { photoData = await resizePhoto(photoIn.files[0]); prev.style.backgroundImage = `url(${photoData})`; } catch (e) { toast(e.message, 'bad'); }
      });
      box.append(head(item ? 'Edit item' : 'New item', close),
        h('label', null, 'Name'), name,
        h('div', { class: 'grid2' }, h('div', null, h('label', null, 'Price'), price), h('div', null, h('label', null, 'Category'), cat)),
        h('div', { class: 'grid2' }, h('div', null, h('label', null, 'Barcode'), code), h('div', null, h('label', null, `${settings().tax_name || 'Tax'} rate %`), rate)),
        h('label', null, 'Allergens'), algBox,
        h('label', null, 'Photo (optional)'), h('div', { class: 'row' }, prev, h('div', { class: 'grow' }, photoIn),
          item && item.has_photo ? h('button', { class: 'btn small', onclick: () => { photoData = ''; prev.style.backgroundImage = ''; } }, 'Remove') : null),
        h('label', { class: 'check' }, track, 'Count stock for this item'),
        h('div', { class: 'grid2' }, h('div', null, h('label', null, 'In stock'), stock), h('div', null, h('label', null, 'Warn when this many left'), low)),
        h('label', { class: 'check' }, soldOut, 'Sold out'),
        h('div', { class: 'grid2', style: { marginTop: '14px' } },
          item ? h('button', { class: 'btn big danger', onclick: async () => {
            if (!(await confirmBox(`Delete ${item.name}?`, { ok: 'Delete', detail: 'Past sales keep the item name.' }))) return;
            if (await guard(() => api('DELETE', '/api/items/' + item.id), 'Deleted')) close();
          } }, 'Delete') : h('button', { class: 'btn big', onclick: close }, 'Cancel'),
          h('button', { class: 'btn big primary', onclick: async () => {
            const p = C.parseMoney(price.value);
            if (!name.value.trim()) { toast('Enter a name', 'bad'); return; }
            if (!(p >= 0)) { toast('Enter a price', 'bad'); return; }
            const body = { name: name.value, price: p, category: cat.value, barcode: code.value, tax_rate: rate.value.trim() === '' ? null : C.parseNumber(rate.value),
              allergens, track_stock: track.checked, low_stock: Number(low.value) || 0, sold_out: soldOut.checked };
            if (!item || Number(stock.value) !== item.stock) body.stock = Number(stock.value) || 0;
            const saved = await guard(() => api(item ? 'PUT' : 'POST', '/api/items' + (item ? '/' + item.id : ''), body));
            if (!saved) return;
            if (photoData !== undefined) await guard(() => api('PUT', `/api/items/${saved.id}/photo`, { data: photoData || null }));
            toast('Saved', 'good');
            close();
          } }, 'Save')));
      if (!item) setTimeout(() => name.focus(), 50);
    });
  }
  function editAddon(a) {
    a = a || { name: '', price: 0, categories: [], active: true };
    modal((box, close) => {
      const name = h('input', { value: a.name, placeholder: 'e.g. Extra cheese', 'data-field': 'name', maxlength: 40 });
      const price = h('input', { inputmode: 'decimal', value: a.id ? moneyInput(a.price) : '', placeholder: '0.00', 'data-field': 'price' });
      let cats = a.categories.slice();
      const catBox = h('div', { class: 'chipset' });
      const draw = () => catBox.replaceChildren(...[...categories(), 'deal'].map((c) => h('button', { class: 'btn small' + (cats.includes(c) ? ' on' : ''), onclick: () => {
        cats = cats.includes(c) ? cats.filter((x) => x !== c) : [...cats, c]; draw();
      } }, c === 'deal' ? 'meal deals' : c)));
      draw();
      const active = h('input', { type: 'checkbox', checked: a.active });
      box.append(head(a.id ? 'Edit add-on' : 'New add-on', close), h('label', null, 'Name'), name, h('label', null, 'Extra price'), price,
        h('label', null, 'Offer it for (none picked = all items)'), catBox,
        h('label', { class: 'check' }, active, 'Show this add-on'),
        h('div', { class: 'grid2', style: { marginTop: '14px' } },
          a.id ? h('button', { class: 'btn big danger', onclick: async () => {
            if (!(await confirmBox(`Delete ${a.name}?`, { ok: 'Delete' }))) return;
            if (await guard(() => api('DELETE', '/api/addons/' + a.id), 'Deleted')) close();
          } }, 'Delete') : h('button', { class: 'btn big', onclick: close }, 'Cancel'),
          h('button', { class: 'btn big primary', onclick: async () => {
            if (await guard(() => api('POST', '/api/addons' + (a.id ? '/' + a.id : ''), { name: name.value, price: C.parseMoney(price.value), categories: cats, active: active.checked }), 'Saved')) close();
          } }, 'Save')));
    });
  }
  function itemPicker(selected) {
    let sel = selected.slice();
    const box = h('div', { class: 'chipset' });
    const draw = () => box.replaceChildren(...S.data.items.filter((i) => i.active).map((i) => h('button', { class: 'btn small' + (sel.includes(i.id) ? ' on' : ''), onclick: () => {
      sel = sel.includes(i.id) ? sel.filter((x) => x !== i.id) : [...sel, i.id]; draw();
    } }, i.name)));
    draw();
    return { el: box, get: () => sel };
  }
  function editDeal(x) {
    x = x || { name: '', price: 0, item_ids: [], tax_rate: null };
    modal((box, close) => {
      const name = h('input', { value: x.name, placeholder: 'e.g. Coffee and croissant', 'data-field': 'name', maxlength: 60 });
      const price = h('input', { inputmode: 'decimal', value: x.id ? moneyInput(x.price) : '', placeholder: '0.00', 'data-field': 'price' });
      const rate = h('input', { inputmode: 'decimal', value: x.tax_rate == null ? '' : x.tax_rate, placeholder: `Default ${defaultRate()}%`, 'data-field': 'tax_rate' });
      const pick = itemPicker(x.item_ids);
      box.append(head(x.id ? 'Edit meal deal' : 'New meal deal', close), h('label', null, 'Name'), name,
        h('div', { class: 'grid2' }, h('div', null, h('label', null, 'Deal price'), price), h('div', null, h('label', null, `${settings().tax_name || 'Tax'} rate %`), rate)),
        h('label', null, 'Items in the deal'), pick.el,
        h('div', { class: 'grid2', style: { marginTop: '14px' } },
          x.id ? h('button', { class: 'btn big danger', onclick: async () => {
            if (!(await confirmBox(`Delete ${x.name}?`, { ok: 'Delete' }))) return;
            if (await guard(() => api('DELETE', '/api/deals/' + x.id), 'Deleted')) close();
          } }, 'Delete') : h('button', { class: 'btn big', onclick: close }, 'Cancel'),
          h('button', { class: 'btn big primary', onclick: async () => {
            if (await guard(() => api('POST', '/api/deals' + (x.id ? '/' + x.id : ''), { name: name.value, price: C.parseMoney(price.value), item_ids: pick.get(), tax_rate: rate.value.trim() === '' ? null : C.parseNumber(rate.value), sold_out: x.sold_out }), 'Saved')) close();
          } }, 'Save')));
    }, { cls: 'wide' });
  }
  function editMenu(m) {
    m = m || { name: '', item_ids: S.data.items.filter((i) => i.active).map((i) => i.id), deal_ids: [] };
    modal((box, close) => {
      const name = h('input', { value: m.name, placeholder: 'e.g. Summer market', 'data-field': 'name', maxlength: 60 });
      const items = itemPicker(m.item_ids);
      let deals = m.deal_ids.slice();
      const dealBox = h('div', { class: 'chipset' });
      const drawDeals = () => dealBox.replaceChildren(...S.data.deals.filter((d) => d.active).map((d) => h('button', { class: 'btn small' + (deals.includes(d.id) ? ' on' : ''), onclick: () => {
        deals = deals.includes(d.id) ? deals.filter((z) => z !== d.id) : [...deals, d.id]; drawDeals();
      } }, d.name)));
      drawDeals();
      box.append(head(m.id ? 'Edit menu' : 'New menu', close), h('label', null, 'Name'), name,
        h('label', null, 'Items on this menu'), items.el, h('label', null, 'Meal deals on this menu'), dealBox,
        h('div', { class: 'grid2', style: { marginTop: '14px' } },
          m.id ? h('button', { class: 'btn big danger', onclick: async () => {
            if (!(await confirmBox(`Delete the ${m.name} menu?`, { ok: 'Delete', detail: 'The items stay; only this saved menu is removed.' }))) return;
            if (await guard(() => api('DELETE', '/api/menus/' + m.id), 'Deleted')) close();
          } }, 'Delete') : h('button', { class: 'btn big', onclick: close }, 'Cancel'),
          h('button', { class: 'btn big primary', onclick: async () => {
            if (await guard(() => api('POST', '/api/menus' + (m.id ? '/' + m.id : ''), { name: name.value, item_ids: items.get(), deal_ids: deals }), 'Saved')) close();
          } }, 'Save')));
    }, { cls: 'wide' });
  }

  // ======================================================================
  // SETTINGS
  // ======================================================================
  function viewSettings(root) {
    const page = h('div', { class: 'page', style: { maxWidth: '760px' } });
    root.append(page);
    const st = settings();

    // --- this device ---
    const devName = h('input', { value: S.deviceName });
    devName.addEventListener('change', () => { S.deviceName = devName.value.trim() || S.deviceName; LS.set('deviceName', S.deviceName); });
    const choice = (key, opts, after) => {
      const box = h('div', { class: 'chipset' });
      const draw = () => box.replaceChildren(...opts.map(([v, l]) => h('button', { class: 'btn' + (String(dev[key]) === String(v) ? ' on' : ''), onclick: () => {
        dev[key] = v; saveDev(); draw(); if (after) after();
      } }, l)));
      draw();
      return box;
    };
    const sound = h('input', { type: 'checkbox', checked: dev.sound });
    sound.addEventListener('change', () => { dev.sound = sound.checked; saveDev(); if (dev.sound) beep(); });
    page.append(h('div', { class: 'card' },
      h('h2', null, 'This device'),
      h('label', null, 'Device name'), devName,
      h('label', null, 'Screen'), choice('theme', [['light', 'Light'], ['dark', 'Dark (evening)'], ['contrast', 'High contrast (sunlight)']], applyTheme),
      h('label', null, 'Text size'), choice('size', [['normal', 'Normal'], ['large', 'Large']], applyTheme),
      h('label', { class: 'check' }, sound, 'Sound alert for each new order'),
      h('h3', { style: { marginTop: '16px' } }, 'Receipt printing'),
      printPanel()));
    // --- install on the laptop ---
    page.append(h('div', { class: 'card' },
      h('h2', null, 'Install on this laptop'),
      isInstalled() ? h('div', { class: 'goodbox' }, 'Running as an installed app.')
        : h('p', null, 'Install the till as an app so it opens in its own window from the desktop or Start menu, without the browser bar.'),
      isInstalled() ? null : h('button', { class: 'btn primary', onclick: installApp }, installPrompt ? 'Install app' : 'How to install')));

    // --- phone link ---
    const lan = (S.data.lan || []);
    page.append(h('div', { class: 'card' },
      h('h2', null, 'Open the till on a phone'),
      h('p', null, 'Connect the phone to the same Wi-Fi as the laptop (or to the laptop\'s own hotspot), then open this address in the phone\'s browser:'),
      lan.length ? lan.map((u) => {
        let svg = '';
        try { const q = window.qrcode(0, 'M'); q.addData(u); q.make(); svg = q.createSvgTag({ cellSize: 5, margin: 2, scalable: true }); } catch (_) { /* ignore */ }
        return h('div', { class: 'row', style: { alignItems: 'flex-start', marginBottom: '10px' } },
          h('div', { class: 'qr', style: { width: '160px' }, html: svg }), h('div', { class: 'grow' }, h('div', { style: { fontSize: '1.3em', fontWeight: 700, wordBreak: 'break-all' } }, u)));
      }) : h('p', { class: 'muted' }, 'This laptop has no network address yet. Turn on Wi-Fi or the hotspot.'),
      h('p', { class: 'small muted' }, 'To add an icon to the home screen: on Android tap the browser menu then "Add to Home screen"; on iPhone tap Share then "Add to Home Screen".')));

    if (isOwner()) {
      // --- shop & receipt ---
      const f = {};
      const field = (k, label, attrs) => { f[k] = h('input', Object.assign({ value: st[k] || '', 'data-field': k }, attrs || {})); return h('div', null, h('label', null, label), f[k]); };
      const catsIn = h('input', { value: categories().join(', '), 'data-field': 'categories' });
      const algIn = h('textarea', { value: allergenList().join(', '), 'data-field': 'allergens' });
      const vatBox = h('input', { type: 'checkbox', checked: st.vat_on === '1', 'data-field': 'vat_on' });
      page.append(h('div', { class: 'card' },
        h('h2', null, 'Shop and receipt'),
        field('shop_name', 'Shop name'),
        field('shop_address', 'Address'),
        h('div', { class: 'grid2' }, field('shop_phone', 'Phone'), field('shop_email', 'Email')),
        h('div', { class: 'grid2' }, field('tax_id_label', 'Business number label (e.g. Business ID)'), field('tax_id', 'Business number')),
        h('label', { class: 'check', style: { marginTop: '12px' } }, vatBox, 'Add VAT to sales and show it on the receipt'),
        h('div', { class: 'grid3' }, field('tax_name', 'Tax name (VAT)'), field('default_tax_rate', 'VAT %', { inputmode: 'decimal' }), field('currency', 'Currency sign')),
        field('total_label', 'Total line on the receipt (e.g. Take-Out Total)'),
        field('receipt_footer', 'Message at the bottom of the receipt'),
        h('label', null, 'Categories (comma between each)'), catsIn,
        h('label', null, 'Allergen list (comma between each)'), algIn,
        h('p', { class: 'small muted' }, 'Prices include VAT. When VAT is ticked, new sales count VAT at this percentage and the receipt shows how much VAT is inside the total. An item or meal deal can have its own percentage in the menu. When it is not ticked, no VAT is counted or printed.'),
        h('button', { class: 'btn primary', onclick: async () => {
          const body = {};
          for (const k of Object.keys(f)) body[k] = f[k].value.trim();
          // 25,5 typed on a Finnish keyboard is 25.5
          if (Number.isFinite(C.parseNumber(body.default_tax_rate))) body.default_tax_rate = String(C.parseNumber(body.default_tax_rate));
          body.vat_on = vatBox.checked ? '1' : '0';
          if (vatBox.checked && !(Number(body.default_tax_rate) > 0)) { markField('default_tax_rate'); toast('Enter the VAT percentage, for example 14.', 'bad'); return; }
          body.categories = JSON.stringify(catsIn.value.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean));
          body.allergens = JSON.stringify(algIn.value.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean));
          if (await guard(() => api('PUT', '/api/settings', body), 'Saved')) await loadBoot();
        } }, 'Save shop details')));

      // --- card payment fee ---
      const feeOn = h('input', { type: 'checkbox', checked: st.card_fee_on === '1', 'data-field': 'card_fee_on' });
      const feeAmt = h('input', { inputmode: 'decimal', value: moneyInput(st.card_fee == null || st.card_fee === '' ? 10 : Number(st.card_fee)), placeholder: '0.10', 'data-field': 'card_fee', style: { maxWidth: '160px' } });
      page.append(h('div', { class: 'card' },
        h('h2', null, 'Card payments'),
        h('label', { class: 'check' }, feeOn, 'Add a card fee to each card payment'),
        h('label', null, 'Card fee'), feeAmt,
        h('p', { class: 'small muted' }, 'When this is ticked, a card payment costs the order total plus this fee. The payment screen shows the fee before you charge, the receipt prints it on its own line, and the reports show the card fees taken. Cash and mobile pay have no fee. Check with your card payment provider first: EU rules (the Payment Services Directive) do not allow an extra charge for paying with most consumer debit and credit cards.'),
        h('button', { class: 'btn primary', onclick: async () => {
          const c = C.parseMoney(feeAmt.value);
          if (!Number.isInteger(c) || c < 0 || c > 500) { markField('card_fee'); toast('Enter the card fee, for example 0.10. It can be at most 5.00.', 'bad'); return; }
          if (feeOn.checked && !c) { markField('card_fee'); toast('Enter the card fee, for example 0.10, or untick the box.', 'bad'); return; }
          if (await guard(() => api('PUT', '/api/settings', { card_fee_on: feeOn.checked ? '1' : '0', card_fee: c }), feeOn.checked ? `Card fee ${money(c)} is on` : 'Card fee is off')) await loadBoot();
        } }, 'Save card fee')));

      // --- laptop printer ---
      const target = h('input', { value: st.printer_target || '', placeholder: 'e.g. COM5', 'data-field': 'printer_target' });
      const chooser = printerChooser();
      chooser.addEventListener('printer-picked', () => { target.value = S.data.settings.printer_target || ''; refreshView('data'); });
      page.append(h('div', { class: 'card' },
        h('h2', null, 'Printer on the laptop'),
        h('p', { class: 'muted' }, 'Used when a device prints "Straight to the printer". The laptop sends the receipt to this printer as printer data, line by line across the paper, so it comes out upright, at full size, and as long as the order. Windows paper size and portrait or landscape play no part.'),
        h('label', null, 'Printers installed in Windows (tap the SK58)'), chooser,
        h('label', null, 'Printer port or command'), target,
        h('div', { class: 'small muted', html:
          'Picking a printer above fills this in. Otherwise, for a Bluetooth SK58 paired with the laptop, or a USB printer with a COM port: type the port, for example <b>COM5</b>. ' +
          'Find it in Bluetooth settings, More Bluetooth settings, COM Ports (use the Outgoing port), or in Device Manager under Ports.<br>' +
          'Printer installed in Windows and shared as SK58: <b>cmd:copy /b {file} \\\\localhost\\SK58</b>' }),
        h('div', { class: 'row', style: { marginTop: '10px' } },
          h('button', { class: 'btn primary', onclick: async () => {
            let v = target.value.trim();
            if (/^COM\d+$/i.test(v)) v = `cmd:copy /b {file} ${v.toUpperCase()}`;
            target.value = v;
            await guard(() => api('PUT', '/api/settings', { printer_target: v }), 'Saved');
          } }, 'Save'),
          h('button', { class: 'btn', onclick: () => guard(() => api('POST', '/api/print', { data: b64(R.toPrinterBytes(receiptRows(sampleSale(), false), printOpts())) }, { timeout: 60000 }), 'Sent to printer') }, 'Test print'))));

      // --- people, join code, devices ---
      const staffBox = h('div', null, h('p', { class: 'muted' }, 'Loading...'));
      const loadStaff = async () => {
        const list = await guard(() => api('GET', '/api/staff'));
        if (!list) return;
        const pending = list.filter((p) => p.pending);
        const people = list.filter((p) => !p.pending);
        staffBox.replaceChildren(
          pending.length ? h('div', { class: 'warnbox' }, h('h3', null, `Waiting for approval (${pending.length})`),
            h('div', { class: 'list' }, pending.map((p) => h('div', { class: 'li' },
              h('div', { class: 'grow' }, h('div', { style: { fontWeight: 600 } }, p.name), h('div', { class: 'small muted' }, `@${p.username}${p.email ? ' · ' + p.email : ''} · asked ${new Date(p.created_at).toLocaleString()}`)),
              h('button', { class: 'btn small danger', onclick: async () => {
                if (!(await confirmBox(`Turn down ${p.name}?`, { ok: 'Turn down' }))) return;
                if (await guard(() => api('DELETE', '/api/staff/' + p.id), 'Turned down')) loadStaff();
              } }, 'Turn down'),
              h('button', { class: 'btn small primary', onclick: async () => {
                if (await guard(() => api('PUT', '/api/staff/' + p.id, { approve: true, active: true }), `${p.name} can now sign in`)) loadStaff();
              } }, 'Approve'))))) : null,
          h('div', { class: 'list' }, people.map((p) => h('div', { class: 'li click', onclick: () => editStaff(p, loadStaff) },
            h('div', { class: 'grow' }, h('div', { style: { fontWeight: 600 } }, p.name),
              h('div', { class: 'small muted' }, [p.username ? '@' + p.username : 'no username yet', p.role, p.active ? null : 'switched off',
                p.last_login ? 'last in ' + new Date(p.last_login).toLocaleDateString() : null].filter(Boolean).join(' · '))),
            h('span', { class: 'small muted' }, 'Edit')))));
      };
      const joinEl = h('span', { class: 'joincode' }, st.join_code || '------');
      page.append(h('div', { class: 'card' },
        h('div', { class: 'row' }, h('h2', { class: 'grow' }, 'People'), h('button', { class: 'btn primary', onclick: () => editStaff(null, loadStaff) }, 'Add person')),
        h('p', { class: 'muted small' }, 'Each person has their own account and PIN. Their name goes on every sale they take. Owners can also change settings and restore backups.'),
        h('div', { class: 'row', style: { margin: '8px 0 14px' } },
          h('div', { class: 'grow' }, h('div', { class: 'small muted' }, 'Join code for new staff'), joinEl,
            h('div', { class: 'small muted' }, 'New staff tap "Create an account" on the sign-in screen and type this code. You then approve them here.')),
          h('button', { class: 'btn', onclick: async () => {
            if (!(await confirmBox('Make a new join code?', { ok: 'New code', danger: false, detail: 'The old code stops working. People already signed up are not affected.' }))) return;
            const r = await guard(() => api('POST', '/api/join-code'), 'New join code made');
            if (r) { joinEl.textContent = r.join_code; S.data.settings.join_code = r.join_code; }
          } }, 'New code')),
        staffBox));
      loadStaff();

      const devBox = h('div', null, h('p', { class: 'muted' }, 'Loading...'));
      const loadDevices = async () => {
        const list = await guard(() => api('GET', '/api/devices'));
        if (!list) return;
        devBox.replaceChildren(h('div', { class: 'list' }, list.map((d) => h('div', { class: 'li' },
          h('div', { class: 'grow' }, h('div', { style: { fontWeight: 600 } }, `${d.name} · Register #${d.reg_no}${d.this_device ? ' (this one)' : ''}`),
            h('div', { class: 'small muted' }, [d.trusted ? 'can unlock with a PIN' : 'needs a password to sign in', d.trusted_by ? 'set up by @' + d.trusted_by : null,
              d.last_seen ? 'last used ' + new Date(d.last_seen).toLocaleString() : null].filter(Boolean).join(' · '))),
          d.trusted && !d.this_device ? h('button', { class: 'btn small danger', onclick: async () => {
            if (!(await confirmBox(`Sign out ${d.name} and stop PIN unlock there?`, { ok: 'Remove', detail: 'Use this for a lost or replaced phone. Someone must sign in there again with a password.' }))) return;
            if (await guard(() => api('POST', `/api/devices/${d.id}/untrust`, {}), 'Device removed')) loadDevices();
          } }, 'Remove') : null))));
      };
      page.append(h('div', { class: 'card' },
        h('h2', null, 'Devices'),
        h('p', { class: 'muted small' }, 'A device can unlock with a PIN after someone signs in on it with a username and password.'),
        devBox));
      loadDevices();

      // --- clear test sales, and the log of deleted orders ---
      const logBox = h('div');
      const loadLog = async () => {
        const list = await guard(() => api('GET', '/api/audit?limit=30'));
        if (!list) return;
        logBox.replaceChildren(list.length ? h('div', { class: 'list' }, list.map((x) => h('div', { class: 'li' },
          h('div', { class: 'grow' },
            h('div', { style: { fontWeight: 600 } }, (x.action === 'reset_sales' ? 'Sales cleared: ' : 'Order deleted: ') + (x.reason || '')),
            h('div', { class: 'small' }, x.summary || ''),
            h('div', { class: 'small muted' }, `${new Date(x.at).toLocaleString()} · asked by ${x.staff_name || '?'}${x.approved_by ? ' · approved by ' + x.approved_by : ''}`))))) : h('p', { class: 'muted small' }, 'Nothing deleted yet.'));
      };
      page.append(h('div', { class: 'card' },
        h('h2', null, 'Delete test or mistaken sales'),
        h('p', { class: 'muted small' }, 'To delete one order, open it under Sales and tap "Delete this order". An owner approves with their PIN.'),
        h('p', { class: 'muted small' }, 'To start fresh, for example after practising, clear the sales below. A backup is made first, so it can be undone with Restore.'),
        h('div', { class: 'row' },
          h('button', { class: 'btn danger', onclick: () => resetSalesDialog('today', loadLog) }, 'Clear today\'s sales'),
          h('button', { class: 'btn danger', onclick: () => resetSalesDialog('all', loadLog) }, 'Clear all sales and start fresh')),
        h('h3', { style: { marginTop: '14px' } }, 'Log of deleted orders'),
        logBox));
      loadLog();

      // --- backup ---
      const bdir = h('input', { value: st.backup_dir || '', placeholder: 'e.g. E:\\TillBackup', 'data-field': 'backup_dir' });
      const btime = h('input', { type: 'time', value: st.backup_time || '23:30', 'data-field': 'backup_time', style: { maxWidth: '160px' } });
      const bInfo = h('div');
      const bList = h('div');
      const loadBackups = async () => {
        const r = await guard(() => api('GET', '/api/backups'));
        if (!r) return;
        bInfo.replaceChildren(h('p', { class: 'small muted' }, 'Saving to: ' + r.dir),
          r.last ? h('div', { class: r.last.warning ? 'warnbox' : 'goodbox' }, `Last backup ${new Date(r.last.at).toLocaleString()}` + (r.last.warning ? '. ' + r.last.warning : '')) : h('div', { class: 'warnbox' }, 'No backup yet.'));
        bList.replaceChildren(r.list.length ? h('div', { class: 'list' }, r.list.slice(0, 30).map((b) => h('div', { class: 'li' },
          h('div', { class: 'grow' }, h('div', { style: { wordBreak: 'break-all' } }, b.name), h('div', { class: 'small muted' }, `${new Date(b.modified).toLocaleString()} · ${(b.size / 1024).toFixed(0)} KB · ${b.dir}`)),
          h('button', { class: 'btn small danger', onclick: () => doRestore(() => api('POST', '/api/restore', { name: b.name, dir: b.dir }, { timeout: 60000 })) }, 'Restore')))) : h('p', { class: 'muted' }, 'No backups found.'));
      };
      const upload = h('input', { type: 'file', accept: '.db,application/octet-stream' });
      upload.addEventListener('change', () => {
        const file = upload.files[0];
        if (file) doRestore(() => api('POST', '/api/restore-upload', file, { timeout: 120000 }));
        upload.value = '';
      });
      page.append(h('div', { class: 'card' },
        h('h2', null, 'Backup and restore'),
        h('p', { class: 'muted' }, 'A copy of the database is saved when you close the day and every evening at the time below. Point it at a USB stick or a synced folder so a lost laptop does not mean lost sales.'),
        h('label', null, 'Backup folder (leave empty for the till\'s own data/backups folder)'), bdir,
        h('label', null, 'Daily backup time'), btime,
        h('div', { class: 'row', style: { marginTop: '10px' } },
          h('button', { class: 'btn primary', onclick: async () => { if (await guard(() => api('PUT', '/api/settings', { backup_dir: bdir.value.trim(), backup_time: btime.value || '23:30' }), 'Saved')) loadBackups(); } }, 'Save'),
          h('button', { class: 'btn', onclick: async () => { const r = await guard(() => api('POST', '/api/backup', undefined, { timeout: 60000 })); if (r) { toast(r.warning || 'Backup saved', r.warning ? 'bad' : 'good'); loadBackups(); } } }, 'Back up now'),
          h('a', { class: 'btn', href: '/api/backup/download?token=' + encodeURIComponent(S.token) }, 'Download a copy')),
        bInfo,
        h('h3', { style: { marginTop: '14px' } }, 'Restore'),
        h('p', { class: 'small muted' }, 'Restoring replaces all sales, menu and settings with the backup. The current data is backed up first.'),
        bList,
        h('label', null, 'Or restore from a backup file'), upload));
      loadBackups();
    }

    // --- my account ---
    const acct = h('div', null, h('p', { class: 'muted' }, 'Loading...'));
    const loadAccount = async () => {
      const a = await guard(() => api('GET', '/api/account'));
      if (!a) return;
      acct.replaceChildren(
        !a.has_password ? h('div', { class: 'warnbox' }, 'Choose a username and password for your account. You need them to sign in on a new phone or laptop.') : null,
        h('p', null, `${a.name} · ${a.username ? '@' + a.username : 'no username yet'}${a.email ? ' · ' + a.email : ''} · ${a.role}`),
        h('div', { class: 'row' },
          h('button', { class: 'btn', onclick: () => accountDetails(a, loadAccount) }, 'Change name, username or email'),
          h('button', { class: 'btn', onclick: () => changePassword(a, loadAccount) }, a.has_password ? 'Change password' : 'Set a password'),
          h('button', { class: 'btn', onclick: () => changePin(a) }, 'Change PIN'),
          a.has_password ? h('button', { class: 'btn', onclick: () => newRecovery() }, 'New recovery code') : null));
    };
    page.append(h('div', { class: 'card' },
      h('h2', null, 'My account'),
      h('p', { class: 'small muted' }, `Register #${(S.data.device || {}).reg_no || '?'} · ${S.online ? 'connected to the laptop' : 'offline'}`),
      acct,
      h('div', { class: 'row', style: { marginTop: '10px' } },
        h('button', { class: 'btn', onclick: switchUser }, 'Lock and switch person'),
        h('button', { class: 'btn danger', onclick: signOutDevice }, 'Sign out of this device'))));
    loadAccount();
  }
  function resetSalesDialog(scope, done) {
    const all = scope === 'all';
    modal((box, close) => {
      const F = makeForm([
        ['restock', 'Put the sold items back in stock', { type: 'checkbox', checked: true }],
        ['password', 'Your password', { type: 'password', maxlength: 128, autocomplete: 'current-password' }, (v) => (v ? '' : 'Enter your password.')],
        ['confirm', 'Type RESET to confirm', { maxlength: 5, autocapitalize: 'characters', autocomplete: 'off' }, (v) => (v === 'RESET' ? '' : 'Type RESET in capital letters.')],
      ]);
      const btn = h('button', { type: 'button', class: 'btn danger solid big block', style: { marginTop: '12px' } }, all ? 'Delete all sales' : 'Delete today\'s sales');
      btn.onclick = async () => {
        if (!F.validate()) return;
        btn.disabled = true;
        try {
          const r = await api('POST', '/api/sales/reset', { scope, restock: F.value('restock'), password: F.value('password'), confirm: F.value('confirm') }, { timeout: 60000 });
          toast(`${r.count} orders deleted. Backup saved as ${r.backup}.`, 'good');
          if (r.warning) toast(r.warning, 'bad');
          close();
          await loadBoot();
          refreshQueue();
          done();
        } catch (e) {
          F.fields.password.input.value = '';
          F.showError(e);
        } finally { btn.disabled = false; }
      };
      box.append(head(all ? 'Clear all sales' : 'Clear today\'s sales', close),
        h('div', { class: 'badbox' }, all
          ? 'Every sale, every closed day and every cost is deleted. Order and invoice numbers start again at 1. The menu, stock, people and settings stay.'
          : 'Every sale of the open day is deleted and order numbers start again at 1. Earlier days stay.'),
        h('p', { class: 'small muted' }, 'A backup of everything is made first. Sales still waiting on a phone that is offline are sent later and are not deleted.'),
        h('form', { onsubmit: (e) => { e.preventDefault(); btn.click(); } }, ...F.els, F.general, btn));
    });
  }
  async function doRestore(fn) {
    if (!(await confirmBox('Restore this backup?', { ok: 'Restore', detail: 'All current data is replaced. A safety backup of the current data is made first.' }))) return;
    const r = await guard(fn);
    if (r) { toast('Restored. Reloading...', 'good'); setTimeout(() => location.reload(), 1200); }
  }
  // A small modal form with field checks. onSave gets the form and returns true to close.
  function formModal(title, defs, saveLabel, onSave, intro) {
    modal((box, close) => {
      const F = makeForm(defs);
      const btn = h('button', { type: 'button', class: 'btn primary big block', style: { marginTop: '12px' } }, saveLabel);
      btn.onclick = async () => {
        if (!F.validate()) return;
        btn.disabled = true;
        try { if (await onSave(F)) close(); } catch (e) { F.showError(e); } finally { btn.disabled = false; }
      };
      box.append(head(title, close), intro ? h('p', { class: 'muted small' }, intro) : null,
        h('form', { onsubmit: (e) => { e.preventDefault(); btn.click(); } }, ...F.els, F.general, btn));
      const firstInput = Object.values(F.fields)[0];
      if (firstInput) setTimeout(() => firstInput.input.focus(), 50);
    });
  }
  const currentPw = (a) => (a.has_password ? [['current_password', 'Your current password', { type: 'password', maxlength: 128, autocomplete: 'current-password' }, (v) => (v ? '' : 'Enter your current password.')]] : []);

  function accountDetails(a, done) {
    formModal('My details', [
      ['name', 'Name (printed on sales)', { value: a.name, maxlength: 30 }, RULES.required('Name', 30)],
      ['username', 'Username', { value: a.username || '', maxlength: 30, autocapitalize: 'none' }, RULES.username],
      ['email', 'Email (optional)', { type: 'email', value: a.email || '', maxlength: 120 }, RULES.email],
      ...currentPw(a),
    ], 'Save', async (F) => {
      await api('PUT', '/api/account', { name: F.value('name'), username: F.value('username').trim().toLowerCase(), email: F.value('email'),
        current_password: a.has_password ? F.value('current_password') : undefined });
      toast('Saved', 'good');
      await loadBoot();
      renderApp();
      return true;
    });
  }
  function changePassword(a, done) {
    if (!a.username) { toast('Choose a username first.', 'bad'); accountDetails(a, done); return; }
    formModal(a.has_password ? 'Change password' : 'Set a password', [
      ...currentPw(a),
      ['new_password', 'New password', { type: 'password', maxlength: 128, autocomplete: 'new-password' }, RULES.password(() => a.username), 'At least 8 characters, with a letter and a number.'],
      ['password_confirm', 'Type it again', { type: 'password', maxlength: 128, autocomplete: 'new-password' }, (v) => (v !== document.getElementById('f-new_password').value ? 'The two passwords do not match.' : '')],
    ], 'Save password', async (F) => {
      const r = await api('POST', '/api/account/password', { current_password: a.has_password ? F.value('current_password') : undefined, new_password: F.value('new_password') });
      toast('Password changed. Other devices were signed out.', 'good');
      if (r.recovery_code) await showRecoveryCode(r.recovery_code);
      done();
      return true;
    });
  }
  function changePin(a) {
    formModal('Change PIN', [
      ...currentPw(a),
      ['pin', 'New PIN', { ...PIN_BOX }, RULES.pin, '4 to 8 digits.'],
      ['pin2', 'Type it again', { ...PIN_BOX }, (v) => (v !== document.getElementById('f-pin').value ? 'The two PINs do not match.' : '')],
    ], 'Save PIN', async (F) => {
      await api('POST', '/api/account/pin', { current_password: a.has_password ? F.value('current_password') : undefined, pin: F.value('pin') });
      toast('PIN changed', 'good');
      return true;
    });
  }
  function newRecovery() {
    formModal('New recovery code', [
      ['current_password', 'Your current password', { type: 'password', maxlength: 128, autocomplete: 'current-password' }, (v) => (v ? '' : 'Enter your current password.')],
    ], 'Make a new code', async (F) => {
      const r = await api('POST', '/api/account/recovery', { current_password: F.value('current_password') });
      await showRecoveryCode(r.recovery_code);
      return true;
    }, 'Your old recovery code stops working.');
  }
  async function signOutDevice() {
    if (!(await confirmBox('Sign out of this device?', { ok: 'Sign out', detail: 'PIN unlock stops working here until someone signs in again with a username and password.' }))) return;
    try { await api('POST', '/api/logout'); } catch (_) { /* offline is fine */ }
    S.deviceTrusted = false;
    LS.set('deviceTrusted', false);
    signOutLocal();
  }

  function editStaff(p, done) {
    const isNew = !p;
    p = p || { name: '', username: '', role: 'staff', active: true };
    modal((box, close) => {
      const F = makeForm([
        ['name', 'Name', { value: p.name, maxlength: 30 }, RULES.required('Name', 30)],
        ['username', 'Username', { value: p.username || '', maxlength: 30, autocapitalize: 'none' }, (v) => (isNew || v ? RULES.username(v) : '')],
        ['password', isNew ? 'Starting password' : 'New password', { type: 'password', maxlength: 128, autocomplete: 'new-password', placeholder: isNew ? '' : 'Leave empty to keep it' },
          (v) => (isNew || v ? RULES.password(() => F.fields.username.input.value)(v) : ''), isNew ? 'Give this to the person. They can change it in Settings.' : 'Use this when someone forgets their password. They are signed out everywhere.'],
        ['pin', 'PIN', { ...PIN_BOX, placeholder: isNew ? '4 to 8 digits' : 'Leave empty to keep the PIN' }, (v) => (isNew || v ? RULES.pin(v) : '')],
      ]);
      const role = h('select', { 'data-field': 'role' }, h('option', { value: 'staff', selected: p.role === 'staff' }, 'Staff'), h('option', { value: 'owner', selected: p.role === 'owner' }, 'Owner'));
      const active = h('input', { type: 'checkbox', checked: p.active });
      const btn = h('button', { type: 'button', class: 'btn primary big block', style: { marginTop: '12px' } }, 'Save');
      btn.onclick = async () => {
        if (!F.validate()) return;
        const body = { name: F.value('name'), role: role.value };
        if (!isNew) body.active = active.checked;
        if (F.value('username')) body.username = F.value('username').trim().toLowerCase();
        if (F.value('password')) body.password = F.value('password');
        if (F.value('pin')) body.pin = F.value('pin');
        btn.disabled = true;
        try {
          await api(isNew ? 'POST' : 'PUT', '/api/staff' + (isNew ? '' : '/' + p.id), body);
          toast('Saved', 'good');
          close();
          done();
        } catch (e) { F.showError(e); } finally { btn.disabled = false; }
      };
      box.append(head(isNew ? 'New person' : 'Edit person', close),
        h('form', { onsubmit: (e) => { e.preventDefault(); btn.click(); } }, ...F.els,
          h('label', null, 'Role'), role,
          isNew ? null : h('label', { class: 'check' }, active, 'Can sign in'),
          F.general, btn));
    });
  }

  // ======================================================================
  // START
  // ======================================================================
  async function start() {
    applyTheme();
    if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('/sw.js').catch(() => {});
    let status;
    try {
      status = await api('GET', '/api/status?device=' + encodeURIComponent(S.deviceId), undefined, { noAuthRedirect: true, timeout: 5000 });
    } catch (e) {
      if (S.token && S.data) { renderApp(); connectStream(); return; } // keep selling offline
      app.replaceChildren(h('div', { class: 'login' }, h('h1', null, 'Cannot reach the till'),
        h('p', null, 'Check that the till is running on the laptop and that this device is on the same Wi-Fi.'),
        h('p', { class: 'muted' }, 'On the laptop: double-click "Start Till", or run "Install Till" once so it starts by itself with the laptop.'),
        h('button', { class: 'btn primary big block', onclick: () => location.reload() }, 'Try again')));
      return;
    }
    S.shopName = status.shop_name;
    S.deviceTrusted = !!status.device_trusted;
    LS.set('deviceTrusted', S.deviceTrusted);
    if (!status.setup_done) { renderSignup(true); return; }
    if (!S.token) { renderLogin(); return; }
    try {
      await loadBoot();
    } catch (e) {
      if (e.status === 401) return; // signOutLocal already showed the PIN screen
      if (!S.data) { renderLogin(e.message); return; }
    }
    connectStream();
    renderApp();
    refreshQueue();
    flushOutbox();
  }
  window.addEventListener('beforeunload', (e) => {
    if (S.outbox.length) { e.preventDefault(); e.returnValue = ''; }
  });
  start();
})();
