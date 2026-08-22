/**
 * mist-voice — Cloudflare Worker: cached TTS (+ optional image) synthesis for MIST.
 *
 * The Pincher Cache doctrine:
 *   "rendered voices can be saved and accumulated if they got the intended
 *    result… model call heavy at first, then more and more canned responses."
 *
 * Flow for POST /tts {text, voice, emotion}:
 *   1. hash = SHA-256(kind|voice|emotion|normalizedText)
 *   2. KV index lookup → R2 fetch (cache hit)  → D1 hits++ → return audio
 *   3. miss → Workers AI synthesis → store R2 + KV + D1 ledger → return audio
 *
 * Every synthesis and every hit is recorded in D1 (mist_media), so the
 * accumulation is visible via GET /stats.
 */

export interface Env {
  AI: Ai;
  CACHE: R2Bucket;
  INDEX: KVNamespace;
  DB: D1Database;
}

// ---- Voice catalogue -------------------------------------------------------
// Workers AI TTS offerings (checked 2026-08-22 via `wrangler ai models`):
//   @cf/deepgram/aura-2-en  — Aura-2 English, context-aware, most natural  ← default
//   @cf/deepgram/aura-2-es  — Aura-2 Spanish (not used by MIST)
//   @cf/deepgram/aura-1     — Aura-1 English (fallback)
//   @cf/myshell-ai/melotts  — MeloTTS multilingual (backup, flatter prosody)
// Note: none of these accept an explicit emotion parameter. `emotion` is kept
// in the cache key so future models can vary delivery per emotion without
// invalidating old entries.
const VOICES: Record<string, { model: string; label: string }> = {
  elder_bark: { model: '@cf/deepgram/aura-2-en', label: 'Elder Bark (Aura-2)' },
  narrator: { model: '@cf/deepgram/aura-2-en', label: 'Narrator (Aura-2)' },
  melo: { model: '@cf/myshell-ai/melotts', label: 'MeloTTS backup' },
};
const DEFAULT_VOICE = 'elder_bark';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

const MAX_TEXT = 600;

function json(data: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS, ...extra },
  });
}

function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

async function hashKey(parts: string[]): Promise<string> {
  const enc = new TextEncoder().encode(parts.join('\u0001'));
  const digest = await crypto.subtle.digest('SHA-256', enc);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function sniffContentType(bytes: Uint8Array): string {
  // RIFF….WAVE / ID3 or 0xFFFx mp3 / OggS
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) return 'audio/wav';
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) return 'audio/mpeg';
  if (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return 'audio/mpeg';
  if (bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) return 'audio/ogg';
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg';
  return 'application/octet-stream';
}

interface LedgerMeta { ct: string; model: string; bytes: number; }

async function cacheLookup(env: Env, kind: string, hash: string): Promise<{ body: ArrayBuffer; meta: LedgerMeta } | null> {
  const idxRaw = await env.INDEX.get(`${kind}:${hash}`);
  if (!idxRaw) return null;
  let meta: LedgerMeta;
  try { meta = JSON.parse(idxRaw) as LedgerMeta; } catch { return null; }
  const obj = await env.CACHE.get(`${kind}/${hash}`);
  if (!obj) return null;
  return { body: await obj.arrayBuffer(), meta };
}

async function cacheStore(
  env: Env, kind: string, hash: string, body: ArrayBuffer, meta: LedgerMeta,
): Promise<void> {
  await Promise.all([
    env.CACHE.put(`${kind}/${hash}`, body, {
      httpMetadata: { contentType: meta.ct },
      customMetadata: { model: meta.model },
    }),
    env.INDEX.put(`${kind}:${hash}`, JSON.stringify(meta)),
  ]);
}

function ledgerInsert(env: Env, ctx: ExecutionContext, row: Record<string, unknown>): void {
  // Ledger is best-effort visibility; don't block the response on it.
  ctx.waitUntil(
    env.DB.prepare(
      `INSERT INTO mist_media (hash, kind, text, voice, emotion, model, bytes, duration_ms, created)
       VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)
       ON CONFLICT(hash) DO UPDATE SET bytes=excluded.bytes, duration_ms=excluded.duration_ms`,
    ).bind(
      row.hash, row.kind, row.text ?? null, row.voice ?? null, row.emotion ?? null,
      row.model ?? null, row.bytes ?? 0, row.duration_ms ?? null, row.created,
    ).run().catch(err => console.error('ledger insert failed:', err.message)),
  );
}

