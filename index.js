require('dotenv').config();
const express = require('express');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const { promisify } = require('util');
const ffmpegPath = require('ffmpeg-static');
const { evaluateAccess, recordUsage } = require('./access');

const execFileAsync = promisify(execFile);
const app = express();
app.use(express.json({ limit: '50mb' }));

const PORT = process.env.PORT || 3000;
const VERIFY_TOKEN = process.env.VERIFY_TOKEN;
const WHATSAPP_TOKEN = process.env.WHATSAPP_TOKEN;
const PHONE_NUMBER_ID = process.env.PHONE_NUMBER_ID;

async function sendText(to, body) {
  if (!WHATSAPP_TOKEN || !PHONE_NUMBER_ID || WHATSAPP_TOKEN.startsWith('token_')) {
    console.log(`[DRY-RUN -> ${to}]: ${body}`);
    return;
  }

  const res = await fetch(
    `https://graph.facebook.com/v21.0/${PHONE_NUMBER_ID}/messages`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${WHATSAPP_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to,
        type: 'text',
        text: { body },
      }),
    }
  );

  if (!res.ok) {
    const errText = await res.text();
    console.error('WA sendText error:', errText);
  }
}

async function downloadWhatsAppMedia(mediaId, outPath) {
  const metaRes = await fetch(`https://graph.facebook.com/v21.0/${mediaId}`, {
    headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}` },
  });
  if (!metaRes.ok) throw new Error(`Media meta failed: ${metaRes.status}`);
  const meta = await metaRes.json();

  const fileRes = await fetch(meta.url, {
    headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}` },
  });
  if (!fileRes.ok) throw new Error(`Media download failed: ${fileRes.status}`);

  const buffer = Buffer.from(await fileRes.arrayBuffer());
  await fs.promises.writeFile(outPath, buffer);
  return meta.mime_type || '';
}

async function convertToHdVideo(inputPath, outputPath) {
  await execFileAsync(ffmpegPath, [
    '-y',
    '-i', inputPath,
    '-vf', 'scale=-2:1080:force_original_aspect_ratio=decrease',
    '-c:v', 'libx264',
    '-preset', 'fast',
    '-crf', '20',
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-b:a', '128k',
    '-movflags', '+faststart',
    outputPath,
  ]);
}

async function convertToHdImage(inputPath, outputPath) {
  await execFileAsync(ffmpegPath, [
    '-y',
    '-i', inputPath,
    '-vf', 'scale=-2:1920:force_original_aspect_ratio=decrease',
    '-q:v', '2',
    outputPath,
  ]);
}

app.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === VERIFY_TOKEN) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

app.post('/webhook', async (req, res) => {
  res.sendStatus(200);

  try {
    const entry = req.body?.entry?.[0];
    const change = entry?.changes?.[0];
    const msg = change?.value?.messages?.[0];
    if (!msg) return;

    const from = msg.from;
    const access = await evaluateAccess(from);

    if (!access.allowed) {
      const messages = {
        pending: 'Akaun anda masih *pending*. Sila tunggu kelulusan admin.',
        expired: 'Langganan 30 hari anda telah tamat. Sila renew untuk teruskan.',
        blocked: 'Nombor anda telah disekat. Hubungi admin untuk bantuan.',
        auto_blocked: 'Terlalu banyak permintaan dalam masa singkat. Akaun anda disekat automatik.',
        rate_limited: `Amaran spam (${access.strikes}/3). Sila perlahankan penghantaran fail.`,
        quota_exceeded: `Kuota harian anda (${access.limit} fail/hari) telah habis. Cuba lagi esok.`,
      };
      await sendText(from, messages[access.reason] || 'Akses tidak dibenarkan.');
      return;
    }

    const doc = msg.document;
    const vid = msg.video;
    const img = msg.image;
    const media = doc || vid || img;

    if (!media?.id) {
      await sendText(
        from,
        `Sila hantar fail Video/Imej (sebagai Document untuk kualiti terbaik). Baki kuota hari ini: ${access.remaining}/20.`
      );
      return;
    }

    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wa-hd-'));
    const inputPath = path.join(tmpDir, 'input_bin');
    const mime = await downloadWhatsAppMedia(media.id, inputPath);

    const isImage =
      Boolean(img) ||
      mime.startsWith('image/') ||
      /\.(jpe?g|png|webp)$/i.test(doc?.filename || '');

    const mediaKind = isImage ? 'image' : 'video';
    const outputPath = path.join(tmpDir, isImage ? 'output_hd.jpg' : 'output_hd.mp4');

    if (isImage) {
      await convertToHdImage(inputPath, outputPath);
    } else {
      await convertToHdVideo(inputPath, outputPath);
    }

    await recordUsage(from, mediaKind);
    const stat = await fs.promises.stat(outputPath);
    const sizeMb = (stat.size / (1024 * 1024)).toFixed(2);

    await sendText(
      from,
      `Siap diproses ke HD (${mediaKind.toUpperCase()}, ${sizeMb} MB). Baki kuota hari ini: ${Math.max(0, access.remaining - 1)}/20.`
    );

    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  } catch (err) {
    console.error('Webhook error:', err);
  }
});

app.get('/health', (_req, res) => res.json({ ok: true }));

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});