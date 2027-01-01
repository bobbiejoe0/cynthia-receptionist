"""Cynthia simulated-call demo video: one slide per line, spoken with edge-tts, rendered with Playwright, joined by ffmpeg.
The transcript is the real output of `npm run simulate -- --live` (gpt-oss-120b on Groq), 1 Jan 2027."""
import asyncio, html, json, os, subprocess
import edge_tts
from playwright.async_api import async_playwright

OUT = os.path.dirname(os.path.abspath(__file__))
CALLER_VOICE, CYN_VOICE, NARR = "en-GB-RyanNeural", "en-GB-SoniaNeural", "en-NG-AbeoNeural"

TURNS = [
    ("title", None, "Cynthia, AI phone receptionist. Simulated call demo."),
    ("note", None, "This is a simulated call. Twilio's side is simulated by Cynthia's test harness, which sends the same webhook and ConversationRelay messages a real call does. Cynthia's server and AI model are real. Voices are text to speech."),
    ("cyn", "Cynthia", "Hello, thanks for calling Oakwood Family Dental. I'm Cynthia, the virtual receptionist. This call is transcribed and may be recorded so we can help you. How can I help today?"),
    ("caller", "Caller", "Hi, what time are you open on Saturday?"),
    ("cyn", "Cynthia", "We're open from 9 am until 1 pm on Saturdays. Is there anything else I can help you with?"),
    ("caller", "Caller", "Great. I'd like to book a check-up on Tuesday at 10am please."),
    ("cyn", "Cynthia", "Sure, just to confirm: a check-up on Tuesday the 19th at 10 am. May I have your name, please?"),
    ("caller", "Caller", "My name is Sam Taylor."),
    ("cyn", "Cynthia", "Your check-up is booked for Tuesday the 19th at 10 am, Sam. You'll receive a text confirmation shortly. Is there anything else I can help you with? If you need anything else, just let me know. Otherwise, have a wonderful day!"),
    ("caller", "Caller", "One more thing, do you do Invisalign braces?"),
    ("cyn", "Cynthia", "That's one I don't have the answer to, so I'll put you through to a member of the team who can help. Please hold."),
    ("event", "Behind the scenes", "Booked: Check-up, Tuesday 19 January, 10am, Sam Taylor.|SMS to caller: Oakwood Family Dental: your Check-up is booked for Tuesday 19 January at 10am. Ref 2E02D2.|Unknown question: call transferred to the owner's phone (Twilio Dial).|Owner gets a call summary by SMS. Cynthia never invented a price.|Automated checks on this call: 10 of 10 passed."),
    ("end", None, "Built with Node.js, TypeScript, Twilio ConversationRelay and an open model on Groq. Code: github.com/bobbiejoe0/cynthia-receptionist. Live phone demo from 5 January."),
]

CSS = """body{margin:0;width:1280px;height:720px;font-family:Segoe UI,Arial,sans-serif;background:#0f1424;color:#eef1f8;display:flex;align-items:center;justify-content:center}
.card{width:1040px}.tag{font-size:22px;letter-spacing:2px;text-transform:uppercase;color:#8fa3d8;margin-bottom:18px}
.bubble{font-size:38px;line-height:1.35;padding:34px 40px;border-radius:26px}
.cyn .bubble{background:#1f6f5c}.caller .bubble{background:#2b3455}
.h1{font-size:64px;font-weight:700}.sub{font-size:30px;color:#b9c4e6;margin-top:18px;line-height:1.4}
.banner{position:fixed;top:0;left:0;right:0;background:#c9842b;color:#111;font-size:20px;padding:8px 20px;font-weight:600}
ul{font-size:30px;line-height:1.5;padding-left:30px}li{margin:8px 0}"""


def page(kind, who, text):
    t = html.escape(text)
    banner = '<div class="banner">SIMULATED CALL: Twilio side simulated, Cynthia server and AI are real</div>'
    if kind == "title":
        body = f'<div class="card"><div class="h1">Cynthia</div><div class="sub">AI phone receptionist &middot; simulated call demo<br>Oakwood Family Dental (fictional demo business)</div></div>'
    elif kind in ("note", "end"):
        body = f'<div class="card"><div class="sub" style="font-size:34px;color:#eef1f8">{t}</div></div>'
    elif kind == "event":
        items = "".join(f"<li>{html.escape(x)}</li>" for x in text.split("|"))
        body = f'<div class="card"><div class="tag">{who}</div><ul>{items}</ul></div>'
    else:
        body = f'<div class="card {kind}"><div class="tag">{who}</div><div class="bubble">{t}</div></div>'
    return f"<html><head><style>{CSS}</style></head><body>{banner}{body}</body></html>"


async def main():
    segs = []
    async with async_playwright() as p:
        b = await p.chromium.launch()
        pg = await b.new_page(viewport={"width": 1280, "height": 720})
        for i, (kind, who, text) in enumerate(TURNS):
            voice = CYN_VOICE if kind == "cyn" else CALLER_VOICE if kind == "caller" else NARR
            speak = text.replace("|", ". ")
            mp3, png, mp4 = (os.path.join(OUT, f"s{i:02d}.{x}") for x in ("mp3", "png", "mp4"))
            await edge_tts.Communicate(speak, voice).save(mp3)
            await pg.set_content(page(kind, who, text))
            await pg.screenshot(path=png)
            subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-loop", "1", "-i", png, "-i", mp3, "-af", "apad=pad_dur=0.6",
                            "-c:v", "libx264", "-tune", "stillimage", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", mp4], check=True)
            segs.append(mp4)
        await b.close()
    lst = os.path.join(OUT, "list.txt")
    open(lst, "w").write("".join(f"file '{s}'\n" for s in segs))
    final = os.path.join(os.path.expanduser("~"), "Downloads", "Cynthia - simulated call demo.mp4")
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", lst, "-c", "copy", final], check=True)
    print(final)

asyncio.run(main())
