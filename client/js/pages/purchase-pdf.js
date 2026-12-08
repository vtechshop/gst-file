// Purchase PDF.
//
// A separate renderer, like purchase-order-pdf.js: it does not touch
// invoice-pdf.js or proforma-pdf.js, and it derives no tax. Every figure
// printed is a stored column of the purchases / purchase_items rows, so the
// paper and the database cannot disagree about what was bought.
//
// What this document IS matters for how it is labelled. A Tax Invoice is
// issued BY this business and carries its signature; a Purchase Order is
// issued TO a supplier and carries its approval. A purchase is neither: it
// is this business's own record of a bill the VENDOR raised. So it carries
// no "Authorized Signatory" block and says on its face that it is an
// internal record and not a tax invoice - printing it with a signature
// panel would dress a vendor's document up as one of ours.
//
// A4 portrait: the branded letterhead from the saved Business Profile, the
// title with the purchase number, date and payment status, vendor and
// purchased-by panels, the purchase's own details, the item table, then the
// totals beside the amount in words. Item rows flow onto as many pages as
// they need with the head repeated, every closing block is drawn only where
// there is room for it, and the footer repeats on every page.
const PURCH_PDF = {
  MARGIN: 12,
  PAGE_W: 210,
  PAGE_H: 297,
  FOOT: 16,          // space kept clear at the foot of every page
  ACCENT: [0, 77, 64],
  TINT: [236, 242, 241],
  RULE: [150, 150, 150],
  INK: [40, 40, 40],
  MUTED: [110, 110, 110]
};

function purchPdfMoney(v) {
  const n = Number(v) || 0;
  return n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function purchPdfQty(v) {
  return String(Math.round((Number(v) || 0) * 1000) / 1000);
}
function purchPdfDate(v) {
  const s = String(v || '').slice(0, 10);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  return m ? m[3] + '-' + m[2] + '-' + m[1] : (s || '');
}
function purchPdfPercent(v) {
  const n = Number(v) || 0;
  return (Math.round(n * 100) / 100) + '%';
}
function purchPdfTitleCase(v) {
  return String(v || '').replace(/_/g, ' ').replace(/^./, c => c.toUpperCase()).trim();
}

// The business that BOUGHT. Same source the rest of the app reads - the
// profile profile.js caches for every page - with the old global still read
// first where a page happens to set one.
function purchPdfBuyer() {
  const cached = (typeof getCachedProfile === 'function') ? getCachedProfile() : null;
  const p = cached || ((typeof businessProfile === 'object' && businessProfile) ? businessProfile : {}) || {};
  return {
    name: p.business_name || p.trade_name || p.legal_name || p.name || 'Your Business',
    legalName: p.legal_name || '',
    address: p.address || '',
    state: p.state || '',
    district: p.district || '',
    gstin: p.gstin || '',
    pan: p.pan || '',
    phone: p.phone || '',
    email: p.email || '',
    website: p.website || '',
    footerText: p.footer_text || '',
    logo: p.logo_base64 || ''
  };
}

// ── letterhead ────────────────────────────────────────────────────────
function purchPdfHeader(doc, buyer, p) {
  const M = PURCH_PDF.MARGIN;
  const R = PURCH_PDF.PAGE_W - M;

  doc.setFillColor.apply(doc, PURCH_PDF.ACCENT);
  doc.rect(0, 0, PURCH_PDF.PAGE_W, 4, 'F');

  let y = 11;
  let textX = M;
  if (buyer.logo) {
    try {
      doc.addImage(buyer.logo, 'PNG', M, y, 24, 18);
      textX = M + 28;
    } catch (e) { /* a bad logo must not stop the purchase printing */ }
  }

  const rightW = 62;
  const leftW = R - rightW - textX - 4;

  doc.setTextColor.apply(doc, PURCH_PDF.ACCENT);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(15);
  doc.text(String(buyer.name).toUpperCase(), textX, y + 5);

  doc.setTextColor.apply(doc, PURCH_PDF.INK);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8);
  let hy = y + 10;
  const headLines = [];
  if (buyer.legalName && buyer.legalName !== buyer.name) headLines.push(buyer.legalName);
  if (buyer.address) headLines.push(buyer.address);
  const place = [buyer.district, buyer.state].filter(Boolean).join(', ');
  if (place) headLines.push(place);
  const idLine = [buyer.gstin ? 'GSTIN: ' + buyer.gstin : '', buyer.pan ? 'PAN: ' + buyer.pan : ''].filter(Boolean).join('   ');
  if (idLine) headLines.push(idLine);
  const reachLine = [buyer.phone ? 'Ph: ' + buyer.phone : '', buyer.email, buyer.website].filter(Boolean).join('   ');
  if (reachLine) headLines.push(reachLine);
  headLines.forEach(line => {
    doc.splitTextToSize(String(line), leftW).forEach(w => { doc.text(w, textX, hy); hy += 3.8; });
  });

  // ── the document itself, on the right ──
  doc.setTextColor.apply(doc, PURCH_PDF.ACCENT);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(16);
  doc.text('PURCHASE', R, y + 5, { align: 'right' });

  doc.setTextColor.apply(doc, PURCH_PDF.INK);
  doc.setFontSize(10);
  doc.text('Purchase No: ' + String(p.purchase_number || ''), R, y + 11, { align: 'right' });
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.text('Purchase Date: ' + purchPdfDate(p.purchase_date), R, y + 16, { align: 'right' });

  const badge = (purchPdfTitleCase(p.payment_status) || 'Unpaid').toUpperCase();
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8);
  const badgeW = doc.getTextWidth(badge) + 8;
  doc.setFillColor.apply(doc, PURCH_PDF.ACCENT);
  doc.roundedRect(R - badgeW, y + 19, badgeW, 6, 1.2, 1.2, 'F');
  doc.setTextColor(255, 255, 255);
  doc.text(badge, R - badgeW / 2, y + 23.2, { align: 'center' });
  doc.setTextColor.apply(doc, PURCH_PDF.INK);

  y = Math.max(hy, y + 27) + 1;
  doc.setDrawColor.apply(doc, PURCH_PDF.ACCENT);
  doc.setLineWidth(0.6);
  doc.line(M, y, R, y);
  doc.setLineWidth(0.2);
  return y + 5;
}

