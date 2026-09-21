import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AppleReceiptUnavailableError, fetchAppleReceipt } from '../server/services/appleReceiptTransport';

function mock(responses: Array<Response | Error>) {
  const urls: string[] = [];
  const fetcher = (async (url: string) => {
    urls.push(url);
    const response = responses.shift();
    if (response instanceof Error) throw response;
    assert.ok(response, 'Unexpected extra request');
    return response;
  }) as typeof fetch;
  return { fetcher, urls };
}
const json = (status: number) => Response.json({ status });
const noWait = async () => {};

test('production receipt succeeds without retry', async () => {
  const m = mock([json(0)]);
  assert.equal((await fetchAppleReceipt('{}', m.fetcher, noWait)).status, 0);
  assert.equal(m.urls.length, 1);
});
test('sandbox receipt routes only on 21007 and retries HTML response', async () => {
  const m = mock([json(21007), new Response('<html>unavailable</html>'), json(0)]);
  assert.equal((await fetchAppleReceipt('{}', m.fetcher, noWait)).status, 0);
  assert.ok(m.urls[0].includes('buy.itunes'));
  assert.ok(m.urls.slice(1).every(url => url.includes('sandbox.itunes')));
});
test('permanent Apple rejection is not retried or treated as success', async () => {
  const m = mock([json(21004)]);
  assert.equal((await fetchAppleReceipt('{}', m.fetcher, noWait)).status, 21004);
  assert.equal(m.urls.length, 1);
});
test('HTTP failure and network failure are retried', async () => {
  const m = mock([new Response('unavailable', { status: 503 }), new Error('timeout'), json(0)]);
  assert.equal((await fetchAppleReceipt('{}', m.fetcher, noWait)).status, 0);
  assert.equal(m.urls.length, 3);
});
test('temporary Apple status retries', async () => {
  const m = mock([json(21005), json(21150), json(0)]);
  assert.equal((await fetchAppleReceipt('{}', m.fetcher, noWait)).status, 0);
});
test('persistent malformed replies exhaust bounded retries without sandbox bypass', async () => {
  const m = mock([Response.json({}), new Response('<html>'), new Response('<html>')]);
  await assert.rejects(fetchAppleReceipt('{}', m.fetcher, noWait), AppleReceiptUnavailableError);
  assert.equal(m.urls.length, 3);
  assert.ok(m.urls.every(url => url.includes('buy.itunes')));
});