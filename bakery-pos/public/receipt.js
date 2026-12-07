// Receipt layout and printing.
// One layout (rows) feeds three outputs: plain text (preview, QR code,
// email), ESC/POS bytes for thermal printers such as the SK58, and HTML
// for the browser's own print dialog.
(function () {
  const C = window.PosCalc;

  // Paper presets. "chars" is how many normal characters fit on a line.
  const PAPER = {
    '58': { printMm: 48, chars: 32 },
    '80': { printMm: 72, chars: 48 },
    '40': { printMm: 34, chars: 22 },
  };

  function pad2(n) { return String(n).padStart(2, '0'); }
  function fmtDate(iso) {
    const d = new Date(iso);
    return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${d.getFullYear()} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }

  function wrap(text, width) {
    const words = String(text || '').split(/\s+/).filter(Boolean);
    const out = [];
    let cur = '';
    for (let w of words) {
      while (w.length > width) {
        if (cur) { out.push(cur); cur = ''; }
        out.push(w.slice(0, width));
        w = w.slice(width);
      }
      if (!cur) cur = w;
      else if ((cur + ' ' + w).length <= width) cur += ' ' + w;
      else { out.push(cur); cur = w; }
    }
    if (cur) out.push(cur);
    return out.length ? out : [''];
  }

  // left text and right-aligned amount on one line; left wraps if needed
  function lr(left, right, width, indent) {
    right = String(right || '');
    const room = width - right.length - 1;
    const lines = wrap(left, Math.max(6, room));
    const out = [];
    lines.forEach((l, i) => {
      const txt = (i > 0 && indent ? ' '.repeat(indent) : '') + l;
      out.push(i === 0 ? txt + ' '.repeat(Math.max(1, width - txt.length - right.length)) + right : txt);
    });
    return out;
  }

  function center(text, width) {
    return wrap(text, width).map((l) => {
      const sp = Math.max(0, Math.floor((width - l.length) / 2));
      return ' '.repeat(sp) + l;
    });
  }

  // Build the receipt as a list of rows.
  // row: { kind: 'rule' | 'text' | 'center' | 'big' | 'blank', text, bold, size }
  function build(sale, settings, opts) {
    const W = opts.chars;
    const cur = settings.currency || '$';
    const m = (c) => C.formatMoney(c, '');
    const taxName = settings.tax_name || 'GST';
    const rows = [];
    const push = (kind, text, extra) => rows.push(Object.assign({ kind, text }, extra || {}));
    const pushLines = (lines, extra) => lines.forEach((t) => push('text', t, extra));

    push('rule');
    push('center', 'Your order number is', { size: 2 });
    push('big', String(sale.order_no == null ? '?' : sale.order_no));
    if (sale.customer_name) push('center', sale.customer_name, { size: 2, bold: true });
    push('rule');
    center('Welcome to ' + (settings.shop_name || ''), W).forEach((t) => push('text', t));
    if (settings.shop_address) center(settings.shop_address, W).forEach((t) => push('text', t));
    if (settings.shop_phone) center('Phone: ' + settings.shop_phone, W).forEach((t) => push('text', t));
    if (settings.shop_email) center('Email: ' + settings.shop_email, W).forEach((t) => push('text', t));
    if (settings.tax_id) center((settings.tax_id_label || 'Tax ID') + ': ' + settings.tax_id, W).forEach((t) => push('text', t));
    center(sale.refunded ? 'REFUND - TAX INVOICE' : 'TAX INVOICE', W).forEach((t) => push('text', t));
    if (opts.copy) center('** COPY **', W).forEach((t) => push('text', t));
    push('blank');

    const head = `ORD #${sale.invoice_no || 'NEW'} -REG #${sale.reg_no || 1}-`;
    let when = fmtDate(sale.created_at);
    if (head.length + 1 + when.length > W) when = when.slice(0, 16); // drop seconds to fit one line
    if (head.length + 1 + when.length <= W) push('text', head + ' '.repeat(W - head.length - when.length) + when);
    else { push('text', head); push('text', fmtDate(sale.created_at)); }
    if (sale.staff_name) push('text', 'Served by: ' + sale.staff_name);
    pushLines(lr('QTY ITEM', 'TOTAL', W));

    for (const l of sale.lines) {
      const qty = String(l.qty).padStart(2, ' ');
      const total = l.free ? 'FREE' : m(l.qty * l.unit_price);
      pushLines(lr(`${qty} ${l.name}`, total, W, 3));
      for (const a of l.addons || []) pushLines(wrap(`+ ${a.name}${a.price ? ' ' + m(a.price) : ''}`, W - 5).map((t) => '     ' + t));
      if (l.kind === 'deal' && l.component_names && l.component_names.length) {
        pushLines(wrap(l.component_names.join(', '), W - 5).map((t) => '     ' + t));
      }
      if (l.note) pushLines(wrap('* ' + l.note, W - 5).map((t) => '     ' + t));
    }
    push('blank');
    pushLines(lr('Subtotal', m(sale.subtotal), W));
    if (sale.discount_amount) {
      const label = 'Discount' + (sale.discount_type === 'percent' ? ` ${sale.discount_value}%` : '') + (sale.discount_note ? ` (${sale.discount_note})` : '');
      pushLines(lr(label, '-' + m(sale.discount_amount), W));
    }
    pushLines(lr(`${settings.total_label || 'Total'} (incl ${taxName})`, cur + m(sale.total), W), { bold: true });
    const method = (sale.payment_method || '').toUpperCase();
    if (sale.payment_method === 'cash' && sale.tendered != null) {
      pushLines(lr('CASH', m(sale.tendered), W));
      pushLines(lr('Change', m(sale.change_given || 0), W));
    } else {
      pushLines(lr(method === 'MOBILE' ? 'MOBILE PAY' : method === 'CARD' ? 'CARD (EFTPOS)' : method, m(sale.total), W));
    }
    push('blank');
    pushLines(lr(`TOTAL INCLUDES ${taxName} OF`, m(sale.tax_total), W));
    const taxes = sale.taxes || [];
    if (taxes.length > 1 || (taxes.length === 1 && taxes[0].rate === 0)) {
      for (const t of taxes) {
        if (t.rate === 0) pushLines(lr(`  ${taxName}-free sales`, m(t.gross), W));
        else pushLines(lr(`  ${taxName} ${t.rate}% on ${m(t.gross)}`, m(t.tax), W));
      }
    }
    if (sale.refunded) {
      push('blank');
      center('*** REFUNDED ***', W).forEach((t) => push('text', t, { bold: true }));
      if (sale.refund_reason) center(sale.refund_reason, W).forEach((t) => push('text', t));
    }
    if (settings.receipt_footer) {
      push('blank');
      center(settings.receipt_footer, W).forEach((t) => push('text', t));
    }
    return rows;
  }

  function toText(rows, W) {
    const out = [];
    for (const r of rows) {
      if (r.kind === 'rule') out.push('-'.repeat(W));
      else if (r.kind === 'blank') out.push('');
      else if (r.kind === 'center' || r.kind === 'big') out.push(...center(r.text, W));
      else out.push(r.text);
    }
    return out.join('\n');
  }

  // ---- ESC/POS ----
  // Map a few non-ASCII characters to code page 437; others become '?'.
  const CP437 = { '£': 0x9c, '¥': 0x9d, 'é': 0x82, 'è': 0x8a, 'à': 0x85, 'ä': 0x84, 'ö': 0x94, 'ü': 0x81, 'ç': 0x87, 'ñ': 0xa4, 'É': 0x90, 'Ä': 0x8e, 'Ö': 0x99, 'Ü': 0x9a, '°': 0xf8 };
  function encode(text) {
    const out = [];
    for (const ch of String(text).replace(/€/g, 'EUR').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-')) {
      const c = ch.charCodeAt(0);
      if (c >= 32 && c < 127) out.push(c);
      else if (CP437[ch]) out.push(CP437[ch]);
      else out.push(63);
    }
    return out;
  }
  function toEscPos(rows, W, opts) {
    const b = [];
    const cmd = (...x) => b.push(...x);
    const line = (t) => { b.push(...encode(t)); b.push(0x0a); };
    cmd(0x1b, 0x40); // init
    cmd(0x1b, 0x74, 0x00); // code page 437
    for (const r of rows) {
      if (r.kind === 'rule') { cmd(0x1b, 0x61, 0); line('-'.repeat(W)); continue; }
      if (r.kind === 'blank') { line(''); continue; }
      if (r.kind === 'big') {
        cmd(0x1b, 0x61, 1);
        const mag = W >= 30 ? 0x33 : 0x22; // 4x on 58mm, 3x on narrow paper
        cmd(0x1d, 0x21, mag, 0x1b, 0x45, 1);
        line(r.text);
        cmd(0x1d, 0x21, 0x00, 0x1b, 0x45, 0);
        continue;
      }
      if (r.kind === 'center') {
        cmd(0x1b, 0x61, 1);
        if (r.size === 2) cmd(0x1d, 0x21, 0x01); // double height
        if (r.bold) cmd(0x1b, 0x45, 1);
        wrap(r.text, W).forEach(line);
        cmd(0x1d, 0x21, 0x00, 0x1b, 0x45, 0, 0x1b, 0x61, 0);
        continue;
      }
      cmd(0x1b, 0x61, 0);
      if (r.bold) cmd(0x1b, 0x45, 1);
      line(r.text);
      if (r.bold) cmd(0x1b, 0x45, 0);
    }
    cmd(0x1b, 0x64, 4); // feed 4 lines so the paper can be torn off
    if (opts && opts.cut) cmd(0x1d, 0x56, 0x42, 0x00);
    return new Uint8Array(b);
  }

  // ---- HTML for the browser print dialog ----
  function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
  function toHtml(rows, W, paperMm) {
    const p = PAPER[paperMm] || PAPER['58'];
    const fontMm = (p.printMm / (W * 0.6)).toFixed(2);
    const body = rows.map((r) => {
      if (r.kind === 'rule') return `<div class="l">${'-'.repeat(W)}</div>`;
      if (r.kind === 'blank') return '<div class="l">&nbsp;</div>';
      if (r.kind === 'big') return `<div class="big">${esc(r.text)}</div>`;
      if (r.kind === 'center') return `<div class="c${r.size === 2 ? ' h2' : ''}${r.bold ? ' b' : ''}">${esc(r.text)}</div>`;
      return `<div class="l${r.bold ? ' b' : ''}">${esc(r.text)}</div>`;
    }).join('');
    return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Receipt</title><style>
      @page { size: ${paperMm}mm auto; margin: 0; }
      html, body { margin: 0; padding: 0; background: #fff; color: #000; }
      body { width: ${p.printMm}mm; padding: 2mm ${((Number(paperMm) - p.printMm) / 2).toFixed(1)}mm 6mm; font-family: "Courier New", Consolas, monospace; font-size: ${fontMm}mm; line-height: 1.25; }
      .l { white-space: pre; overflow: hidden; }
      .c { text-align: center; white-space: pre-wrap; }
      .h2 { font-size: 1.6em; line-height: 1.15; }
      .b { font-weight: bold; }
      .big { text-align: center; font-size: 4.2em; font-weight: bold; line-height: 1.05; }
    </style></head><body>${body}</body></html>`;
  }

  function printHtml(html) {
    return new Promise((resolve) => {
      const f = document.createElement('iframe');
      f.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
      document.body.appendChild(f);
      const d = f.contentWindow.document;
      d.open(); d.write(html); d.close();
      setTimeout(() => {
        try { f.contentWindow.focus(); f.contentWindow.print(); } catch (_) { /* ignore */ }
        setTimeout(() => f.remove(), 60000);
        resolve();
      }, 250);
    });
  }

  // ---- Bluetooth (BLE) printers, Chrome on laptop or Android over HTTPS/localhost ----
  const BLE_SERVICES = [
    '000018f0-0000-1000-8000-00805f9b34fb',
    'e7810a71-73ae-499d-8c15-faa9aef0c3f2',
    '49535343-fe7d-4ae5-8fa9-9fafd205e455',
    '0000ff00-0000-1000-8000-00805f9b34fb',
    '0000ae30-0000-1000-8000-00805f9b34fb',
    '0000fee7-0000-1000-8000-00805f9b34fb',
  ];
  let bleChar = null;
  async function bleConnect() {
    if (!navigator.bluetooth) throw new Error('This browser cannot reach Bluetooth printers here. Use Chrome on the laptop, or print through the laptop.');
    const dev = await navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: BLE_SERVICES });
    const server = await dev.gatt.connect();
    dev.addEventListener('gattserverdisconnected', () => { bleChar = null; });
    for (const uuid of BLE_SERVICES) {
      let svc;
      try { svc = await server.getPrimaryService(uuid); } catch (_) { continue; }
      const chars = await svc.getCharacteristics();
      const c = chars.find((x) => x.properties.writeWithoutResponse || x.properties.write);
      if (c) { bleChar = c; return dev.name || 'printer'; }
    }
    throw new Error('Connected, but this printer has no print channel the browser can use. Pair it with the laptop instead.');
  }
  async function blePrint(bytes) {
    if (!bleChar) await bleConnect();
    for (let i = 0; i < bytes.length; i += 100) {
      const part = bytes.slice(i, i + 100);
      if (bleChar.properties.writeWithoutResponse) await bleChar.writeValueWithoutResponse(part);
      else await bleChar.writeValue(part);
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  // ---- USB / Bluetooth serial port (Web Serial, Chrome or Edge on the laptop) ----
  let serialPort = null;
  async function serialPrint(bytes) {
    if (!navigator.serial) throw new Error('This browser has no serial port access. Use Chrome or Edge on the laptop.');
    if (!serialPort) {
      serialPort = await navigator.serial.requestPort();
      await serialPort.open({ baudRate: 9600 });
    }
    const w = serialPort.writable.getWriter();
    try { await w.write(bytes); } finally { w.releaseLock(); }
  }

  window.Receipt = { PAPER, build, toText, toEscPos, toHtml, printHtml, bleConnect, blePrint, serialPrint, fmtDate };
})();
