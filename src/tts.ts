import { MsEdgeTTS, OUTPUT_FORMAT } from "msedge-tts";

/**
 * Neural text-to-speech for the browser demo ("Talk to Cynthia"). Real phone
 * calls keep using Twilio ConversationRelay's own voices; this only replaces the
 * browser's built-in robotic voice with a natural one.
 */
export const TTS_VOICES: Record<string, string> = {
  libby: "en-GB-LibbyNeural", // soft, warm British female (default)
  sonia: "en-GB-SoniaNeural",
  ava: "en-US-AvaNeural",
  ezinne: "en-NG-EzinneNeural", // Nigerian English female
};
export const TTS_MAX_CHARS = 400;

export async function synthesize(text: string, voiceKey: string): Promise<Buffer> {
  const voice = TTS_VOICES[voiceKey] ?? TTS_VOICES.libby;
  const tts = new MsEdgeTTS();
  await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
  const out: any = tts.toStream(text.slice(0, TTS_MAX_CHARS), { rate: "-4%", pitch: "-2Hz" });
  const stream = out.audioStream ?? out;
  return await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => reject(new Error("tts timeout")), 15_000);
    stream.on("data", (c: Buffer) => chunks.push(c));
    const done = () => {
      clearTimeout(timer);
      tts.close?.();
      resolve(Buffer.concat(chunks));
    };
    stream.on("end", done);
    stream.on("close", done);
    stream.on("error", (e: Error) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

/** Requests per IP per hour (each sentence is one request). */
export class TtsLimiter {
  private hits = new Map<string, number[]>();
  constructor(private readonly perHour = 300) {}
  allow(ip: string): boolean {
    const now = Date.now();
    const recent = (this.hits.get(ip) ?? []).filter((t) => now - t < 3_600_000);
    if (recent.length >= this.perHour) return false;
    recent.push(now);
    this.hits.set(ip, recent);
    return true;
  }
}
