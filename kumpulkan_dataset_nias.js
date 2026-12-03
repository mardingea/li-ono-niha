import fs from 'fs';
import dotenv from 'dotenv';

dotenv.config();

const rawKeys = process.env.GROQ_API_KEYS || process.env.GROQ_API_KEY || '';
const apiKeys = rawKeys.split(',').map((k) => k.trim()).filter(Boolean);

if (apiKeys.length === 0) {
  console.error('GROQ_API_KEYS tidak ditemukan di file .env!');
  process.exit(1);
}

const TARGET_TOTAL_ENTRI = 2500;
let keyIndex = 0;
let modelAktif = '';
let dukungReasoningEffort = true;
const jeda = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function cariDanTesModelChat(apiKey) {
  const kandidatCepat = [
    'llama-3.1-8b-instant',
    'meta-llama/llama-4-scout-17b-16e-instruct',
    'llama-3.3-70b-versatile',
    'gemma2-9b-it'
  ];

  // 1. Cek model berkuota token besar terlebih dahulu
  for (const modelId of kandidatCepat) {
    try {
      const tes = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          model: modelId,
          max_tokens: 5,
          messages: [{ role: 'user', content: 'OK' }]
        })
      });
      if (tes.ok) return modelId;
    } catch {
      continue;
    }
  }

  // 2. Fallback otomatis ke daftar model aktif di akun Groq
  const res = await fetch('https://api.groq.com/openai/v1/models', {
    headers: { 'Authorization': `Bearer ${apiKey}` }
  });
  if (!res.ok) throw new Error(`Gagal ambil daftar model Groq (${res.status})`);
  const data = await res.json();
  const ids = (data.data || []).map((m) => m.id);

  const kandidat = ids.filter((id) => {
    const l = id.toLowerCase();
    return (
      !l.includes('whisper') &&
      !l.includes('tts') &&
      !l.includes('orpheus') &&
      !l.includes('canopylabs') &&
      !l.includes('playai') &&
      !l.includes('guard') &&
      !l.includes('safeguard') &&
      !l.includes('embed') &&
      !l.includes('vision')
    );
  });

  for (const modelId of kandidat) {
    try {
      const tes = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          model: modelId,
          max_tokens: 10,
          messages: [{ role: 'user', content: 'OK' }]
        })
      });
      if (tes.ok) return modelId;
    } catch {
      continue;
    }
  }

  throw new Error('Tidak ada model chat Groq yang aktif.');
}

async function ambilKategoriWiktionary(baseUrl, kategori, batas = 2500) {
  const hasil = [];
  let cmcontinue = '';

  while (hasil.length < batas) {
    const url = `${baseUrl}?action=query&list=categorymembers&cmtitle=${encodeURIComponent(kategori)}&cmlimit=500&cmnamespace=0&format=json${cmcontinue ? `&cmcontinue=${encodeURIComponent(cmcontinue)}` : ''}`;
    try {
      const res = await fetch(url, { headers: { 'User-Agent': 'LiOnoNihaCollector/5.0' } });
      if (!res.ok) break;
      const json = await res.json();
      const members = json.query?.categorymembers || [];
      for (const m of members) {
        if (m.title && !m.title.includes(':') && m.title.length >= 2) {
          hasil.push(m.title.trim());
        }
      }
      cmcontinue = json.continue?.cmcontinue || '';
      if (!cmcontinue) break;
    } catch {
      break;
    }
  }
  return hasil;
}

async function ambilSemuaJudulWiki(baseUrl, batas = 3000) {
  const hasil = [];
  let apcontinue = '';

  while (hasil.length < batas) {
    const url = `${baseUrl}?action=query&list=allpages&apnamespace=0&apfilterredir=nonredirects&aplimit=500&format=json${apcontinue ? `&apcontinue=${encodeURIComponent(apcontinue)}` : ''}`;
    try {
      const res = await fetch(url, { headers: { 'User-Agent': 'LiOnoNihaCollector/5.0' } });
      if (!res.ok) break;
      const json = await res.json();
      const pages = json.query?.allpages || [];
      for (const p of pages) {
        if (p.title && !p.title.includes(':') && p.title.length >= 2) {
          hasil.push(p.title.trim());
        }
      }
      apcontinue = json.continue?.apcontinue || '';
      if (!apcontinue) break;
    } catch {
      break;
    }
  }
  return hasil;
}

