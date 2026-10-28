/**
 * Native In-App Purchase abstraction for iOS (Apple App Store) and Android
 * (Google Play) via cordova-plugin-purchase.
 *
 * On web builds, every exported function is a safe no-op / returns empty data.
 * On native builds the plugin injects `window.CdvPurchase` at startup via the
 * Capacitor/Cordova bridge — no npm import is needed at runtime. The store
 * platform is chosen at runtime from the device (Apple on iOS, Google Play on
 * Android); the purchase proof is validated server-side per platform (Apple
 * receipt → /api/iap/apple/validate, Google token → /api/iap/google/validate).
 *
 * Mac Mini setup:
 *   iOS:     `npx cap add ios`     → Xcode: add the In-App Purchase capability;
 *            create products in App Store Connect (see CAPACITOR_SETUP.md).
 *   Android: `npx cap add android` → create the subscriptions in Google Play
 *            Console and configure the Play Developer API service account.
 */

import { isNativePlatform, isAndroid } from '@/lib/platform';
import { apiRequest, queryClient } from '@/lib/queryClient';

// ── Product IDs (must match App Store Connect exactly) ───────────────────────
export const IAP_PRODUCTS = {
  MONTHLY: 'com.spellingplayground.family.monthly',
  ANNUAL: 'com.spellingplayground.family.annual',
} as const;

export type IAPProductId = (typeof IAP_PRODUCTS)[keyof typeof IAP_PRODUCTS];

export interface IAPProduct {
  id: IAPProductId;
  title: string;
  description: string;
  price: string;
}

// ── Global type from cordova-plugin-purchase (injected at runtime) ───────────
declare global {
  interface Window {
    CdvPurchase?: any;
  }
}

function getStore(): any | null {
  return window.CdvPurchase?.store ?? null;
}

let _initialized = false;
let _initialization: Promise<void> | null = null;
let _purchaseInProgress = false;

// Receipt validation updates both the family subscription and the authenticated
// user on the server. Invalidate by prefix so every mounted account view (not
// just one user-id-shaped key) observes launch, purchase, restore, and redeem
// activations immediately.
async function invalidateAccountQueries(): Promise<void> {
  // ProtectedRoute reads /api/user; signup reads /api/family/account.
  // Refresh the route guard first, or a verified account can redirect to the
  // dashboard while the old user still redirects back to signup.
  await queryClient.invalidateQueries({ queryKey: ['/api/user'] });
  await queryClient.invalidateQueries({ queryKey: ['/api/family/account'] });
}

// Build the server validation request for a transaction based on the platform.
// Apple sends the base64 App Store receipt; Google Play sends the purchase
// token. Returns null if the expected data isn't present yet (the caller leaves
// the transaction unfinished so the store re-delivers it for a retry).
function buildValidatePayload(
  transaction: any,
): { endpoint: string; body: Record<string, unknown> } | null {
  const receipt = transaction.parentReceipt;
  if (isAndroid()) {
    const purchaseToken: string | undefined =
      receipt?.purchaseToken ?? transaction.nativePurchase?.purchaseToken;
    if (!purchaseToken) return null;
    const productId: string | undefined =
      transaction.products?.[0]?.id ??
      transaction.nativePurchase?.productIds?.[0] ??
      transaction.productId;
    return { endpoint: '/api/iap/google/validate', body: { purchaseToken, productId } };
  }
  const receiptData: string | undefined =
    receipt?.appStoreReceipt ??
    receipt?.nativeData?.appStoreReceipt ??
    receipt?.nativeData?.receipt;
  if (!receiptData) return null;
  return { endpoint: '/api/iap/apple/validate', body: { receiptData } };
}

// ── Initialize the IAP store ─────────────────────────────────────────────────
export async function initializeIAP(): Promise<void> {
  if (!isNativePlatform() || _initialized) return;
  if (_initialization) return _initialization;

  const store = getStore();
  if (!store) {
    console.warn('[IAP] cordova-plugin-purchase store not available yet — retrying');
    return;
  }

  // The plugin's initialize is one-shot. Concurrent callers must await the
  // same operation, not mistake its second (empty) result for readiness.
  _initialization = initializeStore(store);
  return _initialization;
}

