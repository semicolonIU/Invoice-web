import { NextResponse } from 'next/server';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { Client, Databases, ID, Query } from 'appwrite';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import QRCode from 'qrcode';
import fs from 'fs';
import path from 'path';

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

    // Handle perintah teks: cek invoice sewa terdekat & masa tenggang
    if (message.type === 'text') {
      const textBody = (message.text?.body || '').toLowerCase();
      if (/cek|sewa|terdekat|jatuh tempo|masa tenggang|tagihan/.test(textBody)) {
        const reply = await handleCheckRentalInvoices();
        await sendWhatsAppText(phoneNumberId, waToken, from, reply);
        return NextResponse.json({ status: 'checked_rental' }, { status: 200 });
      }
      await sendWhatsAppText(
        phoneNumberId,
        waToken,
        from,
        'Kirim file *PDF* untuk buat invoice otomatis, atau ketik *"cek sewa terdekat"* untuk cek jatuh tempo H-2 & masa tenggang.'
      );
      return NextResponse.json({ status: 'text_help' }, { status: 200 });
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

    // 3. Cek apakah No. PO yang sama persis sudah ada di Appwrite
    const poNumber = (extracted.noPo || '').trim();
    let existingDoc = null;
    if (poNumber && poNumber !== '-') {
      existingDoc = await findInvoiceByPo(poNumber);
    }

    if (existingDoc) {
      const existingItems = (() => {
        try {
          return typeof existingDoc.items === 'string' ? JSON.parse(existingDoc.items) : (existingDoc.items || []);
        } catch {
          return [];
        }
      })();
      const existingClient = Array.isArray(existingDoc.clientName) ? existingDoc.clientName[0] : (existingDoc.clientName || '-');
      const formattedTotal = new Intl.NumberFormat('id-ID', {
        style: 'currency',
        currency: 'IDR',
        minimumFractionDigits: 0,
      }).format(Number(existingDoc.totalAmount) || 0);

      const caption = [
        `ℹ️ *Invoice dengan No. PO ${poNumber} sudah ada!*`,
        `• *No. Invoice:* ${existingDoc.NoInvoice}`,
        `• *Klien:* ${existingClient}`,
        `• *Total:* ${formattedTotal}`,
      ].join('\n');

      const pdfOutBuffer = await generateInvoicePdfBuffer(existingDoc, existingItems);
      const safeFilename = `Invoice_${String(existingDoc.NoInvoice || 'invoice').replace(/[^a-zA-Z0-9\-]/g, '_')}.pdf`;
      await sendWhatsAppDocument(phoneNumberId, waToken, from, pdfOutBuffer, safeFilename, caption);

      return NextResponse.json({ status: 'existing', invoiceId: existingDoc.$id }, { status: 200 });
    }

    // 4. Hitung total & simpan ke Appwrite jika belum ada
    const items = Array.isArray(extracted.items) ? extracted.items : [];
    const totalAmount = items.reduce((sum, item) => {
      return sum + (Number(item.qty) || 1) * (Number(item.price) || 0);
    }, 0);

    const now = new Date();
    const yy = String(now.getFullYear()).slice(-2);
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const noInvoice = `INV/${yy}${mm}/${String(Date.now()).slice(-4)}`;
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

    const cleanItems = items.map(i => ({
      name: i.name || '',
      qty: Number(i.qty) || 1,
      price: Number(i.price) || 0,
    }));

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
      items: JSON.stringify(cleanItems),
      tb: JSON.stringify(tbArr),
      bg: JSON.stringify(bgArr),
      note: JSON.stringify({
        type: extracted.type || 'normal',
        rental: { awal: extracted.sewaAwal || '', akhir: extracted.sewaAkhir || '' },
        notes: extracted.notes || '',
        desc: descArr,
        flags: { showInv: true, showPo: true, showSite: true, showDate: true, showTbBg: true },
      }),
      totalAmount,
    };

    const savedDoc = await saveInvoiceToAppwrite(docData);

    // 4. Generate PDF & kirim langsung file PDF-nya ke WhatsApp
    const formattedTotal = new Intl.NumberFormat('id-ID', {
      style: 'currency',
      currency: 'IDR',
      minimumFractionDigits: 0,
    }).format(totalAmount);

    const caption = [
      '✅ *Invoice Berhasil Dibuat!*',
      `• *No. Invoice:* ${noInvoice}`,
      `• *Klien:* ${clientNameStr}`,
      `• *Total:* ${formattedTotal}`,
    ].join('\n');

    const pdfOutBuffer = await generateInvoicePdfBuffer({ ...docData, $id: savedDoc.$id }, cleanItems);
    const safeFilename = `Invoice_${noInvoice.replace(/[^a-zA-Z0-9\-]/g, '_')}.pdf`;
    await sendWhatsAppDocument(phoneNumberId, waToken, from, pdfOutBuffer, safeFilename, caption);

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

  const prompt = `You are an expert invoice data extractor. Read the attached PDF invoice document (both text and layout) and extract the invoice fields into ONLY a valid JSON object — no markdown, no explanation.

Rules:
- clientName: the client/buyer company name. NEVER use "PUTRA BANUA MANDIRI" (that is the vendor).
- clientAddress: use address labelled "ALAMAT PENGIRIMAN BARANG" if present.
- price: integer (strip Rp and dots/commas).
- tb: Tugboat name (e.g. TB KSA-01). bg: Barge name. desc: extra description.
- type: "rental" if sewa/rental is mentioned, else "normal".
- items: one object per line item — do NOT merge multiple items into one.

JSON schema:
{"clientName":"","clientAddress":"","noPo":"","site":"","date":"YYYY-MM-DD","type":"normal","items":[{"name":"","qty":1,"price":0,"tb":"","bg":"","desc":""}]}`;

  const result = await model.generateContent([
    { inlineData: { mimeType: 'application/pdf', data: base64Data } },
    prompt,
  ]);

  return JSON.parse(result.response.text());
}

