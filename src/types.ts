export type Weekday = "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";
export const WEEKDAYS: Weekday[] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

export interface OpeningWindow {
  open: string; // "HH:MM"
  close: string; // "HH:MM"
}

export interface Service {
  id: string;
  name: string;
  description?: string;
  durationMinutes: number;
  /** Price in the profile currency. null = "price on consultation" (Cynthia must not quote one). */
  price: number | null;
  /** Optional wording such as "from" or "per arch". */
  priceNote?: string;
  bookable: boolean;
  /** Optional deposit / payment link sent by SMS after booking. Never take card details by voice. */
  paymentLink?: string;
}

export interface Faq {
  q: string;
  a: string;
}

export interface BusinessProfile {
  id: string;
  name: string;
  /** One line about the business, spoken if asked "what do you do?" */
  summary: string;
  timezone: string; // IANA, e.g. Europe/London
  currency: string; // ISO code, e.g. GBP
  currencySymbol: string; // e.g. £
  phoneDisplay?: string;
  address?: string;
  website?: string;
  /** Spoken locale for ConversationRelay, e.g. en-GB */
  language: string;
  hours: Record<Weekday, OpeningWindow[]>;
  /** Special closures, "YYYY-MM-DD" -> reason */
  closures?: Record<string, string>;
  services: Service[];
  policies: Record<string, string>;
  faqs: Faq[];
  booking: {
    slotMinutes: number;
    maxDaysAhead: number;
    minNoticeMinutes: number;
    /** Number of parallel appointments (chairs / stylists). */
    capacity: number;
  };
  handover: {
    /** transfer = live transfer to the owner phone during opening hours; callback = take a message. */
    mode: "transfer" | "callback";
    /** Optional per-business number. Falls back to OWNER_PHONE env. */
    ownerPhone?: string;
    ownerLabel?: string;
    /** Website calls: "console-first" (default) rings the owner console if someone is online, else the owner's phone; "phone" always rings the phone. */
    webTransfer?: "console-first" | "phone";
  };
  /** Extra words to help speech recognition (service names, staff names). */
  speechHints?: string[];
}

export interface Booking {
  id: string;
  profileId: string;
  serviceId: string;
  serviceName: string;
  date: string; // YYYY-MM-DD (business local)
  time: string; // HH:MM (business local)
  durationMinutes: number;
  customerName: string;
  customerPhone: string;
  status: "confirmed" | "cancelled";
  createdAt: string;
  callSid?: string;
  source: "phone" | "admin" | "test";
  smsStatus?: string;
}

export interface TranscriptLine {
  role: "caller" | "ada" | "system";
  text: string;
  at: string;
}

export interface CallRecord {
  callSid: string;
  profileId: string;
  from: string;
  to: string;
  direction: string;
  startedAt: string;
  endedAt?: string;
  transcript: TranscriptLine[];
  bookingIds: string[];
  handover?: { reason: string; mode: string; at: string };
  summary?: string;
  outcome?: "booked" | "answered" | "handover" | "callback" | "abandoned";
}

export interface OutboxMessage {
  id: string;
  to: string;
  body: string;
  kind: "booking-confirmation" | "owner-alert" | "owner-summary" | "other";
  status: "sent" | "dry-run" | "failed";
  providerId?: string;
  error?: string;
  at: string;
}
