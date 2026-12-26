# Twilio setup for Cynthia (click by click)

This guide takes you from no Twilio account to a phone number that rings Cynthia. Budget about 30 minutes, plus waiting time for any SMS registration.

> Twilio changes its Console layout from time to time. If a menu name below doesn't match, use the search box at the top of the Console. Twilio currently offers a new Console and a "Legacy Console"; both paths are given where they differ.

## 0. Before you start

You need:

- Cynthia deployed at a public **https** URL (see [DEPLOY.md](DEPLOY.md)). Below this is called `https://YOUR-HOST`.
- An LLM key (Groq: https://console.groq.com/keys, free tier available).
- Your own mobile number in international format (for example `+2348012345678`). This becomes `OWNER_PHONE`.

## 1. Create the account and copy the keys

1. Go to https://www.twilio.com/try-twilio and sign up. Verify your email and your mobile number.
2. Answer the onboarding questions (product: **Voice**, use case: **AI assistant / IVR**, language: **Node.js**). The answers don't limit anything.
3. On the Console home page, find **Account Info**:
   - **Account SID** (starts with `AC`): copy into `.env` as `TWILIO_ACCOUNT_SID`.
   - **Auth Token**: click **Show**, copy into `TWILIO_AUTH_TOKEN`.
   Keep the token secret. It signs every webhook, and anyone holding it can use your account.

## 2. Accept the AI/ML addendum (ConversationRelay will not connect without this)

- **New Console:** **Communications > Voice > Settings > Privacy & Security**. Find "These features are subject to the predictive and generative AI/ML features addendum", read and accept the terms, then click **Save**.
- **Legacy Console:** **Voice > Settings > General**. Turn on **Predictive and Generative AI/ML Features Addendum**, then **Save**.

If you skip this step, calls connect and then drop with a ConversationRelay error in the call logs.

## 3. Upgrade the account (required for judging)

A trial account is fine for your own testing, but judges won't be able to use it:

| Trial limitation | Effect on the demo |
| --- | --- |
| Calls and SMS only to **verified** numbers (up to 5) | The "Call me" button and SMS confirmations only work for numbers you verified yourself. |
| Voice and SMS **limited to your sign-up country** | Judges abroad may not be able to call or be called. |
| A trial announcement plays at the start of calls | The first seconds of every call are Twilio's message, not Cynthia. |
| Trial ends 30 days after sign-up | The demo stops during judging. |

To upgrade: click the **Trial** banner (or **Upgrade your account**) in the Console, add a card, and add some balance. **$20 is plenty** for the judging period. Rough costs: a US local number is about $1.15 a month; inbound voice is about $0.0085 a minute; ConversationRelay adds a per-minute AI charge (check https://www.twilio.com/en-us/voice/pricing). Set a **usage trigger** under **Monitor > Usage triggers** (for example, alert at $10) so nothing surprises you.

For testing before you upgrade, verify your own phone: **Phone Numbers > Manage > Verified Caller IDs > Add a new Caller ID**.

## 4. Buy a phone number

1. Go to **Phone Numbers > Manage > Buy a number**.
2. **Country: United States** is the simplest choice. Most judges are likely in the US, US numbers need no paperwork, and they work with ConversationRelay. UK numbers require a regulatory bundle (proof of address) that can take days, and Nigerian numbers aren't generally available.
3. Tick **Voice** and **SMS** under capabilities, search, and click **Buy** on a local number.
4. Copy the number in E.164 format (for example `+14155550123`) into `TWILIO_PHONE_NUMBER` and `DEMO_DISPLAY_NUMBER`.

## 5. Point the number at Cynthia

1. **Phone Numbers > Manage > Active numbers**, then click your number.
2. Under **Voice Configuration**:
   - **Configure with:** choose **Webhook, TwiML Bin, Function, Studio Flow, Proxy Service** (the default option)
   - **A call comes in:** **Webhook**, URL `https://YOUR-HOST/twilio/voice`, method **HTTP POST**
   - **Primary handler fails:** optional. Point it at a TwiML Bin that says "Sorry, please call back later."
   - **Call status changes:** leave empty.
3. Click **Save configuration** at the bottom.

To answer as the Lagos salon instead, use `https://YOUR-HOST/twilio/voice?profile=lagos-salon`.

You don't configure the WebSocket anywhere in the Console. Cynthia's TwiML tells Twilio to connect to `wss://YOUR-HOST/relay`, derived from `PUBLIC_BASE_URL`.

## 6. Fill in `.env` on the server and restart

```ini
PUBLIC_BASE_URL=https://YOUR-HOST
TWILIO_ACCOUNT_SID=AC...
TWILIO_AUTH_TOKEN=...
TWILIO_PHONE_NUMBER=+1...
OWNER_PHONE=+234...
LLM_API_KEY=gsk_...
ADMIN_PASSWORD=<a long random password>
SESSION_SECRET=<another long random string>
DEMO_ACCESS_CODE=<short code you will put in the Devpost testing instructions>
DEMO_ALLOWED_PREFIXES=+1,+44,+234
```

`PUBLIC_BASE_URL` must exactly match the URL Twilio calls (same scheme, host, no trailing slash). Otherwise signature validation rejects the webhook with a 403.

## 7. ConversationRelay requirements checklist

- [ ] AI/ML addendum accepted (step 2)
- [ ] Server reachable over **https** for the webhook and **wss** (TLS WebSocket) at `/relay`. Plain `ws://` is not accepted.
- [ ] The host keeps WebSockets open for the whole call (several minutes) and doesn't sleep. Twilio gives up if the webhook takes longer than about 15 seconds, so scale-to-zero hosts with cold starts are a bad fit.
- [ ] The server replies quickly. Cynthia streams the first sentence as soon as the LLM produces it.
- [ ] Optional voice choice: set `TTS_PROVIDER` (`ElevenLabs`, `Google` or `Amazon`) and `TTS_VOICE`. Leaving both blank uses Twilio's default ElevenLabs voice. The language comes from each profile (`en-GB` for Oakwood).

## 8. Test

1. Open `https://YOUR-HOST/healthz`. It should return `{"ok":true}`.
2. Call your Twilio number. You should hear: "Hello, thanks for calling Oakwood Family Dental. I'm Cynthia..."
3. Try: "What time are you open on Saturday?", "Book a check-up next Tuesday at 10am", "Do you do Invisalign?"
4. Open `https://YOUR-HOST/admin` (log in with any username and your `ADMIN_PASSWORD`) and check **Call log**, **Bookings** and **SMS outbox**.
5. If something fails: **Monitor > Logs > Calls**, click the call, and look at **Request inspector** and **Error/warning** entries. Common errors:
   - **11200 / 403**: `PUBLIC_BASE_URL` doesn't match the webhook URL, or the auth token is wrong.
   - **64xxx (ConversationRelay)**: addendum not accepted, `wss` not reachable, or the socket closed. Check the server logs.
   - Silence after the greeting: `LLM_API_KEY` is missing or invalid. The server log shows `LLM error`.

## 9. Let judges reach Cynthia

- **Inbound:** judges dial `TWILIO_PHONE_NUMBER` (shown on the demo page).
- **Outbound:** judges open `https://YOUR-HOST/`, enter their number (and the access code if you set one), and press **Call me**. The call is capped at `DEMO_CALL_MAX_SECONDS` (240 by default).
- **Geo permissions** for outbound calls and transfers: **Voice > Settings > Geo permissions** (legacy) or search "Geo permissions". Enable the countries you allow in `DEMO_ALLOWED_PREFIXES` (US/Canada, United Kingdom, Nigeria). Your `OWNER_PHONE` country must be enabled too, or live transfers fail.
- Messaging geo permissions are separate: **Messaging > Settings > Geo permissions**.

## 10. SMS notes (read before the demo)

- **US recipients from a US local number** require **A2P 10DLC registration** (Messaging > Regulatory compliance). It costs a small fee and can take several days, so start early if you want judges in the US to receive confirmations. Until it's approved, US carriers may block the texts. Voice is unaffected.
- A **toll-free number** needs toll-free verification instead (also takes days).
- **To Nigeria or the UK:** international SMS from a US number usually works but can be filtered by carriers. Check the delivery status in the admin **SMS outbox** tab or in **Monitor > Logs > Messaging**.
- For the video, the most reliable path is to show the SMS arriving on your own verified phone.

## 11. After the hackathon

Rotate the Auth Token (**Account > API keys & tokens**) if it was ever shared. Release unused numbers to stop monthly charges.
