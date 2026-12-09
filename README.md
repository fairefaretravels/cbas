# AI Callback System

Missed call -> instant text-back -> AI qualifies the lead -> owner gets a summary text.

## Setup
1. `cp .env.example .env` and fill in your keys. `cp businesses.example.json businesses.json` and edit (one entry per client, keyed by their Twilio number).
2. `npm install && npm start` (Node 20.6+). Deploy anywhere with HTTPS (Render, Railway, Fly) or use `ngrok http 3000` to test.
3. In Twilio, for each client number set:
   - Voice webhook (POST): `https://YOUR-HOST/voice/incoming`
   - Messaging webhook (POST): `https://YOUR-HOST/sms/incoming`
4. Client forwards their business line to the Twilio number (or you port it). Calls ring the owner for `ringSeconds`, then the caller gets a text.
5. Leads: `GET /api/leads` with `Authorization: Bearer <ADMIN_TOKEN>`.

## Before you sell this
- US texting requires A2P 10DLC registration (brand + campaign) in Twilio, or messages get filtered. Start this first; approval takes days.
- Every first text includes "Reply STOP to opt out". STOP is honored per lead.
- Only text people who called the client. Do not use it for cold outreach.
- Local testing without Twilio signatures: `SKIP_VALIDATION=1`. Never in production.
- Leads are stored in `data/leads.json`. Move to Postgres/SQLite once you have several clients.