async function findInvoiceByPo(noPo) {
  const client = new Client()
    .setEndpoint(process.env.NEXT_PUBLIC_APPWRITE_ENDPOINT || 'https://cloud.appwrite.io/v1')
    .setProject(process.env.NEXT_PUBLIC_APPWRITE_PROJECT_ID || '');

  const databases = new Databases(client);
  const res = await databases.listDocuments(
    process.env.NEXT_PUBLIC_APPWRITE_DATABASE_ID || '',
    process.env.NEXT_PUBLIC_APPWRITE_COLLECTION_ID || '',
    [Query.equal('noPo', noPo), Query.limit(1)]
  );
  return res.documents?.[0] || null;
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

async function handleCheckRentalInvoices() {
  const client = new Client()
    .setEndpoint(process.env.NEXT_PUBLIC_APPWRITE_ENDPOINT || 'https://cloud.appwrite.io/v1')
    .setProject(process.env.NEXT_PUBLIC_APPWRITE_PROJECT_ID || '');
  const databases = new Databases(client);
  const dbId = process.env.NEXT_PUBLIC_APPWRITE_DATABASE_ID || '';
  const colId = process.env.NEXT_PUBLIC_APPWRITE_COLLECTION_ID || '';

  const res = await databases.listDocuments(dbId, colId, [
    Query.orderDesc('$createdAt'),
    Query.limit(100),
  ]);

  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const lastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://invoice-pbm.vercel.app';

  const h2List = [];
  const graceList = [];

  for (const inv of res.documents || []) {
    let noteObj = null;
    try {
      noteObj = inv.note ? (typeof inv.note === 'string' ? JSON.parse(inv.note) : inv.note) : null;
    } catch {
      noteObj = null;
    }

    const isRental =
      (noteObj && noteObj.type === 'rental') ||
      (inv.NoInvoice && String(inv.NoInvoice).toUpperCase().startsWith('SW')) ||
      Boolean(noteObj?.rental?.akhir);

    if (!isRental || !noteObj?.rental?.akhir) continue;

    const akhir = new Date(noteObj.rental.akhir);
    if (isNaN(akhir.getTime())) continue;

    const akhirDay = new Date(akhir.getFullYear(), akhir.getMonth(), akhir.getDate());
    const diffDays = Math.round((akhirDay - today) / (1000 * 60 * 60 * 24));
    const cName = Array.isArray(inv.clientName) ? inv.clientName[0] : (inv.clientName || '-');
    const totalFmt = new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', minimumFractionDigits: 0 }).format(Number(inv.totalAmount) || 0);

    // H-2 (0 s/d 2 hari lagi berakhir)
    if (diffDays >= 0 && diffDays <= 2) {
      const newAwal = akhir.toISOString().split('T')[0];
      const nextMonth = new Date(akhir.getFullYear(), akhir.getMonth() + 1, akhir.getDate());
      const newAkhir = nextMonth.toISOString().split('T')[0];

      // Cek apakah invoice perpanjangan untuk periode berikutnya sudah ada
      const alreadyExists = (res.documents || []).find(other => {
        if (other.$id === inv.$id) return false;
        const otherClient = Array.isArray(other.clientName) ? other.clientName[0] : (other.clientName || '');
        if (otherClient.toLowerCase() !== cName.toLowerCase()) return false;
        try {
          const otherNote = other.note ? (typeof other.note === 'string' ? JSON.parse(other.note) : other.note) : null;
          return otherNote?.rental?.awal === newAwal || otherNote?.rental?.akhir === newAkhir;
        } catch {
          return false;
        }
      });

      if (alreadyExists) {
        h2List.push(`• *${cName}* (${alreadyExists.NoInvoice}) — Sudah dibuat sebelumnya\n  Periode: ${newAwal} s/d ${newAkhir}\n  Link: ${appUrl}/?invoice=${alreadyExists.$id}`);
      } else {
        const newNo = `SW/${String(now.getFullYear()).slice(-2)}${String(now.getMonth() + 1).padStart(2, '0')}/${String(Date.now()).slice(-4)}`;

        const newDoc = await saveInvoiceToAppwrite({
          invoiceId: Math.floor(Math.random() * 1000000000),
          NoInvoice: newNo,
          clientId: inv.clientId || Math.floor(Math.random() * 100000),
          clientName: [cName],
          clientAddress: inv.clientAddress || '-',
          noPo: inv.noPo || '-',
          site: inv.site || '-',
          date: now.toISOString(),
          issueDate: now.toISOString(),
          paymentStatus: 'pending',
          items: inv.items || '[]',
          tb: inv.tb || '[]',
          bg: inv.bg || '[]',
          note: JSON.stringify({
            ...noteObj,
            rental: { awal: newAwal, akhir: newAkhir },
          }),
          totalAmount: Number(inv.totalAmount) || 0,
        });

        h2List.push(`• *${cName}* (${newNo}) — ${totalFmt} *(Baru dibuat)*\n  Periode: ${newAwal} s/d ${newAkhir}\n  Link: ${appUrl}/?invoice=${newDoc.$id}`);
      }
    }

    // Invoice bulan lalu yang masuk masa tenggang (belum lunas & sudah lewat atau di bulan lalu)
    const isLastMonth = akhir.getFullYear() === lastMonth.getFullYear() && akhir.getMonth() === lastMonth.getMonth();
    if ((isLastMonth || diffDays < 0) && String(inv.paymentStatus || '').toLowerCase() !== 'paid') {
      graceList.push(`• *${inv.NoInvoice}* | ${cName} | ${totalFmt} (Akhir: ${noteObj.rental.akhir}, Status: ${inv.paymentStatus || 'pending'})`);
    }
  }

  const parts = ['📋 *LAPORAN SEWA TERDEKAT & MASA TENGGANG*'];
  parts.push('');
  parts.push('*1. Invoice Baru Bulan Ini (H-2 Jatuh Tempo):*');
  parts.push(h2List.length > 0 ? h2List.join('\n') : '_Tidak ada sewa yang H-2 hari ini._');
  parts.push('');
  parts.push('*2. Invoice Bulan Lalu / Masa Tenggang (Belum Lunas):*');
  parts.push(graceList.length > 0 ? graceList.join('\n') : '_Tidak ada invoice masa tenggang._');

  return parts.join('\n');
}

async function generateInvoicePdfBuffer(docData, items) {
  const doc = new jsPDF({ unit: 'mm', format: 'a4', compress: true });
  const fmtRp = (n) => 'Rp ' + (Number(n) || 0).toLocaleString('id-ID');

  // 1. Logo
  try {
    const logoPath = path.join(process.cwd(), 'public', 'logo.png');
    if (fs.existsSync(logoPath)) {
      const logoB64 = fs.readFileSync(logoPath).toString('base64');
      doc.addImage(`data:image/png;base64,${logoB64}`, 'PNG', 15, 12, 22, 22);
    }
  } catch {}

  // 2. Header
  doc.setFontSize(16);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(15, 23, 42);
  doc.text('CV PUTRA BANUA MANDIRI', 42, 20);
  doc.setFontSize(9);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(100, 116, 139);
  doc.text('General Contractor, Supplier & Marine Services', 42, 25);

  doc.setFontSize(18);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(37, 99, 235);
  doc.text('INVOICE', 195, 22, { align: 'right' });

  doc.setDrawColor(226, 232, 240);
  doc.line(15, 38, 195, 38);

  // 3. Metadata
  doc.setFontSize(9.5);
  doc.setTextColor(30, 41, 59);
  const clientName = Array.isArray(docData.clientName) ? docData.clientName[0] : (docData.clientName || '-');
  doc.setFont('helvetica', 'bold');
  doc.text('Kepada Yth:', 15, 46);
  doc.setFont('helvetica', 'normal');
  doc.text(clientName, 15, 51);
  doc.text(String(docData.clientAddress || '-').slice(0, 70), 15, 56);

  doc.text(`No. Invoice : ${docData.NoInvoice}`, 125, 46);
  doc.text(`Tanggal     : ${String(docData.date || '').split('T')[0]}`, 125, 51);
  doc.text(`No. PO      : ${docData.noPo || '-'}`, 125, 56);
  doc.text(`Site        : ${docData.site || '-'}`, 125, 61);

  // 4. Table with autoTable
  const tableBody = items.map((item, idx) => {
    const qty = Number(item.qty) || 1;
    const price = Number(item.price) || 0;
    return [
      String(idx + 1),
      String(item.name || '-'),
      String(qty),
      fmtRp(price),
      fmtRp(qty * price),
    ];
  });

  autoTable(doc, {
    startY: 68,
    head: [['No', 'Deskripsi / Item', 'Qty', 'Harga Satuan', 'Subtotal']],
    body: tableBody,
    theme: 'grid',
    headStyles: { fillColor: [37, 99, 235], textColor: 255, fontStyle: 'bold', fontSize: 9 },
    bodyStyles: { fontSize: 9, textColor: [30, 41, 59] },
    columnStyles: {
      0: { halign: 'center', cellWidth: 12 },
      2: { halign: 'center', cellWidth: 16 },
      3: { halign: 'right', cellWidth: 36 },
      4: { halign: 'right', cellWidth: 38 },
    },
    margin: { left: 15, right: 15 },
  });

  const finalY = (doc.lastAutoTable?.finalY || 120) + 8;

  // 5. Total & QR Code
  doc.setFontSize(11);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(15, 23, 42);
  doc.text(`TOTAL AKHIR: ${fmtRp(docData.totalAmount)}`, 195, finalY, { align: 'right' });

  try {
    const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://invoice-pbm.vercel.app';
    const verifyUrl = `${appUrl}/verify.html?id=${docData.$id || docData.invoiceId || ''}`;
    const qrDataUrl = await QRCode.toDataURL(verifyUrl, { width: 120, margin: 1 });
    doc.addImage(qrDataUrl, 'PNG', 15, finalY + 4, 24, 24);
    doc.setFontSize(7.5);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(100, 116, 139);
    doc.text('Scan untuk verifikasi keaslian', 15, finalY + 31);
  } catch {}

  doc.setFontSize(9);
  doc.setTextColor(30, 41, 59);
  doc.text('Hormat Kami,', 165, finalY + 12, { align: 'center' });
  doc.setFont('helvetica', 'bold');
  doc.text('CV PUTRA BANUA MANDIRI', 165, finalY + 30, { align: 'center' });

  return Buffer.from(doc.output('arraybuffer'));
}

async function sendWhatsAppDocument(phoneNumberId, waToken, to, pdfBuffer, filename, caption) {
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('file', new Blob([pdfBuffer], { type: 'application/pdf' }), filename);

  const uploadRes = await fetch(`https://graph.facebook.com/${GRAPH_API_VERSION}/${phoneNumberId}/media`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${waToken}` },
    body: form,
  });

  if (!uploadRes.ok) {
    const err = await uploadRes.text();
    throw new Error(`Gagal upload media PDF ke WA: ${err}`);
  }
  const { id: mediaId } = await uploadRes.json();

  const msgRes = await fetch(`https://graph.facebook.com/${GRAPH_API_VERSION}/${phoneNumberId}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${waToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to,
      type: 'document',
      document: {
        id: mediaId,
        filename,
        caption,
      },
    }),
  });

  if (!msgRes.ok) {
    const errText = await msgRes.text();
    console.error('[WA Webhook] Gagal kirim dokumen WA:', errText);
  }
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
