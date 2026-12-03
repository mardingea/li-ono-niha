import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const pdf = require('pdf-parse');

dotenv.config();

const rawKeys = process.env.GROQ_API_KEYS || process.env.GROQ_API_KEY || '';
const apiKeys = rawKeys.split(',').map((k) => k.trim()).filter(Boolean);

if (apiKeys.length === 0) {
  console.error('GROQ_API_KEYS tidak ditemukan di file .env!');
  process.exit(1);
}

let keyIndex = 0;
let modelAktif = '';
const jeda = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function cariModelGroq(apiKey) {
  const res = await fetch('https://api.groq.com/openai/v1/models', {
    headers: { 'Authorization': `Bearer ${apiKey}` }
  });
  if (!res.ok) {
    throw new Error(`Gagal ambil daftar model Groq (${res.status})`);
  }
  const data = await res.json();
  const semuaModel = (data.data || []).map((m) => m.id);

  const modelChat = semuaModel.filter((id) => {
    const l = id.toLowerCase();
    return (
      !l.includes('whisper') &&
      !l.includes('tts') &&
      !l.includes('guard') &&
      !l.includes('safeguard') &&
      !l.includes('embed')
    );
  });

  const urutanPrioritas = [
    (id) => id.includes('70b'),
    (id) => id.includes('llama-4') || id.includes('llama-3.3') || id.includes('llama-3.1'),
    (id) => id.includes('qwen') || id.includes('gpt-oss') || id.includes('deepseek'),
    (id) => id.includes('8b') || id.includes('instant')
  ];

  for (const aturan of urutanPrioritas) {
    const cocok = modelChat.find(aturan);
    if (cocok) return cocok;
  }

  if (modelChat.length > 0) return modelChat[0];
  throw new Error('Tidak ada model chat aktif di akun Groq kamu.');
}

async function bacaTeksPDF(filePath) {
  const dataBuffer = fs.readFileSync(filePath);

  if (typeof pdf === 'function') {
    const res = await pdf(dataBuffer);
    return res.text || '';
  }
  if (typeof pdf?.default === 'function') {
    const res = await pdf.default(dataBuffer);
    return res.text || '';
  }
  if (typeof pdf?.PDFParse === 'function') {
    const parser = new pdf.PDFParse({ data: new Uint8Array(dataBuffer) });
    const res = await parser.getText();
    if (typeof parser.destroy === 'function') await parser.destroy();
    return res.text || '';
  }

  throw new Error('Format pdf-parse tidak dikenali.');
}

async function panggilGroq(prompt) {
  for (let percobaan = 0; percobaan < apiKeys.length; percobaan++) {
    const currentKey = apiKeys[keyIndex];
    keyIndex = (keyIndex + 1) % apiKeys.length;

    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${currentKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: modelAktif,
        temperature: 0.1,
        messages: [
          {
            role: 'system',
            content: 'Kamu adalah ekstraktor data kamus Bahasa Nias - Indonesia. Ekstrak semua kosakata dan contoh kalimat secara akurat tanpa mengarang. Balas HANYA dengan JSON object valid tanpa markdown atau penjelasan.'
          },
          { role: 'user', content: prompt }
        ]
      })
    });

    if (res.status === 429) {
      console.warn('Rate limit kena di key ini, pindah ke key berikutnya...');
      await jeda(2000);
      continue;
    }

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Groq HTTP ${res.status}: ${errText}`);
    }

    const json = await res.json();
    const mentah = json.choices?.[0]?.message?.content || '{"data":[]}';
    const tanpaThink = mentah.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    const cocokJson = tanpaThink.match(/\{[\s\S]*\}/);
    const parsed = JSON.parse(cocokJson ? cocokJson[0] : '{"data":[]}');
    return Array.isArray(parsed.data) ? parsed.data : [];
  }

  throw new Error('Semua GROQ_API_KEYS kena rate limit sementara. Tunggu 1 menit lalu coba lagi.');
}

function simpanKeCSV(dataArray, filePath) {
  const headers = ['indonesia', 'nias', 'wilayah', 'kelas_kata', 'pelafalan', 'contoh', 'sumber'];
  const escapeCSV = (val) => `"${String(val || '').replace(/"/g, '""')}"`;
  const lines = [headers.join(',')];

  for (const row of dataArray) {
    lines.push(headers.map((h) => escapeCSV(row[h])).join(','));
  }

  fs.writeFileSync(filePath, '\uFEFF' + lines.join('\n'), 'utf-8');
}

