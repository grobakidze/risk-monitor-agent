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

// --- acme-bank ---------------------------------------------------------------
// cust-001: salaried renter. Monthly rent (large, round) + payroll deposit; everyday groceries/coffee.
everyday("acme-bank", "cust-001", 5, ["Tesco", "Pret A Manger", "TfL Travel", "Sainsbury's"], 3, 65, [8, 9, 12, 13, 18, 19]);
monthly("acme-bank", "cust-001", [84, 54, 24], "09:05:00", 1450, "Greenway Lettings Rent");
monthly("acme-bank", "cust-001", [86, 56, 26], "06:00:00", 3200, "ACME LTD PAYROLL");
monthly("acme-bank", "cust-001", [80, 50, 20], "10:00:00", 42.5, "Octopus Energy");
// cust-002: low-spend student; never shops at night, small amounts only.
everyday("acme-bank", "cust-002", 4, ["Spotify", "Deliveroo", "Co-op", "Steam"], 4, 35, [11, 14, 17, 20, 21]);
// cust-003: frequent business traveller; large purchases (hotels/flights) at odd hours are normal.
everyday("acme-bank", "cust-003", 3, ["British Airways", "Marriott Hotels", "Uber", "Heathrow Express", "Hilton"], 40, 1400, [1, 2, 5, 6, 7, 22, 23]);

// --- globex-pay --------------------------------------------------------------
// cust-101: small business owner; monthly supplier invoice + payroll-like deposit.
everyday("globex-pay", "cust-101", 4, ["Amazon Business", "Staples", "Shell", "Costa Coffee"], 8, 220, [9, 10, 11, 15, 16]);
monthly("globex-pay", "cust-101", [82, 52, 22], "11:00:00", 2500, "Northwind Supplies Ltd");
monthly("globex-pay", "cust-101", [87, 57, 27], "07:00:00", 4800, "GLOBEX CLIENT PAYMENT");
// cust-102: steady consumer; monthly mortgage + subscriptions.
everyday("globex-pay", "cust-102", 5, ["Waitrose", "Netflix", "BP", "John Lewis"], 6, 120, [10, 12, 17, 18, 19]);
monthly("globex-pay", "cust-102", [83, 53, 23], "08:30:00", 1100, "Halifax Mortgage");
// cust-103: occasional online shopper.
everyday("globex-pay", "cust-103", 2, ["ASOS", "eBay", "Argos"], 12, 90, [13, 19, 20, 21]);

records.sort((a, b) => a.tenant_id.localeCompare(b.tenant_id) || a.customer_id.localeCompare(b.customer_id) || b.days_ago - a.days_ago);
writeFileSync(
  new URL("./demo-history.json", import.meta.url),
  JSON.stringify({ note: "Demo history. Timestamps are materialised at seed time as now - days_ago at time_utc.", records }, null, 1) + "\n",
);
console.log(`wrote ${records.length} records`);
