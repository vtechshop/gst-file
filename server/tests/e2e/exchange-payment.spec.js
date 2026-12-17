// Correcting a cash payment on an invoice that also took a machine in part
// exchange - the workflow production invoice 386 needs, driven in a real
// browser against the disposable database.
//
// WHY THIS EXISTS. 386 was saved fully paid, 75,000 in cash, and then had an
// 55,000 machine recorded against it. The cash figure is wrong: the customer
// handed over a machine plus 20,000, not 75,000 in cash. syncExchangePayment
// caps the automatic row at whatever the invoice still owes, so with the
// wrong cash figure standing the machine records as 0 and the correction has
// to be made by hand. These specs prove the whole correction path works, in
// the order it has to be done, before it is done on real data.
//
// NOTHING HERE TOUCHES PRODUCTION. The invoice below is seeded into the
// scratch database named by STOCK_TEST_DATABASE_URL, under the e2e user, with
// its own invoice number. global-setup refuses to run against anything that
// looks like a hosted database, and fixtures.js rewrites every API call the
// browser makes to this harness's own port.
//
// THE FIGURES mirror 386: a 75,000 inclusive bill at 18% intrastate, so
// taxable 63,559.32 + GST 11,440.68 = 75,000.00 exactly. They are exact on
// purpose - the save path refuses an invoice whose header disagrees with its
// own lines by more than a paisa when a machine is recorded against it.
const { test, expect } = require('./fixtures');

const INV = 'E2E-386';
const TAXABLE = 63559.32;
const GST = 11440.68;
const HALF = 5720.34;          // CGST and SGST each, intrastate
const TOTAL = 75000.00;
const MACHINE = '8 inch Chapathi Press (VTECH)';
const MACHINE_VALUE = 55000.00;
const WRONG_CASH = 75000.00;   // what 386 wrongly records today
const RIGHT_CASH = 20000.00;   // what the customer actually paid in cash

// The automatic exchange row is keyed by these, from exchange-payment.js.
const EXCHANGE_SEQ = -1;

let invoiceId = null;
let taxBefore = null;

// Serial, and deliberately so: this is one workflow in the order a person
// must perform it, not seven independent checks. Step 5 cannot pass before
// step 4 has freed the room for it.
test.describe.configure({ mode: 'serial' });

