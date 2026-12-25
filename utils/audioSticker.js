/**
 * Audio Sticker (figurinha com som)
 *
 * O WhatsApp passou a aceitar figurinhas que tocam um áudio curto. O Baileys
 * ainda não tem suporte nativo, então este módulo faz o "meio de campo":
 *
 *  1. Instala (uma única vez) um hook em `proto.Message.encode`. Quando uma
 *     figurinha registrada em `pending` é codificada, ela é reempacotada na
 *     estrutura que o app espera:
 *
 *       Message
 *        └─ campo 134 (FutureProofMessage)
 *            └─ campo 1  (Message interno)
 *                └─ campo 26 (StickerMessage)
 *                    └─ campo 26 (AudioMessage)  <- o som
 *
 *  2. Converte imagem/vídeo/figurinha -> WebP 512x512 com metadados EXIF.
 *  3. Converte qualquer áudio -> OGG/Opus mono (o formato que o app toca).
 *
 * Tudo usa o `ffmpeg-static` que o bot já tem (não precisa de ffprobe).
 *
 * Ideia do empacotamento baseada em:
 * https://github.com/rafaelsupport/whatsapp-audio-sticker-bot
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const ffmpegPath = require('ffmpeg-static');
const webp = require('node-webpmux');
const baileys = require('@whiskeysockets/baileys');
const { getTempDir, deleteTempFile } = require('./tempManager');

const { proto, prepareWAMessageMedia, generateWAMessageFromContent } = baileys;

// ───────────────────────────── Configuração ─────────────────────────────
const AUDIO_MAX_SECONDS = 10;            // duração máxima do som
const VIDEO_MAX_SECONDS = 10;            // duração máxima da figurinha animada
const ANIMATED_MAX_BYTES = 490 * 1024;  // limite do WhatsApp p/ animadas ~500 KB
const STATIC_MAX_BYTES = 100 * 1024;    // limite do WhatsApp p/ estáticas ~100 KB
const EXTERNAL_AUDIO_MAX_BYTES = 15 * 1024 * 1024;
const MAX_CONCURRENT_JOBS = 2;

const ROOT = path.join(__dirname, '..');
const MEDIA_DIR = path.join(ROOT, 'media');
const CHAT_AUDIO_DIR = path.join(ROOT, 'database', 'audio-sticker');
const DEFAULT_CACHE = path.join(MEDIA_DIR, '_som_cache.ogg');
const GENERATED_DEFAULT = path.join(MEDIA_DIR, '_som_padrao.ogg');

// ─────────────────────── Hook de encode (protobuf) ───────────────────────
const PATCH_FLAG = Symbol.for('knightbot.audioSticker.patch');

/** Usa a mesma cópia do protobufjs que o Baileys usa (evita duplicatas). */
function loadProtobuf() {
  try {
    const baileysDir = path.dirname(require.resolve('@whiskeysockets/baileys'));
    return require(require.resolve('protobufjs/minimal', { paths: [baileysDir] }));
  } catch (_) {
    return require('protobufjs/minimal');
  }
}

function installEncodeHook() {
  if (proto.Message[PATCH_FLAG]) return proto.Message[PATCH_FLAG];

  const protobuf = loadProtobuf();
  const pending = new Map(); // sha256(base64) da figurinha -> AudioMessage
  const origEncode = proto.Message.encode.bind(proto.Message);

  proto.Message.encode = function patchedEncode(message, writer) {
    const sha = message && message.stickerMessage && message.stickerMessage.fileSha256;
    const audioMsg = sha ? pending.get(Buffer.from(sha).toString('base64')) : undefined;
    if (!audioMsg) return origEncode(message, writer);

    let stickerBuf;
    let audioBuf;
    try {
      stickerBuf = proto.Message.StickerMessage.encode(message.stickerMessage).finish();
      audioBuf = proto.Message.AudioMessage.encode(audioMsg).finish();
    } catch (_) {
      return origEncode(message, writer); // nada foi escrito ainda: cai no caminho normal
    }

    const w = writer || protobuf.Writer.create();

    // StickerMessage + (campo 26 = AudioMessage)
    const stickerWithAudio = Buffer.concat([
      stickerBuf,
      protobuf.Writer.create().uint32((26 << 3) | 2).bytes(audioBuf).finish(),
    ]);
    // Message interno: campo 26 = sticker+audio
    const inner = protobuf.Writer.create().uint32((26 << 3) | 2).bytes(stickerWithAudio).finish();
    // FutureProof: campo 1 = Message interno
    const futureProof = protobuf.Writer.create().uint32((1 << 3) | 2).bytes(inner).finish();

    w.uint32((134 << 3) | 2).bytes(futureProof);

    // Resto da mensagem (messageContextInfo etc.) sem o stickerMessage original
    const rest = { ...message };
    delete rest.stickerMessage;
    origEncode(rest, w);
    return w;
  };

  const state = { pending };
  proto.Message[PATCH_FLAG] = state;
  return state;
}

