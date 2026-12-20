require('dotenv').config();
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');

const app = express();
app.use(express.json());

const allowedOrigins = (process.env.ALLOWED_ORIGINS || '*').split(',').map(s => s.trim());
app.use(cors({
  origin: (origin, cb) => {
    if (!origin || allowedOrigins.includes('*') || allowedOrigins.includes(origin)) {
      return cb(null, true);
    }
    return cb(new Error('Origin not allowed by CORS'));
  }
}));

const ENV = (process.env.MPESA_ENV || 'sandbox').toLowerCase();
const BASE_URL = ENV === 'production'
  ? 'https://api.safaricom.co.ke'
  : 'https://sandbox.safaricom.co.ke';

const CONSUMER_KEY = process.env.MPESA_CONSUMER_KEY || '';
const CONSUMER_SECRET = process.env.MPESA_CONSUMER_SECRET || '';
const SHORTCODE = process.env.MPESA_SHORTCODE || '174379';
const PASSKEY = process.env.MPESA_PASSKEY || '';
const TX_TYPE = process.env.MPESA_TX_TYPE || 'CustomerPayBillOnline';
const CALLBACK_URL = process.env.MPESA_CALLBACK_URL || '';
const VIP_TOKEN_SECRET = process.env.VIP_TOKEN_SECRET || 'kimstats-dev-secret';

// In-memory store for pending/confirmed payments.
// For production persistence across restarts, replace with SQLite/Redis/Postgres.
const payments = new Map();

function normalizePhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.startsWith('254') && digits.length === 12) return digits;
  if (digits.startsWith('0') && digits.length === 10) return '254' + digits.slice(1);
  if ((digits.startsWith('7') || digits.startsWith('1')) && digits.length === 9) return '254' + digits;
  return null;
}

function getTimestamp() {
  const d = new Date(Date.now() + 3 * 3600 * 1000); // EAT (UTC+3)
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
}

function planDurationHours(plan) {
  if (plan === 'weekly') return 24 * 7;
  if (plan === 'monthly') return 24 * 30;
  return 24;
}

function signVipToken(payloadObj) {
  const payload = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
  const sig = crypto.createHmac('sha256', VIP_TOKEN_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

async function getAccessToken() {
  const auth = Buffer.from(`${CONSUMER_KEY}:${CONSUMER_SECRET}`).toString('base64');
  const resp = await fetch(`${BASE_URL}/oauth/v1/generate?grant_type=client_credentials`, {
    headers: { Authorization: `Basic ${auth}` }
  });
  if (!resp.ok) {
    const txt = await resp.text();
    throw new Error(`Daraja OAuth failed (${resp.status}): ${txt}`);
  }
  const data = await resp.json();
  return data.access_token;
}

app.get('/health', (_req, res) => {
  res.json({ ok: true, env: ENV, service: 'kim-stats-daraja-backend' });
});

// 1. Initiate Lipa Na M-Pesa Online (STK Push)
app.post('/api/mpesa/stkpush', async (req, res) => {
  try {
    const phone = normalizePhone(req.body.phone);
    const amount = Math.max(1, Math.round(Number(req.body.amount) || 0));
    const plan = ['daily', 'weekly', 'monthly'].includes(req.body.plan) ? req.body.plan : 'daily';

    if (!phone) {
      return res.status(400).json({ error: 'Enter a valid Safaricom phone number (e.g. 0712345678 or 0111720888).' });
    }
    if (!amount) {
      return res.status(400).json({ error: 'Invalid payment amount.' });
    }
    if (!CONSUMER_KEY || !CONSUMER_SECRET || !PASSKEY || !CALLBACK_URL) {
      return res.status(500).json({ error: 'Server Daraja credentials are not configured yet.' });
    }

    const token = await getAccessToken();
    const timestamp = getTimestamp();
    const password = Buffer.from(`${SHORTCODE}${PASSKEY}${timestamp}`).toString('base64');

    const body = {
      BusinessShortCode: SHORTCODE,
      Password: password,
      Timestamp: timestamp,
      TransactionType: TX_TYPE,
      Amount: amount,
      PartyA: phone,
      PartyB: SHORTCODE,
      PhoneNumber: phone,
      CallBackURL: CALLBACK_URL,
      AccountReference: `KimStats-${plan.toUpperCase()}`,
      TransactionDesc: `Kim stats VIP ${plan} pass`
    };

    const stkResp = await fetch(`${BASE_URL}/mpesa/stkpush/v1/processrequest`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body)
    });

    const stkData = await stkResp.json();
    if (!stkResp.ok || stkData.ResponseCode !== '0') {
      return res.status(400).json({
        error: stkData.errorMessage || stkData.ResponseDescription || 'Failed to send STK Push.'
      });
    }

    const checkoutRequestId = stkData.CheckoutRequestID;
    payments.set(checkoutRequestId, {
      status: 'PENDING',
      phone,
      amount,
      plan,
      createdAt: Date.now()
    });

    return res.json({
      ok: true,
      checkoutRequestId,
      customerMessage: stkData.CustomerMessage || 'Check your phone and enter your M-Pesa PIN.'
    });
  } catch (err) {
    console.error('STK Push error:', err);
    return res.status(500).json({ error: err.message || 'Internal server error' });
  }
});

