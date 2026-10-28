const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');
const { transformSync } = require('esbuild');

const code = transformSync(readFileSync('client/src/lib/native-iap.ts', 'utf8'), {
  loader: 'ts', format: 'cjs',
}).code;

function setup({ orderError, throws, active = true, validationFails = false, authRefresh, initializeWait, missingOffer = false, refreshFails = false, unavailable = false } = {}) {
  const listeners = new Set();
  const invalidated = [];
  let orders = 0, validations = 0, finishes = 0;
  let initializations = 0, updates = 0;
  let loaded = !missingOffer;
  const store = {
    register() {}, error() {},
    async initialize() { initializations++; await initializeWait; },
    minTimeBetweenUpdates: 600000,
    async update() {
      updates++;
      if (refreshFails) throw new Error('Store offline');
      // Simulate v13 throttling immediately after initialize.
      if (store.minTimeBetweenUpdates === 0 && !unavailable) loaded = true;
    },
    when() { return { approved(cb) { listeners.add(cb); } }; },
    off(cb) { listeners.delete(cb); },
    get() { if (!loaded) return undefined; return { offers: [{ order() {
      orders++;
      if (throws) throw new Error('Native bridge failed');
      return Promise.resolve(orderError);
    } }] }; },
  };
  const context = {
    module: { exports: {} }, console, setTimeout, clearTimeout,
    window: { CdvPurchase: {
      store, ProductType: { PAID_SUBSCRIPTION: 'paid subscription' },
      Platform: { APPLE_APPSTORE: 'ios' }, ErrorCode: { PAYMENT_CANCELLED: 7 },
    } },
    require(name) {
      if (name.endsWith('/platform')) return { isNativePlatform: () => true, isAndroid: () => false };
      if (name.endsWith('/queryClient')) return {
        queryClient: {
          async invalidateQueries(options) {
            invalidated.push(options.queryKey);
            if (options.queryKey[0] === '/api/user') await authRefresh;
          },
        },
        apiRequest: async () => {
          validations++;
          if (validationFails) throw new Error('Validation unavailable');
          return { ok: true, json: async () => ({ active }) };
        },
      };
      throw new Error(`Unexpected import ${name}`);
    },
  };
  vm.runInNewContext(code, context);
  return {
    api: context.module.exports,
    counts: () => ({ orders, validations, finishes, listeners: listeners.size }),
    invalidated: () => invalidated,
    loading: () => ({ initializations, updates, interval: store.minTimeBetweenUpdates }),
    async approve(id, receipt = true) {
      const transaction = {
        products: [{ id }], parentReceipt: receipt ? { appStoreReceipt: 'test-receipt' } : {},
        async finish() { finishes++; },
      };
      await Promise.all([...listeners].map(cb => cb(transaction)));
    },
  };
}
const tick = () => new Promise(resolve => setImmediate(resolve));
const normalized = (value) => JSON.parse(JSON.stringify(value));

for (const plan of ['MONTHLY', 'ANNUAL']) {
  test(`${plan}: filters transactions, validates once, finishes and removes listener`, async () => {
    const s = setup();
    const id = s.api.IAP_PRODUCTS[plan];
    const purchase = s.api.purchaseIAP(id);
    await tick();
    await s.approve('unrelated');
    assert.equal(s.counts().validations, 0);
    await Promise.all([s.approve(id), s.approve(id)]);
    await purchase;
    assert.deepEqual(s.counts(), { orders: 1, validations: 1, finishes: 1, listeners: 1 });
    assert.deepEqual(normalized(s.invalidated()), [['/api/user'], ['/api/family/account']]);
  });
}
for (const [name, options, message] of [
  ['cancel', { orderError: { code: 7 } }, /Purchase cancelled/],
  ['resolved failure', { orderError: { code: 8, message: 'Store unavailable' } }, /Store unavailable/],
  ['synchronous failure', { throws: true }, /Native bridge failed/],
]) {
  test(`${name}: rejects and allows retry`, async () => {
    const s = setup(options);
    await assert.rejects(s.api.purchaseIAP(s.api.IAP_PRODUCTS.MONTHLY), message);
    await assert.rejects(s.api.purchaseIAP(s.api.IAP_PRODUCTS.MONTHLY), message);
    assert.equal(s.counts().orders, 2);
    assert.equal(s.counts().listeners, 1);
  });
}
for (const [name, options, receipt, message] of [
  ['inactive receipt', { active: false }, true, /active subscription/],
  ['missing receipt', {}, false, /extract purchase receipt/],
  ['server failure', { validationFails: true }, true, /Validation unavailable/],
]) {
  test(`${name}: does not finish or grant success`, async () => {
    const s = setup(options);
    const purchase = s.api.purchaseIAP(s.api.IAP_PRODUCTS.MONTHLY);
    const rejected = assert.rejects(purchase, message);
    await tick();
    await s.approve(s.api.IAP_PRODUCTS.MONTHLY, receipt);
    await rejected;
    assert.equal(s.counts().finishes, 0);
    assert.equal(s.counts().listeners, 1);
  });
}
test('concurrent purchase is blocked until the first completes', async () => {
  const s = setup();
  const first = s.api.purchaseIAP(s.api.IAP_PRODUCTS.MONTHLY);
  await assert.rejects(s.api.purchaseIAP(s.api.IAP_PRODUCTS.ANNUAL), /already in progress/);
  await tick();
  await s.approve(s.api.IAP_PRODUCTS.MONTHLY);
  await first;
  assert.equal(s.counts().orders, 1);
});

