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

    // Handle perintah teks: laporan rekap PDF atau cek invoice sewa terdekat
    if (message.type === 'text') {
      const textBody = (message.text?.body || '').toLowerCase();
      if (/laporan|rekap/.test(textBody)) {
        const { pdfBuffer, filename, caption } = await handleGenerateRecapReport(textBody);
        await sendWhatsAppDocument(phoneNumberId, waToken, from, pdfBuffer, filename);
        await sendWhatsAppText(phoneNumberId, waToken, from, caption);
        return NextResponse.json({ status: 'sent_recap' }, { status: 200 });
      }
      if (/cek|sewa|terdekat|jatuh tempo|masa tenggang|tagihan/.test(textBody)) {
        const reply = await handleCheckRentalInvoices();
        await sendWhatsAppText(phoneNumberId, waToken, from, reply);
        return NextResponse.json({ status: 'checked_rental' }, { status: 200 });
      }
      await sendWhatsAppText(
        phoneNumberId,
        waToken,
        from,
        'Kirim file *PDF* untuk buat invoice otomatis, ketik *"cek sewa terdekat"* untuk cek jatuh tempo H-2, atau ketik *"laporan rekap"* untuk mengunduh laporan PDF.'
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
      const caption = buildWaCaption(existingDoc, existingItems, `ℹ️ *Invoice dengan No. PO ${poNumber} sudah ada!*`);

      const pdfOutBuffer = await generateInvoicePdfBuffer(existingDoc, existingItems);
      const safeFilename = buildPdfFilename(existingDoc);
      await sendWhatsAppDocument(phoneNumberId, waToken, from, pdfOutBuffer, safeFilename);
      await sendWhatsAppText(phoneNumberId, waToken, from, caption);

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
    const caption = buildWaCaption(docData, cleanItems, '✅ *Invoice Berhasil Dibuat!*');

    const pdfOutBuffer = await generateInvoicePdfBuffer({ ...docData, $id: savedDoc.$id }, cleanItems);
    const safeFilename = buildPdfFilename(docData);
    await sendWhatsAppDocument(phoneNumberId, waToken, from, pdfOutBuffer, safeFilename);
    await sendWhatsAppText(phoneNumberId, waToken, from, caption);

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
  const candidateModels = ['gemini-2.5-flash', 'gemini-flash-latest', 'gemini-2.0-flash'];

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

  let lastErr;
  for (const modelName of candidateModels) {
    try {
      const model = genAI.getGenerativeModel({
        model: modelName,
        generationConfig: {
          responseMimeType: 'application/json',
          temperature: 0,
          maxOutputTokens: 4096,
        },
      });
      const result = await model.generateContent([
        { inlineData: { mimeType: 'application/pdf', data: base64Data } },
        prompt,
      ]);
      return JSON.parse(result.response.text());
    } catch (err) {
      lastErr = err;
      console.warn(`[WA Webhook] Model ${modelName} gagal:`, err?.message || err);
    }
  }
  throw lastErr;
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

async function handleGenerateRecapReport(textBody = '') {
  const client = new Client()
    .setEndpoint(process.env.NEXT_PUBLIC_APPWRITE_ENDPOINT || 'https://cloud.appwrite.io/v1')
    .setProject(process.env.NEXT_PUBLIC_APPWRITE_PROJECT_ID || '');
  const databases = new Databases(client);
  const dbId = process.env.NEXT_PUBLIC_APPWRITE_DATABASE_ID || '';
  const colId = process.env.NEXT_PUBLIC_APPWRITE_COLLECTION_ID || '';

  let allDocs = [];
  let lastId = null;
  while (true) {
    const q = [Query.orderDesc('$createdAt'), Query.limit(100)];
    if (lastId) q.push(Query.cursorAfter(lastId));
    const res = await databases.listDocuments(dbId, colId, q);
    const batch = res.documents || [];
    allDocs = allDocs.concat(batch);
    if (batch.length < 100) break;
    lastId = batch[batch.length - 1].$id;
  }

  const now = new Date();
  let cutoffDate = null;
  let rangeLabel = 'Semua Waktu';
  if (/minggu|pekan|7\s*hari/.test(textBody)) {
    cutoffDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 7);
    rangeLabel = '7 Hari Terakhir (Mingguan)';
  } else if (/6\s*bulan/.test(textBody)) {
    cutoffDate = new Date(now.getFullYear(), now.getMonth() - 6, now.getDate());
    rangeLabel = '6 Bulan Terakhir';
  } else if (/3\s*bulan/.test(textBody)) {
    cutoffDate = new Date(now.getFullYear(), now.getMonth() - 3, now.getDate());
    rangeLabel = '3 Bulan Terakhir';
  } else if (/tahun|12\s*bulan/.test(textBody)) {
    cutoffDate = new Date(now.getFullYear() - 1, now.getMonth(), now.getDate());
    rangeLabel = '1 Tahun Terakhir';
  } else if (/bulan/.test(textBody)) {
    cutoffDate = new Date(now.getFullYear(), now.getMonth(), 1);
    rangeLabel = 'Bulan Ini';
  }

  const docs = cutoffDate
    ? allDocs.filter(inv => new Date(inv.date || inv.$createdAt || 0) >= cutoffDate)
    : allDocs;

  const fmtRp = (n) => 'Rp ' + (Number(n) || 0).toLocaleString('id-ID');
  let totalOmset = 0, normalTotal = 0, rentalTotal = 0, normalCount = 0, rentalCount = 0;
  let depositRefundTotal = 0, depositRefundCount = 0;
  const clientTotals = {}, rentalClientTotals = {}, monthlySummary = {}, itemTotals = {}, siteTotals = {}, fleetTotals = {};

  const addGrouped = (map, rawKey, qtyDelta, totalDelta, countDelta = 1) => {
    const clean = String(rawKey || '').trim().replace(/\s+/g, ' ');
    if (!clean) return;
    const norm = clean.toUpperCase();
    if (!map[norm]) map[norm] = { label: clean, qty: 0, total: 0, count: 0 };
    map[norm].qty += qtyDelta;
    map[norm].total += totalDelta;
    map[norm].count += countDelta;
  };

  docs.forEach(inv => {
    const amount = Number(inv.totalAmount) || 0;
    const invDate = new Date(inv.date || inv.$createdAt || Date.now());
    const cName = Array.isArray(inv.clientName) ? inv.clientName[0] : (inv.clientName || 'Tidak Diketahui');
    totalOmset += amount;

    let isRental = false, parsedItems = [], tbArr = [], bgArr = [];
    try {
      const data = typeof inv.items === 'string' ? JSON.parse(inv.items) : inv.items;
      const noteData = inv.note ? (typeof inv.note === 'string' ? JSON.parse(inv.note) : inv.note) : null;
      isRental = (noteData && noteData.type === 'rental') || (data && data.type === 'rental') || (inv.NoInvoice && String(inv.NoInvoice).toUpperCase().startsWith('SW'));
      parsedItems = Array.isArray(data) ? data : (Array.isArray(data?.itemList) ? data.itemList : []);
      tbArr = inv.tb ? (typeof inv.tb === 'string' ? JSON.parse(inv.tb) : inv.tb) : [];
      bgArr = inv.bg ? (typeof inv.bg === 'string' ? JSON.parse(inv.bg) : inv.bg) : [];
    } catch {}

    if (isRental) { rentalCount++; rentalTotal += amount; } else { normalCount++; normalTotal += amount; }

    const siteName = String(inv.site || '').trim();
    if (siteName && siteName !== '-' && siteName.toUpperCase() !== 'NO-ENTRY') addGrouped(siteTotals, siteName, 0, amount, 1);

    parsedItems.forEach((it, idx) => {
      const name = String(it?.name || '').trim();
      if (!name) return;
      const qty = Number(it.qty) || 1;
      const price = Number(it.price) || 0;
      const sub = qty * price;
      addGrouped(itemTotals, name, qty, sub, 1);
      if (name.toUpperCase().includes('UANG JAMINAN') || price < 0) {
        depositRefundTotal += Math.abs(sub);
        depositRefundCount += 1;
      }
      const tb = String(tbArr[idx] || it.tb || '').trim();
      const bg = String(bgArr[idx] || it.bg || '').trim();
      const fleetKey = [tb, bg].filter(x => x && x !== '-' && x.toUpperCase() !== 'NO-ENTRY').join(' / ');
      if (fleetKey) addGrouped(fleetTotals, fleetKey, 0, sub, 1);
    });

    addGrouped(clientTotals, cName, 0, amount, 1);
    if (isRental) {
      addGrouped(rentalClientTotals, cName, 0, amount, 1);
      const normClient = String(cName || '').trim().replace(/\s+/g, ' ').toUpperCase();
      if (normClient && rentalClientTotals[normClient]) {
        if (!rentalClientTotals[normClient].periods) rentalClientTotals[normClient].periods = [];
        try {
          const noteData = inv.note ? (typeof inv.note === 'string' ? JSON.parse(inv.note) : inv.note) : null;
          if (noteData?.rental?.awal && noteData?.rental?.akhir) {
            const pStr = `${noteData.rental.awal} s/d ${noteData.rental.akhir}`;
            if (!rentalClientTotals[normClient].periods.includes(pStr)) {
              rentalClientTotals[normClient].periods.push(pStr);
            }
          }
        } catch {}
      }
    }

    const monthKey = `${invDate.getFullYear()}-${String(invDate.getMonth() + 1).padStart(2, '0')}`;
    if (!monthlySummary[monthKey]) {
      monthlySummary[monthKey] = { label: invDate.toLocaleDateString('id-ID', { month: 'long', year: 'numeric' }), total: 0, normal: 0, rental: 0, count: 0 };
    }
    monthlySummary[monthKey].total += amount;
    monthlySummary[monthKey].count += 1;
    if (isRental) monthlySummary[monthKey].rental += amount; else monthlySummary[monthKey].normal += amount;
  });

  const doc = new jsPDF({ unit: 'mm', format: 'a4', compress: true });
  let startX = 15;
  try {
    const logoPath = path.join(process.cwd(), 'public', 'logo.png');
    if (fs.existsSync(logoPath)) {
      const logoBuf = fs.readFileSync(logoPath);
      let aspect = 1;
      if (logoBuf.length >= 24 && logoBuf.toString('ascii', 12, 16) === 'IHDR') {
        const w = logoBuf.readUInt32BE(16), h = logoBuf.readUInt32BE(20);
        if (w > 0 && h > 0) aspect = w / h;
      }
      let logoH = 22, logoW = logoH * aspect;
      if (logoW > 42) { logoW = 42; logoH = logoW / aspect; }
      doc.addImage(`data:image/png;base64,${logoBuf.toString('base64')}`, 'PNG', 15, 8 + (24 - logoH) / 2, logoW, logoH);
      startX = 15 + logoW + 8;
    }
  } catch {}

  doc.setFont('helvetica', 'bold'); doc.setFontSize(14); doc.setTextColor(30, 41, 59);
  doc.text('CV. PUTRA BANUA MANDIRI', startX, 14);
  doc.setFontSize(8); doc.setFont('helvetica', 'bold'); doc.setTextColor(79, 70, 229);
  doc.text('GENERAL KONTRAKTOR BARANG DAN JASA', startX, 19);
  doc.setFontSize(7.5); doc.setFont('helvetica', 'normal'); doc.setTextColor(100, 116, 139);
  doc.text('JL. PENASTANI RT.001/RW.001, DS. BAKTI, KEC. BATU BENAWA, KAB. HULU SUNGAI TENGAH, KALIMANTAN SELATAN', startX, 23.5);
  doc.text('REKAPITULASI ANALITULASI ANALITIK & LAPORAN KEUANGAN BISNIS'.replace('REKAPITULASI ANALITULASI ', 'REKAPITULASI '), startX, 29);
  doc.setDrawColor(226, 232, 240); doc.setLineWidth(0.5); doc.line(15, 34, 195, 34);

  const dateStr = now.toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' });
  doc.setFillColor(248, 250, 252); doc.roundedRect(15, 36, 180, 26, 3, 3, 'F');
  doc.setFontSize(9); doc.setFont('helvetica', 'bold'); doc.setTextColor(79, 70, 229);
  doc.text('RINGKASAN EKSEKUTIF', 20, 43);
  doc.setFont('helvetica', 'normal'); doc.setTextColor(71, 85, 105);
  doc.text(`Tanggal Dicetak: ${dateStr}`, 20, 50);
  doc.text(`Periode Data: ${rangeLabel}`, 20, 57);
  doc.text('Dicetak Oleh: WhatsApp Bot', 110, 43);
  doc.text(`Total Transaksi: ${docs.length} Invoice`, 110, 50);

  const avgPerInv = docs.length > 0 ? Math.round(totalOmset / docs.length) : 0;
  autoTable(doc, {
    startY: 66,
    head: [['Rekapitulasi Keseluruhan & Tipe Invoice', 'Nilai / Nominal', 'Keterangan']],
    body: [
      ['Total Omset Keseluruhan', fmtRp(totalOmset), `${docs.length} total invoice`],
      ['Rekap Invoice Reguler', fmtRp(normalTotal), `${normalCount} invoice reguler`],
      ['Rekap Invoice Sewa', fmtRp(rentalTotal), `${rentalCount} invoice sewa`],
      ['Rata-Rata Nilai per Invoice', fmtRp(avgPerInv), 'Rata-rata transaksi'],
      ['Pengembalian Uang Jaminan', fmtRp(depositRefundTotal), `${depositRefundCount} item pengembalian`],
      ['Total Pelanggan Aktif', `${Object.keys(clientTotals).length} Pelanggan`, 'Mitra bisnis terdaftar']
    ],
    theme: 'striped',
    headStyles: { fillColor: [79, 70, 229], textColor: [255, 255, 255], fontStyle: 'bold' },
    styles: { fontSize: 9, cellPadding: 3 },
  });
  let lastY = doc.lastAutoTable?.finalY || 120;

  const sortedMonthKeys = Object.keys(monthlySummary).sort();
  const monthlyDataArr = sortedMonthKeys.slice().reverse().map((k) => {
    const item = monthlySummary[k];
    const idxAsc = sortedMonthKeys.indexOf(k);
    let momStr = '-';
    if (idxAsc > 0) {
      const prevTotal = monthlySummary[sortedMonthKeys[idxAsc - 1]].total;
      if (prevTotal > 0) {
        const pct = Math.round(((item.total - prevTotal) / prevTotal) * 100);
        momStr = `${pct >= 0 ? '+' : ''}${pct}%`;
      }
    }
    return [item.label, `${item.count} Inv`, fmtRp(item.total), fmtRp(item.normal), fmtRp(item.rental), momStr];
  });

  if (lastY + 45 > 280) { doc.addPage(); lastY = 15; } else { lastY += 10; }
  doc.setFont('helvetica', 'bold'); doc.setFontSize(10); doc.setTextColor(30, 41, 59);
  doc.text('Detail Rekapitulasi per Bulan (Reguler vs Sewa):', 15, lastY);
  autoTable(doc, {
    startY: lastY + 4,
    head: [['Bulan / Tahun', 'Jumlah', 'Total Omset', 'Invoice Reguler', 'Invoice Sewa', 'MoM']],
    body: monthlyDataArr,
    theme: 'grid',
    headStyles: { fillColor: [15, 23, 42], textColor: [255, 255, 255], fontStyle: 'bold' },
    styles: { fontSize: 8, cellPadding: 3 },
  });
  lastY = doc.lastAutoTable?.finalY || lastY + 50;

  const addSectionTable = (title, head, body, fillColor) => {
    if (!body || body.length === 0) return;
    if (lastY + 45 > 280) { doc.addPage(); lastY = 15; } else { lastY += 10; }
    doc.setFont('helvetica', 'bold'); doc.setFontSize(10); doc.setTextColor(30, 41, 59);
    doc.text(title, 15, lastY);
    autoTable(doc, { startY: lastY + 4, head: [head], body, theme: 'striped', headStyles: { fillColor, textColor: [255, 255, 255], fontStyle: 'bold' }, styles: { fontSize: 8.5, cellPadding: 3 } });
    lastY = doc.lastAutoTable?.finalY || lastY + 50;
  };

  addSectionTable('Rekap Semua Barang / Pekerjaan Terjual:', ['No', 'Nama Barang / Pekerjaan', 'Jumlah Terjual', 'Total Nominal'], Object.values(itemTotals).sort((a, b) => b.qty - a.qty).map((d, i) => [String(i + 1), d.label, `${d.qty} Unit`, fmtRp(d.total)]), [37, 99, 235]);
  addSectionTable('Rekapitulasi per Site / Lokasi Proyek:', ['No', 'Nama Site', 'Jumlah Invoice', 'Total Omset'], Object.values(siteTotals).sort((a, b) => b.total - a.total).map((d, i) => [String(i + 1), d.label, `${d.count} Inv`, fmtRp(d.total)]), [14, 116, 144]);
  addSectionTable('Rekapitulasi per Armada (TB / BG):', ['No', 'Armada (TB / BG)', 'Frekuensi', 'Total Nominal'], Object.values(fleetTotals).sort((a, b) => b.total - a.total).map((d, i) => [String(i + 1), d.label, `${d.count}x`, fmtRp(d.total)]), [109, 40, 217]);
  addSectionTable('Rekapitulasi Pelanggan Sewa:', ['No', 'Nama Pelanggan Sewa', 'Periode Sewa', 'Jumlah', 'Total Sewa'], Object.values(rentalClientTotals).sort((a, b) => b.total - a.total).map((d, i) => [String(i + 1), d.label, (d.periods && d.periods.length > 0) ? d.periods.join('\n') : '-', `${d.count} Inv`, fmtRp(d.total)]), [245, 158, 11]);
  addSectionTable('Top 5 Pelanggan Paling Aktif:', ['Nama Pelanggan', 'Jumlah Invoice', 'Total Transaksi'], Object.values(clientTotals).sort((a, b) => b.total - a.total).slice(0, 5).map(d => [d.label, `${d.count} Invoice`, fmtRp(d.total)]), [16, 185, 129]);

  const filename = `Laporan_Rekap_PBM_${now.toISOString().split('T')[0]}.pdf`;
  const caption = `📊 *Laporan Rekapitulasi Bisnis CV. Putra Banua Mandiri*\n• *Periode:* ${rangeLabel}\n• *Total Transaksi:* ${docs.length} Invoice\n• *Total Omset:* ${fmtRp(totalOmset)}\n• *Reguler:* ${normalCount} Inv (${fmtRp(normalTotal)})\n• *Sewa:* ${rentalCount} Inv (${fmtRp(rentalTotal)})`;
  return { pdfBuffer: Buffer.from(doc.output('arraybuffer')), filename, caption };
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
  const threeMonthsAgo = new Date(now.getFullYear(), now.getMonth() - 3, now.getDate());
  const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://invoice-pbm.vercel.app';

  const h2List = [];
  const recentRentals = [];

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

    // Daftar invoice sewa selama 3 bulan terakhir
    const invDate = new Date(inv.date || inv.$createdAt || akhir);
    if (invDate >= threeMonthsAgo || akhir >= threeMonthsAgo) {
      recentRentals.push(
        `• *${inv.NoInvoice}* | ${cName}\n  Periode: ${noteObj.rental.awal || '-'} s/d ${noteObj.rental.akhir} | ${totalFmt} | Status: *${inv.paymentStatus || 'pending'}*`
      );
    }
  }

  const parts = ['📋 *LAPORAN INVOICE SEWA*'];
  parts.push('');
  parts.push('*1. Invoice Baru Bulan Ini (H-2 Jatuh Tempo):*');
  parts.push(h2List.length > 0 ? h2List.join('\n') : '_Tidak ada sewa yang H-2 hari ini._');
  parts.push('');
  parts.push('*2. Daftar Invoice Sewa 3 Bulan Terakhir:*');
  parts.push(recentRentals.length > 0 ? recentRentals.join('\n') : '_Tidak ada invoice sewa dalam 3 bulan terakhir._');

  return parts.join('\n');
}

