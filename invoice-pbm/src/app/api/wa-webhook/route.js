import { NextResponse } from 'next/server';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { Client, Databases, ID } from 'appwrite';

export const runtime = 'nodejs';
export const maxDuration = 60;

const GRAPH_API_VERSION = 'v21.0';

/**
 * GET: Verifikasi Webhook dari Meta WhatsApp Cloud API
 */
export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const mode = searchParams.get('hub.mode');
  const token = searchParams.get('hub.verify_token');
  const challenge = searchParams.get('hub.challenge');

  if (mode === 'subscribe' && token === process.env.WA_VERIFY_TOKEN) {
    return new NextResponse(challenge, { status: 200 });
  }
  return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
}

/**
 * POST: Menerima pesan PDF dari WhatsApp, ekstrak dengan Gemini AI,
 * simpan ke Appwrite, dan balas konfirmasi ke WhatsApp.
 */
export async function POST(request) {
  try {
    const body = await request.json();
    const entry = body?.entry?.[0];
    const changes = entry?.changes?.[0];
    const value = changes?.value;
    const message = value?.messages?.[0];

    // Abaikan event non-pesan (seperti status terkirim/dibaca)
    if (!message) {
      return NextResponse.json({ status: 'ignored' }, { status: 200 });
    }

    const from = message.from; // Nomor pengirim (format: 628xxx)
    const waToken = process.env.WA_ACCESS_TOKEN;
    const phoneNumberId = process.env.WA_PHONE_NUMBER_ID;

    if (!waToken || !phoneNumberId) {
      console.error('[WA Webhook] WA_ACCESS_TOKEN atau WA_PHONE_NUMBER_ID belum diatur.');
      return NextResponse.json({ status: 'config_missing' }, { status: 200 });
    }

    // Pastikan pesan berupa file PDF
    if (message.type !== 'document' || message.document?.mime_type !== 'application/pdf') {
      await sendWhatsAppText(
        phoneNumberId,
        waToken,
        from,
        'Silakan kirim file *PDF* (PO/Surat Jalan/Nota) untuk dibuatkan invoice secara otomatis.'
      );
      return NextResponse.json({ status: 'not_pdf' }, { status: 200 });
    }

    const mediaId = message.document.id;

    // 1. Ambil URL media dari Meta Graph API & download PDF
    const pdfBuffer = await downloadWhatsAppMedia(mediaId, waToken);
    const base64Data = pdfBuffer.toString('base64');

    // 2. Ekstrak data invoice menggunakan Gemini AI
    const extracted = await extractInvoiceFromPdf(base64Data);

    // 3. Hitung total & simpan ke Appwrite
    const items = Array.isArray(extracted.items) ? extracted.items : [];
    const totalAmount = items.reduce((sum, item) => {
      return sum + (Number(item.qty) || 1) * (Number(item.price) || 0);
    }, 0);

    const now = new Date();
    const noInvoice = `INV/PBM/${now.getFullYear()}/${String(now.getMonth() + 1).padStart(2, '0')}/${String(Date.now()).slice(-4)}`;
    const clientNameStr = extracted.clientName || 'Klien WhatsApp';
    let clientHash = 0;
    for (let i = 0; i < clientNameStr.length; i++) {
      clientHash = ((clientHash << 5) - clientHash) + clientNameStr.charCodeAt(i);
      clientHash |= 0;
    }
    const numericClientId = Math.abs(clientHash) || Math.floor(Math.random() * 100000);
    const isoDate = extracted.date ? new Date(extracted.date).toISOString() : now.toISOString();
    const tbArr = items.map(i => i.tb || '');
    const bgArr = items.map(i => i.bg || '');
    const descArr = items.map(i => i.desc || '');

    const docData = {
      invoiceId: Math.floor(Math.random() * 1000000000),
      NoInvoice: noInvoice,
      clientId: numericClientId,
      clientName: [clientNameStr],
      clientAddress: extracted.clientAddress || '-',
      noPo: extracted.noPo || '-',
      site: extracted.site || '-',
      date: isoDate,
      issueDate: isoDate,
      paymentStatus: 'pending',
      items: JSON.stringify(items),
      tb: JSON.stringify(tbArr),
      bg: JSON.stringify(bgArr),
      note: JSON.stringify({
        type: extracted.type || 'normal',
        rental: { awal: '', akhir: '' },
        notes: 'Dibuat otomatis via WhatsApp',
        desc: descArr,
        flags: { showInv: true, showPo: true, showSite: true, showDate: true, showTbBg: true },
      }),
      totalAmount,
    };

    const savedDoc = await saveInvoiceToAppwrite(docData);

    // 4. Balas ke WhatsApp dengan ringkasan invoice yang berhasil dibuat
    const formattedTotal = new Intl.NumberFormat('id-ID', {
      style: 'currency',
      currency: 'IDR',
      minimumFractionDigits: 0,
    }).format(totalAmount);

    const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://invoice-pbm.vercel.app';
    const replyText = [
      '✅ *Invoice Berhasil Dibuat!*',
      `• *No. Invoice:* ${noInvoice}`,
      `• *Klien:* ${docData.clientName}`,
      `• *Tanggal:* ${docData.date}`,
      `• *Total:* ${formattedTotal}`,
      '',
      `Lihat & unduh PDF di aplikasi:`,
      `${appUrl}/?invoice=${savedDoc.$id}`,
    ].join('\n');

    await sendWhatsAppText(phoneNumberId, waToken, from, replyText);

    return NextResponse.json({ status: 'ok', invoiceId: savedDoc.$id }, { status: 200 });
  } catch (error) {
    console.error('[WA Webhook] Error:', error);
    return NextResponse.json({ status: 'error', message: error.message }, { status: 200 });
  }
}

