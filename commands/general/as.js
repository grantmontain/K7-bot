/**
 * .as — Figurinha com som (audio sticker)
 *
 * Uso:
 *   .as                      (respondendo imagem/vídeo/figurinha, ou como legenda)
 *   .as <link myinstants>    usa esse som só nesta figurinha
 *   .as som                  (respondendo áudio/vídeo/link) fixa o som deste chat
 *   .as som limpar           remove o som fixado do chat
 *   .as crop                 preenche o quadrado cortando as bordas
 *   .as padrao               vídeo: ignora o áudio do vídeo e usa o som do chat/padrão
 */

const { downloadMediaMessage } = require('@whiskeysockets/baileys');
const pino = require('pino');
const audioSticker = require('../../utils/audioSticker');

const silentLogger = pino({ level: 'silent' });
const MAX_VISUAL_BYTES = 30 * 1024 * 1024;

const HELP =
  '🔊 *Figurinha com som*\n\n' +
  '• Responda uma *imagem, vídeo ou figurinha* com `.as` (ou envie a mídia com `.as` na legenda)\n' +
  '• Vídeo com áudio: a figurinha usa o som do próprio vídeo (`.as padrao` usa o som do chat)\n' +
  '• `.as <link do myinstants>`: usa esse som só nessa figurinha\n' +
  '• `.as som` respondendo um *áudio, vídeo ou link do myinstants*: fixa esse som neste chat\n' +
  '• `.as som limpar`: volta ao som padrão\n' +
  '• `.as crop`: preenche o quadrado cortando as bordas\n\n' +
  `_O som toca por até ${audioSticker.AUDIO_MAX_SECONDS}s. Ouça pelo app do celular: o WhatsApp Web não toca o som._`;

// ───────────────────────────── helpers de mensagem ─────────────────────────────
const WRAPPERS = [
  'ephemeralMessage',
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
  'documentWithCaptionMessage',
];

function unwrap(message) {
  let current = message;
  for (let i = 0; i < 6 && current; i++) {
    const wrapper = WRAPPERS.find((w) => current[w] && current[w].message);
    if (!wrapper) break;
    current = current[wrapper].message;
  }
  return current || {};
}

function getContextInfo(content) {
  for (const type of [
    'extendedTextMessage', 'imageMessage', 'videoMessage',
    'audioMessage', 'stickerMessage', 'documentMessage',
  ]) {
    if (content[type] && content[type].contextInfo) return content[type].contextInfo;
  }
  return null;
}

/** Descobre qual mídia visual usar: a da própria mensagem (legenda) ou a respondida. */
function findVisual(content, quotedContent) {
  const pick = (c, from) => {
    if (!c) return null;
    if (c.imageMessage) return { kind: 'image', node: c.imageMessage, from };
    if (c.videoMessage) return { kind: 'video', node: c.videoMessage, from };
    if (c.stickerMessage) return { kind: 'sticker', node: c.stickerMessage, from };
    return null;
  };
  return pick(content, 'self') || pick(quotedContent, 'quoted');
}

/** Descobre a fonte de áudio na mensagem respondida. */
function findAudioSource(quotedContent) {
  if (!quotedContent) return null;
  if (quotedContent.audioMessage) return { node: quotedContent.audioMessage, label: 'áudio' };
  const doc = quotedContent.documentMessage;
  if (doc && String(doc.mimetype || '').startsWith('audio/')) return { node: doc, label: 'arquivo de áudio' };
  if (quotedContent.videoMessage) return { node: quotedContent.videoMessage, label: 'áudio do vídeo' };
  return null;
}

async function download(sock, key, message) {
  return downloadMediaMessage(
    { key, message },
    'buffer',
    {},
    { logger: silentLogger, reuploadRequest: sock.updateMediaMessage }
  );
}

const safe = async (fn) => { try { await fn(); } catch (_) { /* reação é opcional */ } };