async function initializeStore(store: any): Promise<void> {
  const { ProductType, Platform } = window.CdvPurchase!;

  // Pick the store for the current device: Google Play on Android, Apple App
  // Store on iOS. On iOS this resolves to APPLE_APPSTORE, so the existing iOS
  // flow is byte-for-byte unchanged.
  const storePlatform = isAndroid() ? Platform.GOOGLE_PLAY : Platform.APPLE_APPSTORE;

  store.register([
    { id: IAP_PRODUCTS.MONTHLY, type: ProductType.PAID_SUBSCRIPTION, platform: storePlatform },
    { id: IAP_PRODUCTS.ANNUAL,  type: ProductType.PAID_SUBSCRIPTION, platform: storePlatform },
  ]);

  // Surface store-level errors (e.g. products not approved in App Store Connect,
  // Paid Apps agreement not active, or not signed in to a sandbox account) so a
  // "not available" result can actually be diagnosed instead of failing silently.
  try {
    store.error((err: any) => {
      console.warn('[IAP] store error', err?.code, err?.message);
    });
  } catch {
    /* older plugin API without store.error — ignore */
  }

  // Validate owned subscriptions server-side on launch and power restore/redeem.
  ensureGlobalApprovedHandler(store);

  const errors = await store.initialize([storePlatform]);
  for (const error of errors ?? []) {
    console.warn('[IAP] initialization error', error?.code, error?.message);
  }
  _initialized = true;
}

// Wait until the store has loaded an offer for the product. Product metadata
// arrives asynchronously after store.initialize(), so a tap immediately after
// the screen opens can otherwise see no offer and fail. Forces a refresh and
// polls briefly. Returns the product (which may still lack an offer if it
// genuinely isn't available from the App Store).
async function waitForProductOffer(store: any, productId: string, timeoutMs = 6000): Promise<any> {
  let product = store.get(productId);
  if (product?.offers?.[0]) return product;
  // initialize() also starts the plugin's ten-minute update throttle. Bypass
  // it ONLY for this explicit purchase attempt with a missing offer, then
  // restore the default even if the native refresh rejects.
  const previousInterval = store.minTimeBetweenUpdates;
  try {
    store.minTimeBetweenUpdates = 0;
    await store.update();
  } catch (error) {
    console.warn('[IAP] product refresh failed', productId, error);
    throw new Error('Could not reload subscriptions from the store. Please try again.');
  } finally {
    store.minTimeBetweenUpdates = previousInterval;
  }
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    product = store.get(productId);
    if (product?.offers?.[0]) return product;
    await new Promise((r) => setTimeout(r, 300));
  }
  return store.get(productId);
}

// ── Fetch product metadata from the store ────────────────────────────────────
export function getIAPProducts(): IAPProduct[] {
  if (!isNativePlatform()) return [];
  const store = getStore();
  if (!store) return [];

  return [IAP_PRODUCTS.MONTHLY, IAP_PRODUCTS.ANNUAL]
    .map((id) => store.get(id))
    .filter(Boolean)
    .map((p: any) => ({
      id: p.id as IAPProductId,
      title: p.title || (p.id === IAP_PRODUCTS.MONTHLY ? 'Monthly Plan' : 'Annual Plan'),
      description: p.description || '',
      price: p.offers?.[0]?.pricingPhases?.[0]?.price
        ?? (p.id === IAP_PRODUCTS.MONTHLY ? '$1.99/mo' : '$19.99/yr'),
    }));
}

