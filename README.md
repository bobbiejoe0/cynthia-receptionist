# Cynthia: the AI receptionist that never misses a call

Cynthia answers the phone for small businesses (dentists, salons, clinics, repair shops). She greets callers with the business name, answers **only** from the business's own profile (services, prices, hours, location, policies), books appointments into a calendar without double booking, texts the caller a confirmation (with a payment link when a deposit is needed), and hands the call to a person when the caller is upset, asks for someone, or asks something she doesn't know. After every call, the owner gets a short summary by SMS.

Built for the **Twilio Voice AI Hackathon, Track 1 (Voice AI Agent)** with **Twilio ConversationRelay** and any OpenAI-compatible LLM (Groq by default).

- Demo business: **Oakwood Family Dental** (fictional, Richmond, London). A second profile, **Adunni Hair & Beauty Studio** (fictional, Lekki, Lagos), shows multi-business support with naira prices and a "callback" handover style.
- Judges can **dial the demo number** or press **"Call me"** on the hosted page.

## What Cynthia does on a call

| Caller says | Cynthia |
| --- | --- |
| "What time are you open Saturday?" | Answers from the profile hours: "9am to 1pm." |
| "How much is a check-up?" | Quotes the profile price exactly (£65). An invented price can't get through: a guard swaps any amount that isn't in the profile for "I'll ask the team to confirm that." |
| "Can I book a hygiene appointment Thursday evening?" | Checks free slots, offers real times, takes the name, books it, texts a confirmation. |
| "Do you do Invisalign?" (not in the profile) | Doesn't guess. Transfers to the owner during opening hours, otherwise takes a callback and alerts the owner by SMS. |
| "Can I speak to a real person?" / "This is ridiculous!" | Escalates at once, without waiting on the LLM. |
| Starts reading out a card number | Stops them, offers a secure payment link by SMS. The digits are redacted before anything is logged or sent to the LLM. |
| Interrupts Cynthia mid-sentence | Cynthia stops (ConversationRelay barge-in) and remembers only what the caller actually heard. |

Every call opens with a disclosure that the caller is talking to a virtual assistant and the call is transcribed and may be recorded.

## Architecture

![Architecture](docs/architecture.png)

```mermaid
flowchart LR
  caller([Caller / judge phone]) -- audio --> CR
  subgraph Twilio
    NUM[Voice number] -- POST /twilio/voice --> TW
    CR[ConversationRelay<br/>STT + TTS + barge-in]
    DIAL[Dial owner]
    SMS[Messaging + Calls API]
  end
  subgraph Cynthia["Cynthia server (Node.js + TypeScript)"]
    TW[TwiML webhooks<br/>signed requests]
    WS[WebSocket /relay]
    S[CallSession<br/>sentence streaming + guards]
    T[Tools: availability, book,<br/>handover, end_call]
    CAL[(Calendar + JSON store)]
    ADM[Admin + demo pages]
  end
  TW -- "<Connect><ConversationRelay>" --> CR
  CR <-- "JSON text: setup / prompt / interrupt / text / end" --> WS
  WS --> S
  S <-- "chat + tools (streaming)" --> LLM[(OpenAI-compatible LLM<br/>Groq gpt-oss-120b)]
  S --> T --> CAL
  T --> SMS
  S -- "end + HandoffData" --> DIAL
  DIAL --> owner([Business owner])
  SMS --> caller
  SMS --> owner
  ADM -- "Call me" --> SMS
```

**Call flow**

1. A call reaches the Twilio number. Twilio POSTs to `/twilio/voice`; Cynthia checks the Twilio signature and returns `<Connect><ConversationRelay url="wss://.../relay">` with the greeting, language, speech hints and a per-call HMAC token.
2. ConversationRelay transcribes the caller and sends `prompt` messages over the WebSocket. Cynthia builds a system prompt from the business profile (with the current local time), calls the LLM with streaming and tool definitions, and sends the reply back as `text` tokens one sentence at a time, so speech starts before the model has finished.
3. Every sentence passes deterministic guards first (`src/agent/guards.ts`): money amounts must exist in the profile, card details are refused and redacted, and requests for a person or angry callers trigger handover without involving the model.
4. Tools (`src/agent/tools.ts`) check availability and book into the calendar (`src/calendar.ts`), which re-checks the slot right before writing, so double booking can't happen. Booking sends an SMS through Twilio Messaging.
5. For a live transfer Cynthia says a short line, then sends `{"type":"end","handoffData":...}`. Twilio calls the `<Connect action>` URL, and Cynthia returns `<Dial>` to the owner. If nobody answers, the caller hears a callback promise and the owner gets an SMS.
6. When the socket closes, Cynthia writes the call log (transcript, bookings, outcome) and an LLM summary, and texts the summary to the owner.

## Quick start (local, no keys needed)

