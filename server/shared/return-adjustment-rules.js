// =============================================
// Defective machine / old machine return adjustment — THE single definition.
//
// A customer hands over an old machine when buying a new one. This file
// decides two things and nothing else:
//
//   1. whether a captured return line is well formed, and
//   2. what, if anything, that return does to the invoice's taxable value.
//
// Point 2 is the whole reason this file exists separately. It is a TAX
// TREATMENT, it is not settled, and it must stay in one place so it can be
// changed once — after a CA says so in writing — rather than hunted through
// the invoice engine.
//
// Shared rather than reimplemented per layer, exactly like
// sales-return-rules.js: the browser loads it as a plain script
// (invoice.html) and the server require()s it (routes/invoices.js), so the
// number shown on screen is the number the server enforces.
//
// ---------------------------------------------------------------------
// THE TAX POSITION, AND WHY THE DEDUCTION IS OFF
// ---------------------------------------------------------------------
// When part of the price is paid with an old machine, the price is not
// "wholly in money". That takes the supply out of s.15(1) of the CGST Act
// and into Rule 27 of the CGST Rules, which values it at OPEN MARKET VALUE
// — the full price of the new machine. On the worked example this feature
// was asked for, that is the difference between:
//
//     recorded only  75,000 taxable, 13,500 GST, 88,500 total   <- CURRENT
//     net of exchange 20,000 taxable,  3,600 GST, 23,600 total   <- NOT ON
//
// i.e. 9,900 of tax per machine, plus interest and penalty if assessed.
//
// There IS a lawful route to the second figure — a discount under
// s.15(3)(a), given at the time of supply and recorded on the invoice —
// but it holds only if the dealer does NOT take the old machine as
// consideration. This feature records the old machine as received, which
// is precisely what makes it consideration rather than a discount. So the
// two cannot both be true, and this file must never quietly assume the
// convenient one. See REQUIREMENT below.
//
// REQUIREMENT (owner's instruction, 15 December 2026):
//   "Until my CA provides written confirmation, retain the existing invoice
//    GST calculation without applying the return value as a taxable-value
//    deduction. Display the return value separately as a recorded
//    adjustment, not as an approved GST deduction. Do not allow an
//    unapproved tax treatment to be used in a production invoice."
//
// NET_OF_EXCHANGE is therefore implemented, and tested, and INERT. Turning
// it on takes a deliberate act by whoever runs the server (see
// activeTreatment), not a checkbox on a screen.
// =============================================
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;   // Node
  else Object.assign(root, api);                                            // browser globals
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {

  // Same rounding rule as every other money figure in the app.
  const r2 = n => Math.round(((Number(n) || 0) + Number.EPSILON) * 100) / 100;
  const r3 = n => Math.round(((Number(n) || 0) + Number.EPSILON) * 1000) / 1000;

  // ── The two treatments ───────────────────────────────────────────────
  //
  // RECORD_ONLY      the old machine is captured, linked and printed, and
  //                  the invoice's taxable value is whatever it would have
  //                  been without it. This is the approved behaviour and
  //                  the default.
  //
  // NET_OF_EXCHANGE  the adjustment is subtracted from the line's taxable
  //                  value BEFORE GST. Built so it is ready and tested;
  //                  not approved; not reachable without the two server
  //                  environment variables below.
  const TREATMENTS = {
    RECORD_ONLY: 'record_only',
    NET_OF_EXCHANGE: 'net_of_exchange'
  };
  const DEFAULT_TREATMENT = TREATMENTS.RECORD_ONLY;

  // The condition an old machine is received in. It is never AVAILABLE and
  // never becomes sellable stock by this route - requirement 4 of the
  // brief. These values are deliberately NOT the stock_serials statuses:
  // a returned machine is usually another brand's product with no row in
  // `products`, and borrowing that vocabulary would invite someone to join
  // the two later.
  const CONDITIONS = ['DEFECTIVE', 'DAMAGED', 'REPAIR_PENDING'];

  // ── Which treatment is live ──────────────────────────────────────────
  //
  // Two variables, not one, and the second names what is actually missing:
  // a CA's written confirmation. One flag is something a person sets while
  // debugging and forgets; two, one of which is a claim about a document
  // that exists, is not set by accident.
  //
  // Anything other than this exact pair yields RECORD_ONLY. There is no
  // request field, query parameter, header or user setting that can reach
  // this - by design, because the requirement is that an unapproved
  // treatment cannot be used on a production invoice, and a value the
  // client can send is a value a client can send in production.
  function activeTreatment(env) {
    const e = env || {};
    const wanted = String(e.GST_RETURN_ADJUSTMENT_TREATMENT || '').trim().toLowerCase();
    const approved = String(e.GST_RETURN_ADJUSTMENT_CA_APPROVED || '').trim().toLowerCase();
    if (wanted === TREATMENTS.NET_OF_EXCHANGE && approved === 'yes') {
      return TREATMENTS.NET_OF_EXCHANGE;
    }
    return DEFAULT_TREATMENT;
  }

  // True when the deduction is NOT in force, which is the state every
  // caller should expect. Exists so call sites read as a question about
  // the invoice rather than a string comparison.
  function deductionIsApproved(env) {
    return activeTreatment(env) === TREATMENTS.NET_OF_EXCHANGE;
  }

  // ── Validating one captured old machine ──────────────────────────────
  //
  // `eligibleAmount` is the taxable value of the new-machine line this
  // return is attached to. The ceiling is enforced even under RECORD_ONLY,
  // where it changes no tax: a return worth more than the machine it is
  // offset against is a data-entry error whichever treatment is live, and
  // letting it through now would make switching treatments later unsafe.
  function validateReturnLine(line, eligibleAmount) {
    const L = line || {};
    const name = String(L.machine_name == null ? '' : L.machine_name).trim();
    const qty = r3(L.quantity);
    const value = r2(L.return_value);
    const eligible = r2(eligibleAmount);
    const condition = String(L.condition == null ? '' : L.condition).trim().toUpperCase();

    if (!name) {
      return { valid: false, field: 'machine_name', message: 'Enter the returned machine name.' };
    }
    if (!Number.isFinite(qty) || qty <= 0) {
      return { valid: false, field: 'quantity', message: 'Returned quantity must be more than zero.' };
    }
    if (!CONDITIONS.includes(condition)) {
      return {
        valid: false, field: 'condition',
        message: 'Choose the condition: Defective, Damaged or Repair Pending.'
      };
    }
    if (!Number.isFinite(value) || value < 0) {
      return { valid: false, field: 'return_value', message: 'Return value cannot be negative.' };
    }
    if (eligible > 0 && value > eligible) {
      return {
        valid: false, field: 'return_value',
        message: `Return value (${value.toFixed(2)}) cannot exceed the new machine amount (${eligible.toFixed(2)}).`
      };
    }
    return { valid: true, field: null, message: '' };
  }

  // The sum of every captured return on one invoice.
  function adjustmentTotal(lines) {
    return r2((lines || []).reduce((sum, l) => sum + r2(l && l.return_value), 0));
  }

  // ── THE CALCULATION BASIS. READ THIS BEFORE CHANGING ANY FIGURE. ─────
  //
  // The owner's worked example reads "New machine: 10 Inch Chapathi Press
  // Machine - Rs 75,000 including 18% GST", then deducts Rs 55,000 to
  // reach a taxable value of Rs 20,000, GST Rs 3,600 and a payable of
  // Rs 23,600. Those two statements cannot both hold. The arithmetic shown
  // is EXCLUSIVE: it treats 75,000 as the taxable value. Read as
  // INCLUSIVE the same invoice gives
  //
  //     taxable before  75,000 / 1.18        = 63,559.32
  //     less exchange                          55,000.00
  //     taxable                                 8,559.32
  //     GST at 18%                              1,540.68
  //     payable                                10,100.00
  //
  // a difference of Rs 13,500 in tax on one machine. BASIS is therefore a
  // named constant rather than an assumption buried in a formula, and the
  // tests cover both. The application stores a line's rate EXCLUSIVE of
  // tax in invoice_items.taxable_value, every other feature in this
  // codebase computes GST on top of it, and the example's own arithmetic
  // agrees - so EXCLUSIVE is what is implemented.
  //
  // FOR THE CA: the question to confirm is not only whether the deduction
  // is allowed at all (Rule 27 of the CGST Rules - consideration not
  // wholly in money - says the supply is valued at open market value, so
  // our reading is that it is NOT), but also, if it is allowed, whether
  // the figure the customer is credited is inclusive or exclusive of tax.
  const BASIS = { EXCLUSIVE: 'exclusive', INCLUSIVE: 'inclusive' };
  const DEFAULT_BASIS = BASIS.EXCLUSIVE;

  // The taxable value a gross, tax-inclusive figure corresponds to.
  // Not used by the live path; it exists so the inclusive reading can be
  // tested and quoted to the CA without anyone re-deriving it by hand.
  function taxableFromInclusive(gross, gstRate) {
    const g = r2(gross);
    const rate = Number(gstRate) || 0;
    return r2(g / (1 + rate / 100));
  }

  // ── Allocating the returns across the invoice's lines ────────────────
  //
  // HEADER-LEVEL DEDUCTION IS NOT AN OPTION. Two things in this codebase
  // read the LINE, not the header: the GSTR-1 export re-derives
  // invoice_items.taxable_value and re-splits the tax from it, and the HSN
  // summary aggregates the same column. A deduction applied only to the
  // header would be silently discarded by the first and invisible to the
  // second, so the return would bill the full value while the customer
  // paid the net - the precise failure this feature must not have.
  //
  // Each captured return names the line it is offset against, so a return
  // is subtracted from THAT line's taxable value and from no other. That
  // is also what makes mixed GST rates correct without a special case:
  // the line keeps its own rate, and a return offset against an 18% line
  // can never relieve tax at 28%.
  //
  // `lines`       [{ key, taxableAmount }]  the invoice's items
  // `adjustments` [{ offsetKey, return_value }]
  //
  // Returns { byKey, appliedTotal, recordedTotal, unapplied } where byKey
  // maps a line key to the amount subtracted from it. Under RECORD_ONLY
  // every applied amount is 0 and `unapplied` is the whole recorded sum -
  // recorded and printed, deducted from nothing.
  function allocateAdjustments(lines, adjustments, treatment) {
    const mode = treatment || DEFAULT_TREATMENT;
    const rows = Array.isArray(lines) ? lines : [];
    const adj = Array.isArray(adjustments) ? adjustments : [];

    const remaining = new Map();
    for (const l of rows) remaining.set(String(l.key), r2(l.taxableAmount));

    const byKey = {};
    let appliedTotal = 0;
    const recordedTotal = adjustmentTotal(adj.map(a => ({ return_value: a.return_value })));

    if (mode === TREATMENTS.NET_OF_EXCHANGE) {
      for (const a of adj) {
        const key = String(a && a.offsetKey == null ? '' : a.offsetKey);
        if (!remaining.has(key)) continue;          // offset against nothing: recorded only
        const want = r2(a.return_value);
        const left = r2(remaining.get(key));
        // Never below zero. The ceiling is also a CHECK constraint in the
        // database (applied_adjustment <= return_value) and is enforced
        // again at entry, so three independent places refuse an over-credit.
        const give = r2(Math.max(0, Math.min(want, left)));
        if (give <= 0) continue;
        remaining.set(key, r2(left - give));
        byKey[key] = r2((byKey[key] || 0) + give);
        appliedTotal = r2(appliedTotal + give);
      }
    }

    return {
      treatment: mode,
      byKey,
      appliedTotal,
      recordedTotal,
      unapplied: r2(recordedTotal - appliedTotal),
      basis: DEFAULT_BASIS
    };
  }

  // ── What the invoice actually charges ────────────────────────────────
  //
  // calcGST is passed IN rather than reimplemented. The app has exactly one
  // GST engine and invoice-items.js is explicit that there must not be a
  // second splitter; a copy here would be that second splitter, and it
  // would drift.
  //
  // The tax charged is the SUM OF THE SPLIT, never calcGST's own
  // gstAmount. The two differ by a paisa whenever the combined tax lands on
  // a half-paisa: intra-state 55.40 at 12% is 3.32 CGST + 3.32 SGST = 6.64,
  // while rounding 6.648 in one step says 6.65. Only the split reaches the
  // IGST/CGST/SGST totals, so quoting the one-step figure puts the totals
  // column a paisa out of step with the Grand Total. Same rule as
  // invoiceTransportTax().
  function figuresFor(opts) {
    const o = opts || {};
    const calcGST = o.calcGST;
    if (typeof calcGST !== 'function') {
      throw new Error('return-adjustment-rules: calcGST must be supplied; this file does not implement a second GST splitter.');
    }
    const treatment = o.treatment || DEFAULT_TREATMENT;
    const base = r2(o.taxableAmount);
    const recorded = r2(o.adjustmentTotal);
    const rate = Number(o.gstRate);
    const supplyType = o.supplyType;

    // Under the approved treatment the adjustment is recorded and printed
    // but changes nothing: taxable value, tax and total are exactly what
    // they would be if the old machine had never been entered.
    const applied = treatment === TREATMENTS.NET_OF_EXCHANGE ? Math.min(recorded, base) : 0;
    const taxable = r2(base - applied);

    const split = calcGST(taxable, rate, supplyType);
    const gstAmount = r2(split.igst + split.cgst + split.sgst);

    return {
      treatment,
      // What the customer handed over, always recorded, never silently
      // folded into the tax base under RECORD_ONLY.
      recordedAdjustment: recorded,
      // What was actually subtracted before GST. Zero under RECORD_ONLY,
      // which is what makes "recorded" and "deducted" separately auditable.
      appliedAdjustment: applied,
      taxableAmount: taxable,
      gstAmount,
      igst: r2(split.igst),
      cgst: r2(split.cgst),
      sgst: r2(split.sgst),
      totalAmount: r2(taxable + gstAmount)
    };
  }

  // What the PDF and the screen should call this row. Deliberately not the
  // word "discount": under the approved treatment it is not one, and under
  // the other it would be a s.15(3)(a) discount only if the old machine
  // were NOT taken as consideration - which it is.
  function adjustmentLabel(treatment) {
    return treatment === TREATMENTS.NET_OF_EXCHANGE
      ? 'Less: Defective machine return adjustment'
      : 'Defective machine received (recorded, not deducted from taxable value)';
  }

  // The label the totals column uses for the deducted line. Only ever
  // shown when something was actually deducted; under RECORD_ONLY the
  // return appears in its own block, never in the totals.
  function deductionLabel() {
    return 'Less: Machine Received in Exchange';
  }

  return {
    TREATMENTS,
    DEFAULT_TREATMENT,
    CONDITIONS,
    BASIS,
    DEFAULT_BASIS,
    activeTreatment,
    deductionIsApproved,
    validateReturnLine,
    adjustmentTotal,
    allocateAdjustments,
    taxableFromInclusive,
    figuresFor,
    adjustmentLabel,
    deductionLabel
  };
});