const { pending: pendingAudioStickers } = installEncodeHook();

// ──────────────────────────────── ffmpeg ────────────────────────────────
function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    execFile(
      ffmpegPath,
      ['-y', '-hide_banner', '-loglevel', 'error', ...args],
      { maxBuffer: 16 * 1024 * 1024 },
      (err, _stdout, stderr) => {
        if (err) {
          const tail = String(stderr || err.message).trim().split('\n').slice(-3).join(' | ');
          return reject(new Error(`ffmpeg falhou: ${tail}`));
        }
        resolve();
      }
    );
  });
}

/** Lê duração e streams do arquivo (ffmpeg -i sem saída termina com erro, mas imprime tudo no stderr). */
function probe(file) {
  return new Promise((resolve) => {
    execFile(ffmpegPath, ['-hide_banner', '-i', file], { maxBuffer: 4 * 1024 * 1024 }, (_err, _out, stderr) => {
      const text = String(stderr || '');
      const m = text.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
      resolve({
        duration: m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + parseFloat(m[3]) : 0,
        hasAudio: /Stream #\d+:\d+.*Audio:/.test(text),
        hasVideo: /Stream #\d+:\d+.*Video:/.test(text),
      });
    });
  });
}

const tempPath = (prefix, ext) =>
  path.join(getTempDir(), `${prefix}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}.${ext}`);

// ────────────────────────────────── Fila ─────────────────────────────────
let running = 0;
const queue = [];
function enqueue(task) {
  return new Promise((resolve, reject) => {
    queue.push({ task, resolve, reject });
    pump();
  });
}
function pump() {
  while (running < MAX_CONCURRENT_JOBS && queue.length) {
    const { task, resolve, reject } = queue.shift();
    running++;
    Promise.resolve()
      .then(task)
      .then(resolve, reject)
      .finally(() => {
        running--;
        pump();
      });
  }
}

// ───────────────────────────────── Áudio ─────────────────────────────────
/** Converte qualquer arquivo de áudio/vídeo para OGG/Opus mono (máx. `maxSeconds`). */
async function toOpus(inPath, outPath, maxSeconds = AUDIO_MAX_SECONDS) {
  await runFfmpeg([
    '-i', inPath, '-vn', '-t', String(maxSeconds),
    '-c:a', 'libopus', '-b:a', '64k', '-ac', '1', '-ar', '48000',
    outPath,
  ]);
  const { duration } = await probe(outPath);
  return Math.max(1, Math.round(duration || 1));
}

/** Converte um buffer de áudio qualquer em { buffer (ogg/opus), seconds }. */
async function audioBufferToOpus(rawBuffer, { hasAudioRequired = true, maxSeconds = AUDIO_MAX_SECONDS } = {}) {
  const inFile = tempPath('as_ain', 'bin');
  const outFile = tempPath('as_aout', 'ogg');
  try {
    fs.writeFileSync(inFile, rawBuffer);
    if (hasAudioRequired) {
      const info = await probe(inFile);
      if (!info.hasAudio) return null; // sem faixa de áudio
    }
    const seconds = await toOpus(inFile, outFile, maxSeconds);
    return { buffer: fs.readFileSync(outFile), seconds };
  } finally {
    deleteTempFile(inFile);
    deleteTempFile(outFile);
  }
}

// Som padrão: `media/som.*` (mp3, ogg, wav...) do usuário, ou um "blip" gerado automaticamente.
let defaultAudioLock = Promise.resolve();
let defaultCacheMeta = { src: '', mtimeMs: 0 };

function findDefaultSource() {
  try {
    const file = fs.readdirSync(MEDIA_DIR).find((f) => /^som\.[a-z0-9]+$/i.test(f));
    return file ? path.join(MEDIA_DIR, file) : null;
  } catch (_) {
    return null;
  }
}