test.describe('Invoice 386 - correcting the cash payment', () => {
  test.beforeAll(async ({ db, seeded }) => {
    // A clean slate for this invoice number only. Deleting the header takes
    // the items and the trade-in with it; the payments are removed by hand
    // because payments deliberately survive their invoice.
    const { rows: old } = await db.query(
      'SELECT id FROM b2c_invoices WHERE user_id = $1 AND invoice_number = $2',
      [seeded.userId, INV]);
    for (const r of old) {
      await db.query('DELETE FROM payments WHERE user_id = $1 AND invoice_id = $2',
        [seeded.userId, r.id]);
    }
    await db.query('DELETE FROM b2c_invoices WHERE user_id = $1 AND invoice_number = $2',
      [seeded.userId, INV]);

    const { rows } = await db.query(
      `INSERT INTO b2c_invoices
         (user_id, customer_name, phone, address, state, district, invoice_number,
          invoice_date, taxable_amount, gst_percentage, gst_amount, cgst, sgst, igst,
          total_amount, supply_type)
       VALUES ($1, 'Padmavathi patil', '9876500123', '12 Mill Road', 'Tamil Nadu',
               'Coimbatore', $2, CURRENT_DATE, $3, 18, $4, $5, $5, 0, $6, 'intrastate')
       RETURNING id`,
      [seeded.userId, INV, TAXABLE, GST, HALF, TOTAL]);
    invoiceId = rows[0].id;

    await db.query(
      `INSERT INTO invoice_items
         (user_id, invoice_id, invoice_type, product_name, hsn_code, unit, quantity,
          rate, discount_percentage, gst_percentage, taxable_value, gst_amount,
          cgst, sgst, igst, total_amount, gst_treatment, sort_order)
       VALUES ($1, $2, 'b2c', '10 inch Chapathi Press', '84388090', 'NOS', 1,
               $3, 0, 18, $3, $4, $5, $5, 0, $6, 'taxable', 1)`,
      [seeded.userId, invoiceId, TAXABLE, GST, HALF, TOTAL]);

    // record_only: nothing comes off the taxable value, which is what Rule 27
    // requires and what the constraint below enforces (applied_adjustment must
    // be 0 under this treatment).
    await db.query(
      `INSERT INTO invoice_return_adjustments
         (user_id, created_by, invoice_id, invoice_type, machine_name, brand_model,
          quantity, condition, return_value, tax_treatment, applied_adjustment)
       VALUES ($1, $1, $2, 'b2c', $3, 'VTECH', 1, 'DEFECTIVE', $4, 'record_only', 0)`,
      [seeded.userId, invoiceId, MACHINE, MACHINE_VALUE]);

    const { rows: t } = await db.query(
      'SELECT taxable_amount, gst_amount, cgst, sgst, total_amount FROM b2c_invoices WHERE id = $1',
      [invoiceId]);
    taxBefore = t[0];
  });

  // ── helpers ────────────────────────────────────────────────────────────

  async function openList(page, seeded) {
    await page.goto(seeded.baseURL + '/invoice-list.html', { waitUntil: 'domcontentloaded' });
    await page.fill('#invListSearch', INV);
    // The row is painted by the page's own fetch, so wait for it rather than
    // for a delay.
    await expect(page.locator('#invListTableBody tr', { hasText: INV })).toHaveCount(1);
    return page.locator('#invListTableBody tr', { hasText: INV });
  }

  async function openPaymentModal(page, seeded) {
    const row = await openList(page, seeded);
    await row.locator('span.badge.clickable').click();
    await expect(page.locator('#markPaymentModal')).toHaveClass(/open/);
    await expect(page.locator('#mpInvoiceLabel')).toContainText(INV);
  }

  // What the ledger says, as the application computes it.
  async function ledger(db) {
    const { rows } = await db.query(
      `SELECT amount_paid, payment_status, total_amount
         FROM b2c_invoices WHERE id = $1`, [invoiceId]);
    const { rows: pays } = await db.query(
      `SELECT amount, method, client_seq, note FROM payments
         WHERE user_id = (SELECT user_id FROM b2c_invoices WHERE id = $1)
           AND invoice_id = $1 AND invoice_type = 'b2c'
         ORDER BY client_seq NULLS FIRST, created_at`, [invoiceId]);
    return {
      paid: Number(rows[0].amount_paid),
      status: rows[0].payment_status,
      balance: Number(rows[0].total_amount) - Number(rows[0].amount_paid),
      payments: pays,
      exchange: pays.find(p => Number(p.client_seq) === EXCHANGE_SEQ) || null
    };
  }

  // ── the workflow ───────────────────────────────────────────────────────

  test('XE1 the seeded bill opens in the list at its full value', async ({ page, seeded }, testInfo) => {
    const row = await openList(page, seeded);
    await expect(row).toContainText('Padmavathi patil');
    await expect(row).toContainText('75,000');
    await testInfo.attach('XE1-invoice-list', {
      body: await page.screenshot({ fullPage: false }), contentType: 'image/png'
    });
  });

  test('XE2 recording the wrong 75,000 cash reproduces 386 state', async ({ page, seeded, db }, testInfo) => {
    await openPaymentModal(page, seeded);
    await page.fill('#mpAmount', String(WRONG_CASH));
    await page.selectOption('#mpMethod', 'cash');
    await page.click('button:has-text("Receive Payment")');
    // A successful receipt CLOSES the modal - submitReceivePayment() calls
    // closeMarkPaymentModal() and then refreshes the list in place. (Removing
    // a payment is the opposite: that one keeps the modal open, because the
    // user is still looking at the history list it acted on.)
    await expect(page.locator('#markPaymentModal')).not.toHaveClass(/open/);
    const row = page.locator('#invListTableBody tr', { hasText: INV });
    await expect(row).toContainText('PAID');

    const l = await ledger(db);
    expect(l.paid).toBeCloseTo(WRONG_CASH, 2);
    expect(l.status).toBe('paid');
    expect(l.balance).toBeCloseTo(0, 2);
    // The machine has recorded nothing: there is no room for it.
    expect(l.exchange).toBeNull();

    await testInfo.attach('XE2-wrong-cash-recorded', {
      body: await page.screenshot(), contentType: 'image/png'
    });
  });

  test('XE3 the payment history shows the single cash row', async ({ page, seeded }, testInfo) => {
    await openPaymentModal(page, seeded);
    const history = page.locator('#mpHistoryList');
    await expect(history).toContainText('75,000');
    await expect(history.locator('.inv-pay-remove')).toHaveCount(1);
    await expect(page.locator('#mpOutstanding')).toContainText('0');
    await testInfo.attach('XE3-payment-history', {
      body: await page.screenshot(), contentType: 'image/png'
    });
  });

  test('XE4 a 20,000 payment is refused while the 75,000 row stands', async ({ page, seeded, db }, testInfo) => {
    await openPaymentModal(page, seeded);
    await page.fill('#mpAmount', String(RIGHT_CASH));
    await page.selectOption('#mpMethod', 'cash');
    await page.click('button:has-text("Receive Payment")');

    // This is the reason the order of the correction is forced: the route
    // refuses anything above what the invoice still owes, and it owes nothing.
    await expect(page.locator('#mpError')).toContainText(/exceed/i);

    const l = await ledger(db);
    expect(l.paid).toBeCloseTo(WRONG_CASH, 2);
    expect(l.payments).toHaveLength(1);

    await testInfo.attach('XE4-overpayment-refused', {
      body: await page.screenshot(), contentType: 'image/png'
    });
  });

  test('XE5 removing the cash row returns the whole bill to outstanding', async ({ page, seeded, db }, testInfo) => {
    await openPaymentModal(page, seeded);
    await page.locator('#mpHistoryList .inv-pay-remove').first().click();
    // showConfirm() is the application's own modal, not a browser dialog.
    await page.click('#confirmYes');
    await expect(page.locator('#mpHistoryList')).not.toContainText('75,000');

    const l = await ledger(db);
    expect(l.paid).toBeCloseTo(0, 2);
    expect(l.balance).toBeCloseTo(TOTAL, 2);
    expect(l.payments).toHaveLength(0);

    await testInfo.attach('XE5-cash-row-removed', {
      body: await page.screenshot(), contentType: 'image/png'
    });
  });

  test('XE6 20,000 cash is accepted once there is room', async ({ page, seeded, db }, testInfo) => {
    await openPaymentModal(page, seeded);
    await page.fill('#mpAmount', String(RIGHT_CASH));
    await page.selectOption('#mpMethod', 'cash');
    await page.click('button:has-text("Receive Payment")');
    await expect(page.locator('#markPaymentModal')).not.toHaveClass(/open/);
    const row = page.locator('#invListTableBody tr', { hasText: INV });
    await expect(row).toContainText('PARTIAL');

    const l = await ledger(db);
    expect(l.paid).toBeCloseTo(RIGHT_CASH, 2);
    expect(l.status).toBe('partial');
    // Still nothing from the machine: syncExchangePayment runs on invoice
    // save, not on a payment. This is why Update has to be pressed.
    expect(l.exchange).toBeNull();
    expect(l.balance).toBeCloseTo(TOTAL - RIGHT_CASH, 2);

    await testInfo.attach('XE6-correct-cash-recorded', {
      body: await page.screenshot(), contentType: 'image/png'
    });
  });

  test('XE7 pressing Update writes the machine at its full 55,000', async ({ page, seeded, db }, testInfo) => {
    await page.goto(seeded.baseURL + '/invoice.html?type=b2c&id=' + invoiceId,
      { waitUntil: 'domcontentloaded' });
    // The form is ready when the invoice it was asked to edit has arrived.
    await expect(page.locator('#invSaveBtn')).toBeVisible();
    await expect(page.locator('#invSaveBtn')).toContainText(/update/i);

    await testInfo.attach('XE7a-invoice-loaded-for-edit', {
      body: await page.screenshot(), contentType: 'image/png'
    });

    await page.click('#invSaveBtn');
    // Saving navigates back to the list, or shows a toast; either way the
    // ledger is what this test is about.
    await expect.poll(async () => (await ledger(db)).exchange !== null,
      { timeout: 20000, message: 'the exchange row was never written' }).toBe(true);

    const l = await ledger(db);
    expect(Number(l.exchange.amount)).toBeCloseTo(MACHINE_VALUE, 2);
    expect(l.exchange.method).toBe('other');
    expect(l.exchange.note || '').toContain('8 inch Chapathi Press');
    expect(l.paid).toBeCloseTo(TOTAL, 2);
    expect(l.balance).toBeCloseTo(0, 2);
    expect(l.status).toBe('paid');

    // Saving navigates back to the list. Let that settle before the capture:
    // screenshotting mid-navigation waits on a render that never stabilises
    // and times out, which says nothing about the ledger above.
    await page.waitForLoadState('load');
    await expect(page.locator('#invListTableBody tr', { hasText: INV })).toHaveCount(1);
    await testInfo.attach('XE7b-after-update', {
      body: await page.screenshot({ timeout: 30000, animations: 'disabled' }),
      contentType: 'image/png'
    });
  });

  test('XE8 the bill now reads 20,000 cash plus 55,000 machine', async ({ page, seeded, db }, testInfo) => {
    await openPaymentModal(page, seeded);
    const history = page.locator('#mpHistoryList');
    await expect(history).toContainText('20,000');
    await expect(history).toContainText('55,000');
    await expect(page.locator('#mpOutstanding')).toContainText('0');

    const l = await ledger(db);
    const cash = l.payments.filter(p => p.method === 'cash');
    expect(cash).toHaveLength(1);
    expect(Number(cash[0].amount)).toBeCloseTo(RIGHT_CASH, 2);
    expect(Number(l.exchange.amount)).toBeCloseTo(MACHINE_VALUE, 2);
    expect(Number(cash[0].amount) + Number(l.exchange.amount)).toBeCloseTo(TOTAL, 2);

    await testInfo.attach('XE8-final-payment-history', {
      body: await page.screenshot(), contentType: 'image/png'
    });
  });

  test('XE9 the exchange moved the balance and never the tax', async ({ db }) => {
    // The whole safety argument for record_only: GST still goes to the
    // department on the full value. If any figure below has moved, the
    // invoice has become a wrong tax invoice.
    const { rows } = await db.query(
      'SELECT taxable_amount, gst_amount, cgst, sgst, total_amount FROM b2c_invoices WHERE id = $1',
      [invoiceId]);
    const after = rows[0];
    for (const k of ['taxable_amount', 'gst_amount', 'cgst', 'sgst', 'total_amount']) {
      expect(Number(after[k]), k + ' must not have moved').toBeCloseTo(Number(taxBefore[k]), 2);
    }
    expect(Number(after.taxable_amount)).toBeCloseTo(TAXABLE, 2);
    expect(Number(after.gst_amount)).toBeCloseTo(GST, 2);

    // And the machine's full value is still on record at its full value,
    // deducting nothing from the tax.
    const { rows: adj } = await db.query(
      `SELECT return_value, applied_adjustment, tax_treatment
         FROM invoice_return_adjustments WHERE invoice_id = $1`, [invoiceId]);
    expect(adj).toHaveLength(1);
    expect(Number(adj[0].return_value)).toBeCloseTo(MACHINE_VALUE, 2);
    expect(Number(adj[0].applied_adjustment)).toBeCloseTo(0, 2);
    expect(adj[0].tax_treatment).toBe('record_only');
  });

  test('XE10 nothing the page did raised an uncaught error', async ({ page, seeded, consoleErrors, failedRequests }) => {
    await openList(page, seeded);
    expect(consoleErrors.filter(e => e.startsWith('UNCAUGHT:'))).toEqual([]);
    expect(failedRequests.filter(r => / 5\d\d /.test(' ' + r + ' '))).toEqual([]);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// What the DOCUMENT shows - the View preview and the Print output.
//
// buildInvoiceHTML() renders both, and until this change it carried no
// trade-in at all: no deduction, no net payable, and no Rule 27 sentence.
// Only the downloaded PDF did. Three of the five ways a bill leaves this
// application were silently omitting the machine the customer handed over.
//
// The preview renders into an iframe by srcdoc, so these read it through a
// frameLocator - the real rendered document, not the source that built it.
// ═══════════════════════════════════════════════════════════════════════

const PLAIN = 'E2E-NOTRADE';
const FXINV = 'E2E-FX';
const EXPOLD = 'E2E-EXP-OLD';
const LUT = 'AD330324000123K';
let plainId = null;
let fxId = null;
let expOldId = null;

// 63,559.32 + 11,440.68 = 75,000.00 rupees, billed in USD at 84.50.
const FX_RATE = 84.50;
const FX_TAXABLE = 752.18;
const FX_GST = 135.39;
const FX_TOTAL = 887.57;

test.describe('The printed bill - exchange rows in View and Print', () => {
  test.beforeAll(async ({ db, seeded }) => {
    const mkInvoice = async (number, extraCols, extraVals) => {
      await db.query('DELETE FROM b2c_invoices WHERE user_id = $1 AND invoice_number = $2',
        [seeded.userId, number]);
      const { rows } = await db.query(
        `INSERT INTO b2c_invoices
           (user_id, customer_name, phone, address, state, district, invoice_number,
            invoice_date, taxable_amount, gst_percentage, gst_amount, cgst, sgst, igst,
            total_amount, supply_type${extraCols})
         VALUES ($1, 'Test Buyer', '9876500124', '9 Mill Road', 'Tamil Nadu',
                 'Coimbatore', $2, CURRENT_DATE, $3, 18, $4, $5, $5, 0, $6,
                 'intrastate'${extraVals})
         RETURNING id`,
        [seeded.userId, number, TAXABLE, GST, HALF, TOTAL]);
      const id = rows[0].id;
      await db.query(
        `INSERT INTO invoice_items
           (user_id, invoice_id, invoice_type, product_name, hsn_code, unit, quantity,
            rate, discount_percentage, gst_percentage, taxable_value, gst_amount,
            cgst, sgst, igst, total_amount, gst_treatment, sort_order)
         VALUES ($1, $2, 'b2c', '10 inch Chapathi Press', '84388090', 'NOS', 1,
                 $3, 0, 18, $3, $4, $5, $5, 0, $6, 'taxable', 1)`,
        [seeded.userId, id, TAXABLE, GST, HALF, TOTAL]);
      return id;
    };

    // An ordinary invoice, no machine taken in.
    plainId = await mkInvoice(PLAIN, '', '');

    // An export invoice billed in USD, WITH a machine taken in. Seeded in
    // the database rather than patched onto the record, which is only
    // possible now that fetchInvoiceRecord carries the currency columns.
    fxId = await mkInvoice(FXINV,
      ', currency_code, exchange_rate, fx_taxable_amount, fx_gst_amount, fx_total_amount'
      + ', export_type, lut_number',
      `, 'USD', ${FX_RATE}, ${FX_TAXABLE}, ${FX_GST}, ${FX_TOTAL}, 'WOPAY', '${LUT}'`);

    // An export invoice from BEFORE the foreign-currency feature: it carries
    // an export_type but no currency at all. Reprinting one must show its
    // endorsement and stay in rupees - the reprint case.
    expOldId = await mkInvoice(EXPOLD, ', export_type', ", 'WPAY'");
    await db.query(
      `INSERT INTO invoice_return_adjustments
         (user_id, created_by, invoice_id, invoice_type, machine_name, brand_model,
          quantity, condition, return_value, tax_treatment, applied_adjustment)
       VALUES ($1, $1, $2, 'b2c', $3, 'VTECH', 1, 'DEFECTIVE', $4, 'record_only', 0)`,
      [seeded.userId, fxId, MACHINE, MACHINE_VALUE]);
  });

  // Opens the read-only preview for one invoice and returns the iframe.
  async function preview(page, seeded, number) {
    await page.goto(seeded.baseURL + '/invoice-list.html', { waitUntil: 'domcontentloaded' });
    await page.fill('#invListSearch', number);
    const row = page.locator('#invListTableBody tr', { hasText: number });
    await expect(row).toHaveCount(1);
    await row.locator('button[title="View"]').click();
    await expect(page.locator('#viewInvoiceModal')).toHaveClass(/open/);
    const frame = page.frameLocator('#viewInvoiceFrame');
    // srcdoc is written after the fetch returns, so wait for real content.
    await expect(frame.locator('table.tot')).toBeVisible();
    return frame;
  }

  test('XV1 the preview shows the machine coming off the bill', async ({ page, seeded }, testInfo) => {
    const frame = await preview(page, seeded, INV);
    await expect(frame.locator('tr.exch')).toContainText('Less: Old Machine Received');
    await expect(frame.locator('tr.exch')).toContainText('55,000.00');
    await testInfo.attach('XV1-view-preview-exchange', {
      body: await page.screenshot(), contentType: 'image/png'
    });
  });

  test('XV2 the preview shows what is left to pay', async ({ page, seeded }) => {
    const frame = await preview(page, seeded, INV);
    await expect(frame.locator('tr.netpay')).toContainText('Net Payable After Exchange');
    await expect(frame.locator('tr.netpay')).toContainText('20,000.00');
  });

  test('XV3 the preview Grand Total is NOT reduced', async ({ page, seeded }) => {
    const frame = await preview(page, seeded, INV);
    // The value of the supply, and the base the GST was charged on.
    await expect(frame.locator('tr.grand')).toContainText('75,000.00');
    await expect(frame.locator('tr.grand')).not.toContainText('20,000.00');
  });

  test('XV4 the preview tax figures are untouched by the exchange', async ({ page, seeded }) => {
    const frame = await preview(page, seeded, INV);
    const tot = frame.locator('table.tot');
    await expect(tot).toContainText('63,559.32');   // taxable
    await expect(tot).toContainText('5,720.34');    // CGST and SGST
  });

  test('XV5 the preview carries the Rule 27 disclosure', async ({ page, seeded }, testInfo) => {
    const frame = await preview(page, seeded, INV);
    const note = frame.locator('.exchnote');
    await expect(note).toContainText('Defective Machine / Old Machine Received:');
    await expect(note).toContainText(MACHINE.split(' (')[0]);
    await expect(note).toContainText('NOT been');
    await expect(note).toContainText('deducted from the taxable value');
    await testInfo.attach('XV5-view-rule27-disclosure', {
      body: await page.screenshot(), contentType: 'image/png'
    });
  });

  test('XV6 an invoice with no trade-in shows neither row', async ({ page, seeded }) => {
    const frame = await preview(page, seeded, PLAIN);
    await expect(frame.locator('tr.exch')).toHaveCount(0);
    await expect(frame.locator('tr.netpay')).toHaveCount(0);
    await expect(frame.locator('.exchnote')).toHaveCount(0);
    // ...and it still prints normally.
    await expect(frame.locator('tr.grand')).toContainText('75,000.00');
  });

  test('XV7 Print renders the same exchange rows as View', async ({ page, seeded }, testInfo) => {
    await page.goto(seeded.baseURL + '/invoice-list.html', { waitUntil: 'domcontentloaded' });
    await page.fill('#invListSearch', INV);
    await expect(page.locator('#invListTableBody tr', { hasText: INV })).toHaveCount(1);

    // printInvoice() opens a window and calls window.print(), which would
    // hang the run on a print dialog. The document it writes is what this
    // test is about, so both documents are built in the page instead -
    // the same call printInvoice() and viewInvoiceHTML() each make.
    const both = await page.evaluate(async (id) => {
      const inv = await fetchInvoiceRecord('b2c', id);
      return {
        view: await buildInvoiceHTML(inv, { autoPrint: false }),
        print: await buildInvoiceHTML(inv, { autoPrint: true })
      };
    }, invoiceId);

    for (const [which, html] of Object.entries(both)) {
      expect(html, which + ' must show the deduction').toContain('Less: Old Machine Received');
      expect(html, which + ' must show the net payable').toContain('Net Payable After Exchange');
      expect(html, which + ' must show the machine value').toContain('55,000.00');
      expect(html, which + ' must show what is left to pay').toContain('20,000.00');
      expect(html, which + ' must keep the Grand Total whole').toContain('75,000.00');
    }
    // The ONLY difference between the two is the auto-print script.
    expect(both.print.replace(/<script>window\.onload[\s\S]*?<\/script>/, '').trim())
      .toBe(both.view.trim());

    await testInfo.attach('XV7-print-document.html', {
      body: Buffer.from(both.print, 'utf8'), contentType: 'text/html'
    });
  });

  test('XC1 an invoice billed in USD renders in USD, not rupees', async ({ page, seeded }, testInfo) => {
    // The wiring test that did not exist. invoiceBillingFx() was always
    // proved against a hand-built object, so nothing noticed that
    // fetchInvoiceRecord() dropped currency_code and every export invoice
    // printed in rupees. This goes through the real record.
    const frame = await preview(page, seeded, FXINV);
    const tot = frame.locator('table.tot');
    await expect(tot).toContainText('$' + FX_TOTAL.toFixed(2));
    await expect(tot).toContainText('$' + FX_TAXABLE.toFixed(2));
    // The rupee figures must NOT be what the totals column shows.
    await expect(tot).not.toContainText('Rs.75,000.00');
    await expect(tot).not.toContainText('Rs.63,559.32');
    await testInfo.attach('XC1-foreign-currency-preview', {
      body: await page.screenshot(), contentType: 'image/png'
    });
  });

  test('XC3 an export invoice carries its endorsement and LUT number', async ({ page, seeded }, testInfo) => {
    // The one line on an export invoice the law asks for. It never reached
    // a rendered document before, because export_type was dropped from the
    // record alongside the currency columns.
    const frame = await preview(page, seeded, FXINV);
    const notes = frame.locator('.notes');
    await expect(notes).toContainText(
      'SUPPLY MEANT FOR EXPORT UNDER BOND OR LETTER OF UNDERTAKING WITHOUT PAYMENT OF INTEGRATED TAX');
    await expect(notes).toContainText('LUT: ' + LUT);
    // WOPAY is "without payment", so the other sentence must not appear.
    await expect(notes).not.toContainText('ON PAYMENT OF INTEGRATED TAX');
    await testInfo.attach('XC3-export-endorsement', {
      body: await page.screenshot(), contentType: 'image/png'
    });
  });

  test('XC4 an older export invoice reprints with its endorsement, in rupees', async ({ page, seeded }) => {
    // export_type but no currency_code: the endorsement prints and the
    // conversion stays off, which is what a reprint of a pre-currency
    // export invoice has to look like.
    const frame = await preview(page, seeded, EXPOLD);
    await expect(frame.locator('.notes')).toContainText(
      'SUPPLY MEANT FOR EXPORT ON PAYMENT OF INTEGRATED TAX');
    await expect(frame.locator('.notes')).not.toContainText('LUT:');
    await expect(frame.locator('.notes')).not.toContainText('Billed in');
    const tot = frame.locator('table.tot');
    await expect(tot).toContainText('Rs.75,000.00');
    await expect(tot).not.toContainText('$');
  });

  test('XC5 a domestic invoice carries no endorsement at all', async ({ page, seeded }) => {
    const frame = await preview(page, seeded, PLAIN);
    const notes = frame.locator('.notes');
    await expect(notes).not.toContainText('SUPPLY MEANT FOR EXPORT');
    await expect(notes).not.toContainText('LUT');
    await expect(notes).not.toContainText('Billed in');
    // ...and the ordinary GST notes are still there.
    await expect(notes).toContainText('GST has been charged separately');
  });

  test('XC2 a rupee invoice is untouched by the currency passthrough', async ({ page, seeded }) => {
    // An invoice with no currency_code must render exactly as before:
    // invoiceBillingFx() returns null on its first line.
    const frame = await preview(page, seeded, PLAIN);
    const tot = frame.locator('table.tot');
    await expect(tot).toContainText('Rs.75,000.00');
    await expect(tot).not.toContainText('$');
  });

  test('XV8 a foreign-currency bill shows no rupee exchange rows', async ({ page, seeded }) => {
    // The rows are suppressed under a foreign currency because the totals
    // beside them are converted, and a rupee trade-in figure in that column
    // would mix two currencies. The A4 renderer suppresses it the same way.
    const frame = await preview(page, seeded, FXINV);
    // FIRST prove the conversion actually engaged. Without this the test
    // would pass on an invoice that simply never went foreign - which is
    // exactly how the dropped-column bug stayed hidden.
    await expect(frame.locator('table.tot')).toContainText('$' + FX_TOTAL.toFixed(2));
    await expect(frame.locator('tr.exch')).toHaveCount(0);
    await expect(frame.locator('tr.netpay')).toHaveCount(0);
  });

  test('XV9 the printed figure agrees with the database', async ({ page, seeded, db }) => {
    // Computed from the stored rows, not from the constants above, so the
    // document and the record cannot drift apart unnoticed.
    const { rows } = await db.query(
      `SELECT i.total_amount,
              COALESCE((SELECT SUM(return_value) FROM invoice_return_adjustments
                          WHERE invoice_id = i.id AND invoice_type = 'b2c'), 0) AS machine
         FROM b2c_invoices i WHERE i.id = $1`, [invoiceId]);
    const total = Number(rows[0].total_amount);
    const machine = Number(rows[0].machine);
    const payable = Math.max(0, total - machine);
    const money = n => n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

    const frame = await preview(page, seeded, INV);
    await expect(frame.locator('tr.grand')).toContainText(money(total));
    await expect(frame.locator('tr.exch')).toContainText(money(machine));
    await expect(frame.locator('tr.netpay')).toContainText(money(payable));
  });
});
