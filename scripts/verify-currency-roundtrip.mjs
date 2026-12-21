// Money typed into the dashboard, checked in the build.
//
// Every money column in this database is DOP and every money figure on screen
// goes through `fmtMoney`, which converts to USD when the toggle says USD. The
// boxes a person types into did not: they read the stored DOP number, showed
// it beside a cell reading "USD 12", and wrote whatever was typed straight
// back as pesos. With the view in USD, entering 500 for a week's spend stored
// DOP 500, which the same screen then rendered as USD 8.
//
// The invariant this file guards is one sentence: **what a box is prefilled
// with, written back unchanged, must leave the stored figure where it was** —
// in either currency, with or without a rate.
import {
  setCurrency, toDisplayAmount, fromDisplayAmount, editableAmount, currencyCode,
  __setRateForTests,
} from "../src/lib/currency.js";

const failures = [];
let checks = 0;
const check = (label, got, want) => {
  checks += 1;
  if (got !== want) failures.push(`${label}: got ${got}, expected ${want}`);
};
const close = (label, got, want, tol = 1e-6) => {
  checks += 1;
  if (got == null || Math.abs(got - want) > tol) {
    failures.push(`${label}: got ${got}, expected ${want}`);
  }
};

const RATE = 61.46; // DOP per USD, the rate on the screenshot that found this

// ---------------------------------------------------------------- DOP view
setCurrency("DOP");
__setRateForTests(RATE);
check("DOP view reports DOP", currencyCode(), "DOP");
close("DOP: display is the stored figure", toDisplayAmount(145500), 145500);
close("DOP: typed figure is stored as typed", fromDisplayAmount(145500), 145500);
check("DOP: prefill is the stored figure", editableAmount(145500), "145500");

// ---------------------------------------------------------------- USD view
setCurrency("USD");
check("USD view reports USD", currencyCode(), "USD");
close("USD: display divides by the rate", toDisplayAmount(145500), 145500 / RATE);
close("USD: typed figure multiplies back", fromDisplayAmount(500), 500 * RATE);

// The bug itself, stated as a case: 500 entered in USD view is not DOP 500.
check("USD: 500 does not store as 500", fromDisplayAmount(500) === 500, false);
close("USD: 500 stores as 30,730", fromDisplayAmount(500), 30730);

// ------------------------------------------------- the round-trip invariant
// Open the box, change nothing, press Enter. The stored figure must not move.
for (const currency of ["DOP", "USD"]) {
  setCurrency(currency);
  for (const stored of [0, 1, 737, 145500, 3867480.55]) {
    const prefill = editableAmount(stored);
    const back = fromDisplayAmount(Number(prefill));
    const rounded = Math.round(back * 100) / 100;
    // Rounding the prefill to cents can move the stored figure by less than a
    // peso. The components also skip the write when the box is untouched, so
    // in practice it does not move at all; this bounds the worst case.
    close(`${currency}: round-trip of ${stored}`, rounded, stored, currency === "USD" ? 0.5 : 0.005);
  }
}

// --------------------------------------------- no rate means no conversion
// `currencyCode()` falls back to DOP when the rate is unknown, so the write
// side has to fall back with it or the screen and the database disagree about
// which currency the number is in.
setCurrency("USD");
__setRateForTests(null);
check("no rate: screen falls back to DOP", currencyCode(), "DOP");
close("no rate: display does not convert", toDisplayAmount(145500), 145500);
close("no rate: write does not convert", fromDisplayAmount(500), 500);

// ------------------------------------------------------------ empty and junk
setCurrency("USD");
__setRateForTests(RATE);
check("empty string is not zero", fromDisplayAmount(""), null);
check("null is null", fromDisplayAmount(null), null);
check("junk is null", fromDisplayAmount("abc"), null);
check("empty prefill for a null amount", editableAmount(null), "");

if (failures.length) {
  console.error(`verify-currency-roundtrip: ${failures.length} of ${checks} cases FAILED\n`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`verify-currency-roundtrip: ${checks} cases pass, a box prefilled and saved unchanged leaves the stored figure where it was.`);