// ── vendor and purchased-by, as two panels ────────────────────────────
function purchPdfParties(doc, y, buyer, p) {
  const M = PURCH_PDF.MARGIN;
  const R = PURCH_PDF.PAGE_W - M;
  const gap = 6;
  const w = (R - M - gap) / 2;

  const vendor = [
    p.vendor_name,
    p.address,
    [p.district, p.state].filter(Boolean).join(', '),
    p.vendor_gstin ? 'GSTIN: ' + p.vendor_gstin : '',
    p.phone ? 'Phone: ' + p.phone : ''
  ].filter(Boolean);
  const mine = [
    buyer.name,
    buyer.address,
    [buyer.district, buyer.state].filter(Boolean).join(', '),
    buyer.gstin ? 'GSTIN: ' + buyer.gstin : ''
  ].filter(Boolean);

  const wrap = (lines, width) => {
    const out = [];
    lines.forEach(l => doc.splitTextToSize(String(l), width - 6).forEach(s => out.push(s)));
    return out;
  };
  const vLines = wrap(vendor, w);
  const mLines = wrap(mine, w);
  const panelH = Math.max(vLines.length, mLines.length) * 4 + 12;

  const panel = (x, title, lines) => {
    doc.setDrawColor.apply(doc, PURCH_PDF.RULE);
    doc.rect(x, y, w, panelH);
    doc.setFillColor.apply(doc, PURCH_PDF.TINT);
    doc.rect(x, y, w, 7, 'F');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8);
    doc.setTextColor.apply(doc, PURCH_PDF.ACCENT);
    doc.text(title, x + 3, y + 4.8);
    doc.setTextColor.apply(doc, PURCH_PDF.INK);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8.5);
    let ly = y + 11.5;
    lines.forEach((l, i) => {
      if (i === 0) doc.setFont('helvetica', 'bold');
      doc.text(l, x + 3, ly);
      if (i === 0) doc.setFont('helvetica', 'normal');
      ly += 4;
    });
  };
  panel(M, 'VENDOR DETAILS', vLines);
  panel(M + w + gap, 'PURCHASED BY', mLines);
  return y + panelH + 5;
}

