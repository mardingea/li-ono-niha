import fs from 'fs';
import dotenv from 'dotenv';

dotenv.config();

const rawKeys = process.env.GROQ_API_KEYS || process.env.GROQ_API_KEY || '';
const apiKeys = rawKeys.split(',').map((k) => k.trim()).filter(Boolean);

if (apiKeys.length === 0) {
  console.error('GROQ_API_KEYS tidak ditemukan di file .env!');
  process.exit(1);
}

let keyIndex = 0;
const jeda = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function ambilKataWiktionary(baseUrl, kategori, maxKata = 1500) {
  const hasil = [];
  let cmcontinue = '';

  while (hasil.length < maxKata) {
    const url = `${baseUrl}?action=query&list=categorymembers&cmtitle=${encodeURIComponent(kategori)}&cmlimit=500&cmnamespace=0&format=json${cmcontinue ? `&cmcontinue=${encodeURIComponent(cmcontinue)}` : ''}`;
    const res = await fetch(url, {
      headers: { 'User-Agent': 'LiOnoNihaBot/1.0' }
    });
    if (!res.ok) break;

    const data = await res.json();
    const members = data.query?.categorymembers || [];
    for (const m of members) {
      if (m.title && !m.title.includes(':') && m.title.length >= 2) {
        hasil.push(m.title.trim());
      }
    }

    cmcontinue = data.continue?.cmcontinue || '';
    if (!cmcontinue) break;
  }

  return hasil;
}

async function prosesBatchGroq(daftarKata) {
  const prompt = `
    Kamu adalah ahli bahasa Nias - Indonesia.
    Diberikan daftar kosakata Bahasa Nias berikut:
    ${JSON.stringify(daftarKata)}

    Tugasmu:
    1. Berikan terjemahan Bahasa Indonesia yang akurat, kelas kata, pelafalan, dan 1 contoh kalimat Bahasa Nias yang natural untuk setiap kata yang kamu yakini artinya.
    2. Jika ada kata yang tidak kamu ketahui secara pasti artinya, JANGAN mengarang—lewati saja kata tersebut.
    3. Pertahankan ejaan asli 'ö', 'ŵ', dan tanda petik glotal (').

    Keluarkan HANYA JSON object valid dengan format:
    {
      "data": [
        {
          "indonesia": "arti bahasa indonesia",
          "nias": "kata bahasa nias",
          "wilayah": "Umum",
          "kelas_kata": "nomina/verba/adjektiva/frasa",
          "pelafalan": "cara baca",
          "contoh": "contoh kalimat bahasa nias",
          "sumber": "Korpus Wiktionary Li Niha"
        }
      ]
    }
  `;

  for (let i = 0; i < apiKeys.length; i++) {
    const currentKey = apiKeys[keyIndex];
    keyIndex = (keyIndex + 1) % apiKeys.length;

    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${currentKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: 'llama-3.3-70b-versatile',
        temperature: 0.1,
        response_format: { type: 'json_object' },
        messages: [{ role: 'user', content: prompt }]
      })
    });

    if (res.status === 429) {
      await jeda(2000);
      continue;
    }

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }

    const json = await res.json();
    const parsed = JSON.parse(json.choices?.[0]?.message?.content || '{"data":[]}');
    return Array.isArray(parsed.data) ? parsed.data : [];
  }

  throw new Error('Semua API key terkena rate limit sementara.');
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

async function main() {
  console.log('Mengambil daftar kosakata Bahasa Nias dari Wiktionary...');
  const kataEn = await ambilKataWiktionary('https://en.wiktionary.org/w/api.php', 'Category:Nias_lemmas', 2000);
  const kataId = await ambilKataWiktionary('https://id.wiktionary.org/w/api.php', 'Kategori:Bahasa_Nias', 2000);

  const unik = [...new Set([...kataId, ...kataEn])];
  console.log(`Ditemukan ${unik.length} lema Bahasa Nias.`);

  if (!fs.existsSync('./data')) fs.mkdirSync('./data');
  const jsonTarget = './data/kamus_terverifikasi.json';
  const csvTarget = './dataset_nias_siap_import.csv';

  let tersimpan = fs.existsSync(jsonTarget)
    ? JSON.parse(fs.readFileSync(jsonTarget, 'utf-8'))
    : [];

  const sudahAda = new Set(tersimpan.map((x) => (x.nias || '').toLowerCase()));
  const belumDiproses = unik.filter((k) => !sudahAda.has(k.toLowerCase()));

  const ukuranBatch = 35;
  for (let i = 0; i < belumDiproses.length; i += ukuranBatch) {
    const batch = belumDiproses.slice(i, i + ukuranBatch);
    console.log(`Memproses batch ${Math.floor(i / ukuranBatch) + 1} (${batch.length} kata)...`);

    try {
      const hasil = await prosesBatchGroq(batch);
      for (const item of hasil) {
        if (!item.indonesia || !item.nias) continue;
        if (sudahAda.has(item.nias.toLowerCase())) continue;

        sudahAda.add(item.nias.toLowerCase());
        tersimpan.push({
          id: `KAMUS-${Date.now()}-${tersimpan.length}`,
          ...item
        });
      }

      fs.writeFileSync(jsonTarget, JSON.stringify(tersimpan, null, 2), 'utf-8');
      simpanKeCSV(tersimpan, csvTarget);
      console.log(`Total tersimpan: ${tersimpan.length} entri`);
      await jeda(2000);
    } catch (err) {
      console.error('Gagal pada batch ini:', err.message);
    }
  }

  console.log(`Selesai! File siap impor tersedia di ${jsonTarget} dan ${csvTarget}`);
}

main();