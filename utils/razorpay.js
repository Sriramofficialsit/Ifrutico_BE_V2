// Minimal Razorpay client over its REST API (no SDK needed).
// Env: RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, optional RAZORPAY_WEBHOOK_SECRET.
const crypto = require("crypto");

const keyId = () => process.env.RAZORPAY_KEY_ID || "";
const keySecret = () => process.env.RAZORPAY_KEY_SECRET || "";
const isConfigured = () => Boolean(keyId() && keySecret());

const auth = () => `Basic ${Buffer.from(`${keyId()}:${keySecret()}`).toString("base64")}`;

const call = async (method, path, body) => {
  const res = await fetch(`https://api.razorpay.com/v1${path}`, {
    method,
    headers: { "Content-Type": "application/json", Authorization: auth() },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.description || `Razorpay request failed (${res.status})`);
  return data;
};

// amount in paise
const createOrder = ({ amount, receipt, notes }) =>
  call("POST", "/orders", { amount, currency: "INR", receipt, notes, payment_capture: 1 });
const fetchOrderPayments = (orderId) => call("GET", `/orders/${encodeURIComponent(orderId)}/payments`);

const hmac = (secret, data) => crypto.createHmac("sha256", secret).update(data).digest("hex");
const safeEqual = (a, b) => {
  const A = Buffer.from(String(a || ""));
  const B = Buffer.from(String(b || ""));
  return A.length === B.length && A.length > 0 && crypto.timingSafeEqual(A, B);
};

// Checkout handler response: signature = HMAC(order_id|payment_id, key secret)
const verifyPaymentSignature = ({ orderId, paymentId, signature }) =>
  isConfigured() && safeEqual(hmac(keySecret(), `${orderId}|${paymentId}`), signature);

// Webhook: signature = HMAC(raw body, webhook secret)
const verifyWebhookSignature = (rawBody, signature) =>
  Boolean(process.env.RAZORPAY_WEBHOOK_SECRET) && safeEqual(hmac(process.env.RAZORPAY_WEBHOOK_SECRET, rawBody), signature);

module.exports = { keyId, isConfigured, createOrder, fetchOrderPayments, verifyPaymentSignature, verifyWebhookSignature };
