# Kim stats — M-Pesa Daraja Auto-Unlock Backend

This lightweight Node.js backend connects your **Kim stats** app to **Safaricom M-Pesa Daraja** (Lipa Na M-Pesa Online / STK Push) so VIP unlocks automatically the moment a client confirms payment with their PIN.

## 1. Test Locally (or Deploy Free on Render / Railway)
```bash
npm install
cp .env.example .env
# Fill in your Daraja Consumer Key, Consumer Secret, Shortcode & Passkey
npm start
```

## 2. Daraja Portal Setup (`developer.safaricom.co.ke`)
1. Create an app in **My Apps** and enable **Lipa Na M-Pesa Sandbox** (or Production after Go-Live).
2. Copy **Consumer Key** and **Consumer Secret** into `.env`.
3. Set `MPESA_CALLBACK_URL` to your public HTTPS endpoint:
   ```
   https://your-service.onrender.com/api/mpesa/callback
   ```
4. For **Till (Buy Goods)** set `MPESA_TX_TYPE=CustomerBuyGoodsOnline`.
   For **Paybill** set `MPESA_TX_TYPE=CustomerPayBillOnline`.

## 3. Connect to Kim stats HTML App
1. Open your **Kim stats** app and tap the **Kim stats** logo **5 times** (PIN: `0888`).
2. Go to **Monetize** and paste your deployed backend URL into **Daraja Backend URL** (e.g. `https://your-service.onrender.com`).
3. Click **Save Settings**. Clients tapping **Unlock VIP** will now pay via M-Pesa STK Push and unlock automatically when Safaricom confirms the payment!