async function buildDefaultAudio() {
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
  const src = findDefaultSource();

  if (src) {
    const stat = fs.statSync(src);
    const fresh = fs.existsSync(DEFAULT_CACHE) && defaultCacheMeta.src === src && defaultCacheMeta.mtimeMs === stat.mtimeMs;
    if (!fresh) {
      await toOpus(src, DEFAULT_CACHE, AUDIO_MAX_SECONDS);
      defaultCacheMeta = { src, mtimeMs: stat.mtimeMs };
    }
    const { duration } = await probe(DEFAULT_CACHE);
    return { buffer: fs.readFileSync(DEFAULT_CACHE), seconds: Math.max(1, Math.round(duration || 1)) };
  }

  if (!fs.existsSync(GENERATED_DEFAULT)) {
    // Sem som.mp3 por perto: gera um "blip" curto de dois tons.
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'sine=f=660:d=0.12',
      '-f', 'lavfi', '-i', 'sine=f=990:d=0.22',
      '-filter_complex', '[0:a][1:a]concat=n=2:v=0:a=1,afade=t=out:st=0.2:d=0.14,volume=0.6',
      '-c:a', 'libopus', '-b:a', '64k', '-ac', '1', '-ar', '48000',
      GENERATED_DEFAULT,
    ]);
  }
  return { buffer: fs.readFileSync(GENERATED_DEFAULT), seconds: 1 };
}

function getDefaultAudio() {
  const run = defaultAudioLock.then(buildDefaultAudio, buildDefaultAudio);
  defaultAudioLock = run.catch(() => {});
  return run;
}

// Som fixado por chat (persistido em database/audio-sticker/)
const chatAudioFile = (jid) => path.join(CHAT_AUDIO_DIR, `${String(jid).replace(/[^a-zA-Z0-9_.-]/g, '_')}.ogg`);

async function getChatAudio(jid) {
  const file = chatAudioFile(jid);
  if (!fs.existsSync(file)) return null;
  const { duration } = await probe(file);
  return { buffer: fs.readFileSync(file), seconds: Math.max(1, Math.round(duration || 1)) };
}

async function setChatAudio(jid, rawBuffer) {
  const converted = await audioBufferToOpus(rawBuffer);
  if (!converted) return null;
  fs.mkdirSync(CHAT_AUDIO_DIR, { recursive: true });
  fs.writeFileSync(chatAudioFile(jid), converted.buffer);
  return converted;
}

function clearChatAudio(jid) {
  const file = chatAudioFile(jid);
  if (!fs.existsSync(file)) return false;
  fs.unlinkSync(file);
  return true;
}

// ─────────────────────────────── MyInstants ───────────────────────────────
const isMyInstantsHost = (host) => {
  const h = String(host || '').toLowerCase();
  return h === 'myinstants.com' || h.endsWith('.myinstants.com');
};

