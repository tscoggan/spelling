const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { transformSync } = require('esbuild');
const vm = require('node:vm');

// Execute the actual signup resume effect in isolation from UI and native APIs.
const source = readFileSync('client/src/pages/family-signup.tsx', 'utf8');
const start = source.indexOf('  useEffect(() => {');
const end = source.indexOf('\n  // Auto-validate promo code', start);
assert.ok(start >= 0 && end > start);
const effect = transformSync(source.slice(start, end), { loader: 'tsx' }).code;

function run({ step = 4, auth = 'verified', purchasing = false, restoring = false, redeeming = false } = {}) {
  const steps = [], routes = [];
  vm.runInNewContext(effect, {
    useEffect: fn => fn(),
    existingAccount: { vpcStatus: 'verified' },
    user: { familyVpcStatus: auth },
    iap: { purchasing, restoring, redeeming },
    step, setStep: value => steps.push(value), setLocation: value => routes.push(value),
  });
  return { steps, routes };
}

test('verified subscription cannot navigate against stale pending auth', () => {
  assert.deepEqual(run({ auth: 'pending' }), { steps: [], routes: [] });
});
test('purchase, restore and redemption own their success transition', () => {
  for (const state of ['purchasing', 'restoring', 'redeeming']) {
    assert.deepEqual(run({ [state]: true }), { steps: [], routes: [] });
  }
});
test('payment completion displays success, not an automatic dashboard redirect', () => {
  assert.deepEqual(run(), { steps: [5], routes: [] });
  assert.deepEqual(run({ step: 5 }), { steps: [], routes: [] });
});
test('returning verified user can still open the dashboard', () => {
  assert.deepEqual(run({ step: 1 }), { steps: [], routes: ['/family'] });
});