function ledgerHit(env: Env, ctx: ExecutionContext, hash: string): void {
  ctx.waitUntil(
    env.DB.prepare('UPDATE mist_media SET hits = hits + 1 WHERE hash = ?1')
      .bind(hash).run().catch(err => console.error('ledger hit failed:', err.message)),
  );
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    // ---------------- POST /tts ----------------
    if (url.pathname === '/tts' && request.method === 'POST') {
      let body: { text?: string; voice?: string; emotion?: string };
      try { body = await request.json(); } catch { return json({ error: 'invalid JSON body' }, 400); }
      const text = normalize(String(body.text ?? ''));
      if (!text) return json({ error: 'text is required' }, 400);
      if (text.length > MAX_TEXT) return json({ error: `text too long (max ${MAX_TEXT} chars)` }, 400);

      const voiceName = body.voice && VOICES[body.voice] ? body.voice : DEFAULT_VOICE;
      const emotion = normalize(String(body.emotion ?? 'neutral'));
      const voice = VOICES[voiceName];
      const hash = await hashKey(['tts', voiceName, emotion, text]);
      const started = Date.now();

      // 1) cache hit?
      const cached = await cacheLookup(env, 'tts', hash);
      if (cached) {
        ledgerHit(env, ctx, hash);
        return new Response(cached.body, {
          headers: {
            'Content-Type': cached.meta.ct, 'X-Cache': 'HIT', 'X-Model': cached.meta.model,
            'X-Voice': voiceName, 'Cache-Control': 'public, max-age=31536000, immutable', ...CORS,
          },
        });
      }

      // 2) miss → synthesize
      let audio: ArrayBuffer;
      try {
        // Aura models take {text}; MeloTTS takes {prompt} (+optional lang).
        const input = voice.model.includes('aura') ? { text } : { prompt: text, lang: 'en' };
        const result = await env.AI.run(voice.model as never, input as never) as unknown;
        if (result instanceof Response) audio = await result.arrayBuffer();
        else if (result instanceof ReadableStream) audio = await new Response(result).arrayBuffer();
        else if (result instanceof ArrayBuffer) audio = result;
        else if (result && typeof result === 'object' && 'audio' in (result as Record<string, unknown>)) {
          const a = (result as Record<string, unknown>).audio;
          if (a instanceof ArrayBuffer) audio = a;
          else if (a instanceof Uint8Array) audio = a.buffer.slice(a.byteOffset, a.byteOffset + a.byteLength) as ArrayBuffer;
          else throw new Error('unexpected audio payload');
        } else throw new Error('unexpected AI.run result');
      } catch (err) {
        if (url.searchParams.get('debug') === '1') {
          const probe = await env.AI.run(voice.model as never, (voice.model.includes('aura') ? { text } : { prompt: text, lang: 'en' }) as never) as unknown;
          const desc = probe instanceof Response ? { type: 'Response', ct: probe.headers.get('content-type'), len: probe.headers.get('content-length') }
            : probe instanceof ReadableStream ? { type: 'ReadableStream' }
            : probe instanceof ArrayBuffer ? { type: 'ArrayBuffer', bytes: probe.byteLength }
            : probe instanceof Uint8Array ? { type: 'Uint8Array', bytes: probe.byteLength }
            : { type: typeof probe, ctor: (probe as object)?.constructor?.name, keys: probe && typeof probe === 'object' ? Object.keys(probe) : String(probe).slice(0, 200) };
          return json({ error: (err as Error).message, probe: desc }, 502);
        }
        return json({ error: `tts synthesis failed: ${(err as Error).message}`, model: voice.model }, 502, { 'X-Cache': 'MISS' });
      }
      if (audio.byteLength < 64) return json({ error: 'tts returned empty audio', model: voice.model }, 502);

      const ct = sniffContentType(new Uint8Array(audio));
      const durationMs = Date.now() - started;

      // 3) accumulate the can
      await cacheStore(env, 'tts', hash, audio, { ct, model: voice.model, bytes: audio.byteLength });
      ledgerInsert(env, ctx, {
        hash, kind: 'tts', text, voice: voiceName, emotion,
        model: voice.model, bytes: audio.byteLength, duration_ms: durationMs, created: Date.now(),
      });

      return new Response(audio, {
        headers: {
          'Content-Type': ct, 'X-Cache': 'MISS', 'X-Model': voice.model, 'X-Voice': voiceName,
          'X-Duration-Ms': String(durationMs), 'Cache-Control': 'public, max-age=31536000, immutable', ...CORS,
        },
      });
    }

    // ---------------- POST /describe (image, cache-first) ----------------
    // Honest eval (2026-08): flux-1-schnell on Workers AI takes ~2-6s/image.
    // Fine for offline art pre-generation (each prompt rendered ONCE, then
    // cached forever); too slow to put inside a gameplay loop. The game ships
    // pre-rendered static art; this endpoint exists so future features can
    // warm/extend the art cache through the same ledger.
    if (url.pathname === '/describe' && request.method === 'POST') {
      let body: { prompt?: string; voice?: string };
      try { body = await request.json(); } catch { return json({ error: 'invalid JSON body' }, 400); }
      const prompt = normalize(String(body.prompt ?? ''));
      if (!prompt) return json({ error: 'prompt is required' }, 400);
      if (prompt.length > 500) return json({ error: 'prompt too long' }, 400);

      const hash = await hashKey(['image', 'flux-1-schnell', '', prompt]);
      const started = Date.now();
      const cached = await cacheLookup(env, 'image', hash);
      if (cached) {
        ledgerHit(env, ctx, hash);
        return new Response(cached.body, {
          headers: {
            'Content-Type': cached.meta.ct, 'X-Cache': 'HIT', 'X-Model': cached.meta.model,
            'Cache-Control': 'public, max-age=31536000, immutable', ...CORS,
          },
        });
      }
      let image: ArrayBuffer;
      try {
        const result = await env.AI.run('@cf/black-forest-labs/flux-1-schnell' as never, { prompt }) as unknown;
        if (result instanceof Response) image = await result.arrayBuffer();
        else if (result instanceof ArrayBuffer) image = result;
        else throw new Error('unexpected AI.run result');
      } catch (err) {
        return json({ error: `image synthesis failed: ${(err as Error).message}` }, 502);
      }
      const ct = sniffContentType(new Uint8Array(image));
      await cacheStore(env, 'image', hash, image, { ct, model: 'flux-1-schnell', bytes: image.byteLength });
      ledgerInsert(env, ctx, {
        hash, kind: 'image', text: prompt, model: 'flux-1-schnell',
        bytes: image.byteLength, duration_ms: Date.now() - started, created: Date.now(),
      });
      return new Response(image, {
        headers: { 'Content-Type': ct, 'X-Cache': 'MISS', 'Cache-Control': 'public, max-age=31536000, immutable', ...CORS },
      });
    }

    // ---------------- GET /bank/:name (asset bank — render-once, serve-forever) --
    // Pre-rendered voice/SFX/ambient bank (local Piper + WebAudio synth
    // masters, uploaded via `wrangler r2 object put`). Objects live under
    // bank/ in the cache bucket; served immutable with CORS.
    const bank = url.pathname.match(/^\/bank(?:\/([^\/]+\.\w+))?$/);
    if (bank && request.method === 'GET') {
      if (!bank[1]) {
        const listing = await env.CACHE.list({ prefix: 'bank/', limit: 1000 });
        return json({
          bank: listing.objects.map(o => ({
            name: o.key.replace(/^bank\//, ''),
            bytes: o.size,
            url: `/bank/${o.key.replace(/^bank\//, '')}`,
          })),
          truncated: listing.truncated,
        });
      }
      const name = bank[1].replace(/[^\w.\-]/g, '');
      if (name !== bank[1]) return json({ error: 'invalid name' }, 400);
      const obj = await env.CACHE.get(`bank/${name}`);
      if (!obj) return json({ error: 'not found', name }, 404);
      const bytes = new Uint8Array(await obj.arrayBuffer());
      return new Response(bytes.buffer as ArrayBuffer, {
        headers: {
          'Content-Type': sniffContentType(bytes), 'X-Cache': 'BANK',
          'Cache-Control': 'public, max-age=31536000, immutable', ...CORS,
        },
      });
    }

    // ---------------- GET /stats ----------------
    if (url.pathname === '/stats' && request.method === 'GET') {
      const totals = await env.DB.prepare(
        `SELECT kind, COUNT(*) AS entries, SUM(hits) AS hits, SUM(bytes) AS bytes
         FROM mist_media GROUP BY kind`,
      ).all();
      const recent = await env.DB.prepare(
        `SELECT hash, kind, substr(text,1,80) AS text, voice, emotion, model, bytes, hits, duration_ms, created
         FROM mist_media ORDER BY created DESC LIMIT 20`,
      ).all();
      const r2 = await env.CACHE.list({ limit: 1 });
      return json({
        service: 'mist-voice',
        doctrine: 'model-call heavy at first, then more and more canned responses',
        totals: totals.results,
        recent: recent.results,
        r2_objects_truncated: r2.truncated,
      });
    }

    // ---------------- GET /media/:kind/:hash (direct cache fetch) ----------------
    const m = url.pathname.match(/^\/media\/(tts|image)\/([0-9a-f]{64})$/);
    if (m && request.method === 'GET') {
      const cached = await cacheLookup(env, m[1], m[2]);
      if (!cached) return json({ error: 'not found' }, 404);
      ledgerHit(env, ctx, m[2]);
      return new Response(cached.body, {
        headers: { 'Content-Type': cached.meta.ct, 'X-Cache': 'HIT', ...CORS },
      });
    }

    // ---------------- GET / (info) ----------------
    if (url.pathname === '/' && request.method === 'GET') {
      return json({
        service: 'mist-voice',
        endpoints: {
          'POST /tts': { body: { text: 'string', voice: 'elder_bark|narrator|melo (optional)', emotion: 'string (optional, cache key only)' }, returns: 'audio bytes, X-Cache: HIT|MISS' },
          'POST /describe': { body: { prompt: 'string' }, returns: 'image bytes (flux-1-schnell, cache-first)' },
          'GET /stats': 'ledger: entries, hits, bytes per kind + recent items',
          'GET /media/:kind/:hash': 'fetch a cached artifact directly',
          'GET /bank': 'list the pre-rendered asset bank (voices/SFX/ambients)',
          'GET /bank/:name': 'fetch one bank asset (immutable, CORS-enabled)',
        },
        voices: Object.fromEntries(Object.entries(VOICES).map(([k, v]) => [k, v.label])),
        note: 'Aura-2 has no emotion parameter; emotion participates in the cache key for future models.',
      });
    }

    return json({ error: 'not found' }, 404);
  },
};