async function prosesSemuaPDF() {
  modelAktif = await cariModelGroq(apiKeys[0]);
  console.log(`Menggunakan model aktif Groq: ${modelAktif}`);

  const folderMentah = './dokumen_mentah';
  const targetJSON = './data/kamus_terverifikasi.json';
  const targetCSV = './dataset_nias_siap_import.csv';

  if (!fs.existsSync('./data')) fs.mkdirSync('./data');
  if (!fs.existsSync(targetJSON)) fs.writeFileSync(targetJSON, '[]', 'utf-8');

  const daftarPDF = fs
    .readdirSync(folderMentah)
    .filter((f) => f.toLowerCase().endsWith('.pdf'))
    .sort((a, b) => fs.statSync(path.join(folderMentah, a)).size - fs.statSync(path.join(folderMentah, b)).size);

  if (daftarPDF.length === 0) {
    console.error('Tidak ada file .pdf di folder dokumen_mentah.');
    return;
  }

  let dataTersimpan = JSON.parse(fs.readFileSync(targetJSON, 'utf-8'));
  const sudahAda = new Set(
    dataTersimpan.map((item) => `${(item.indonesia || '').toLowerCase()}|${(item.nias || '').toLowerCase()}`)
  );

  for (const namaFile of daftarPDF) {
    const filePath = path.join(folderMentah, namaFile);
    console.log(`\n=== Membaca: ${namaFile} ===`);

    const teksLengkap = (await bacaTeksPDF(filePath)).trim();

    if (teksLengkap.length < 50) {
      console.warn(`Lewati ${namaFile}: file hasil scan gambar (butuh OCR).`);
      continue;
    }

    const ukuranPotongan = 7000;
    const totalBagian = Math.ceil(teksLengkap.length / ukuranPotongan);
    console.log(`Teks terbaca: ${teksLengkap.length} karakter (${totalBagian} bagian)`);

    for (let i = 0; i < totalBagian; i++) {
      const potongan = teksLengkap.slice(i * ukuranPotongan, (i + 1) * ukuranPotongan);
      console.log(`[${namaFile}] Bagian ${i + 1}/${totalBagian}...`);

      const promptKamus = `
        Ekstrak seluruh pasangan kosakata Bahasa Indonesia dan Bahasa Nias dari teks kamus/daftar kata berikut.
        Pertahankan huruf asli 'ö', 'ŵ', dan tanda petik glotal (').
        Jika ada contoh kalimat di teks, masukkan ke kolom "contoh" (jika tidak ada, buat 1 contoh kalimat pendek yang natural jika yakin, atau kosongkan).
        Keluarkan JSON object persis dengan struktur ini:
        {
          "data": [
            {
              "indonesia": "arti bahasa indonesia",
              "nias": "kata bahasa nias",
              "wilayah": "Umum",
              "kelas_kata": "nomina/verba/adjektiva/frasa",
              "pelafalan": "cara baca atau kosongkan",
              "contoh": "contoh kalimat bahasa nias",
              "sumber": "${namaFile.replace('.pdf', '')}"
            }
          ]
        }
        Teks:
        ${potongan}
      `;

      try {
        const hasil = await panggilGroq(promptKamus);
        let baru = 0;

        for (const item of hasil) {
          const indo = (item.indonesia || '').trim();
          const nias = (item.nias || '').trim();
          if (!indo || !nias) continue;

          const kunci = `${indo.toLowerCase()}|${nias.toLowerCase()}`;
          if (sudahAda.has(kunci)) continue;

          sudahAda.add(kunci);
          dataTersimpan.push({
            id: `KAMUS-${Date.now()}-${dataTersimpan.length}`,
            indonesia: indo,
            nias: nias,
            wilayah: item.wilayah || 'Umum',
            kelas_kata: item.kelas_kata || '',
            pelafalan: item.pelafalan || '',
            contoh: item.contoh || '',
            sumber: item.sumber || namaFile.replace('.pdf', '')
          });
          baru++;
        }

        fs.writeFileSync(targetJSON, JSON.stringify(dataTersimpan, null, 2), 'utf-8');
        simpanKeCSV(dataTersimpan, targetCSV);
        console.log(`+${baru} entri baru -> Total terkumpul: ${dataTersimpan.length} kata`);

        await jeda(2500);
      } catch (err) {
        console.error(`Error bagian ${i + 1}:`, err.message);
      }
    }
  }

  console.log(`\nSELESAI! Total ${dataTersimpan.length} entri tersimpan di:`);
  console.log(`- JSON: ${targetJSON}`);
  console.log(`- CSV : ${targetCSV}`);
}

prosesSemuaPDF();