function buildWaCaption(docData, items, titleLine) {
  const clientName = Array.isArray(docData.clientName) ? docData.clientName[0] : (docData.clientName || '-');
  const dateStr = docData.date ? new Date(docData.date).toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' }) : '-';
  const formattedTotal = new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    minimumFractionDigits: 0,
  }).format(Number(docData.totalAmount) || 0);

  let tbArr = [];
  let bgArr = [];
  try {
    tbArr = docData.tb ? (typeof docData.tb === 'string' ? JSON.parse(docData.tb) : docData.tb) : [];
    bgArr = docData.bg ? (typeof docData.bg === 'string' ? JSON.parse(docData.bg) : docData.bg) : [];
  } catch {}

  const lines = [
    titleLine,
    `• *No. Invoice:* ${docData.NoInvoice || '-'}`,
    `• *Klien:* ${clientName}`,
    `• *Tanggal:* ${dateStr}`,
  ];
  if (docData.site && docData.site !== '-') {
    lines.push(`• *Site:* ${docData.site}`);
  }
  lines.push(`• *Total:* ${formattedTotal}`);

  if (Array.isArray(items) && items.length > 0) {
    lines.push('');
    lines.push('*Rincian Barang/Item:*');
    items.forEach((item, i) => {
      const tb = (tbArr[i] || item.tb || '').trim();
      const bg = (bgArr[i] || item.bg || '').trim();
      const tbbg = [tb, bg].filter(Boolean).join(' / ');
      const tbbgText = tbbg ? ` _(${tbbg})_` : '';
      lines.push(`${i + 1}. ${item.name || '-'} (${item.qty || 1}x)${tbbgText}`);
    });
  }

  return lines.join('\n');
}

