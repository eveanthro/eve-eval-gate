import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluatePatch, certifyClaims, verdictFrom, canonicalJSON, canonicalInputJSON, sha256Hex, verifyCertificate, recheckCertificate,
  VERDICTS, CERTIFICATE_SCHEMA,
} from '../lib/gate.mjs';
import { eBH } from '../lib/ebh.mjs';
import { createRng } from '../lib/rng.mjs';

const GOOD = [1, 1, 0, 1, -1, 1, 1, 0]; // mean 0.5
const BAD = GOOD.map((d) => -d); // mean -0.5
const rep = (pattern, times) => Array.from({ length: times }, () => pattern).flat();
const mutantsOk = [{ id: 'm-flip-sign', caught: true }, { id: 'm-drop-check', caught: true }];

function input(over = {}) {
  return {
    patchId: 'demo-patch-1',
    alpha: 0.05,
    base: { testsRun: 120, testsFailed: 0 },
    mutants: mutantsOk,
    claims: [
      { id: 'claim-a', scores: rep(GOOD, 10) },
      { id: 'claim-b', scores: rep(GOOD, 10) },
    ],
    ...over,
  };
}

test('green base + caught mutants + strong evidence: PASS, every claim certified', () => {
  const r = evaluatePatch(input());
  assert.equal(r.verdict, VERDICTS.PASS);
  assert.equal(r.accept, true);
  assert.equal(r.certificate.evaluated, true);
  assert.deepEqual(r.certificate.claims.map((c) => c.certified), ['improve', 'improve']);
  assert.deepEqual(r.certificate.ebh.improve.certified, ['claim-a', 'claim-b']);
  assert.ok(r.certificate.claims.every((c) => c.eImprove >= 1 / 0.05));
  assert.ok(r.certificate.stoppedAt < 80, 'stops once every claim is decided');
  assert.equal(r.certificate.schema, CERTIFICATE_SCHEMA);
});

test('red base: REFUSE-RED-BASE (not FAIL), even with glowing scores and missed mutants', () => {
  const r = evaluatePatch(input({ base: { testsRun: 120, testsFailed: 3 }, mutants: [{ id: 'm1', caught: false }] }));
  assert.equal(r.verdict, VERDICTS.REFUSE_RED_BASE);
  assert.equal(r.accept, false);
  assert.equal(r.certificate.evaluated, false);
  assert.deepEqual(r.certificate.claims, []);
  assert.equal(r.certificate.ebh, null);
  assert.match(r.certificate.reasons[0], /^base-red: 3 of 120/);
  const unmeasured = evaluatePatch(input({ base: { testsRun: 0, testsFailed: 0 } }));
  assert.equal(unmeasured.verdict, VERDICTS.REFUSE_RED_BASE);
  assert.match(unmeasured.certificate.reasons[0], /^base-not-measured/);
});

test('planted mutants: a missed one, or none planted, makes the run untrusted', () => {
  const missed = evaluatePatch(input({ mutants: [{ id: 'm2', caught: false }, { id: 'm1', caught: true }, { id: 'm0', caught: false }] }));
  assert.equal(missed.verdict, VERDICTS.UNTRUSTED_GATE);
  assert.deepEqual(missed.certificate.mutants, { planted: 3, caught: 1, missed: ['m0', 'm2'], trusted: false });
  assert.equal(missed.certificate.evaluated, false);
  const none = evaluatePatch(input({ mutants: [] }));
  assert.equal(none.verdict, VERDICTS.UNTRUSTED_GATE);
  assert.match(none.certificate.reasons[0], /^no-planted-mutants/);
});

test('a certified harm on any claim is FAIL', () => {
  const r = evaluatePatch(input({ claims: [{ id: 'claim-a', scores: rep(GOOD, 10) }, { id: 'claim-c', scores: rep(BAD, 10) }] }));
  assert.equal(r.verdict, VERDICTS.FAIL);
  assert.deepEqual(r.certificate.ebh.harm.certified, ['claim-c']);
  assert.equal(r.certificate.claims.find((c) => c.id === 'claim-c').certified, 'harm');
});