// ─────────────────────────────────── comando ───────────────────────────────────
module.exports = {
  name: 'as',
  aliases: ['audiosticker', 'stickersom', 'figsom'],
  description: 'Cria figurinha com som (audio sticker)',
  usage: '.as (responda imagem/vídeo/figurinha) | .as som | .as ajuda',
  category: 'general',

  async execute(sock, msg, args, extra) {
    const from = extra.from;
    const content = unwrap(msg.message);
    const ctx = getContextInfo(content);
    const quotedContent = ctx && ctx.quotedMessage ? unwrap(ctx.quotedMessage) : null;
    const quotedKey = ctx && ctx.stanzaId
      ? { remoteJid: from, id: ctx.stanzaId, participant: ctx.participant }
      : null;

    const words = args.map((a) => String(a).toLowerCase());
    const argText = args.join(' ');
    const link = audioSticker.extractMyInstantsUrl(argText);

    if (words[0] === 'ajuda' || words[0] === 'help') return extra.reply(HELP);

    // ───── .as som [limpar]: fixa/remove o som do chat ─────
    if (words[0] === 'som' || words[0] === 'audio') {
      if (['limpar', 'padrao', 'padrão', 'reset', 'remover'].includes(words[1])) {
        const removed = audioSticker.clearChatAudio(from);
        return extra.reply(removed ? '🔊 Som do chat removido. Voltei ao som padrão.' : 'ℹ️ Este chat já usa o som padrão.');
      }

      await safe(() => extra.react('⏳'));
      try {
        let raw;
        if (link) {
          raw = await audioSticker.downloadMyInstants(link);
        } else {
          const source = findAudioSource(quotedContent);
          if (!source || !quotedKey) {
            await safe(() => extra.react('❌'));
            return extra.reply('ℹ️ Responda um *áudio, vídeo ou link do myinstants* com `.as som` (ou use `.as som <link>`).');
          }
          if (Number(source.node.fileLength || 0) > audioSticker.EXTERNAL_AUDIO_MAX_BYTES) {
            await safe(() => extra.react('❌'));
            return extra.reply('❌ Esse arquivo é grande demais para virar som de figurinha.');
          }
          raw = await download(sock, quotedKey, ctx.quotedMessage);
        }

        const saved = await audioSticker.setChatAudio(from, raw);
        if (!saved) {
          await safe(() => extra.react('❌'));
          return extra.reply('⚠️ Esse arquivo não tem faixa de áudio.');
        }
        await safe(() => extra.react('✅'));
        return extra.reply(`🔊 Som fixado neste chat (${saved.seconds}s)! As próximas figurinhas com som vão usá-lo.\nUse \`.as som limpar\` para voltar ao padrão.`);
      } catch (error) {
        console.error('as (som) error:', error);
        await safe(() => extra.react('❌'));
        return extra.reply(`❌ Não consegui usar esse áudio: ${error.message}`);
      }
    }

    // ───── .as: cria a figurinha com som ─────
    const visual = findVisual(content, quotedContent);
    if (!visual) return extra.reply(HELP);

    if (visual.kind === 'sticker' && visual.node.isLottie) {
      return extra.reply('❌ Figurinhas Lottie não são suportadas. Use uma imagem, vídeo ou figurinha comum.');
    }
    if (Number(visual.node.fileLength || 0) > MAX_VISUAL_BYTES) {
      return extra.reply(`❌ Arquivo grande demais (máx. ${MAX_VISUAL_BYTES / 1024 / 1024}MB).`);
    }

    const mode = words.some((w) => ['crop', 'cortar', 'corte'].includes(w)) ? 'crop' : 'stretch';
    const forceChatSound = words.some((w) => ['padrao', 'padrão', 'default'].includes(w));

    await safe(() => extra.react('⏳'));
    try {
      const config = require('../../config'); // lido na hora: respeita mudanças de packname
      const sourceKey = visual.from === 'self' ? msg.key : quotedKey;
      const sourceMessage = visual.from === 'self' ? content : ctx.quotedMessage;
      const mediaBuffer = await download(sock, sourceKey, sourceMessage);
      if (!mediaBuffer || !mediaBuffer.length) throw new Error('não consegui baixar a mídia');

      const built = await audioSticker.buildVisual(visual.kind, mediaBuffer, {
        mode,
        pack: config.packname,
        author: config.author,
      });
      // Imagem/vídeo viram sempre 512x512; figurinha reaproveitada mantém as dimensões dela.
      built.width = visual.kind === 'sticker' ? (visual.node.width || 512) : 512;
      built.height = visual.kind === 'sticker' ? (visual.node.height || 512) : 512;

      // Escolha do som: link > áudio do próprio vídeo > som do chat > padrão
      let audio = null;
      if (link) {
        const raw = await audioSticker.downloadMyInstants(link);
        audio = await audioSticker.audioBufferToOpus(raw);
        if (!audio) throw new Error('o link do myinstants não trouxe um áudio válido');
      } else if (visual.kind === 'video' && !forceChatSound) {
        audio = await audioSticker.extractOwnAudio(
          mediaBuffer,
          Math.min(audioSticker.AUDIO_MAX_SECONDS, built.seconds)
        );
      }
      if (!audio) audio = await audioSticker.getChatAudio(from);
      if (!audio) audio = await audioSticker.getDefaultAudio();

      await audioSticker.sendAudioSticker(sock, from, built, audio, { quoted: msg });
      await safe(() => extra.react('✅'));
    } catch (error) {
      console.error('as command error:', error);
      await safe(() => extra.react('❌'));
      await extra.reply('❌ Não consegui criar a figurinha com som. Confira se a mídia é válida e tente de novo.');
    }
  },
};