function buildPdfFilename(docData) {
  const cName = Array.isArray(docData.clientName) ? docData.clientName[0] : (docData.clientName || 'Klien');
  const safeDate = new Date(docData.date || Date.now()).toLocaleDateString('en-GB').replace(/\//g, '-');
  const safeName = String(cName).replace(/[^a-zA-Z0-9 ]/g, '').trim().replace(/ /g, '_');
  const cleanInv = String(docData.NoInvoice || 'INV').replace(/[^a-zA-Z0-9\-]/g, '');
  return `${cleanInv}-${safeName}-${safeDate}.pdf`;
}

async function generateInvoicePdfBuffer(docData, items) {
  const doc = new jsPDF({ unit: 'mm', format: 'a4', compress: true });

  // === ECO-FRIENDLY PALETTE (sama persis dengan pdf.js) ===
  const ink = [45, 45, 45];
  const headerBg = [255, 255, 255];
  const accentBar = [100, 100, 100];
  const midGray = [120, 120, 120];
  const lineGray = [210, 210, 210];
  const rowAlt = [252, 252, 252];
  const boxBg = [250, 250, 250];
  const darkText = [30, 30, 30];
  const lightFill = [240, 242, 245];

  const pageW = 210;
  const marginL = 15;
  const marginR = 15;
  const fmtRp = (n) => 'Rp ' + (Number(n) || 0).toLocaleString('id-ID');

  // Parse note, tb, bg
  let flags = { showInv: true, showPo: true, showSite: true, showDate: true, showTbBg: true };
  let invType = 'normal';
  let rental = { awal: '', akhir: '' };
  let tbArr = [];
  let bgArr = [];
  let descArr = [];
  let noteText = '';
  try {
    const noteObj = docData.note ? (typeof docData.note === 'string' ? JSON.parse(docData.note) : docData.note) : null;
    const tbColRaw = docData.tb ? (typeof docData.tb === 'string' ? JSON.parse(docData.tb) : docData.tb) : null;
    const bgColRaw = docData.bg ? (typeof docData.bg === 'string' ? JSON.parse(docData.bg) : docData.bg) : null;
    if (noteObj) {
      flags = noteObj.flags || flags;
      invType = noteObj.type || 'normal';
      rental = noteObj.rental || rental;
      tbArr = Array.isArray(tbColRaw) ? tbColRaw : (noteObj.tb || []);
      bgArr = Array.isArray(bgColRaw) ? bgColRaw : (noteObj.bg || []);
      descArr = noteObj.desc || [];
      noteText = noteObj.notes || '';
    }
  } catch {}

  const isRental = invType === 'rental';
  const cNamePDF = Array.isArray(docData.clientName) ? docData.clientName[0] : (docData.clientName || '-');
  const cAddrPDF = docData.clientAddress || '-';
  const invNum = (flags.showInv !== false) ? (docData.NoInvoice || '').toString() : '';
  const invDate = (flags.showDate !== false && docData.date) ? new Date(docData.date).toLocaleDateString('id-ID') : '';

  // HEADER
  doc.setFillColor(...headerBg);
  doc.rect(0, 0, pageW, 40, 'F');
  doc.setDrawColor(...lineGray);
  doc.setLineWidth(0.15);
  doc.line(marginL, 40.5, pageW - marginR, 40.5);

  let logoLoaded = false;
  try {
    const logoPath = path.join(process.cwd(), 'public', 'logo.png');
    if (fs.existsSync(logoPath)) {
      const logoBuf = fs.readFileSync(logoPath);
      const logoB64 = logoBuf.toString('base64');
      let aspect = 1;
      if (logoBuf.length >= 24 && logoBuf.toString('ascii', 12, 16) === 'IHDR') {
        const w = logoBuf.readUInt32BE(16);
        const h = logoBuf.readUInt32BE(20);
        if (w > 0 && h > 0) aspect = w / h;
      }
      let lH = 30;
      let lW = lH * aspect;
      if (lW > 44) {
        lW = 44;
        lH = lW / aspect;
      }
      const lY = 4 + (32 - lH) / 2;
      doc.addImage(`data:image/png;base64,${logoB64}`, 'PNG', marginL, lY, lW, lH);
      logoLoaded = true;
    }
  } catch {}
  if (!logoLoaded) {
    doc.setFillColor(220, 220, 220);
    doc.roundedRect(marginL, 6, 24, 32, 3, 3, 'F');
    doc.setTextColor(...ink);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(11);
    doc.text('PBM', marginL + 12, 22, { align: 'center' });
  }

  const compX = marginL + 35;
  const startY = 12;
  doc.setTextColor(35, 35, 35);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(15);
  doc.text('CV. PUTRA BANUA MANDIRI', compX, startY);

  doc.setTextColor(...accentBar);
  doc.setFontSize(7.5);
  doc.setFont('helvetica', 'bold');
  doc.text('GENERAL KONTRAKTOR BARANG DAN JASA', compX, startY + 5.5);

  doc.setDrawColor(...lineGray);
  doc.setLineWidth(0.1);
  doc.line(compX, startY + 7.5, compX + 50, startY + 7.5);

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7);
  doc.setTextColor(...midGray);
  doc.text('JL. PENASTANI RT.001/RW.001, DS. BAKTI, KEC. BATU BENAWA,', compX, startY + 12);
  doc.text('KAB. HULU SUNGAI TENGAH, KALIMANTAN SELATAN.', compX, startY + 16);

  doc.setFontSize(7.5);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(...ink);
  doc.text('Hubungi:', compX, startY + 24);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(...midGray);
  doc.text('0852-4822-2271   |   wawankaluan@gmail.com', compX + 12, startY + 24);

  // BADGE
  const badgeW = 40;
  const badgeH = 14;
  const badgeX = pageW - marginR - badgeW;
  const badgeY = 6;
  doc.setDrawColor(...ink);
  doc.setLineWidth(0.4);
  doc.roundedRect(badgeX, badgeY, badgeW, badgeH, 2, 2, 'D');
  doc.setFillColor(...lightFill);
  doc.roundedRect(badgeX + 0.5, badgeY + 0.5, badgeW - 1, badgeH - 1, 2, 2, 'F');
  doc.setTextColor(...ink);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(14);
  doc.text('INVOICE', badgeX + (badgeW / 2), badgeY + 9.5, { align: 'center' });

  // CLIENT & INVOICE INFO SECTION
  const secY = 44;
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(7.5);
  doc.setTextColor(...midGray);
  doc.text('KEPADA', marginL, secY + 5);
  doc.setDrawColor(...lineGray);
  doc.setLineWidth(0.2);
  doc.line(marginL, secY + 6.5, marginL + 80, secY + 6.5);

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(12);
  doc.setTextColor(...darkText);
  const nameLines = doc.splitTextToSize(cNamePDF, 95);
  doc.text(nameLines, marginL, secY + 13);

  const addrStartY = secY + 13 + (nameLines.length * 5.5) + 1;
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.5);
  doc.setTextColor(...midGray);
  const addrLines = doc.splitTextToSize(cAddrPDF, 85);
  doc.text(addrLines, marginL, addrStartY);

  const showPo = !isRental && (flags.showPo !== false) && !!docData.noPo && docData.noPo.trim().toUpperCase() !== 'NO-ENTRY' && docData.noPo.trim() !== '' && docData.noPo.trim() !== '-';
  const showSite = !isRental && (flags.showSite !== false) && !!docData.site && docData.site.trim() !== '' && docData.site.trim() !== '-';
  const showRental = isRental && rental.awal && rental.akhir;

  const rowH = 12;
  let boxH = rowH;
  if (showPo) boxH += rowH;
  if (showSite) boxH += rowH;
  if (showRental) boxH += rowH;

  const clientInfoH = 13 + (nameLines.length * 5.5) + (addrLines.length * 4.5);
  const boxX = pageW - marginR - 80;
  const boxY = secY + 1;
  const boxW = 80;

  doc.setFillColor(...boxBg);
  doc.setDrawColor(...lineGray);
  doc.setLineWidth(0.3);
  doc.roundedRect(boxX, boxY, boxW, boxH, 2, 2, 'FD');

  let currentY = boxY;
  if (flags.showDate !== false) {
    doc.line(boxX + boxW / 2, boxY, boxX + boxW / 2, boxY + rowH);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(6.5); doc.setTextColor(...midGray);
    doc.text('NO. INVOICE', boxX + 4, currentY + 4.5);
    doc.text('TANGGAL', boxX + boxW / 2 + 4, currentY + 4.5);
    doc.setFont('helvetica', 'bold'); doc.setFontSize(8.5); doc.setTextColor(...ink);
    doc.text(invNum, boxX + 4, currentY + 9.5);
    doc.text(invDate, boxX + boxW / 2 + 4, currentY + 9.5);
  } else {
    doc.setFont('helvetica', 'normal'); doc.setFontSize(6.5); doc.setTextColor(...midGray);
    doc.text('NO. INVOICE', boxX + 4, currentY + 4.5);
    doc.setFont('helvetica', 'bold'); doc.setFontSize(8.5); doc.setTextColor(...ink);
    doc.text(invNum, boxX + 4, currentY + 9.5);
  }
  currentY += rowH;

  if (showPo) {
    doc.setDrawColor(...lineGray); doc.line(boxX, currentY, boxX + boxW, currentY);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(6.5); doc.setTextColor(...midGray);
    doc.text('NO. PO', boxX + 4, currentY + 4.5);
    doc.setFont('helvetica', 'bold'); doc.setFontSize(8.5); doc.setTextColor(...ink);
    doc.text(doc.splitTextToSize(String(docData.noPo), boxW - 8), boxX + 4, currentY + 9.5);
    currentY += rowH;
  }
  if (showSite) {
    doc.setDrawColor(...lineGray); doc.line(boxX, currentY, boxX + boxW, currentY);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(6.5); doc.setTextColor(...midGray);
    doc.text('SITE', boxX + 4, currentY + 4.5);
    doc.setFont('helvetica', 'bold'); doc.setFontSize(8.5); doc.setTextColor(...ink);
    doc.text(doc.splitTextToSize(String(docData.site), boxW - 8), boxX + 4, currentY + 9.5);
    currentY += rowH;
  }
  if (showRental) {
    doc.setDrawColor(...lineGray); doc.line(boxX, currentY, boxX + boxW, currentY);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(6.5); doc.setTextColor(...midGray);
    doc.text('PERIODE SEWA', boxX + 4, currentY + 4.5);
    doc.setFont('helvetica', 'bold'); doc.setFontSize(8); doc.setTextColor(...ink);
    doc.text(`${new Date(rental.awal).toLocaleDateString('id-ID')} s/d ${new Date(rental.akhir).toLocaleDateString('id-ID')}`, boxX + 4, currentY + 9.5);
  }

  // ITEMS TABLE
  const tableY = secY + Math.max(boxH + 5, clientInfoH + 2);
  const showTbBgCol = isRental || (flags.showTbBg !== false);
  let tHead, tableBody, tColStyles;

  if (showTbBgCol) {
    tHead = [['#', 'Uraian Pekerjaan / Barang', 'Qty', 'Harga Satuan', isRental ? 'Keterangan' : 'TB/BG', 'Subtotal']];
    tableBody = items.map((item, i) => {
      const tbData = tbArr[i] !== undefined ? tbArr[i] : item.tb;
      const bgData = bgArr[i] !== undefined ? bgArr[i] : item.bg;
      const descData = descArr[i] !== undefined ? descArr[i] : item.desc;
      return [
        i + 1,
        item.name,
        item.qty,
        fmtRp(item.price),
        isRental ? (descData || '-') : ((tbData || 'NO-ENTRY') + ' / \n' + (bgData || 'NO-ENTRY')),
        fmtRp((Number(item.qty) || 1) * (Number(item.price) || 0)),
      ];
    });
    tColStyles = {
      0: { cellWidth: 10, halign: 'center' },
      1: { cellWidth: 'auto' },
      2: { cellWidth: 15, halign: 'center' },
      3: { cellWidth: 28, halign: 'right' },
      4: { cellWidth: 34, halign: isRental ? 'left' : 'center' },
      5: { cellWidth: 31, halign: 'right' },
    };
  } else {
    tHead = [['#', 'Uraian Pekerjaan / Barang', 'Qty', 'Harga Satuan', 'Subtotal']];
    tableBody = items.map((item, i) => [
      i + 1,
      item.name,
      item.qty,
      fmtRp(item.price),
      fmtRp((Number(item.qty) || 1) * (Number(item.price) || 0)),
    ]);
    tColStyles = {
      0: { cellWidth: 10, halign: 'center' },
      1: { cellWidth: 'auto' },
      2: { cellWidth: 15, halign: 'center' },
      3: { cellWidth: 32, halign: 'right' },
      4: { cellWidth: 35, halign: 'right' },
    };
  }

  autoTable(doc, {
    startY: tableY,
    head: tHead,
    body: tableBody,
    theme: 'plain',
    headStyles: { fillColor: lightFill, textColor: ink, fontStyle: 'bold', fontSize: 8.5, cellPadding: { top: 5, bottom: 5, left: 4, right: 4 } },
    bodyStyles: { fontSize: 8.5, textColor: ink, cellPadding: { top: 4, bottom: 4, left: 4, right: 4 }, valign: 'middle' },
    alternateRowStyles: { fillColor: rowAlt },
    styles: { lineWidth: 0, overflow: 'linebreak' },
    columnStyles: tColStyles,
    margin: { left: marginL, right: marginR },
  });

  const tableEndY = doc.lastAutoTable.finalY;
  doc.setDrawColor(...lineGray);
  doc.setLineWidth(0.3);
  doc.line(marginL, tableEndY + 1, pageW - marginR, tableEndY + 1);

  let finalY = tableEndY + 8;

  // TOTAL PANEL
  const totalBoxX = pageW - marginR - 80;
  doc.setFillColor(...lightFill);
  doc.setDrawColor(...ink);
  doc.setLineWidth(0.5);
  doc.roundedRect(totalBoxX, finalY, 80, 16, 2, 2, 'FD');
  doc.setTextColor(...ink);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9);
  doc.text('TOTAL TAGIHAN', totalBoxX + 5, finalY + 10);
  doc.setFontSize(12);
  doc.text(fmtRp(docData.totalAmount), totalBoxX + 75, finalY + 10, { align: 'right' });

  // PAYMENT INFO
  const payY = finalY + 4;
  doc.setFont('helvetica', 'bold'); doc.setFontSize(8); doc.setTextColor(...midGray);
  doc.text('METODE PEMBAYARAN', marginL, payY);
  doc.setDrawColor(...lineGray); doc.setLineWidth(0.2);
  doc.line(marginL, payY + 1.5, marginL + 60, payY + 1.5);
  doc.setFont('helvetica', 'normal'); doc.setFontSize(9); doc.setTextColor(...ink);
  doc.text('Bank MANDIRI', marginL, payY + 7);
  doc.setFont('helvetica', 'bold');
  doc.text('9000018394503', marginL, payY + 13);
  doc.setFont('helvetica', 'normal'); doc.setTextColor(...midGray);
  doc.text('a.n. Erwansyah', marginL, payY + 19);

  finalY = payY + 28;

  if (noteText && noteText.trim() !== '') {
    doc.setFont('helvetica', 'bold'); doc.setFontSize(8); doc.setTextColor(...midGray);
    doc.text('CATATAN:', marginL, finalY);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(8.5); doc.setTextColor(...ink);
    const splitNotes = doc.splitTextToSize(noteText, 180);
    doc.text(splitNotes, marginL, finalY + 5);
    finalY += 5 + (splitNotes.length * 4.5) + 8;
  }

  // QR CODE & SIGNATURE
  try {
    const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://invoice-pbm.vercel.app';
    const verifyUrl = `${appUrl}/verify.html?id=${docData.$id || docData.invoiceId || ''}`;
    const qrDataUrl = await QRCode.toDataURL(verifyUrl, { width: 120, margin: 1 });
    doc.addImage(qrDataUrl, 'PNG', marginL, finalY, 22, 22);
    doc.setFontSize(7); doc.setFont('helvetica', 'normal'); doc.setTextColor(...midGray);
    doc.text('Scan untuk verifikasi', marginL, finalY + 26);
  } catch {}

  doc.setFontSize(9); doc.setTextColor(...ink);
  doc.text('Hormat Kami,', pageW - marginR - 25, finalY + 6, { align: 'center' });
  doc.setFont('helvetica', 'bold');
  doc.text('CV. PUTRA BANUA MANDIRI', pageW - marginR - 25, finalY + 24, { align: 'center' });

  // Footer samar
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.5);
  doc.setTextColor(160, 160, 160);
  doc.text(
    'Dokumen ini digenerate otomatis oleh sistem CV. Putra Banua Mandiri · Sah tanpa tanda tangan basah',
    pageW / 2,
    288,
    { align: 'center' }
  );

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
        ...(caption ? { caption } : {}),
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