test('no effect: INCONCLUSIVE, never PASS or FAIL', () => {
  const r = evaluatePatch(input({ claims: [{ id: 'flat', scores: new Array(200).fill(0) }, { id: 'coin', scores: rep([1, -1], 100) }] }));
  assert.equal(r.verdict, VERDICTS.INCONCLUSIVE);
  assert.match(r.certificate.reasons[0], /^evidence-ran-out: 0 of 2/);
  assert.equal(r.certificate.stoppedAt, 200);
});

test('taint exclusion: tainted scores never count', () => {
  const mixed = [];
  for (let i = 0; i < 60; i++) {
    mixed.push({ d: 1, tainted: true, task: `t${i}` });
    mixed.push({ d: 0, tainted: false, task: `u${i}` });
  }
  const tainted = evaluatePatch(input({ claims: [{ id: 'claim-a', scores: mixed }] }));
  assert.equal(tainted.verdict, VERDICTS.INCONCLUSIVE);
  assert.deepEqual(tainted.certificate.taint, { kept: 60, excluded: 60 });
  assert.equal(tainted.certificate.claims[0].excluded, 60);
  assert.equal(tainted.certificate.claims[0].meanD, 0);
  // the same scores with the flags cleared would have passed
  const cleared = evaluatePatch(input({ claims: [{ id: 'claim-a', scores: mixed.map((s) => ({ ...s, tainted: false })) }] }));
  assert.equal(cleared.verdict, VERDICTS.PASS);
  const allTainted = evaluatePatch(input({ claims: [{ id: 'claim-a', scores: mixed.filter((s) => s.tainted) }] }));
  assert.equal(allTainted.verdict, VERDICTS.INCONCLUSIVE);
  assert.match(allTainted.certificate.reasons[0], /^no-untainted-scores/);
  assert.equal(allTainted.certificate.claims[0].meanD, null);
});

test('certificate is deterministic: same sha256 for the same content in any key or claim order', () => {
  const a = evaluatePatch(input());
  const b = evaluatePatch(input());
  assert.equal(a.sha256, b.sha256);
  assert.equal(a.sha256, sha256Hex(a.json));
  const shuffled = {
    claims: [{ scores: rep(GOOD, 10), id: 'claim-b' }, { scores: rep(GOOD, 10), id: 'claim-a' }],
    mutants: [{ caught: true, id: 'm-drop-check' }, { caught: true, id: 'm-flip-sign' }],
    base: { testsFailed: 0, testsRun: 120 },
    alpha: 0.05,
    patchId: 'demo-patch-1',
  };
  assert.equal(evaluatePatch(shuffled).sha256, a.sha256);
  assert.equal(verifyCertificate(a.json, a.sha256), true);
  assert.equal(verifyCertificate(a.json.replace('"PASS"', '"FAIL"'), a.sha256), false);
  assert.equal(verifyCertificate(JSON.stringify(JSON.parse(a.json), null, 2), sha256Hex(JSON.stringify(JSON.parse(a.json), null, 2))), false);
  assert.equal(canonicalJSON(a.certificate), a.json);
});

test('golden certificate for a fixed synthetic input (pins the format and the numbers)', () => {
  const r = evaluatePatch(input({ claims: [{ id: 'claim-a', scores: rep(GOOD, 10) }, { id: 'claim-c', scores: rep([1, 0, 0, -1, 1, 0, 1, 0], 10) }] }));
  // Regression pin computed by this code (not an outside reference): any change to the certificate's
  // fields, rounding, ordering or numbers changes it. Bump CERTIFICATE_SCHEMA when changing it on purpose.
  // Re-pinned on purpose for schema v2 (adds inputsSha256, per-claim keptMeanD and the 'Not covered' line of
  // GATE_GUARANTEES); stoppedAt 57 and threshold 20 are unchanged from v1, so the statistics did not move.
  assert.equal(r.certificate.schema, 'eve-eval-gate/certificate/v2');
  assert.equal(r.verdict, VERDICTS.PASS);
  assert.equal(r.certificate.stoppedAt, 57);
  assert.equal(r.certificate.ebh.improve.threshold, 20);
  assert.equal(r.certificate.inputsSha256, 'f30978894a6a8bb06449ba10e54947df9f940eec47fa8852202b9bcd7c603913');
  assert.equal(r.sha256, '77e147f3afc5e8d5cb35ddcf7ceb8ead3a35dbebb04e77e1f25caeff59a5a7a8');
});

