import assert from "node:assert/strict";
import {test} from "node:test";
import {
  applyPromo,
  isValidWebhook,
  parseArtworkPrice,
  signWebhookData,
  toVnd,
} from "./payments";

test("reads every stored price format", () => {
  const usd = (amount: number) => ({amount, currency: "USD"});
  assert.deepEqual(parseArtworkPrice(120), usd(120));
  assert.deepEqual(parseArtworkPrice("USD $1,200.50"), usd(1200.5));
  assert.deepEqual(parseArtworkPrice("$1.083,09"), usd(1083.09));
  assert.deepEqual(parseArtworkPrice("$1,083"), usd(1083));
  assert.deepEqual(
    parseArtworkPrice({amount: "500000", currency: "VND"}),
    {amount: 500000, currency: "VND"}
  );
  for (const price of ["Price on Request", 0, -5, null, undefined, {}]) {
    assert.equal(parseArtworkPrice(price), null);
  }
});

test("converts USD and leaves VND alone", () => {
  assert.equal(toVnd({amount: 100, currency: "USD"}, 26000), 2600000);
  assert.equal(toVnd({amount: 50000, currency: "VND"}, 26000), 50000);
});

test("only known promo codes give a discount", () => {
  assert.equal(applyPromo(100, " artium5 "), 95);
  assert.equal(applyPromo(100, "FREE"), 100);
  assert.equal(applyPromo(100, undefined), 100);
});

test("accepts signed webhooks and rejects changed ones", () => {
  const data = {orderCode: 123, amount: 3000, code: "00", reference: null};
  const signature = signWebhookData(data, "key");
  assert.equal(isValidWebhook({data, signature}, "key"), true);
  assert.equal(isValidWebhook({data, signature}, "other"), false);
  assert.equal(
    isValidWebhook({data: {...data, amount: 1}, signature}, "key"),
    false
  );
  assert.equal(isValidWebhook({data}, "key"), false);
  assert.equal(isValidWebhook(null, "key"), false);
});