// ── the purchase's own details, in a labelled grid ────────────────────
function purchPdfDetails(doc, y, p) {
  const M = PURCH_PDF.MARGIN;
  const R = PURCH_PDF.PAGE_W - M;
  const paid = Number(p.amount_paid) || 0;
  const balance = Math.max(0, round2((Number(p.total_amount) || 0) - paid));
  const cells = [
    ['PURCHASE NO', String(p.purchase_number || '-')],
    ['PURCHASE DATE', purchPdfDate(p.purchase_date) || '-'],
    ['PLACE OF SUPPLY', p.state || '-'],
    ['SUPPLY TYPE', purchPdfTitleCase(p.supply_type) || '-'],
    // NULL reads as Regular - which is what every row written before the
    // gst_category column existed already meant.
    ['GST CATEGORY', purchPdfTitleCase(p.gst_category) || 'Regular'],
    ['PAYMENT STATUS', purchPdfTitleCase(p.payment_status) || '-'],
    ['AMOUNT PAID', purchPdfMoney(paid)],
    ['BALANCE DUE', purchPdfMoney(balance)]
  ];
  const cols = 4;
  const colW = (R - M) / cols;
  const rows = Math.ceil(cells.length / cols);
  const rowH = 10;
  const boxH = rows * rowH;

  doc.setDrawColor.apply(doc, PURCH_PDF.RULE);
  doc.rect(M, y, R - M, boxH);

  cells.forEach((pair, i) => {
    const cx = M + (i % cols) * colW;
    const cy = y + Math.floor(i / cols) * rowH;
    if (i % cols) doc.line(cx, cy, cx, cy + rowH);
    if (i >= cols) doc.line(cx, cy, cx + colW, cy);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(6.5);
    doc.setTextColor.apply(doc, PURCH_PDF.MUTED);
    doc.text(pair[0], cx + 2.5, cy + 4);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8.5);
    doc.setTextColor.apply(doc, PURCH_PDF.INK);
    doc.splitTextToSize(String(pair[1]), colW - 5).slice(0, 1).forEach(s => doc.text(s, cx + 2.5, cy + 8.6));
  });
  return y + boxH + 6;
}

// ── Transport on the printed totals ───────────────────────────────────
//
// The stored header figures (taxable_amount, gst_amount, cgst/sgst/igst)
// INCLUDE the freight and its tax, because freight is part of what this
// purchase cost - see computePurchRollups() in purchase-items.js. The
// totals block has to show the goods and the freight separately, so the
// goods side is recovered by taking the STORED freight figures back off:
// never by recomputing a percentage of anything, and never by treating a
// leftover difference as freight.
//
// Unlike a tax invoice, a purchase prints the RATE as well as the amount.
// On an invoice this business sets the rate, so invoice-pdf.js refuses to
// assert one it cannot read; here the VENDOR set it and the row stores it
// (transport_gst_rate), which is the figure the input tax credit has to
// agree with. A row stored before that column existed has no rate, and
// prints a dash rather than an invented slab.
//
// The split follows the purchase's own supply type, exactly as calcGST()
// splits every line: inter-state is all IGST, intra-state is half CGST and
// half SGST.
//
// Returns has:false for every purchase recorded without freight - which is
// every purchase recorded before this feature - and those print the block
// they always printed.
function purchPdfTransportParts(p) {
  const charge = p.transport_charge;
  if (charge === null || charge === undefined || charge === '') {
    return { has: false, charge: 0, rate: null, gst: 0, igst: 0, cgst: 0, sgst: 0,
             goodsTaxable: round2(p.taxable_amount),
             goodsIgst: round2(p.igst), goodsCgst: round2(p.cgst), goodsSgst: round2(p.sgst) };
  }
  const c = round2(charge);
  const gst = round2(p.transport_gst_amount || 0);
  const interstate = p.supply_type === 'interstate';
  const igst = interstate ? gst : 0;
  const cgst = interstate ? 0 : round2(gst / 2);
  const sgst = interstate ? 0 : round2(gst / 2);
  const storedRate = p.transport_gst_rate;
  return {
    has: true,
    charge: c,
    rate: (storedRate === null || storedRate === undefined || storedRate === '') ? null : Number(storedRate),
    gst, igst, cgst, sgst,
    goodsTaxable: round2(p.taxable_amount - c),
    goodsIgst: round2(p.igst - igst),
    goodsCgst: round2(p.cgst - cgst),
    goodsSgst: round2(p.sgst - sgst)
  };
}

// What the goods alone cost, tax included - the figure the freight lines
// are then added to, so the column adds up down the page.
function purchPdfGoodsTotal(t) {
  return round2(t.goodsTaxable + t.goodsIgst + t.goodsCgst + t.goodsSgst);
}

// The rounding this purchase was saved with. purchases has no round_off
// column, so it is the difference between the stored total and the stored
// parts - not a fresh rounding of anything, which could disagree with the
// total the ledgers and the payment balance are already using.
function purchPdfRoundOff(p) {
  return round2((Number(p.total_amount) || 0)
    - ((Number(p.taxable_amount) || 0) + (Number(p.gst_amount) || 0)));
}