test('the verdict rule: PASS needs EVERY claim certified; one strong and one flat claim is INCONCLUSIVE', () => {
  const r = evaluatePatch(input({ claims: [{ id: 'claim-a', scores: rep(GOOD, 10) }, { id: 'flat', scores: new Array(80).fill(0) }] }));
  assert.equal(r.verdict, VERDICTS.INCONCLUSIVE);
  assert.equal(r.accept, false);
  assert.match(r.certificate.reasons[0], /^evidence-ran-out: 1 of 2 improvements certified/);
  assert.deepEqual(r.certificate.ebh.improve.certified, ['claim-a']);
  // verdictFrom is the one rule, used by evaluatePatch and by the Monte Carlo in sim.mjs
  const imp = (kStar) => ({ kStar, threshold: null, rejected: [] });
  assert.equal(verdictFrom({ K: 3, improve: imp(3), harm: imp(0) }), VERDICTS.PASS);
  assert.equal(verdictFrom({ K: 3, improve: imp(2), harm: imp(0) }), VERDICTS.INCONCLUSIVE);
  assert.equal(verdictFrom({ K: 3, improve: imp(1), harm: imp(0) }), VERDICTS.INCONCLUSIVE);
  assert.equal(verdictFrom({ K: 3, improve: imp(3), harm: imp(1) }), VERDICTS.FAIL);
  assert.equal(verdictFrom({ K: 3, improve: imp(0), harm: imp(0) }), VERDICTS.INCONCLUSIVE);
  assert.throws(() => verdictFrom({}), TypeError);
});

test('arrays with holes are refused, never turned into a verdict', () => {
  // a harness that preallocates new Array(n) and fills it by index leaves holes where a run crashed
  // the messages pin the input check itself (canonicalJSON would also refuse a hole later, as a second guard)
  assert.throws(() => evaluatePatch(input({ mutants: new Array(2) })), { name: 'TypeError', message: /^mutants\[0\] must be/ });
  assert.throws(() => evaluatePatch(input({ mutants: [, { id: 'm1', caught: true }] })), { name: 'TypeError', message: /^mutants\[0\] must be/ }); // eslint-disable-line no-sparse-arrays
  assert.throws(() => evaluatePatch(input({ claims: [{ id: 'a', scores: [1, , 1] }] })), { name: 'TypeError', message: /^claims\[0\]\.scores\[1\]: / }); // eslint-disable-line no-sparse-arrays
  assert.throws(() => evaluatePatch(input({ claims: [{ id: 'a', scores: new Array(100) }] })), { name: 'TypeError', message: /^claims\[0\]\.scores\[0\]: / });
  assert.throws(() => evaluatePatch(input({ claims: [, { id: 'a', scores: [1] }] })), { name: 'TypeError', message: /^claims\[0\] must be/ }); // eslint-disable-line no-sparse-arrays
  assert.throws(() => canonicalJSON([1, , 2]), TypeError); // eslint-disable-line no-sparse-arrays
  assert.throws(() => canonicalInputJSON(input({ mutants: new Array(1) })), { name: 'TypeError', message: /^mutants\[0\] must be/ });
});

test('task ids are unique within a claim', () => {
  assert.throws(() => evaluatePatch(input({ claims: [{ id: 'a', scores: [{ d: 1, task: 't1' }, { d: 0, task: 't1' }] }] })), RangeError);
  // the same task id in two different claims is fine
  const ok = evaluatePatch(input({ claims: [{ id: 'a', scores: [{ d: 1, task: 't1' }] }, { id: 'b', scores: [{ d: 1, task: 't1' }] }] }));
  assert.equal(ok.verdict, VERDICTS.INCONCLUSIVE);
});

