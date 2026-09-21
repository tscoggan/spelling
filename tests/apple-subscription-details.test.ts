import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appleSubscriptionDetails } from '../server/services/appleSubscriptionDetails';

const receipt = {
  productId: 'com.spellingplayground.family.annual',
  expiresAt: new Date('2027-09-21T12:00:00Z'),
  originalTransactionId: 'test-original',
  autoRenewStatus: 1,
};

test('annual Apple activation persists plan, expiry, provider and renewal', () => {
  assert.deepEqual(appleSubscriptionDetails(receipt), {
    vpcStatus: 'verified',
    subscriptionAmount: 1999,
    subscriptionExpiresAt: receipt.expiresAt,
    lastPaymentMethod: 'apple_iap',
    appleOriginalTransactionId: 'test-original',
    autoRenew: true,
  });
});

test('monthly subscription and cancelled auto-renew retain correct details', () => {
  const details = appleSubscriptionDetails({
    ...receipt, productId: 'com.spellingplayground.family.monthly', autoRenewStatus: 0,
  });
  assert.equal(details.subscriptionAmount, 199);
  assert.equal(details.autoRenew, false);
  assert.equal(details.subscriptionExpiresAt, receipt.expiresAt);
});

test('unknown product never displays the legacy $5 default', () => {
  assert.equal(appleSubscriptionDetails({ ...receipt, productId: 'unknown' }).subscriptionAmount, null);
});