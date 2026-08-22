# mist-voice

Cached voice & media synthesis Worker for **MIST — Tale of a Sheepdog Puppy**.

## The Pincher Cache doctrine

> "Rendered voices can be saved and accumulated if they got the intended
> result. The system can be model call heavy at first, but more and more
> canned responses are good."

Every synthesis is content-hashed (`sha256(kind|voice|emotion|text)`), stored
in **R2** (`mist-voice-cache`) with a **KV** index, and logged to **D1**
(`mist_media` ledger: hash, kind, hits, bytes, duration, created). A cache hit
serves bytes from R2 — zero model calls — and increments `hits`, so the
accumulation is visible at `GET /stats`.

## Endpoints

| Endpoint | What it does |
|---|---|
| `POST /tts` `{text, voice, emotion}` | Speech synthesis. Voices: `elder_bark`, `narrator` (Deepgram Aura-2-en — most natural English), `melo` (MeloTTS backup; currently erroring upstream). Returns `audio/mpeg` with `X-Cache: HIT\|MISS`. |
| `POST /describe` `{prompt}` | Image synthesis (flux-1-schnell), same cache-first pattern. Too slow for gameplay loops (2-6s/img) — use for offline art pre-render. |
| `GET /stats` | Ledger totals + 20 most recent entries. |
| `GET /media/:kind/:hash` | Fetch a cached artifact directly. |

## Model notes (checked 2026-08-22)

- `@cf/deepgram/aura-2-en` — default. Whisper round-trip transcription was
  word-perfect on Elder Bark's intro line. No emotion parameter exists on any
  Workers AI TTS; `emotion` is part of the cache key so future models can vary
  delivery without invalidating entries.
- `@cf/myshell-ai/melotts` — upstream returned 3043 Internal Server Error at
  check time. Kept as selectable fallback voice.
- Inputs: Aura wants `{text}`, MeloTTS wants `{prompt, lang}` — handled per-voice.
- AI.run returns a `ReadableStream` for these models — handled.

## Ops

```bash
npx wrangler deploy                        # deploy
npx wrangler d1 execute mist-voice-db --remote --file=schema.sql   # init ledger
curl -s https://mist-voice.casey-digennaro.workers.dev/stats       # watch accumulation
```