```bash
git clone https://github.com/bobbiejoe0/cynthia-receptionist.git
cd cynthia-receptionist
npm install
npm test            # unit tests + full ConversationRelay WebSocket simulation
npm run simulate    # watch a scripted call: hours -> booking -> unknown question -> transfer
cp .env.example .env
npm run dev         # http://localhost:8080 (demo page) and /admin
```

Without Twilio keys, SMS run in **dry-run** mode and show up in the admin "SMS outbox" tab. With an `LLM_API_KEY` set, `npm run simulate -- --live` replays the same call against the real model.

To take real phone calls you need a public `https://` URL (see [DEPLOY.md](DEPLOY.md)) and a Twilio number (see [SETUP_TWILIO.md](SETUP_TWILIO.md)).

## Configuration

Everything is read from `.env`; see [.env.example](.env.example) for the full list. The important ones:

| Variable | Purpose |
| --- | --- |
| `PUBLIC_BASE_URL` | Public https URL of the server. The relay URL becomes `wss://<host>/relay`. |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER` | Twilio credentials and the number Cynthia answers / texts from. |
| `OWNER_PHONE` | Receives transfers, callback alerts and summaries. |
| `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL` | Any OpenAI-compatible endpoint. Defaults to Groq `openai/gpt-oss-120b`, with `LLM_FALLBACK_MODELS` (default `openai/gpt-oss-20b`) used automatically when the main model is rate limited. |
| `ADMIN_PASSWORD` | Protects `/admin` and the owner console `/owner` (required on a public deployment). |
| `ICE_SERVERS` | Optional JSON list of STUN/TURN servers for the live owner audio (default: Google STUN). |
| `DEMO_ACCESS_CODE`, `DEMO_ALLOWED_PREFIXES`, `DEMO_MAX_CALLS_PER_DAY` | Abuse limits for the public "Call me" button. |

## Business profiles

A profile is one JSON file in `profiles/` (copied to `data/profiles/` on first run and editable from `/admin`). It holds hours (per weekday, multiple windows), closures, services (duration, price or `null` for "price on consultation", bookable flag, optional payment link), policies, FAQs, booking rules (slot size, notice, days ahead, capacity) and the handover style (`transfer` or `callback`). Cynthia treats it as the only source of truth.

To point a number at a different business, set the voice webhook to `/twilio/voice?profile=lagos-salon`.

## Project layout

```
src/
  app.ts            Express routes (Twilio webhooks, admin API, demo API) + WebSocket upgrade
  relay.ts          ConversationRelay WebSocket protocol
  agent/session.ts  One call: turns, streaming, guards, tools, handover, summary
  agent/guards.ts   Price guard, card-detail detection/redaction, escalation triggers, sentence buffer
  agent/prompt.ts   Grounded system prompt built from the profile
  agent/tools.ts    get_availability, book_appointment, handover, end_call
  agent/llm.ts      OpenAI-compatible streaming client with tool calls
  agent/mockLlm.ts  Deterministic rule-based LLM for tests and the simulator
  calendar.ts       Slots, capacity, closures, no double booking
  twilio.ts         REST (SMS, outbound calls) via fetch, signature validation, dry-run mode
  twiml.ts          TwiML builders
  simulator.ts      Local ConversationRelay simulator
public/             Demo page (judges) and admin page
profiles/           Demo business profiles
test/               node:test suites
```

## Tests

`npm test` runs 35 tests with Node's built-in runner:

- **Booking:** slot grid, Saturday hours, Sunday closed, minimum notice, closures, booking horizon, no double booking, overlapping durations, closing-time cut-off, cancellation, capacity (3 stylists), validation.
- **Grounded answering (mock LLM):** price extraction and guard, prompt contents, hallucinated price blocked mid-stream, booking via tool calls with SMS and payment link, unknown question leading to callback and owner alert, instant transfer on "real person", card details never reaching the LLM or logs, barge-in history trimming, end-call and summary, LLM outage fallback.
- **Twilio plumbing:** signature validation, TwiML shape, signed webhook enforcement, admin auth, SSE stream parsing with fragmented tool calls.
- **Simulator:** a full scripted ConversationRelay session over a real WebSocket (hours, booking, unknown question, transfer, connect-action `<Dial>`, call log, summary SMS), plus rejection of a forged relay token.

## Safety and privacy choices

- No card details by voice, ever: payment only by link over SMS; long digit runs are redacted before storage or LLM calls.
- Prices are checked in code, not just in the prompt.
- Webhooks require a valid `X-Twilio-Signature`; relay sockets need a per-call HMAC token issued in the TwiML.
- The public "Call me" button has an optional access code, country allow-list, per-IP / per-number / per-day limits and a maximum call length.
- Transcripts stay on your server (JSON files under `DATA_DIR`).

## License

[MIT](LICENSE) © 2026 Testimony Emmanuel

## Contributors

- **bobbiejoe0**: author and maintainer
- **Claude Code (Anthropic)**: AI coding assistant used during development
