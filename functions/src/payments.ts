import {createHmac, timingSafeEqual} from "crypto";

// shortcut: fixed exchange rate, replace with a live rate before real sales.
export const DEFAULT_USD_TO_VND_RATE = 26000;

const PROMO_CODES = ["ARTIUM5", "WELCOME5", "SAVE5"];
const PROMO_DISCOUNT = 0.05;

export type Money = {amount: number; currency: "USD" | "VND"};

const toCurrency = (value: unknown): Money["currency"] =>
  String(value ?? "").toUpperCase().includes("VND") ? "VND" : "USD";

const parseAmount = (raw: string): number => {
  let text = raw.replace(/[^0-9.,]/g, "");
  const lastDot = text.lastIndexOf(".");
  const lastComma = text.lastIndexOf(",");
  if (lastDot >= 0 && lastComma >= 0) {
    // The separator that comes last is the decimal one.
    text = lastComma > lastDot ?
      text.replace(/\./g, "").replace(",", ".") :
      text.replace(/,/g, "");
  } else if (lastComma >= 0) {
    text = /^\d+,\d{2}$/.test(text) ?
      text.replace(",", ".") :
      text.replace(/,/g, "");
  }
  return Number(text);
};

// Reads the price formats stored on artworks: 120, "USD $1,200.50"
// and {amount, currency}. Returns null when there is no fixed price.
export const parseArtworkPrice = (price: unknown): Money | null => {
  let amount = NaN;
  let currency: unknown = "USD";
  if (typeof price === "number") {
    amount = price;
  } else if (typeof price === "string") {
    amount = parseAmount(price);
    currency = price;
  } else if (price && typeof price === "object") {
    const value = price as {amount?: unknown; currency?: unknown};
    amount = Number(value.amount);
    currency = value.currency;
  }
  if (!Number.isFinite(amount) || amount <= 0) return null;
  return {amount, currency: toCurrency(currency)};
};

// PayOS only charges whole VND.
export const toVnd = (money: Money, usdRate: number): number =>
  Math.round(money.currency === "VND" ? money.amount : money.amount * usdRate);

export const applyPromo = (amount: number, promoCode: unknown): number => {
  const code = String(promoCode ?? "").trim().toUpperCase();
  return PROMO_CODES.includes(code) ? amount * (1 - PROMO_DISCOUNT) : amount;
};

const sortKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    const source = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(source).sort().map((key) => [key, sortKeys(source[key])])
    );
  }
  return value;
};

// https://payos.vn/docs/tich-hop-webhook/kiem-tra-du-lieu-voi-signature/
export const signWebhookData = (
  data: Record<string, unknown>,
  checksumKey: string
): string => {
  const raw = Object.keys(data)
    .sort()
    .map((key) => {
      const value = data[key];
      if (value === null || value === undefined) return `${key}=`;
      return `${key}=${typeof value === "object" ?
        JSON.stringify(sortKeys(value)) :
        value}`;
    })
    .join("&");
  return createHmac("sha256", checksumKey).update(raw).digest("hex");
};

export const isValidWebhook = (
  body: {data?: unknown; signature?: unknown} | null | undefined,
  checksumKey: string
): boolean => {
  if (!body || typeof body.signature !== "string") return false;
  if (!body.data || typeof body.data !== "object") return false;
  const expected = Buffer.from(
    signWebhookData(body.data as Record<string, unknown>, checksumKey)
  );
  const received = Buffer.from(body.signature);
  return expected.length === received.length &&
    timingSafeEqual(expected, received);
};