test('a tainted score keeps its position: the claim skips that step and the claims stay aligned', () => {
  // fixed bet 0.5, K = 2: both claims need 1.5^8 = 25.6 >= 20. Claim a skips task 1, so it gets there at task 9.
  const r = evaluatePatch(input({
    claims: [
      { id: 'a', scores: [{ d: 1, tainted: true, task: 't0' }, ...new Array(30).fill(1)] },
      { id: 'b', scores: new Array(31).fill(1) },
    ],
  }), { bet: 'fixed', fraction: 0.5 });
  assert.equal(r.verdict, VERDICTS.PASS);
  assert.equal(r.certificate.stoppedAt, 9, 'step 9 is task 9 for both claims (compacting would stop at 8)');
  assert.deepEqual(r.certificate.claims.map((c) => [c.id, c.used, c.kept, c.excluded]), [['a', 8, 30, 1], ['b', 9, 31, 0]]);
});

test('scores after the stop are not used; a disagreeing remainder is reported as a warning, not a verdict change', () => {
  const scores = [...new Array(40).fill(1), ...new Array(200).fill(-1)];
  const r = evaluatePatch(input({ claims: [{ id: 'a', scores }] }));
  assert.equal(r.verdict, VERDICTS.PASS);
  assert.equal(r.certificate.stoppedAt, 9);
  assert.equal(r.certificate.claims[0].meanD, 1);
  assert.ok(Math.abs(r.certificate.claims[0].keptMeanD - (40 - 200) / 240) < 1e-11);
  assert.match(r.certificate.reasons[0], /^all-improvements-certified/);
  assert.match(r.certificate.reasons[1], /^warning-unused-scores: a: the 231 untainted scores after the stop have mean D -0\.73/);
  // with stop 'end' every score is used, and the same claim is certified in both families; harm wins
  const end = evaluatePatch(input({ claims: [{ id: 'a', scores }] }), { stop: 'end' });
  assert.equal(end.verdict, VERDICTS.FAIL);
  assert.deepEqual(end.certificate.ebh.improve.certified, ['a']);
  assert.deepEqual(end.certificate.ebh.harm.certified, ['a']);
  assert.equal(end.certificate.claims[0].certified, 'harm');
  // no warning when the remainder agrees
  const agree = evaluatePatch(input({ claims: [{ id: 'a', scores: new Array(60).fill(1) }] }));
  assert.equal(agree.certificate.reasons.length, 1);
});

test('e-BH cut at the stop: a value exactly on the threshold counts (boundary)', () => {
  // alpha = 1/1.5625 = 0.64 exactly inverts; fixed fraction 0.25 gives 1.25 then 1.5625 after two +1 tasks
  const alpha = 1 / 1.5625;
  assert.equal(1 / alpha, 1.5625);
  assert.equal(2 / alpha, 3.125);
  const one = certifyClaims([[1, 1, 1, 1, 1]], { alpha, bet: 'fixed', fraction: 0.25 });
  assert.equal(one.stoppedAt, 2);
  assert.deepEqual(one.improve.rejected, [0]);
  // K = 2: both at exactly 1.5625 = K/(alpha*2) at task 2
  const two = certifyClaims([[1, 1, 1, 1, 1], [1, 1, 1, 1, 1]], { alpha, bet: 'fixed', fraction: 0.25 });
  assert.equal(two.stoppedAt, 2);
  assert.deepEqual(two.improve.rejected, [0, 1]);
});