// ── Purchase a product ────────────────────────────────────────────────────────
export async function purchaseIAP(productId: IAPProductId): Promise<void> {
  if (!isNativePlatform()) throw new Error('IAP is only available on device');
  if (_purchaseInProgress) throw new Error('A purchase is already in progress');

  _purchaseInProgress = true;
  try {
  await initializeIAP();
  const store = getStore();
  if (!store) throw new Error('cordova-plugin-purchase not available');

  // Product metadata loads asynchronously, so wait for the offer (and force a
  // refresh) before giving up rather than failing on the first read.
  const product = await waitForProductOffer(store, productId);
  if (!product?.offers?.[0]) {
    console.warn('[IAP] offer unavailable after refresh', productId);
    throw new Error(
      "The store couldn't load this subscription. Please try again. If it continues, contact support.",
    );
  }

  await new Promise<void>((resolve, reject) => {
    let purchaseSettled = false;
    let validating = false;
    const settle = (fn: () => void) => {
      if (purchaseSettled) return;
      purchaseSettled = true;
      clearTimeout(timer);
      store.off(onApproved);
      fn();
    };

    // v13 exposes global transaction callbacks, not when().productId(...).
    const onApproved = async (transaction: any) => {
        if (purchaseSettled || validating) return;
        if (!transaction.products?.some((p: { id: string }) => p.id === productId)) return;
        validating = true;
        try {
          // Extract the platform's purchase proof (Apple receipt / Google token)
          const payload = buildValidatePayload(transaction);
          if (!payload) {
            throw new Error('Could not extract purchase receipt. Please try Restore purchases.');
          }

          // Validate server-side — activates the subscription in our DB
          const resp = await apiRequest('POST', payload.endpoint, payload.body);
          if (!resp.ok) {
            const body = await resp.json();
            throw new Error(body.error ?? 'Server receipt validation failed');
          }

          const body = await resp.json();
          if (body.active !== true) {
            throw new Error('The store receipt does not contain an active subscription.');
          }
          await transaction.finish();
          await invalidateAccountQueries();
          settle(resolve);
        } catch (err) {
          // Keep unsuccessful transactions unfinished for restore/launch retry.
          settle(() => reject(err));
        }
    };

    const timer = setTimeout(() => settle(() => reject(new Error(
      'Purchase confirmation is taking longer than expected. If Apple approved payment, use Restore purchases.',
    ))), 120000);
    try {
      store.when().approved(onApproved);
      // v13 resolves order() with IError on cancellation/failure; it need not throw.
      Promise.resolve(product.offers[0].order()).then((error: any) => {
        if (!error) return; // Successful order still needs approval + server validation.
        const message = error.code === window.CdvPurchase?.ErrorCode?.PAYMENT_CANCELLED
          ? 'Purchase cancelled'
          : error.message || 'Purchase failed';
        settle(() => reject(new Error(message)));
      }).catch((err: unknown) => settle(() => reject(err)));
    } catch (err) {
      settle(() => reject(err));
    }
  });
  } finally {
    _purchaseInProgress = false;
  }
}

// ── Restore previous purchases ────────────────────────────────────────────────
// Triggers StoreKit to re-deliver any owned (active) subscription as an
// "approved" transaction, which the global handler validates server-side. We
// resolve true once a receipt validates as an active subscription, or false if
// nothing active is restored (shortly after restore finishes, or on timeout).
export async function restoreIAPPurchases(timeoutMs = 30000): Promise<boolean> {
  if (!isNativePlatform()) return false;

  await initializeIAP();
  const store = getStore();
  if (!store) return false;

  ensureGlobalApprovedHandler(store);

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const onActivated = (activated: boolean) => {
      if (settled) return;
      settled = true;
      if (_pendingActivation === onActivated) _pendingActivation = null;
      resolve(activated);
    };
    _pendingActivation = onActivated;

    // Re-delivers owned transactions as "approved" events handled by the global
    // listener. If something active restores, the handler resolves true first.
    Promise.resolve(store.restorePurchases())
      .then(() => {
        // Restore finished delivering; allow a grace period for the async
        // validation round-trip (server → Apple verifyReceipt can be slow)
        // before concluding nothing active was restored.
        setTimeout(() => onActivated(false), 10000);
      })
      .catch(() => onActivated(false));

    // Hard backstop in case restorePurchases never settles.
    setTimeout(() => onActivated(false), timeoutMs);
  });
}