async function ambilKorpusWikipediaNias(maxHalaman = 3000) {
  const semuaPageId = [];
  let apcontinue = '';

  while (semuaPageId.length < maxHalaman) {
    const url = `https://nia.wikipedia.org/w/api.php?action=query&list=allpages&apnamespace=0&apfilterredir=nonredirects&aplimit=500&format=json${apcontinue ? `&apcontinue=${encodeURIComponent(apcontinue)}` : ''}`;
    try {
      const res = await fetch(url, { headers: { 'User-Agent': 'LiOnoNihaCollector/5.0' } });
      if (!res.ok) break;
      const data = await res.json();
      const pages = data.query?.allpages || [];
      for (const p of pages) {
        semuaPageId.push(p.pageid);
      }
      apcontinue = data.continue?.apcontinue || '';
      if (!apcontinue) break;
    } catch {
      break;
    }
  }

  const kalimatList = [];
  const frekuensiKata = new Map();

  for (let i = 0; i < semuaPageId.length; i += 20) {
    const batchIds = semuaPageId.slice(i, i + 20).join('|');
    const extUrl = `https://nia.wikipedia.org/w/api.php?action=query&prop=extracts&exintro=1&explaintext=1&exlimit=20&pageids=${batchIds}&format=json`;
    try {
      const res = await fetch(extUrl, { headers: { 'User-Agent': 'LiOnoNihaCollector/5.0' } });
      if (!res.ok) continue;
      const json = await res.json();
      const pages = json.query?.pages || {};

      for (const pid of Object.keys(pages)) {
        const teks = pages[pid].extract || '';

        const potonganKalimat = teks
          .split(/[.!?\n]+/)
          .map((s) => s.replace(/\s+/g, ' ').trim())
          .filter(
            (s) =>
              s.split(' ').length >= 3 &&
              s.split(' ').length <= 20 &&
              !/[0-9=<>[\]{}|\\/]/.test(s)
          );
        kalimatList.push(...potonganKalimat);

        const kataToken = teks.toLowerCase().match(/[a-z'öŵ-]{3,18}/g) || [];
        for (const k of kataToken) {
          const bersih = k.replace(/^[-']+|[-']+$/g, '');
          if (bersih.length >= 3 && !bersih.includes('--')) {
            frekuensiKata.set(bersih, (frekuensiKata.get(bersih) || 0) + 1);
          }
        }
      }
    } catch {
      continue;
    }
  }

  const kosakataKorpus = [...frekuensiKata.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([kata]) => kata);

  return {
    kalimatUnik: [...new Set(kalimatList)],
    kosakataKorpus
  };
}

function ekstrakArrayDariJSON(teksMentah) {
  const bersih = teksMentah.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const blokJson = bersih.match(/(\{[\s\S]*\}|\[[\s\S]*\])/);
  if (!blokJson) return [];

  try {
    const parsed = JSON.parse(blokJson[0]);
    if (Array.isArray(parsed)) return parsed;
    if (typeof parsed === 'object' && parsed !== null) {
      for (const val of Object.values(parsed)) {
        if (Array.isArray(val)) return val;
      }
    }
  } catch {
    return [];
  }
  return [];
}

async function terjemahkanBatch(daftarInput, tipe) {
  const prompt =
    tipe === 'kata'
      ? `Terjemahkan daftar kata Bahasa Nias berikut ke Bahasa Indonesia.
Pertahankan ejaan 'ö', 'ŵ', dan tanda glotal (').
Berikan arti Indonesia, kelas kata, pelafalan, dan 1 contoh kalimat pendek Bahasa Nias. Lewati nama orang/tempat asing.
Balas HANYA JSON object persis format ini:
{"data":[{"indonesia":"arti indonesia","nias":"kata nias","wilayah":"Umum","kelas_kata":"nomina/verba/adjektiva/frasa","pelafalan":"cara baca","contoh":"contoh kalimat nias","sumber":"Kamus Korpus Li Niha"}]}

Kata Nias:
${JSON.stringify(daftarInput)}`
      : `Terjemahkan kalimat Bahasa Nias berikut ke Bahasa Indonesia yang natural.
Pertahankan ejaan 'ö', 'ŵ', dan tanda glotal (').
Balas HANYA JSON object persis format ini:
{"data":[{"indonesia":"terjemahan indonesia","nias":"kalimat nias","wilayah":"Umum","kelas_kata":"kalimat","pelafalan":"","contoh":"kalimat nias","sumber":"Korpus Wikipedia Li Niha"}]}

Kalimat Nias:
${JSON.stringify(daftarInput)}`;

  for (let percobaan = 0; percobaan < 8; percobaan++) {
    const currentKey = apiKeys[keyIndex];
    keyIndex = (keyIndex + 1) % apiKeys.length;

    const payload = {
      model: modelAktif,
      temperature: 0.1,
      max_tokens: 4096,
      messages: [
        {
          role: 'system',
          content: 'Kamu leksikografer Bahasa Nias-Indonesia. Keluarkan HANYA JSON object valid dengan kunci "data".'
        },
        { role: 'user', content: prompt }
      ]
    };

    if (dukungReasoningEffort && modelAktif.toLowerCase().includes('qwen')) {
      payload.reasoning_effort = 'none';
    }

    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${currentKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });

    if (res.status === 400 && payload.reasoning_effort) {
      dukungReasoningEffort = false;
      continue;
    }

    if (res.status === 429) {
      const waktuTunggu = apiKeys.length > 1 ? 3000 : 20000;
      console.warn(`Kuota per menit penuh, jeda ${waktuTunggu / 1000} detik...`);
      await jeda(waktuTunggu);
      continue;
    }

    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`HTTP ${res.status}: ${txt.slice(0, 150)}`);
    }

    const json = await res.json();
    const content = json.choices?.[0]?.message?.content || '';
    return ekstrakArrayDariJSON(content);
  }

  throw new Error('Gagal setelah 8 kali percobaan ulang.');
}