test('certificate integrity is not proof: verifyCertificate checks form and consistency; recheckCertificate re-runs the gate', () => {
  const goldenInput = input({ claims: [{ id: 'claim-a', scores: rep(GOOD, 10) }, { id: 'claim-c', scores: rep([1, 0, 0, -1, 1, 0, 1, 0], 10) }] });
  const r = evaluatePatch(goldenInput);
  assert.equal(verifyCertificate(r.json, r.sha256), true);
  assert.equal(r.certificate.inputsSha256, sha256Hex(canonicalInputJSON(goldenInput)));
  const rehash = (obj) => {
    const j = canonicalJSON(obj);
    return verifyCertificate(j, sha256Hex(j));
  };
  // canonical, correctly hashed, but the wrong schema
  assert.equal(rehash({ ...r.certificate, schema: 'eve-eval-gate/certificate/v1' }), false);
  // canonical, correctly hashed, but self-contradicting
  assert.equal(rehash({ ...r.certificate, verdict: VERDICTS.FAIL }), false);
  assert.equal(rehash({ ...r.certificate, accept: false }), false);
  assert.equal(rehash({ ...r.certificate, evaluated: false }), false);
  assert.equal(rehash({ ...r.certificate, inputsSha256: 'abc' }), false);
  // a consistent hand-written certificate still verifies: the hash is not a signature
  assert.equal(rehash({ ...r.certificate, patchId: 'someone-else' }), true);
  // the real check: re-run on the stored inputs
  assert.equal(recheckCertificate(r.json, goldenInput), true);
  const later = input({ claims: [{ id: 'claim-a', scores: [...rep(GOOD, 10).slice(0, 70), ...new Array(10).fill(-1)] }, goldenInput.claims[1]] });
  const rl = evaluatePatch(later);
  assert.equal(rl.certificate.stoppedAt, 57, 'the two inputs agree up to the stop');
  assert.notEqual(rl.certificate.inputsSha256, r.certificate.inputsSha256, 'scores after the stop still change the input digest');
  assert.notEqual(rl.sha256, r.sha256);
  assert.equal(recheckCertificate(r.json, later), false);
  assert.equal(recheckCertificate(canonicalJSON({ ...r.certificate, patchId: 'someone-else' }), goldenInput), false);
  assert.equal(recheckCertificate('not json', goldenInput), false);
  // the fixed-fraction method is read back from the certificate
  const f = evaluatePatch(goldenInput, { bet: 'fixed', fraction: 0.3, stop: 'end' });
  assert.equal(recheckCertificate(f.json, goldenInput), true);
  // numbers in the input digest keep full precision
  const a = canonicalInputJSON(input({ claims: [{ id: 'x', scores: [0.1234567890123] }] }));
  const b = canonicalInputJSON(input({ claims: [{ id: 'x', scores: [0.1234567890124] }] }));
  assert.notEqual(a, b);
});

test('every verdict gives a certificate that verifies and rechecks; methods the certificate cannot record exactly are refused', () => {
  const cases = [
    [VERDICTS.PASS, input()],
    [VERDICTS.FAIL, input({ claims: [{ id: 'claim-a', scores: rep(GOOD, 10) }, { id: 'claim-c', scores: rep(BAD, 10) }] })],
    [VERDICTS.INCONCLUSIVE, input({ claims: [{ id: 'flat', scores: new Array(50).fill(0) }] })],
    [VERDICTS.REFUSE_RED_BASE, input({ base: { testsRun: 120, testsFailed: 1 } })],
    [VERDICTS.UNTRUSTED_GATE, input({ mutants: [{ id: 'm1', caught: false }] })],
  ];
  for (const [want, inp] of cases) {
    for (const opts of [{}, { bet: 'fixed', fraction: 0.25, stop: 'end' }, { c: 0.75 }]) {
      const r = evaluatePatch(inp, opts);
      assert.equal(r.verdict, want);
      assert.equal(verifyCertificate(r.json, r.sha256), true, `${want} verifies`);
      assert.equal(recheckCertificate(r.json, inp), true, `${want} rechecks`);
      // flipping `evaluated` alone makes it inconsistent, from either side
      const flipped = canonicalJSON({ ...r.certificate, evaluated: !r.certificate.evaluated });
      assert.equal(verifyCertificate(flipped, sha256Hex(flipped)), false, `${want} with evaluated flipped`);
    }
  }
  // 1/3 would be rounded in the certificate, so a re-run from the recorded method could bet differently
  assert.throws(() => evaluatePatch(input(), { bet: 'fixed', fraction: 1 / 3 }), RangeError);
  assert.throws(() => evaluatePatch(input(), { c: 2 / 3 }), RangeError);
  assert.throws(() => evaluatePatch(input(), { c: 0.1 + 0.2 }), RangeError);
});