// ── Global approved-transaction handler ───────────────────────────────────────
// A single listener, registered once, that validates and finishes ANY owned
// transaction for our subscriptions. It powers three flows:
//   • Launch: owned subs are re-validated server-side automatically.
//   • Restore: store.restorePurchases() re-delivers owned transactions here.
//   • Offer codes: a redeemed code arrives as an approved transaction here.
// It deliberately stays out of purchaseIAP's way (which has its own scoped
// per-call listener) via the _purchaseInProgress guard, so a fresh purchase is
// never double-finished. When a caller is awaiting activation (restore/redeem),
// _pendingActivation is resolved once a receipt validates as an active sub.
let _globalHandlerRegistered = false;
let _pendingActivation: ((activated: boolean) => void) | null = null;
const OUR_PRODUCT_IDS: string[] = [IAP_PRODUCTS.MONTHLY, IAP_PRODUCTS.ANNUAL];

function ensureGlobalApprovedHandler(store: any): void {
  if (_globalHandlerRegistered) return;
  _globalHandlerRegistered = true;

  store.when().approved(async (transaction: any) => {
    if (_purchaseInProgress) return; // purchaseIAP owns its own transaction
    const pid: string | undefined = transaction.products?.[0]?.id ?? transaction.productId;
    if (pid && !OUR_PRODUCT_IDS.includes(pid)) return; // not one of our subscriptions

    const payload = buildValidatePayload(transaction);
    if (!payload) return; // nothing to validate yet; leave unfinished for retry

    try {
      // apiRequest throws on any non-2xx, so reaching past it means the server
      // definitively processed the purchase — safe to acknowledge the delivery.
      const resp = await apiRequest('POST', payload.endpoint, payload.body);
      const body = await resp.json().catch(() => ({} as any));
      await transaction.finish();
      if (body?.active) {
        await invalidateAccountQueries();
        if (_pendingActivation) {
          const cb = _pendingActivation;
          _pendingActivation = null;
          cb(true);
        }
      }
    } catch {
      // Validation failed (network/server). Leave the transaction UNFINISHED so
      // StoreKit re-delivers it on the next launch/restore and we retry.
    }
  });
}

// ── Redeem an App Store offer code ────────────────────────────────────────────
// Offer codes are configured in App Store Connect; redemption opens Apple's
// native Code Redemption Sheet. The sheet's presentation promise resolves as
// soon as the sheet is shown (NOT when the user finishes), and the redeemed
// subscription is delivered asynchronously as an "approved" transaction handled
// by the global listener above. We wait for that activation (or time out if the
// user dismisses the sheet without redeeming).
export async function redeemOfferCode(timeoutMs = 120000): Promise<boolean> {
  if (!isNativePlatform()) return false;

  // Google Play has no in-app code-redemption sheet; offer codes are redeemed in
  // the Play Store app (Payments & subscriptions → Redeem). Apple-only here.
  if (isAndroid()) {
    throw new Error(
      'To redeem a code on Android, open the Google Play Store app → Payments & subscriptions → Redeem.',
    );
  }

  await initializeIAP();
  const store = getStore();
  const Platform = window.CdvPurchase?.Platform;
  const adapter = store?.getAdapter?.(Platform?.APPLE_APPSTORE);
  if (!store || !adapter || typeof adapter.presentCodeRedemptionSheet !== 'function') {
    throw new Error(
      "Offer code redemption isn't available. Make sure you're signed in to your Apple ID and the app is up to date.",
    );
  }

  ensureGlobalApprovedHandler(store);

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const onActivated = (activated: boolean) => {
      if (settled) return;
      settled = true;
      if (_pendingActivation === onActivated) _pendingActivation = null;
      resolve(activated);
    };
    _pendingActivation = onActivated;

    // Opens the native Code Redemption Sheet; the redeemed transaction arrives
    // via the global approved listener above (or we time out).
    Promise.resolve(adapter.presentCodeRedemptionSheet()).catch(() => onActivated(false));

    setTimeout(() => onActivated(false), timeoutMs);
  });
}