// ── the totals and the amount in words ────────────────────────────────
function purchPdfSummary(doc, y, p) {
  const M = PURCH_PDF.MARGIN;
  const R = PURCH_PDF.PAGE_W - M;

  const t = purchPdfTransportParts(p);
  const rows = [['Taxable Value', purchPdfMoney(t.goodsTaxable)]];
  if (t.goodsCgst > 0) rows.push(['CGST', purchPdfMoney(t.goodsCgst)]);
  if (t.goodsSgst > 0) rows.push(['SGST', purchPdfMoney(t.goodsSgst)]);
  if (t.goodsIgst > 0) rows.push(['IGST', purchPdfMoney(t.goodsIgst)]);
  if (Number(p.cess_amount)) rows.push(['Cess', purchPdfMoney(p.cess_amount)]);
  // Freight, billed by the vendor and never as a product line. The rows
  // add up down the column: goods total, then the charge, then the rate it
  // was taxed at, then that tax, then rounding, then the grand total. The
  // grand total itself is the STORED total_amount, so the freight tax is
  // counted once and the paper agrees with the ledger.
  if (t.has) {
    rows.push(['Goods Total', purchPdfMoney(purchPdfGoodsTotal(t))]);
    rows.push(['Transport Charge', purchPdfMoney(t.charge)]);
    rows.push(['Transport GST Rate', t.rate === null ? '-' : purchPdfPercent(t.rate)]);
    rows.push(['Transport GST Amount', purchPdfMoney(t.gst)]);
  }
  const roundOff = purchPdfRoundOff(p);
  if (Math.abs(roundOff) >= 0.005) rows.push(['Round Off', (roundOff >= 0 ? '+' : '') + purchPdfMoney(roundOff)]);

  const words = (typeof numberToWordsINR === 'function') ? numberToWordsINR(p.total_amount) : '';
  const boxW = 80;
  const boxX = R - boxW;
  const leftW = boxX - M - 6;
  const wordLines = words ? doc.splitTextToSize(words, leftW - 4) : [];
  const summaryH = rows.length * 6 + 11;
  const leftH = wordLines.length ? wordLines.length * 4 + 9 : 0;

  y = purchPdfSpace(doc, y, Math.max(summaryH, leftH) + 4);

  // amount in words, from the shared helper the rest of the app uses
  const ly = y;
  if (wordLines.length) {
    doc.setDrawColor.apply(doc, PURCH_PDF.RULE);
    doc.rect(M, ly, leftW, wordLines.length * 4 + 8);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(7);
    doc.setTextColor.apply(doc, PURCH_PDF.MUTED);
    doc.text('AMOUNT IN WORDS', M + 3, ly + 4.5);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8.5);
    doc.setTextColor.apply(doc, PURCH_PDF.INK);
    let wy = ly + 9.5;
    wordLines.forEach(w => { doc.text(w, M + 3, wy); wy += 4; });
  }
  // the figures, exactly as they are stored
  let ry = y;
  doc.setDrawColor.apply(doc, PURCH_PDF.RULE);
  doc.rect(boxX, ry, boxW, summaryH);
  rows.forEach(r => {
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9);
    doc.setTextColor.apply(doc, PURCH_PDF.INK);
    doc.text(r[0], boxX + 3, ry + 5.5);
    doc.text(r[1], R - 3, ry + 5.5, { align: 'right' });
    ry += 6;
  });
  doc.setFillColor.apply(doc, PURCH_PDF.ACCENT);
  doc.rect(boxX, ry + 0.5, boxW, 10, 'F');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10);
  doc.setTextColor(255, 255, 255);
  doc.text('GRAND TOTAL', boxX + 3, ry + 7);
  doc.text(purchPdfMoney(p.total_amount), R - 3, ry + 7, { align: 'right' });
  doc.setTextColor.apply(doc, PURCH_PDF.INK);

  return Math.max(y + summaryH, y + leftH) + 4;
}

// ── what this sheet is ────────────────────────────────────────────────
// Said plainly, because a purchase sheet on a letterhead otherwise looks
// like a bill this business issued. The vendor's own tax invoice is the
// document that supports the input tax credit; this is the entry made
// against it.
function purchPdfNote(doc, y, p) {
  const M = PURCH_PDF.MARGIN;
  const R = PURCH_PDF.PAGE_W - M;
  const lines = doc.splitTextToSize(
    'This is a computer-generated record of a purchase entered in the books of '
    + String(purchPdfBuyer().name) + '. It is not a tax invoice. The tax invoice raised by '
    + String(p.vendor_name || 'the vendor') + ' is the document of record for this purchase.',
    R - M);
  y = purchPdfSpace(doc, y, lines.length * 3.6 + 6);
  doc.setFont('helvetica', 'italic');
  doc.setFontSize(7.5);
  doc.setTextColor.apply(doc, PURCH_PDF.MUTED);
  lines.forEach(l => { doc.text(l, M, y); y += 3.6; });
  doc.setTextColor.apply(doc, PURCH_PDF.INK);
  doc.setFont('helvetica', 'normal');
  return y + 2;
}