test('canonical JSON: sorted keys, no whitespace, non-finite numbers refused', () => {
  assert.equal(canonicalJSON({ b: 1, a: [true, null, 'x'], c: { z: 0.1, y: -0 } }), '{"a":[true,null,"x"],"b":1,"c":{"y":0,"z":0.1}}');
  assert.equal(canonicalJSON({ a: undefined, b: 2 }), '{"b":2}');
  assert.equal(canonicalJSON(1 / 3), '0.333333333333');
  assert.throws(() => canonicalJSON({ a: NaN }), RangeError);
  assert.throws(() => canonicalJSON([Infinity]), RangeError);
  assert.throws(() => canonicalJSON([undefined]), TypeError);
  assert.throws(() => canonicalJSON({ f() {} }), TypeError);
});

test('the fast per-step e-BH inside certifyClaims agrees with plain eBH', () => {
  const rng = createRng('certify-vs-ebh');
  for (let rep2 = 0; rep2 < 40; rep2++) {
    const K = 1 + rng.int(6);
    const seqs = Array.from({ length: K }, () => {
      const pPlus = 0.2 + 0.4 * rng.next();
      const pMinus = 0.2 + 0.3 * rng.next();
      return Array.from({ length: 50 + rng.int(150) }, () => {
        const u = rng.next();
        return u < pMinus ? -1 : u < 1 - pPlus ? 0 : 1;
      });
    });
    for (const stop of ['decided', 'end']) {
      const c = certifyClaims(seqs, { alpha: 0.1, stop });
      assert.deepEqual(c.improve.rejected, eBH(c.claims.map((x) => x.eImprove), 0.1).rejected);
      assert.deepEqual(c.harm.rejected, eBH(c.claims.map((x) => x.eHarm), 0.1).rejected);
      if (stop === 'decided' && c.stoppedAt < Math.max(...seqs.map((s) => s.length))) {
        const decided = new Set([...c.improve.rejected, ...c.harm.rejected]);
        assert.equal(decided.size, K, 'an early stop means every claim was decided');
      }
    }
  }
});

test('fixed-fraction bet is recorded in the certificate', () => {
  const r = evaluatePatch(input(), { bet: 'fixed', fraction: 0.3 });
  assert.equal(r.certificate.method.bet, 'fixed');
  assert.equal(r.certificate.method.fraction, 0.3);
  assert.equal(r.certificate.method.c, undefined);
  assert.equal(r.verdict, VERDICTS.PASS);
});

test('input errors throw instead of producing a verdict', () => {
  assert.throws(() => evaluatePatch(input({ claims: [{ id: 'a', scores: [0.5, 1.5] }] })), RangeError);
  assert.throws(() => evaluatePatch(input({ claims: [{ id: 'a', scores: [{ d: 0.5, tainted: 'yes' }] }] })), TypeError);
  assert.throws(() => evaluatePatch(input({ claims: [{ id: 'a', scores: [] }, { id: 'a', scores: [] }] })), RangeError);
  assert.throws(() => evaluatePatch(input({ claims: [] })), TypeError);
  assert.throws(() => evaluatePatch(input({ patchId: 'has space' })), TypeError);
  assert.throws(() => evaluatePatch(input({ base: { testsRun: 2, testsFailed: 3 } })), RangeError);
  assert.throws(() => evaluatePatch(input({ base: { testsRun: 2.5, testsFailed: 0 } })), TypeError);
  assert.throws(() => evaluatePatch(input({ alpha: 1 })), RangeError);
  assert.throws(() => evaluatePatch(input({ mutants: [{ id: 'm', caught: 1 }] })), TypeError);
  assert.throws(() => evaluatePatch(input({ mutants: [{ id: 'm', caught: true }, { id: 'm', caught: true }] })), RangeError);
  assert.throws(() => evaluatePatch(input(), { bet: 'fixed' }), RangeError);
  assert.throws(() => evaluatePatch(input(), { stop: 'later' }), RangeError);
  assert.throws(() => evaluatePatch(null), TypeError);
  assert.throws(() => certifyClaims([[0.1, -2]]), RangeError);
});