test('global launch/restore validation invalidates all account cache prefixes when active', async () => {
  const s = setup();
  await s.api.initializeIAP();
  await s.approve(s.api.IAP_PRODUCTS.MONTHLY);
  assert.deepEqual(s.counts(), { orders: 0, validations: 1, finishes: 1, listeners: 1 });
  assert.deepEqual(normalized(s.invalidated()), [['/api/user'], ['/api/family/account']]);
});

test('global validation does not invalidate account caches for an inactive receipt', async () => {
  const s = setup({ active: false });
  await s.api.initializeIAP();
  await s.approve(s.api.IAP_PRODUCTS.MONTHLY);
  assert.deepEqual(s.invalidated(), []);
});

test('purchase refreshes route auth before publishing verified account state', async () => {
  let finishAuth;
  const authRefresh = new Promise(resolve => { finishAuth = resolve; });
  const s = setup({ authRefresh });
  const purchase = s.api.purchaseIAP(s.api.IAP_PRODUCTS.ANNUAL);
  await tick();
  const approval = s.approve(s.api.IAP_PRODUCTS.ANNUAL);
  await tick();
  assert.deepEqual(normalized(s.invalidated()), [['/api/user']]);
  finishAuth();
  await approval;
  await purchase;
  assert.deepEqual(normalized(s.invalidated()), [['/api/user'], ['/api/family/account']]);
});

test('concurrent initialization callers wait for a single native operation', async () => {
  let ready;
  const initializeWait = new Promise(resolve => { ready = resolve; });
  const s = setup({ initializeWait });
  let secondFinished = false;
  const first = s.api.initializeIAP();
  const second = s.api.initializeIAP().then(() => { secondFinished = true; });
  await tick();
  assert.equal(s.loading().initializations, 1);
  assert.equal(secondFinished, false);
  ready();
  await Promise.all([first, second]);
});

for (const plan of ['MONTHLY', 'ANNUAL']) {
  test(`${plan}: missing initial offer bypasses refresh throttle and restores it`, async () => {
    const s = setup({ missingOffer: true });
    const purchase = s.api.purchaseIAP(s.api.IAP_PRODUCTS[plan]);
    await tick();
    assert.deepEqual(s.loading(), { initializations: 1, updates: 1, interval: 600000 });
    assert.equal(s.counts().orders, 1);
    await s.approve(s.api.IAP_PRODUCTS[plan]);
    await purchase;
  });
}

test('failed product refresh restores throttle, reports error, and allows retry', async () => {
  const s = setup({ missingOffer: true, refreshFails: true });
  await assert.rejects(s.api.purchaseIAP(s.api.IAP_PRODUCTS.MONTHLY), /Could not reload/);
  assert.equal(s.loading().interval, 600000);
  assert.equal(s.counts().orders, 0);
  await assert.rejects(s.api.purchaseIAP(s.api.IAP_PRODUCTS.MONTHLY), /Could not reload/);
  assert.equal(s.loading().updates, 2);
});

test('unavailable product never starts payment or grants access', async () => {
  const s = setup({ missingOffer: true, unavailable: true });
  await assert.rejects(s.api.purchaseIAP(s.api.IAP_PRODUCTS.MONTHLY), /couldn't load this subscription/);
  assert.deepEqual(s.counts(), { orders: 0, validations: 0, finishes: 0, listeners: 1 });
  assert.equal(s.loading().interval, 600000);
});
