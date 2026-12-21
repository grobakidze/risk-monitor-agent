// Regenerates seed/demo-history.json deterministically: `node seed/generate.mjs`.
// Records carry `days_ago` + `time_utc` (not absolute dates) so the seed stays inside the lookback window
// whenever it's loaded; `npm run seed` materialises real timestamps relative to "now".
import { writeFileSync } from "node:fs";

let s = 42;
const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
const pick = (a) => a[Math.floor(rnd() * a.length)];
const money = (lo, hi) => Math.round((lo + rnd() * (hi - lo)) * 100) / 100;
const time = (hours) => `${String(pick(hours)).padStart(2, "0")}:${String(Math.floor(rnd() * 60)).padStart(2, "0")}:00`;

const records = [];
let n = 0;
const add = (tenant_id, customer_id, days_ago, time_utc, amount, merchant, currency = "GBP") =>
  records.push({ tenant_id, customer_id, transaction_id: `seed-${String(++n).padStart(4, "0")}`, days_ago, time_utc, amount, currency, merchant });

const DAYS = 88;
const everyday = (tenant, cust, perWeek, merchants, lo, hi, hours) => {
  for (let d = DAYS; d >= 1; d--) if (rnd() < perWeek / 7) add(tenant, cust, d, time(hours), money(lo, hi), pick(merchants));
};
const monthly = (tenant, cust, dayOffsets, t, amount, merchant) => dayOffsets.forEach((d) => add(tenant, cust, d, t, amount, merchant));

// Customers match the evals' scenarios (packages/evals). Lookback window = 90 days.
// Never use these merchants (eval "new merchant" scenarios): QuickPay, TechZone, ElectroMart, LuxWatch, CryptoNova,
// BitVault, Wise New Payee, Offshore Bullion, Elite Travel, Global Electronics Hub.

// --- acme-bank ---------------------------------------------------------------
// cust-a1: renter. Oakwood Lettings £1,850 monthly; small everyday spend (median ~£15), active 07-22.
everyday("acme-bank", "cust-a1", 6, ["Tesco", "TfL Travel", "Pret A Manger"], 3, 28, [7, 8, 9, 12, 13, 17, 18, 19, 21, 22]);
monthly("acme-bank", "cust-a1", [85, 55, 25], "09:00:00", 1850, "Oakwood Lettings Ltd");
monthly("acme-bank", "cust-a1", [80, 50, 20], "20:00:00", 10.99, "Netflix");
// cust-a2: night-shift nurse. Tesco Express £20-45 between 02:00-05:00 UTC; active 0-6 and 19-23.
for (let d = DAYS; d >= 1; d--) if (rnd() < 4 / 7) add("acme-bank", "cust-a2", d, time([2, 3, 4]), money(20, 45), "Tesco Express");
everyday("acme-bank", "cust-a2", 3, ["Shell", "Boots", "Greggs"], 4, 40, [0, 1, 5, 6, 19, 20, 21, 22, 23]);
// cust-a3: everyday shopper, median ~£30.
everyday("acme-bank", "cust-a3", 4, ["Sainsbury's", "Amazon UK", "Costa Coffee", "Waterstones"], 12, 48, [10, 12, 14, 17, 19]);

// --- globex-pay --------------------------------------------------------------
// cust-g1: small business. BrightHR Payroll Services £3,200 monthly; Staples, BT Business; median ~£120.
everyday("globex-pay", "cust-g1", 3, ["Staples", "BT Business"], 70, 170, [9, 10, 11, 14, 15, 16]);
monthly("globex-pay", "cust-g1", [86, 56, 26], "08:00:00", 3200, "BrightHR Payroll Services");
// cust-g2: Currys (£30-120), Waitrose, Uber, Spotify; median ~£40.
everyday("globex-pay", "cust-g2", 1, ["Currys"], 30, 120, [11, 15, 18]);
everyday("globex-pay", "cust-g2", 4, ["Waitrose", "Uber"], 22, 60, [8, 12, 18, 19, 22]);
monthly("globex-pay", "cust-g2", [84, 54, 24], "07:30:00", 11.99, "Spotify");
// cust-g3: Lidl, Greggs, Trainline; median ~£18. (Their Aviva Insurance ~£1,180 in Dec 2025 is deliberately
// outside the 90-day lookback, so it is not seeded here.)
everyday("globex-pay", "cust-g3", 4, ["Lidl", "Greggs", "Trainline"], 6, 30, [8, 12, 13, 17, 18]);

records.sort((a, b) => a.tenant_id.localeCompare(b.tenant_id) || a.customer_id.localeCompare(b.customer_id) || b.days_ago - a.days_ago);
writeFileSync(
  new URL("./demo-history.json", import.meta.url),
  JSON.stringify({ note: "Demo history. Timestamps are materialised at seed time as now - days_ago at time_utc.", records }, null, 1) + "\n",
);
console.log(`wrote ${records.length} records`);
