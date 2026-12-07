// Receipt layout and printing.
// build() makes one layout (rows). The rows then become plain text
// (preview, QR code, email), a black-and-white picture for thermal
// printers (the default, because it prints large, dark and sharp on any
// ESC/POS printer), ESC/POS text for printers that cannot print pictures,
// or a page for the browser's own print dialog.
(function () {
  const C = window.PosCalc;

  // Paper presets. "dots" is the printable width at 8 dots per mm (203 dpi).
  // Narrow 40 mm rolls print about 32 mm wide; the width test shows the real edge.
  const PAPER = {
    '40': { mm: 40, dots: 312 }, // prints 39 mm wide
    '58': { mm: 58, dots: 384 },
    '80': { mm: 80, dots: 576 },
  };
  // Text height in printer dots (8 dots = 1 mm), so letters stay the same
  // size on any paper. Narrow paper gets fewer letters per line, not smaller ones.
  const TEXT_PX = { normal: 24, large: 28, xlarge: 34 };

  // The black-and-white shop logo printed at the top of the receipt.
  // It is loaded once; printing waits for it with logoReady().
  const LOGO_SRC = '/brand/receipt-logo.png';
  let logoImg = null;
  let logoLoad = null;
  function logoReady() {
    if (!logoLoad) {
      logoLoad = new Promise((resolve) => {
        const img = new Image();
        img.onload = () => { logoImg = img; resolve(true); };
        img.onerror = () => resolve(false);
        img.src = LOGO_SRC;
      });
    }
    return logoLoad;
  }
  // Logo width as a share of the printable width.
  const LOGO_SIZE = { small: 0.6, large: 1 };

  function pad2(n) { return String(n).padStart(2, '0'); }
  function fmtDate(iso) {
    const d = new Date(iso);
    return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${d.getFullYear()} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  // ---- layout ----
  // Rows do not depend on the paper width; each output wraps them itself.
  // rule | blank | big {text} | center {text, size, bold} | text {text, indent, bold}
  // lr {left, right, bold, indent, split}: text on the left, amount on the right
  function build(sale, settings, opts = {}) {
    const cur = settings.currency || '$';
    const m = (c) => C.formatMoney(c, '');
    const taxName = settings.tax_name || 'GST';
    const rows = [];
    const push = (kind, extra) => rows.push(Object.assign({ kind }, extra || {}));

    push('rule');
    push('center', { text: 'Order number', bold: true });
    push('big', { text: String(sale.order_no == null ? '?' : sale.order_no) });
    if (sale.customer_name) push('center', { text: sale.customer_name, size: 2, bold: true });
    push('rule');
    // The logo already shows the shop name, so this line is left out when the logo prints.
    push('center', { text: 'Welcome to ' + (settings.shop_name || ''), bold: true, shop: true });
    if (settings.shop_address) push('center', { text: settings.shop_address });
    if (settings.shop_phone) push('center', { text: 'Phone: ' + settings.shop_phone });
    if (settings.shop_email) push('center', { text: settings.shop_email });
    if (settings.tax_id) push('center', { text: (settings.tax_id_label || 'Tax ID') + ': ' + settings.tax_id });
    push('center', { text: sale.refunded ? 'REFUND - TAX INVOICE' : 'TAX INVOICE', bold: true });
    if (opts.copy) push('center', { text: '** COPY **', bold: true });
    push('blank');

    push('lr', { left: `ORD #${sale.invoice_no || 'NEW'} -REG #${sale.reg_no || 1}-`, right: fmtDate(sale.created_at), split: true });
    if (sale.staff_name) push('text', { text: 'Served by: ' + sale.staff_name });
    push('lr', { left: 'QTY ITEM', right: 'TOTAL', bold: true });

    for (const l of sale.lines) {
      push('lr', { left: `${l.qty} ${l.name}`, right: l.free ? 'FREE' : m(l.qty * l.unit_price), indent: 2 });
      for (const a of l.addons || []) push('text', { text: `+ ${a.name}${a.price ? ' ' + m(a.price) : ''}`, indent: 2 });
      if (l.kind === 'deal' && l.component_names && l.component_names.length) push('text', { text: l.component_names.join(', '), indent: 2 });
      if (l.note) push('text', { text: '* ' + l.note, indent: 2 });
    }
    push('blank');
    if (sale.discount_amount) { // a subtotal only says something new when there is a discount
      push('lr', { left: 'Subtotal', right: m(sale.subtotal) });
      const label = 'Discount' + (sale.discount_type === 'percent' ? ` ${sale.discount_value}%` : '') + (sale.discount_note ? ` (${sale.discount_note})` : '');
      push('lr', { left: label, right: '-' + m(sale.discount_amount) });
    }
    push('lr', { left: settings.total_label || 'Total', right: cur + m(sale.total), bold: true });
    const method = (sale.payment_method || '').toUpperCase();
    if (sale.payment_method === 'cash' && sale.tendered != null) {
      push('lr', { left: 'CASH', right: m(sale.tendered) });
      push('lr', { left: 'Change', right: m(sale.change_given || 0) });
    } else {
      push('lr', { left: method === 'MOBILE' ? 'MOBILE PAY' : method === 'CARD' ? 'CARD' : method, right: m(sale.total) });
    }
    push('blank');
    push('lr', { left: `Incl. ${taxName}`, right: m(sale.tax_total) });
    const taxes = sale.taxes || [];
    if (taxes.length > 1 || (taxes.length === 1 && taxes[0].rate === 0)) {
      for (const t of taxes) {
        if (t.rate === 0) push('lr', { left: `${taxName}-free sales`, right: m(t.gross), indent: 2 });
        else push('lr', { left: `${taxName} ${t.rate}% on ${m(t.gross)}`, right: m(t.tax), indent: 2 });
      }
    }
    if (sale.refunded) {
      push('blank');
      push('center', { text: '*** REFUNDED ***', bold: true });
      if (sale.refund_reason) push('center', { text: sale.refund_reason });
    }
    if (settings.receipt_footer) {
      push('blank');
      push('center', { text: settings.receipt_footer });
    }
    return rows;
  }

  // ---- plain text (fixed width) ----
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
  function lrText(r, W) {
    const right = String(r.right || '');
    if (r.split && r.left.length + 1 + right.length > W) {
      return [...wrap(r.left, W), ' '.repeat(Math.max(0, W - right.length)) + right];
    }
    const ind = r.indent || 0;
    const first = wrap(r.left, W);
    const lines = first.length > 1 ? [first[0], ...wrap(first.slice(1).join(' '), W - ind).map((l) => ' '.repeat(ind) + l)] : first;
    const last = lines[lines.length - 1];
    if (last.length + 1 + right.length <= W) lines[lines.length - 1] = last + ' '.repeat(W - last.length - right.length) + right;
    else lines.push(' '.repeat(Math.max(0, W - right.length)) + right);
    return lines;
  }
  // Lines of at most W characters: { t, align, bold, tall, big }
  function textLines(rows, W) {
    const out = [];
    const add = (t, o) => out.push(Object.assign({ t, align: 'l' }, o || {}));
    for (const r of rows) {
      if (r.kind === 'rule') add('-'.repeat(W));
      else if (r.kind === 'blank') add('');
      else if (r.kind === 'big') add(r.text, { align: 'c', big: true, bold: true });
      else if (r.kind === 'center') wrap(r.text, W).forEach((l) => add(l, { align: 'c', bold: r.bold, tall: r.size === 2 }));
      else if (r.kind === 'text') { const ind = r.indent || 0; wrap(r.text, W - ind).forEach((l) => add(' '.repeat(ind) + l, { bold: r.bold })); }
      else if (r.kind === 'lr') lrText(r, W).forEach((l) => add(l, { bold: r.bold }));
    }
    return out;
  }
  function toText(rows, W) {
    return textLines(rows, W).map((l) => (l.align === 'c' ? ' '.repeat(Math.max(0, Math.floor((W - l.t.length) / 2))) + l.t : l.t)).join('\n');
  }

  // ---- picture of the receipt, pure black on white ----
  // o: { dots, size: normal|large|xlarge, darkness: normal|dark|darkest }
  function toCanvas(rows, o) {
    const W = o.dots || 312;
    const base = TEXT_PX[o.size] || TEXT_PX.large;
    const heavy = o.darkness !== 'normal';              // bold letters everywhere
    const stroke = o.darkness === 'darkest' ? 2 : o.darkness === 'dark' ? 1 : 0; // thicker strokes
    const side = 4;
    const inner = W - side * 2;
    const fam = 'Arial, "Helvetica Neue", Helvetica, "Liberation Sans", sans-serif';
    const font = (px, bold) => `${bold || heavy ? 'bold ' : ''}${px}px ${fam}`;
    const mc = document.createElement('canvas').getContext('2d');
    const width = (t, px, bold) => { mc.font = font(px, bold); return mc.measureText(t).width + stroke; };
    const wrapPx = (text, px, bold, max) => {
      const words = String(text || '').split(/\s+/).filter(Boolean);
      const out = [];
      let cur = '';
      for (let w of words) {
        while (width(w, px, bold) > max) { // break a word that is wider than the line
          let n = w.length - 1;
          while (n > 1 && width(w.slice(0, n), px, bold) > max) n--;
          if (cur) { out.push(cur); cur = ''; }
          out.push(w.slice(0, n));
          w = w.slice(n);
        }
        const tryLine = cur ? cur + ' ' + w : w;
        if (width(tryLine, px, bold) <= max) cur = tryLine;
        else { out.push(cur); cur = w; }
      }
      if (cur) out.push(cur);
      return out.length ? out : [''];
    };

    const ops = [];
    let y = 6;
    // logo first, centred
    const logoShare = LOGO_SIZE[o.logo];
    if (logoShare && logoImg) {
      const lw = Math.round(Math.min(inner, 248) * logoShare); // about 31 mm at most, so wider paper does not make it longer
      const lh = Math.round(lw * logoImg.naturalHeight / logoImg.naturalWidth);
      ops.push({ logo: true, x: Math.round((W - lw) / 2), y, w: lw, h: lh });
      y += lh + 8;
    }
    // Shrink one line only if it is still too wide (a long date or number on narrow paper).
    const line = (t, px, bold, x, align) => {
      let size = px;
      while (size > 14 && width(t, size, bold) > inner) size -= 1;
      ops.push({ t, px: size, bold, x, align, y });
    };
    const step = (px) => { y += Math.round(px * 1.4); }; // clear space between lines
    const indentPx = (n) => Math.round(n * base * 0.5);

    for (const r of rows) {
      if (r.shop && ops.length && ops[0].logo) continue;
      if (r.kind === 'rule') { ops.push({ rule: true, y: y + 5 }); y += 14; continue; }
      if (r.kind === 'blank') { y += Math.round(base * 0.5); continue; }
      if (r.kind === 'big') {
        let px = Math.round(base * 3.4);
        while (px > base && width(r.text, px, true) > inner) px -= 2;
        line(r.text, px, true, W / 2, 'center');
        y += Math.round(px * 1.08);
        continue;
      }
      if (r.kind === 'center') {
        const px = r.size === 2 ? Math.round(base * 1.25) : base;
        for (const l of wrapPx(r.text, px, r.bold, inner)) { line(l, px, r.bold, W / 2, 'center'); step(px); }
        continue;
      }
      if (r.kind === 'text') {
        const ind = indentPx(r.indent || 0);
        for (const l of wrapPx(r.text, base, r.bold, inner - ind)) { line(l, base, r.bold, side + ind, 'left'); step(base); }
        continue;
      }
      if (r.kind === 'lr') {
        const right = String(r.right || '');
        const rw = width(right, base, r.bold);
        const gap = Math.round(base * 0.5);
        // Amount on its own line when the text would not fit beside it without breaking words.
        if (r.split && width(r.left, base, r.bold) + gap + rw > inner) {
          for (const l of wrapPx(r.left, base, r.bold, inner)) { line(l, base, r.bold, side, 'left'); step(base); }
          line(right, base, r.bold, W - side, 'right'); step(base);
          continue;
        }
        // The text uses the full width; the amount goes at the end of its last line,
        // or on a line of its own when there is no room left there.
        const ind = indentPx(r.indent || 0);
        const first = wrapPx(r.left, base, r.bold, inner);
        const lines = first.length > 1 ? [first[0], ...wrapPx(first.slice(1).join(' '), base, r.bold, inner - ind)] : first;
        lines.forEach((l, i) => { line(l, base, r.bold, side + (i ? ind : 0), 'left'); if (i < lines.length - 1) step(base); });
        const lastX = side + (lines.length > 1 ? ind : 0) + width(lines[lines.length - 1], base, r.bold);
        if (lastX + gap + rw > W - side) step(base);
        line(right, base, r.bold, W - side, 'right');
        step(base);
      }
    }
    const H = Math.ceil(y + 10);
    const cv = document.createElement('canvas');
    cv.width = W;
    cv.height = H;
    const g = cv.getContext('2d');
    g.fillStyle = '#fff';
    g.fillRect(0, 0, W, H);
    g.fillStyle = '#000';
    g.strokeStyle = '#000';
    g.textBaseline = 'top';
    g.lineJoin = 'round';
    for (const op of ops) {
      if (op.rule) { g.fillRect(side, op.y, inner, 3); continue; }
      if (op.logo) { g.drawImage(logoCanvas(op.w, op.h, o.darkness), op.x, op.y); continue; }
      g.font = font(op.px, op.bold);
      g.textAlign = op.align;
      g.fillText(op.t, op.x, op.y);
      if (stroke) { g.lineWidth = stroke; g.strokeText(op.t, op.x, op.y); }
    }
    threshold(g, W, H);
    return cv;
  }

  // The logo scaled to print size. Its fine lines turn grey when made smaller,
  // so it gets a lighter cut-off than text, and thin lines stay black.
  function logoCanvas(w, h, darkness) {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, w, h);
    g.imageSmoothingQuality = 'high';
    g.drawImage(logoImg, 0, 0, w, h);
    threshold(g, w, h, darkness === 'darkest' ? 225 : darkness === 'normal' ? 185 : 205);
    return c;
  }

  // Turn grey edges into black or white, so the printer does not dither them into faint dots.
  function threshold(g, W, H, cut = 170) {
    const img = g.getImageData(0, 0, W, H);
    const d = img.data;
    for (let i = 0; i < d.length; i += 4) {
      const v = (d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000 < cut ? 0 : 255;
      d[i] = d[i + 1] = d[i + 2] = v;
      d[i + 3] = 255;
    }
    g.putImageData(img, 0, 0);
  }

  // A test strip that shows where the paper edge cuts off the print.
  function widthTestCanvas(o) {
    const W = o.dots || 312;
    const cv = document.createElement('canvas');
    cv.width = W;
    cv.height = 200;
    const g = cv.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, W, 200);
    g.fillStyle = '#000';
    g.fillRect(0, 0, W, 4); g.fillRect(0, 196, W, 4); g.fillRect(0, 0, 4, 200); g.fillRect(W - 4, 0, 4, 200);
    for (let x = 0; x <= W; x += 8) g.fillRect(Math.min(x, W - 2), 4, 2, x % 40 === 0 ? 30 : 14); // a mark every mm, long every 5 mm
    g.font = 'bold 26px Arial, sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'top';
    g.fillText(`${W} dots = ${W / 8} mm`, W / 2, 60);
    g.font = 'bold 20px Arial, sans-serif';
    g.fillText('All 4 edges should show', W / 2, 110);
    g.fillText('ABCDEFGHIJ 0123456789', W / 2, 140);
    threshold(g, W, 200);
    return cv;
  }

  // ---- ESC/POS ----
  const ESC = 0x1b, GS = 0x1d;
  // Optional: ask the printer to heat longer for darker print. Many small
  // printers accept these; a printer that does not usually ignores them.
  function heatCommands(darkness) {
    const time = darkness === 'darkest' ? 240 : darkness === 'dark' ? 180 : 120;
    return [ESC, 0x37, 7, time, 2, 0x12, 0x23, darkness === 'normal' ? 0x0f : 0x1f];
  }
  function canvasToEscPos(cv, o = {}) {
    const W = cv.width, H = cv.height;
    const bw = Math.ceil(W / 8);
    const px = cv.getContext('2d').getImageData(0, 0, W, H).data;
    const b = [ESC, 0x40];
    if (o.heat) b.push(...heatCommands(o.darkness));
    b.push(ESC, 0x61, 1); // centre the picture if the head is wider than it
    const BAND = 96; // send in bands so small printers do not run out of memory
    for (let y0 = 0; y0 < H; y0 += BAND) {
      const h = Math.min(BAND, H - y0);
      b.push(GS, 0x76, 0x30, 0, bw & 0xff, bw >> 8, h & 0xff, h >> 8);
      for (let y = y0; y < y0 + h; y++) {
        for (let xb = 0; xb < bw; xb++) {
          let byte = 0;
          for (let bit = 0; bit < 8; bit++) {
            const x = xb * 8 + bit;
            if (x < W && px[(y * W + x) * 4] === 0) byte |= 0x80 >> bit;
          }
          b.push(byte);
        }
      }
    }
    b.push(ESC, 0x61, 0);
    if (!o.noFeed) b.push(ESC, 0x64, 4); // feed so the paper can be torn off
    if (o.cut) b.push(GS, 0x56, 0x42, 0x00);
    return new Uint8Array(b);
  }

  // Printer's own letters, for printers that cannot print pictures.
  // Always bold and double-struck; larger sizes use double height or width.
  const CP437 = { '£': 0x9c, '¥': 0x9d, 'é': 0x82, 'è': 0x8a, 'à': 0x85, 'ä': 0x84, 'ö': 0x94, 'ü': 0x81, 'ç': 0x87, 'ñ': 0xa4, 'É': 0x90, 'Ä': 0x8e, 'Ö': 0x99, 'Ü': 0x9a, 'å': 0x86, 'Å': 0x8f, '°': 0xf8 };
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
  function textChars(o) {
    const dots = o.dots || 312;
    return Math.floor(dots / (o.size === 'xlarge' && dots >= 384 ? 24 : 12)); // font A is 12 dots wide
  }
  function toEscPosText(rows, o = {}) {
    const W = textChars(o);
    const wide = o.size === 'xlarge' && (o.dots || 312) >= 384;
    const size = wide ? 0x11 : o.size === 'normal' ? 0x00 : 0x01; // double height keeps the letters per line
    const b = [ESC, 0x40, ESC, 0x74, 0x00, ESC, 0x4d, 0x00, ESC, 0x45, 1, ESC, 0x47, 1];
    if (o.heat) b.push(...heatCommands(o.darkness));
    for (const l of textLines(rows, W)) {
      b.push(ESC, 0x61, l.align === 'c' ? 1 : 0);
      if (l.big) b.push(GS, 0x21, W >= 24 ? 0x33 : 0x22);
      else b.push(GS, 0x21, l.tall && size === 0 ? 0x01 : size);
      b.push(...encode(l.t), 0x0a);
    }
    b.push(GS, 0x21, 0, ESC, 0x61, 0, ESC, 0x64, 4);
    if (o.cut) b.push(GS, 0x56, 0x42, 0x00);
    return new Uint8Array(b);
  }

  // ---- browser print dialog: print the same picture at its real size ----
  function canvasToHtml(cv, o = {}) {
    const paper = PAPER[o.paper] || PAPER['40'];
    const mmWide = cv.width / 8;
    const sideMm = Math.max(0, (paper.mm - mmWide) / 2).toFixed(1);
    return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Receipt</title><style>
      @page { size: ${paper.mm}mm ${Math.ceil(cv.height / 8 + 8)}mm; margin: 0; }
      html, body { margin: 0; padding: 0; background: #fff; }
      body { padding: 1mm ${sideMm}mm 6mm; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
      img { display: block; width: ${mmWide}mm; image-rendering: pixelated; image-rendering: crisp-edges; }
    </style></head><body><img src="${cv.toDataURL('image/png')}"></body></html>`;
  }

  function printHtml(html) {
    return new Promise((resolve) => {
      const f = document.createElement('iframe');
      f.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
      document.body.appendChild(f);
      const d = f.contentWindow.document;
      d.open(); d.write(html); d.close();
      const go = () => {
        try { f.contentWindow.focus(); f.contentWindow.print(); } catch (_) { /* ignore */ }
        setTimeout(() => f.remove(), 60000);
        resolve();
      };
      const img = d.querySelector('img');
      if (img && !img.complete) img.onload = () => setTimeout(go, 50);
      else setTimeout(go, 250);
    });
  }

  // One call for the app: bytes for a thermal printer, from the device settings.
  // o: { paper, dots, style: image|text, size, darkness, heat, cut }
  function toPrinterBytes(rows, o) {
    if (o.style !== 'text') return canvasToEscPos(toCanvas(rows, o), o);
    // Printer letters: the logo still goes on top as a picture, if one is wanted.
    if (!LOGO_SIZE[o.logo] || !logoImg) return toEscPosText(rows, o);
    const text = toEscPosText(rows.filter((r) => !r.shop), o); // the logo shows the shop name
    const pic = canvasToEscPos(toCanvas([], o), Object.assign({}, o, { cut: false, noFeed: true }));
    const out = new Uint8Array(pic.length + text.length);
    out.set(pic, 0);
    out.set(text, pic.length);
    return out;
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
    for (let i = 0; i < bytes.length; i += 180) {
      const part = bytes.slice(i, i + 180);
      if (bleChar.properties.writeWithoutResponse) await bleChar.writeValueWithoutResponse(part);
      else await bleChar.writeValue(part);
      await new Promise((r) => setTimeout(r, 20));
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

  window.Receipt = {
    PAPER, TEXT_PX, LOGO_SIZE, logoReady, build, toText, toCanvas, widthTestCanvas, canvasToEscPos, toEscPosText, textChars, canvasToHtml, toPrinterBytes,
    printHtml, bleConnect, blePrint, serialPrint, fmtDate,
  };
})();