async function downloadWhatsAppMedia(mediaId, waToken) {
  const metaRes = await fetch(`https://graph.facebook.com/${GRAPH_API_VERSION}/${mediaId}`, {
    headers: { Authorization: `Bearer ${waToken}` },
  });
  if (!metaRes.ok) {
    throw new Error(`Gagal mengambil URL media WA: ${metaRes.status}`);
  }
  const metaJson = await metaRes.json();
  const fileRes = await fetch(metaJson.url, {
    headers: { Authorization: `Bearer ${waToken}` },
  });
  if (!fileRes.ok) {
    throw new Error(`Gagal mengunduh file PDF WA: ${fileRes.status}`);
  }
  const arrayBuf = await fileRes.arrayBuffer();
  return Buffer.from(arrayBuf);
}

async function extractInvoiceFromPdf(base64Data) {
  const apiKey = process.env.GOOGLE_API_KEY;
  if (!apiKey) throw new Error('GOOGLE_API_KEY tidak ditemukan.');

  const genAI = new GoogleGenerativeAI(apiKey);
  const model = genAI.getGenerativeModel({
    model: 'gemini-2.5-flash',
    generationConfig: {
      responseMimeType: 'application/json',
      temperature: 0,
      maxOutputTokens: 4096,
    },
  });

  const prompt = `You are an expert invoice data extractor. Read the attached PDF document and extract the invoice fields into ONLY a valid JSON object — no markdown, no explanation.
Rules:
- clientName: the client/buyer company name. NEVER use "PUTRA BANUA MANDIRI" (that is the vendor).
- clientAddress: use address labelled "ALAMAT PENGIRIMAN BARANG" if present.
- price: integer (strip Rp and dots/commas).
- tb: Tugboat name. bg: Barge name. desc: extra description.
- type: "rental" if sewa/rental is mentioned, else "normal".
- items: one object per line item.

JSON schema:
{"clientName":"","clientAddress":"","noPo":"","site":"","date":"YYYY-MM-DD","type":"normal","items":[{"name":"","qty":1,"price":0,"tb":"","bg":"","desc":""}]}`;

  const result = await model.generateContent([
    { inlineData: { mimeType: 'application/pdf', data: base64Data } },
    prompt,
  ]);

  return JSON.parse(result.response.text());
}

async function saveInvoiceToAppwrite(data) {
  const client = new Client()
    .setEndpoint(process.env.NEXT_PUBLIC_APPWRITE_ENDPOINT || 'https://cloud.appwrite.io/v1')
    .setProject(process.env.NEXT_PUBLIC_APPWRITE_PROJECT_ID || '');

  const databases = new Databases(client);
  return databases.createDocument(
    process.env.NEXT_PUBLIC_APPWRITE_DATABASE_ID || '',
    process.env.NEXT_PUBLIC_APPWRITE_COLLECTION_ID || '',
    ID.unique(),
    data
  );
}

async function sendWhatsAppText(phoneNumberId, waToken, to, text) {
  const res = await fetch(`https://graph.facebook.com/${GRAPH_API_VERSION}/${phoneNumberId}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${waToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to,
      type: 'text',
      text: { body: text },
    }),
  });
  if (!res.ok) {
    const errText = await res.text();
    console.error('[WA Webhook] Gagal kirim balasan WA:', errText);
  }
}
