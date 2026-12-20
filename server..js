require("dotenv").config();
const express = require("express");
const cors = require("cors");

const app = express();
app.use(cors());
app.use(express.json());

const {
  PORT = 3000,
  DARAJA_ENV = "sandbox",
  DARAJA_CONSUMER_KEY,
  DARAJA_CONSUMER_SECRET,
  DARAJA_SHORTCODE,
  DARAJA_PASSKEY,
  DARAJA_TRANSACTION_TYPE = "CustomerPayBillOnline",
  CALLBACK_URL,
} = process.env;

const BASE_URL =
  DARAJA_ENV === "production"
    ? "https://api.safaricom.co.ke"
    : "https://sandbox.safaricom.co.ke";

// In-memory store for testing; replace with a database (e.g. Postgres/SQLite) for live traffic
const payments = new Map();

function formatPhone(raw = "") {
  const digits = String(raw).replace(/\D/g, "");
  if (digits.startsWith("254") && digits.length === 12) return digits;
  if (digits.startsWith("0") && digits.length === 10) return `254${digits.slice(1)}`;
  if ((digits.startsWith("7") || digits.startsWith("1")) && digits.length === 9) {
    return `254${digits}`;
  }
  return null;
}

function getTimestamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}${pad(
    d.getHours()
  )}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

async function getAccessToken() {
  if (!DARAJA_CONSUMER_KEY || !DARAJA_CONSUMER_SECRET) {
    throw new Error("Server Daraja credentials are not configured yet.");
  }
  const auth = Buffer.from(
    `${DARAJA_CONSUMER_KEY}:${DARAJA_CONSUMER_SECRET}`
  ).toString("base64");

  const res = await fetch(
    `${BASE_URL}/oauth/v1/generate?grant_type=client_credentials`,
    { headers: { Authorization: `Basic ${auth}` } }
  );
  if (!res.ok) throw new Error("Failed to get Daraja OAuth token.");
  const data = await res.json();
  return data.access_token;
}

// 1. Trigger STK Push from your HTML page
app.post("/api/stk-push", async (req, res) => {
  try {
    const phone = formatPhone(req.body.phone);
    const amount = Math.round(Number(req.body.amount));
    const plan = String(req.body.plan || "Daily Pass");

    if (!phone) return res.status(400).json({ error: "Enter a valid Kenyan phone number." });
    if (!amount || amount < 1) return res.status(400).json({ error: "Invalid amount." });

    const token = await getAccessToken();
    const timestamp = getTimestamp();
    const password = Buffer.from(
      `${DARAJA_SHORTCODE}${DARAJA_PASSKEY}${timestamp}`
    ).toString("base64");

    const payload = {
      BusinessShortCode: DARAJA_SHORTCODE,
      Password: password,
      Timestamp: timestamp,
      TransactionType: DARAJA_TRANSACTION_TYPE,
      Amount: amount,
      PartyA: phone,
      PartyB: DARAJA_SHORTCODE,
      PhoneNumber: phone,
      CallBackURL: CALLBACK_URL,
      AccountReference: plan.slice(0, 12),
      TransactionDesc: `${plan} payment`,
    };

    const mpesaRes = await fetch(`${BASE_URL}/mpesa/stkpush/v1/processrequest`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });

    const data = await mpesaRes.json();
    if (!mpesaRes.ok || data.ResponseCode !== "0") {
      return res.status(400).json({ error: data.errorMessage || data.ResponseDescription || "STK Push failed." });
    }

    payments.set(data.CheckoutRequestID, { status: "PENDING", phone, amount, plan });
    res.json({
      checkoutRequestId: data.CheckoutRequestID,
      message: data.CustomerMessage,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 2. Receive Safaricom's confirmation callback
app.post("/api/mpesa/callback", (req, res) => {
  const cb = req.body?.Body?.stkCallback;
  if (cb?.CheckoutRequestID) {
    const existing = payments.get(cb.CheckoutRequestID) || {};
    if (cb.ResultCode === 0) {
      const items = cb.CallbackMetadata?.Item || [];
      const receipt = items.find((i) => i.Name === "MpesaReceiptNumber")?.Value;
      payments.set(cb.CheckoutRequestID, {
        ...existing,
        status: "PAID",
        receipt,
        resultDesc: cb.ResultDesc,
      });
    } else {
      payments.set(cb.CheckoutRequestID, {
        ...existing,
        status: "FAILED",
        resultDesc: cb.ResultDesc,
      });
    }
  }
  res.json({ ResultCode: 0, ResultDesc: "Accepted" });
});

// 3. Let your frontend poll whether the customer paid
app.get("/api/payment-status/:checkoutRequestId", (req, res) => {
  const record = payments.get(req.params.checkoutRequestId);
  if (!record) return res.status(404).json({ error: "Transaction not found." });
  res.json(record);
});

app.listen(PORT, () => console.log(`Daraja backend running on port ${PORT}`));
