#!/usr/bin/env node
import assert from "node:assert/strict";
import { encryptPayload, decryptPayload } from "../docs/crypto.js";
import { computeSchedule } from "../docs/mortgage.js";

async function runTests() {
  // 1. Crypto round-trip test
  const sample = { secret: 4000000, nested: { cap: 0.03375 } };
  const enc = await encryptPayload(sample, "TestPass#2026");
  assert.equal(enc.alg, "AES-256-GCM");
  assert.ok(!JSON.stringify(enc).includes("4000000"), "Plaintext must not leak in ciphertext");
  const dec = await decryptPayload(enc, "TestPass#2026");
  assert.deepEqual(dec, sample);
  await assert.rejects(() => decryptPayload(enc, "WrongPassword"), /密碼不正確/);
  console.log("[PASS] AES-256-GCM encrypt/decrypt & wrong-password rejection");

  // 2. Mortgage calculation accuracy test (using generic 4,000,000 HKD fixture)
  const fixtureConfig = {
    principal: 4000000,
    years: 30,
    drawdownDate: "2025-11-06",
    paymentDay: 6,
    spread: 0.013,
    initialHibor: 0.03,
    initialCap: 0.0325,
    dayCountBasis: 365,
    hiborOverrides: {},
    capOverrides: { "15": 0.03375 },
    prepayments: {},
  };

  const { rows, summary } = computeSchedule(fixtureConfig, {}, []);
  assert.equal(rows.length, 360);

  // Period 1: fixed 06-Nov-25 -> 05-Dec-25 (30d), payment rolled over Sat to 08-Dec-25
  assert.equal(rows[0].startDate, "2025-11-06");
  assert.equal(rows[0].endDate, "2025-12-05");
  assert.equal(rows[0].days, 30);
  assert.equal(rows[0].paymentDate, "2025-12-08");
  assert.equal(rows[0].rollDays, 2);

  // Period 5: Apr-26 (Ching Ming & Easter roll-forward to 08-Apr-26)
  assert.equal(rows[4].startDate, "2026-03-06");
  assert.equal(rows[4].endDate, "2026-04-05");
  assert.equal(rows[4].days, 31);
  assert.equal(rows[4].paymentDate, "2026-04-08");

  // Period 14: fixing date rolled to Monday 07-Dec-26, payment 06-Jan-27
  assert.equal(rows[13].fixingDate, "2026-12-07");
  assert.equal(rows[13].paymentDate, "2027-01-06");
  assert.equal(rows[13].effectiveRate, 0.0325);

  // Period 15: LNY 2027 roll-forward to 10-Feb-27, CAP rises to 3.375%
  assert.equal(rows[14].startDate, "2027-01-06");
  assert.equal(rows[14].endDate, "2027-02-05");
  assert.equal(rows[14].days, 31);
  assert.equal(rows[14].paymentDate, "2027-02-10");
  assert.equal(rows[14].rollDays, 4);
  assert.equal(rows[14].effectiveRate, 0.03375);
  assert.ok(rows[14].rateChanged && rows[14].paymentDelta > 0);

  // Final period clears balance to $0.00
  assert.equal(rows[359].endingBalance, 0);
  assert.equal(summary.principal, 4000000);
  console.log("[PASS] 360-period mortgage schedule, HK holidays, daily interest, and CAP jump verified!");
}

runTests().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