// 2. Safaricom Daraja Callback Webhook (called by Safaricom servers)
app.post('/api/mpesa/callback', (req, res) => {
  try {
    const stkCallback = req.body?.Body?.stkCallback;
    if (!stkCallback) {
      return res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
    }

    const checkoutId = stkCallback.CheckoutRequestID;
    const resultCode = Number(stkCallback.ResultCode);
    const record = payments.get(checkoutId) || { plan: 'daily', createdAt: Date.now() };

    if (resultCode === 0) {
      const items = stkCallback.CallbackMetadata?.Item || [];
      const receipt = items.find(i => i.Name === 'MpesaReceiptNumber')?.Value || '';
      const paidAmount = items.find(i => i.Name === 'Amount')?.Value || record.amount || 0;
      const expiresAt = Date.now() + planDurationHours(record.plan) * 3600 * 1000;
      const vipToken = signVipToken({ plan: record.plan, receipt, expiresAt });

      payments.set(checkoutId, {
        ...record,
        status: 'PAID',
        receipt,
        amount: paidAmount,
        expiresAt,
        vipToken,
        updatedAt: Date.now()
      });
    } else {
      payments.set(checkoutId, {
        ...record,
        status: 'FAILED',
        reason: stkCallback.ResultDesc || 'Payment cancelled or failed',
        updatedAt: Date.now()
      });
    }

    return res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
  } catch (err) {
    console.error('Callback error:', err);
    return res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
  }
});

// 3. Frontend polls this endpoint every 3 seconds until status becomes PAID
app.get('/api/mpesa/status/:checkoutId', (req, res) => {
  const record = payments.get(req.params.checkoutId);
  if (!record) {
    return res.status(404).json({ status: 'NOT_FOUND', error: 'Transaction not found.' });
  }
  return res.json({
    status: record.status,
    plan: record.plan,
    receipt: record.receipt || null,
    expiresAt: record.expiresAt || null,
    vipToken: record.vipToken || null,
    reason: record.reason || null
  });
});

// 4. Optional token verification endpoint
app.post('/api/vip/verify', (req, res) => {
  try {
    const token = String(req.body.vipToken || '');
    const [payload, sig] = token.split('.');
    if (!payload || !sig) return res.json({ valid: false });
    const expected = crypto.createHmac('sha256', VIP_TOKEN_SECRET).update(payload).digest('base64url');
    if (sig !== expected) return res.json({ valid: false });
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data.expiresAt || Date.now() > data.expiresAt) return res.json({ valid: false, expired: true });
    return res.json({ valid: true, plan: data.plan, expiresAt: data.expiresAt });
  } catch (_e) {
    return res.json({ valid: false });
  }
});

const port = Number(process.env.PORT) || 3000;
app.listen(port, () => {
  console.log(`Kim stats Daraja backend running on port ${port} (${ENV})`);
});
