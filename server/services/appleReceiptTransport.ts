const PRODUCTION = 'https://buy.itunes.apple.com/verifyReceipt';
const SANDBOX = 'https://sandbox.itunes.apple.com/verifyReceipt';

export class AppleReceiptUnavailableError extends Error {
  constructor() {
    super('Apple purchase verification is temporarily unavailable. Your purchase has not been activated yet. Please try Restore previous purchase shortly using the same account.');
    this.name = 'AppleReceiptUnavailableError';
  }
}

/** Transport failures are not invalid receipts. Never log receipt bodies or secrets. */
export async function fetchAppleReceipt(
  body: string,
  fetcher: typeof fetch = fetch,
  sleep: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms)),
): Promise<any> {
  async function request(url: string): Promise<any> {
    for (let attempt = 1; attempt <= 3; attempt++) {
      let diagnostic = 'network error or timeout';
      try {
        const response = await fetcher(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body,
          signal: AbortSignal.timeout(8000),
        });
        diagnostic = `HTTP ${response.status}`;
        if (response.ok) {
          const result = await response.json();
          if (result && typeof result.status === 'number') {
            // Apple documents these statuses as retryable service failures.
            const retryable = result.status === 21005 || result.status === 21009
              || (result.status >= 21100 && result.status <= 21199);
            if (!retryable) return result;
            diagnostic = `Apple status ${result.status}`;
          } else {
            diagnostic += ' missing Apple status';
          }
        } else {
          await response.body?.cancel();
        }
      } catch {
        // Do not include exception messages: JSON parse errors can contain response data.
      }
      console.warn(`[IAP] Apple verification ${url === SANDBOX ? 'sandbox' : 'production'} attempt ${attempt}/3: ${diagnostic}`);
      if (attempt < 3) await sleep(500 * attempt);
    }
    throw new AppleReceiptUnavailableError();
  }

  const result = await request(PRODUCTION);
  // Only Apple's explicit environment mismatch permits sandbox fallback.
  return result.status === 21007 ? request(SANDBOX) : result;
}