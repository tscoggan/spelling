// Standard USD plan prices, not a payment ledger: Apple's legacy receipt
// contains the product ID but not the localized amount actually charged.
const planAmounts: Record<string, number> = {
  'com.spellingplayground.family.monthly': 199,
  'com.spellingplayground.family.annual': 1999,
};

export function appleSubscriptionDetails(result: {
  productId: string;
  expiresAt: Date;
  originalTransactionId: string;
  autoRenewStatus: number;
}) {
  return {
    vpcStatus: 'verified',
    subscriptionExpiresAt: result.expiresAt,
    subscriptionAmount: planAmounts[result.productId] ?? null,
    lastPaymentMethod: 'apple_iap',
    appleOriginalTransactionId: result.originalTransactionId,
    autoRenew: result.autoRenewStatus === 1,
  };
}