function generatePurchasePDF(purchase, items, mode) {
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const M = PURCH_PDF.MARGIN;
  const p = purchase || {};
  const buyer = purchPdfBuyer();

  let y = purchPdfHeader(doc, buyer, p);
  y = purchPdfParties(doc, y, buyer, p);
  y = purchPdfDetails(doc, y, p);

  // ── items ──
  // Every column is a stored column of the line; nothing here is derived.
  const body = (items || []).map((it, i) => [
    String(i + 1),
    String(it.product_name || ''),
    String(it.hsn_code || '-'),
    purchPdfQty(it.quantity),
    String(it.unit || '-'),
    purchPdfMoney(it.rate),
    purchPdfPercent(it.discount_percentage),
    purchPdfPercent(it.gst_percentage),
    purchPdfMoney(it.gst_amount),
    purchPdfMoney(it.taxable_value)
  ]);

  doc.autoTable({
    startY: y,
    head: [['#', 'DESCRIPTION', 'HSN/SAC', 'QTY', 'UNIT', 'RATE', 'DISC %', 'GST %', 'TAX', 'TAXABLE VALUE']],
    body,
    theme: 'grid',
    styles: { fontSize: 8, cellPadding: 1.8, lineColor: PURCH_PDF.RULE, lineWidth: 0.2, overflow: 'linebreak', textColor: PURCH_PDF.INK },
    headStyles: { fillColor: PURCH_PDF.ACCENT, textColor: 255, fontStyle: 'bold', fontSize: 7.5, lineWidth: 0.2, halign: 'center' },
    alternateRowStyles: { fillColor: [250, 250, 250] },
    columnStyles: {
      0: { cellWidth: 8, halign: 'center' },
      1: { cellWidth: 'auto' },
      2: { cellWidth: 18 },
      3: { cellWidth: 13, halign: 'right' },
      4: { cellWidth: 12, halign: 'center' },
      5: { cellWidth: 19, halign: 'right' },
      6: { cellWidth: 11, halign: 'right' },
      7: { cellWidth: 11, halign: 'right' },
      8: { cellWidth: 19, halign: 'right' },
      9: { cellWidth: 22, halign: 'right' }
    },
    margin: { left: M, right: M, bottom: PURCH_PDF.FOOT },
    // Repeated on every page the table runs onto.
    showHead: 'everyPage'
  });
  y = doc.lastAutoTable.finalY + 6;

  y = purchPdfSummary(doc, y, p);
  purchPdfNote(doc, y, p);

  purchPdfFooters(doc, p, buyer);

  const name = 'Purchase_' + String(p.purchase_number || 'PURCHASE').replace(/[^A-Za-z0-9_-]/g, '_');
  if (mode === 'print') {
    doc.autoPrint();
    window.open(doc.output('bloburl'), '_blank');
  } else {
    doc.save(name + '.pdf');
  }
}

// Returns a y with `need` mm of room above the footer, starting a new page
// if this one has run out. This is what keeps the totals off the item rows.
function purchPdfSpace(doc, y, need) {
  if (y + need <= PURCH_PDF.PAGE_H - PURCH_PDF.FOOT) return y;
  doc.addPage();
  return PURCH_PDF.MARGIN;
}

function purchPdfFooters(doc, p, buyer) {
  const pages = doc.internal.getNumberOfPages();
  const M = PURCH_PDF.MARGIN;
  const R = PURCH_PDF.PAGE_W - M;
  const contact = buyer && (buyer.footerText
    || [buyer.website, buyer.email, buyer.phone].filter(Boolean).join('  |  '));
  for (let i = 1; i <= pages; i++) {
    doc.setPage(i);
    doc.setDrawColor.apply(doc, PURCH_PDF.RULE);
    doc.setLineWidth(0.2);
    doc.line(M, PURCH_PDF.PAGE_H - 11, R, PURCH_PDF.PAGE_H - 11);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    doc.setTextColor.apply(doc, PURCH_PDF.MUTED);
    doc.text('Purchase No. ' + String(p.purchase_number || ''), M, PURCH_PDF.PAGE_H - 7);
    if (contact) doc.text(String(contact), PURCH_PDF.PAGE_W / 2, PURCH_PDF.PAGE_H - 7, { align: 'center' });
    doc.text('Page ' + i + ' of ' + pages, R, PURCH_PDF.PAGE_H - 7, { align: 'right' });
    doc.setTextColor.apply(doc, PURCH_PDF.INK);
  }
}