function simpanCSV(dataArray, filePath) {
  const headers = ['indonesia', 'nias', 'wilayah', 'kelas_kata', 'pelafalan', 'contoh', 'sumber'];
  const esc = (v) => `"${String(v || '').replace(/"/g, '""')}"`;
  const lines = [headers.join(',')];
  for (const r of dataArray) {
    lines.push(headers.map((h) => esc(r[h])).join(','));
  }
  fs.writeFileSync(filePath, '\uFEFF' + lines.join('\n'), 'utf-8');
}

async function jalankan() {
  console.log('Mencari dan mengetes model chat Groq...');
  modelAktif = await cariDanTesModelChat(apiKeys[0]);
  const jedaAntarBatch = apiKeys.length > 1 ? 1500 : 3000;
  console.log(`Model terverifikasi: ${modelAktif} | API key: ${apiKeys.length} | Jeda: ${jedaAntarBatch / 1000}d`);

  if (!fs.existsSync('./data')) fs.mkdirSync('./data');
  const jsonPath = './data/kamus_terverifikasi.json';
  const csvPath = './dataset_nias_siap_import.csv';

  let tersimpan = fs.existsSync(jsonPath) ? JSON.parse(fs.readFileSync(jsonPath, 'utf-8')) : [];
  const sudahAda = new Set(tersimpan.map((x) => (x.nias || '').trim().toLowerCase()));
  console.log(`Progres awal ditemukan: ${tersimpan.length} entri.`);

  console.log('1. Mengambil lema Wiktionary Bahasa Nias...');
  const k1 = await ambilKategoriWiktionary('https://en.wiktionary.org/w/api.php', 'Category:Nias_lemmas', 2500);
  const k2 = await ambilKategoriWiktionary('https://id.wiktionary.org/w/api.php', 'Kategori:Bahasa_Nias', 2500);
  const k3 = await ambilSemuaJudulWiki('https://nia.wiktionary.org/w/api.php', 2500);

  console.log('2. Mengambil seluruh kalimat & kosakata dari Wikipedia Bahasa Nias...');
  const { kalimatUnik, kosakataKorpus } = await ambilKorpusWikipediaNias(3000);

  const daftarKata = [...new Set([...k1, ...k2, ...k3, ...kosakataKorpus])].filter(
    (k) => !sudahAda.has(k.toLowerCase())
  );
  const daftarKalimat = kalimatUnik.filter((k) => !sudahAda.has(k.toLowerCase()));

  console.log(`   Siap diproses: ${daftarKata.length} kosakata & ${daftarKalimat.length} kalimat asli.`);

  const simpanHasil = (items) => {
    let masuk = 0;
    for (const item of items) {
      const indo = (item.indonesia || '').trim();
      const nias = (item.nias || '').trim();
      if (!indo || !nias || sudahAda.has(nias.toLowerCase())) continue;

      sudahAda.add(nias.toLowerCase());
      tersimpan.push({
        id: `KAMUS-${Date.now()}-${tersimpan.length}`,
        indonesia: indo,
        nias: nias,
        wilayah: item.wilayah || 'Umum',
        kelas_kata: item.kelas_kata || '',
        pelafalan: item.pelafalan || '',
        contoh: item.contoh || '',
        sumber: item.sumber || 'Korpus Li Niha'
      });
      masuk++;
    }
    fs.writeFileSync(jsonPath, JSON.stringify(tersimpan, null, 2), 'utf-8');
    simpanCSV(tersimpan, csvPath);
    return masuk;
  };

  for (let i = 0; i < daftarKata.length; i += 40) {
    if (tersimpan.length >= TARGET_TOTAL_ENTRI) break;
    const batch = daftarKata.slice(i, i + 40);
    try {
      const hasil = await terjemahkanBatch(batch, 'kata');
      const baru = simpanHasil(hasil);
      console.log(`[Kosakata ${i + batch.length}/${daftarKata.length}] +${baru} entri -> Total: ${tersimpan.length}`);
      await jeda(jedaAntarBatch);
    } catch (err) {
      console.error('Error batch kosakata:', err.message);
    }
  }

  for (let i = 0; i < daftarKalimat.length; i += 25) {
    if (tersimpan.length >= TARGET_TOTAL_ENTRI) break;
    const batch = daftarKalimat.slice(i, i + 25);
    try {
      const hasil = await terjemahkanBatch(batch, 'kalimat');
      const baru = simpanHasil(hasil);
      console.log(`[Kalimat ${i + batch.length}/${daftarKalimat.length}] +${baru} entri -> Total: ${tersimpan.length}`);
      await jeda(jedaAntarBatch);
    } catch (err) {
      console.error('Error batch kalimat:', err.message);
    }
  }

  console.log(`\nSELESAI! Total ${tersimpan.length} entri siap impor tersedia di:`);
  console.log(`- CSV : ${csvPath}`);
  console.log(`- JSON: ${jsonPath}`);
}

jalankan();