function extractMyInstantsUrl(text = '') {
  const matches = String(text).match(/(?:https?:\/\/|www\.)[^\s<>"']+/gi) || [];
  for (const raw of matches) {
    const clean = raw.replace(/[),.;!?]+$/, '');
    try {
      const u = new URL(/^www\./i.test(clean) ? `https://${clean}` : clean);
      if (/^https?:$/.test(u.protocol) && isMyInstantsHost(u.hostname)) return u.toString();
    } catch (_) { /* URL inválida: ignora */ }
  }
  return null;
}

const MYINSTANTS_PATTERNS = [
  /<meta[^>]+property=["']og:audio["'][^>]+content=["']([^"']+)["']/i,
  /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:audio["']/i,
  /preloadAudioUrl\s*=\s*['"]([^'"]+)['"]/i,
  /id=["']instant-page-button-element["'][^>]*data-url=["']([^'"]+)["']/i,
  /onclick=["']play\(['"]([^'"]+)['"]/i,
  /['"](\/media\/sounds\/[^'"]+)['"]/i,
];
const HTTP_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
};

async function downloadMyInstants(pageUrl) {
  const page = new URL(pageUrl);
  let audioUrl;

  if (page.pathname.startsWith('/media/sounds/') || /\.(mp3|ogg|wav|m4a|aac|opus)$/i.test(page.pathname)) {
    audioUrl = page.toString();
  } else {
    const res = await fetch(page.toString(), {
      headers: { ...HTTP_HEADERS, Accept: 'text/html,*/*' },
      redirect: 'follow',
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) throw new Error(`MyInstants respondeu HTTP ${res.status}`);
    const finalUrl = new URL(res.url || page.toString());
    if (!isMyInstantsHost(finalUrl.hostname)) throw new Error('Redirecionamento para fora do myinstants.com');
    const html = await res.text();
    for (const re of MYINSTANTS_PATTERNS) {
      const m = html.match(re);
      if (!m || !m[1]) continue;
      const candidate = new URL(m[1].replace(/&amp;/g, '&').trim(), finalUrl);
      if (/^https?:$/.test(candidate.protocol) && isMyInstantsHost(candidate.hostname)) {
        audioUrl = candidate.toString();
        break;
      }
    }
    if (!audioUrl) throw new Error('Não achei o áudio nessa página do MyInstants');
  }

  const res = await fetch(audioUrl, {
    headers: { ...HTTP_HEADERS, Referer: pageUrl },
    redirect: 'follow',
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Falha ao baixar o áudio (HTTP ${res.status})`);
  if (!isMyInstantsHost(new URL(res.url || audioUrl).hostname)) throw new Error('Redirecionamento para fora do myinstants.com');
  if (Number(res.headers.get('content-length') || 0) > EXTERNAL_AUDIO_MAX_BYTES) throw new Error('Áudio grande demais');
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length || buf.length > EXTERNAL_AUDIO_MAX_BYTES) throw new Error('Áudio vazio ou grande demais');
  return buf;
}

// ───────────────────────── Imagem/Vídeo -> WebP ─────────────────────────
/** Filtro de escala: 'stretch' (padrão: achata/estica para 512x512) ou 'crop' (preenche cortando). */
function scaleFilter(mode, { video = false, fps = 15, size = 512 } = {}) {
  const prefix = video ? `fps=${fps},` : '';
  const base = mode === 'crop'
    ? `${prefix}scale=${size}:${size}:force_original_aspect_ratio=increase,crop=${size}:${size},setsar=1`
    : `${prefix}scale=${size}:${size},setsar=1`;
  return size < 512 ? `${base},scale=512:512:flags=fast_bilinear` : base;
}

async function imageToWebp(inPath, outPath, mode) {
  for (const q of [80, 60, 40, 25]) {
    await runFfmpeg([
      '-i', inPath, '-frames:v', '1',
      '-vf', scaleFilter(mode),
      '-c:v', 'libwebp', '-quality', String(q), '-compression_level', '6',
      outPath,
    ]);
    if (fs.statSync(outPath).size <= STATIC_MAX_BYTES) break;
  }
}

const ANIMATED_PROFILES = [
  { seconds: VIDEO_MAX_SECONDS, fps: 15, quality: 50, size: 512 },
  { seconds: VIDEO_MAX_SECONDS, fps: 12, quality: 40, size: 512 },
  { seconds: VIDEO_MAX_SECONDS, fps: 10, quality: 30, size: 448 },
  { seconds: VIDEO_MAX_SECONDS, fps: 8, quality: 20, size: 384 },
  { seconds: Math.round(VIDEO_MAX_SECONDS * 0.7), fps: 8, quality: 20, size: 384 },
  { seconds: Math.round(VIDEO_MAX_SECONDS * 0.5), fps: 8, quality: 15, size: 384 },
];

/** Retorna os segundos efetivos da figurinha animada gerada. */
async function videoToWebp(inPath, outPath, mode) {
  let used = ANIMATED_PROFILES[ANIMATED_PROFILES.length - 1].seconds;
  for (const p of ANIMATED_PROFILES) {
    await runFfmpeg([
      '-i', inPath, '-t', String(p.seconds), '-an',
      '-vf', scaleFilter(mode, { video: true, fps: p.fps, size: p.size }),
      '-c:v', 'libwebp', '-lossless', '0', '-compression_level', '6',
      '-q:v', String(p.quality), '-loop', '0', '-preset', 'picture',
      outPath,
    ]);
    used = p.seconds;
    if (fs.statSync(outPath).size <= ANIMATED_MAX_BYTES) break;
  }
  const { duration } = await probe(outPath);
  return duration ? Math.min(used, Math.max(1, Math.round(duration))) : used;
}

/** Grava o EXIF (pack/autor) no WebP, no mesmo formato dos outros comandos do bot. */
async function withExif(webpBuffer, { pack, author } = {}) {
  const img = new webp.Image();
  await img.load(webpBuffer);

  const json = {
    'sticker-pack-id': crypto.randomBytes(32).toString('hex'),
    'sticker-pack-name': pack || 'Made by',
    emojis: ['🔊'],
  };
  if (author) json['sticker-pack-publisher'] = author;

  const header = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
    0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x16, 0x00, 0x00, 0x00,
  ]);
  const jsonBuf = Buffer.from(JSON.stringify(json), 'utf8');
  const exif = Buffer.concat([header, jsonBuf]);
  exif.writeUIntLE(jsonBuf.length, 14, 4);

  img.exif = exif;
  return img.save(null);
}

/**
 * Prepara a parte visual da figurinha.
 * kind: 'image' | 'video' | 'sticker'
 * Retorna { webp, animated, seconds, width, height }
 */
function buildVisual(kind, buffer, { mode = 'stretch', pack, author } = {}) {
  return enqueue(async () => {
    if (kind === 'sticker') {
      const animated = buffer.includes(Buffer.from('ANIM'));
      return { webp: await withExif(buffer, { pack, author }), animated, seconds: AUDIO_MAX_SECONDS };
    }

    const inFile = tempPath('as_in', 'bin');
    const outFile = tempPath('as_out', 'webp');
    try {
      fs.writeFileSync(inFile, buffer);
      if (kind === 'image') {
        await imageToWebp(inFile, outFile, mode);
        return { webp: await withExif(fs.readFileSync(outFile), { pack, author }), animated: false, seconds: AUDIO_MAX_SECONDS };
      }
      const seconds = await videoToWebp(inFile, outFile, mode);
      return { webp: await withExif(fs.readFileSync(outFile), { pack, author }), animated: true, seconds };
    } finally {
      deleteTempFile(inFile);
      deleteTempFile(outFile);
    }
  });
}

/** Áudio da própria mídia (vídeo): OGG/Opus limitado à duração da figurinha, ou null se não tiver som. */
function extractOwnAudio(videoBuffer, maxSeconds) {
  return enqueue(() => audioBufferToOpus(videoBuffer, { hasAudioRequired: true, maxSeconds }));
}

// ───────────────────────────────── Envio ─────────────────────────────────
/**
 * Envia uma figurinha com som.
 * @param {object} sock   socket do Baileys
 * @param {string} jid    chat de destino
 * @param {{ webp: Buffer, animated: boolean, width?: number, height?: number }} visual
 * @param {{ buffer: Buffer, seconds: number }} audio  OGG/Opus
 * @param {{ quoted?: object }} [opts]
 */
async function sendAudioSticker(sock, jid, visual, audio, opts = {}) {
  const upload = sock.waUploadToServer;

  const stickerMedia = await prepareWAMessageMedia({ sticker: visual.webp }, { upload });
  const audioMedia = await prepareWAMessageMedia(
    { audio: audio.buffer, mimetype: 'audio/ogg; codecs=opus', ptt: false, seconds: audio.seconds },
    { upload }
  );

  const sticker = stickerMedia.stickerMessage;
  sticker.width = visual.width || 512;
  sticker.height = visual.height || 512;
  sticker.isAnimated = Boolean(visual.animated);
  sticker.isAvatar = false;
  sticker.isAiSticker = false;
  sticker.isLottie = false;
  sticker.stickerSentTs = Date.now();

  const audioMsg = audioMedia.audioMessage;
  if (!audioMsg.seconds) audioMsg.seconds = audio.seconds;

  const message = generateWAMessageFromContent(
    jid,
    { stickerMessage: sticker },
    { userJid: sock.user && sock.user.id, quoted: opts.quoted }
  );

  const key = Buffer.from(sticker.fileSha256).toString('base64');
  pendingAudioStickers.set(key, audioMsg);
  try {
    await sock.relayMessage(jid, message.message, { messageId: message.key.id });
  } finally {
    pendingAudioStickers.delete(key);
  }
  return message;
}

module.exports = {
  AUDIO_MAX_SECONDS,
  EXTERNAL_AUDIO_MAX_BYTES,
  buildVisual,
  extractOwnAudio,
  audioBufferToOpus,
  getDefaultAudio,
  getChatAudio,
  setChatAudio,
  clearChatAudio,
  extractMyInstantsUrl,
  downloadMyInstants,
  sendAudioSticker,
  // exportados para testes
  _internal: { pendingAudioStickers, installEncodeHook, probe, scaleFilter },
};
