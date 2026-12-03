import fs from 'fs';
import dotenv from 'dotenv';
import mysql from 'mysql2/promise';

dotenv.config();

const groqKeys = (process.env.GROQ_API_KEYS || process.env.GROQ_API_KEY || '')
  .split(',')
  .map((k) => k.trim())
  .filter(Boolean);

let groqIdx = 0;
let daftarModelChat = [];
const jeda = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const dbPool = mysql.createPool({
  host: process.env.DB_HOST || 'localhost',
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'db_li_ono_niha',
  waitForConnections: true,
  connectionLimit: 10
});

const STOPWORDS = new Set([
  'apa', 'bahasa', 'nias', 'niasnya', 'dari', 'dan', 'atau', 'yang', 'di',
  'ke', 'ini', 'itu', 'saya', 'kamu', 'dia', 'arti', 'artinya', 'terjemahan',
  'terjemahkan', 'kalimat', 'kata', 'contoh', 'bagaimana', 'cara', 'bilang',
  'tolong', 'dong', 'sih', 'ya', 'kah', 'dengan', 'untuk', 'pada', 'adalah'
]);

function perluasAkarKataNias(kata) {
  const kandidat = new Set([kata]);
  if (kata.startsWith('n') && kata.length > 3) {
    kandidat.add(kata.slice(1));
    kandidat.add('t' + kata.slice(1));
  }
  if (kata.startsWith('d') && kata.length > 3) kandidat.add('t' + kata.slice(1));
  if (kata.startsWith('w') && kata.length > 3) {
    kandidat.add('f' + kata.slice(1));
    kandidat.add('t' + kata.slice(2));
  }
  if (kata.startsWith('mb') && kata.length > 4) kandidat.add(kata.slice(1));
  if (kata.startsWith('nd') && kata.length > 4) kandidat.add(kata.slice(1));
  return [...kandidat];
}

function ekstrakKataKunci(teks) {
  const kataAsli = teks
    .toLowerCase()
    .replace(/[^a-z'öŵ\s-]/g, ' ')
    .split(/\s+/)
    .filter((k) => k.length >= 2 && !STOPWORDS.has(k));

  const hasil = new Set();
  for (const k of kataAsli) {
    perluasAkarKataNias(k).forEach((akar) => hasil.add(akar));

    const tanpaImbuhan = k
      .replace(/^(meng|meny|mem|men|me|ber|ter|per|di|ke|se)/, '')
      .replace(/(kan|an|lah|kah|nya)$/, '');
    if (tanpaImbuhan.length >= 3 && !STOPWORDS.has(tanpaImbuhan)) {
      hasil.add(tanpaImbuhan);
    }
  }
  return [...hasil];
}

// 1. Cari data dari tabel MySQL kamus_nias & pustaka_bahasa (fallback ke JSON lokal)
async function cariDataLokal(pertanyaan, poolAktif = dbPool, wilayah = 'Umum', mode = '') {
  const kataKunci = ekstrakKataKunci(pertanyaan);
  let kamusLokal = [];
  let tataBahasaLokal = [];
  let mysqlAktif = true;
  const modeBanding = mode === 'Perbandingan Dialek 4 Wilayah';

  if (kataKunci.length > 0) {
    try {
      const kondisi = kataKunci
        .slice(0, 6)
        .map(() => '(LOWER(indonesia) LIKE ? OR LOWER(nias) LIKE ? OR LOWER(contoh) LIKE ?)')
        .join(' OR ');

      const params = [];
      for (const k of kataKunci.slice(0, 6)) {
        params.push(`%${k}%`, `%${k}%`, `%${k}%`);
      }

      const filterWilayah =
        modeBanding || wilayah === 'Umum' ? '' : 'AND (wilayah = ? OR wilayah = "Umum")';
      if (filterWilayah) params.push(wilayah);

      const [rows] = await poolAktif.query(
        `SELECT id, indonesia, nias, wilayah, kelas_kata, pelafalan, contoh, sumber
         FROM kamus_nias
         WHERE (${kondisi}) ${filterWilayah}
         LIMIT 15`,
        params
      );
      kamusLokal = rows;

      const [rowsPustaka] = await poolAktif.query(
        'SELECT id, wilayah, topik, isi, sumber FROM pustaka_bahasa LIMIT 5'
      );
      tataBahasaLokal = rowsPustaka;
    } catch (err) {
      mysqlAktif = false;
      const detailErr = err.code || err.message || 'MySQL belum dijalankan';
      console.warn(`Query MySQL dilewati (${detailErr}), memakai fallback JSON lokal.`);
    }
  }

  // Fallback ke ./data/kamus_terverifikasi.json
  if (kamusLokal.length < 5 && fs.existsSync('./data/kamus_terverifikasi.json')) {
    const jsonKamus = JSON.parse(fs.readFileSync('./data/kamus_terverifikasi.json', 'utf-8'));
    const sudahAdaId = new Set(kamusLokal.map((r) => `${r.indonesia}|${r.nias}`.toLowerCase()));

    const tambahan = jsonKamus
      .filter((item) => {
        const kunciUnik = `${item.indonesia}|${item.nias}`.toLowerCase();
        if (sudahAdaId.has(kunciUnik)) return false;

        const cocokWilayah =
          modeBanding || wilayah === 'Umum' || item.wilayah === wilayah || item.wilayah === 'Umum';
        const indo = (item.indonesia || '').toLowerCase();
        const nias = (item.nias || '').toLowerCase();
        return cocokWilayah && kataKunci.some((k) => indo.includes(k) || nias.includes(k));
      })
      .slice(0, 15 - kamusLokal.length);

    kamusLokal = [...kamusLokal, ...tambahan];
  }

  if (tataBahasaLokal.length === 0 && fs.existsSync('./data/pustaka_nias.json')) {
    const jsonPustaka = JSON.parse(fs.readFileSync('./data/pustaka_nias.json', 'utf-8'));
    tataBahasaLokal = jsonPustaka.slice(0, 5);
  }

  return { kamusLokal, tataBahasaLokal, kataKunci, mysqlAktif };
}

// 2. Cari contoh pemakaian nyata dari Wikipedia Bahasa Nias & Wiktionary
async function cariSumberEksternal(kataKunci, kamusLokal) {
  const referensi = [];

  const kataNiasDitemukan = kamusLokal
    .map((k) => (k.nias || '').split(/[\s/]+/)[0])
    .filter((w) => w && w.length >= 3);

  const targetCariNias = [...new Set([...kataNiasDitemukan, ...kataKunci])].slice(0, 4);

  try {
    for (const term of targetCariNias.slice(0, 2)) {
      const wikiUrl = `https://nia.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(term)}&srlimit=2&format=json`;
      const resWiki = await fetch(wikiUrl, { headers: { 'User-Agent': 'LiOnoNihaVerifier/4.0' } });
      if (resWiki.ok) {
        const dataWiki = await resWiki.json();
        for (const item of dataWiki.query?.search || []) {
          const snippetBersih = item.snippet.replace(/<[^>]+>/g, '');
          referensi.push(`[Wikipedia Nias - ${item.title}]: "${snippetBersih}"`);
        }
      }
    }

    for (const kata of targetCariNias.slice(0, 2)) {
      const wiktUrl = `https://en.wiktionary.org/w/api.php?action=query&prop=extracts&exintro=1&explaintext=1&titles=${encodeURIComponent(kata)}&format=json`;
      const resWikt = await fetch(wiktUrl, { headers: { 'User-Agent': 'LiOnoNihaVerifier/4.0' } });
      if (resWikt.ok) {
        const dataWikt = await resWikt.json();
        const pages = dataWikt.query?.pages || {};
        for (const pid of Object.keys(pages)) {
          if (pid !== '-1' && pages[pid].extract?.toLowerCase().includes('nias')) {
            referensi.push(`[Wiktionary - ${kata}]: ${pages[pid].extract.slice(0, 250)}`);
          }
        }
      }
    }
  } catch {
    // Abaikan jika jaringan eksternal lambat
  }

  return [...new Set(referensi)];
}

// 3. Simpan kandidat terverifikasi & catat kata yang belum ada di MySQL
async function sinkronkanTemuanMySQL(daftarKandidat, kataTidakKetemu, poolAktif, mysqlAktif, wilayah = 'Umum') {
  let tersimpanDb = 0;

  if (mysqlAktif) {
    try {
      for (const kata of kataTidakKetemu) {
        await poolAktif.query(
          'INSERT INTO kata_belum_ditemukan (kata_pencarian, wilayah, jumlah_dicari) VALUES (?, ?, 1) ON DUPLICATE KEY UPDATE jumlah_dicari = jumlah_dicari + 1, terakhir_dicari = CURRENT_TIMESTAMP',
          [kata, wilayah]
        );
      }

      await poolAktif.query(`
        CREATE TABLE IF NOT EXISTS kandidat_kamus (
          id VARCHAR(64) PRIMARY KEY,
          indonesia VARCHAR(255) NOT NULL,
          nias VARCHAR(255) NOT NULL,
          wilayah VARCHAR(100) DEFAULT 'Umum',
          contoh TEXT,
          sumber VARCHAR(150) DEFAULT 'AI Verifikator',
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
      `);

      for (const item of daftarKandidat) {
        const indo = (item.indonesia || '').trim();
        const nias = (item.nias || '').trim();
        if (!indo || !nias) continue;

        const [cekUtama] = await poolAktif.query(
          'SELECT id FROM kamus_nias WHERE LOWER(nias) = LOWER(?) LIMIT 1',
          [nias]
        );
        if (cekUtama.length > 0) continue;

        const [cekKandidat] = await poolAktif.query(
          'SELECT id FROM kandidat_kamus WHERE LOWER(nias) = LOWER(?) LIMIT 1',
          [nias]
        );
        if (cekKandidat.length > 0) continue;

        const idBaru = `KND-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
        await poolAktif.query(
          'INSERT INTO kandidat_kamus (id, indonesia, nias, wilayah, contoh, sumber) VALUES (?, ?, ?, ?, ?, ?)',
          [idBaru, indo, nias, item.wilayah || wilayah, item.contoh || '', 'AI Verifikator Kolaboratif']
        );
        tersimpanDb++;
      }
    } catch {
      // Tetap lanjut simpan ke JSON lokal
    }
  }

  if (Array.isArray(daftarKandidat) && daftarKandidat.length > 0) {
    if (!fs.existsSync('./data')) fs.mkdirSync('./data');
    const kandidatPath = './data/kandidat_belajar.json';
    const lama = fs.existsSync(kandidatPath) ? JSON.parse(fs.readFileSync(kandidatPath, 'utf-8')) : [];
    fs.writeFileSync(kandidatPath, JSON.stringify([...daftarKandidat, ...lama], null, 2), 'utf-8');
  }

  return tersimpanDb;
}

async function ambilDaftarModelGroq(apiKey) {
  if (daftarModelChat.length > 0) return daftarModelChat;

  const res = await fetch('https://api.groq.com/openai/v1/models', {
    headers: { Authorization: `Bearer ${apiKey}` }
  });
  if (!res.ok) throw new Error(`Gagal cek model Groq (${res.status})`);
  const data = await res.json();

  const kandidat = (data.data || [])
    .map((m) => m.id)
    .filter((id) => {
      const l = id.toLowerCase();
      return (
        !l.includes('whisper') &&
        !l.includes('tts') &&
        !l.includes('orpheus') &&
        !l.includes('canopylabs') &&
        !l.includes('guard') &&
        !l.includes('embed') &&
        !l.includes('vision')
      );
    });

  const skor = (id) => {
    const l = id.toLowerCase();
    if (l.includes('llama-3.1-8b')) return 1;
    if (l.includes('scout') || l.includes('llama-4')) return 2;
    if (l.includes('llama-3.3-70b')) return 3;
    if (l.includes('gemma')) return 4;
    return 5;
  };

  daftarModelChat = kandidat.sort((a, b) => skor(a) - skor(b));
  if (daftarModelChat.length === 0) daftarModelChat = ['llama-3.1-8b-instant'];
  return daftarModelChat;
}

async function tanyaGroq(systemPrompt, userPrompt, offsetModel = 0, riwayat = []) {
  if (groqKeys.length === 0) throw new Error('GROQ_API_KEYS kosong di .env.');
  const models = await ambilDaftarModelGroq(groqKeys[0]);

  const pesanRiwayat = Array.isArray(riwayat)
    ? riwayat.slice(-4).map((r) => ({
        role: r.peran === 'user' ? 'user' : 'assistant',
        content: r.teks
      }))
    : [];

  for (let percobaan = 0; percobaan < 6; percobaan++) {
    const key = groqKeys[groqIdx];
    groqIdx = (groqIdx + 1) % groqKeys.length;
    const model = models[(offsetModel + percobaan) % models.length];

    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model,
        temperature: 0.15,
        max_tokens: 1400,
        messages: [
          { role: 'system', content: systemPrompt },
          ...pesanRiwayat,
          { role: 'user', content: userPrompt }
        ]
      })
    });

    if (res.status === 429) {
      const retryAfter = Number(res.headers.get('retry-after')) || 4;
      const tungguMs = Math.min(Math.max(retryAfter * 1000, 3000), 15000);
      await jeda(tungguMs);
      continue;
    }

    if (!res.ok) continue;

    const data = await res.json();
    const mentah = data.choices?.[0]?.message?.content || '';
    return mentah.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  }

  throw new Error('Semua model Groq sedang sibuk (429). Coba lagi sebentar.');
}

async function tanyaGemini(prompt) {
  const geminiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!geminiKey) return null;

  const daftarModelGemini = ['gemini-3-flash-preview', 'gemini-2.5-flash'];

  for (const model of daftarModelGemini) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${geminiKey}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.1, responseMimeType: 'application/json' }
        })
      });

      if (!res.ok) continue;

      const data = await res.json();
      const hasil = data.candidates?.[0]?.content?.parts?.[0]?.text || null;
      if (hasil) {
        console.log(`[Kolaborasi AI] Auditor Gemini aktif menggunakan model: ${model}`);
        return hasil;
      }
    } catch {
      continue;
    }
  }

  return null;
}

// 4. Fungsi Utama: Kolaborasi MySQL + Korpus Web + AI Penyusun + AI Auditor
export async function prosesTanyaKolaboratif(pertanyaanUser, opsi = {}) {
  // Mendukung pemanggilan baik dengan pool langsung maupun object opsi dari server.js
  const konfigurasi = opsi && typeof opsi.query === 'function' ? { poolOpsional: opsi } : opsi || {};
  const {
    poolOpsional = null,
    wilayah = 'Umum',
    mode = 'Penerjemah & Percakapan',
    bahasa_ui = 'id',
    riwayat = []
  } = konfigurasi;

  const poolAktif = poolOpsional || dbPool;

  const { kamusLokal, tataBahasaLokal, kataKunci, mysqlAktif } = await cariDataLokal(
    pertanyaanUser,
    poolAktif,
    wilayah,
    mode
  );
  const sumberEksternal = await cariSumberEksternal(kataKunci, kamusLokal);

  const ringkasanKamus =
    kamusLokal.length > 0
      ? kamusLokal
          .map(
            (k) =>
              `- ${k.indonesia} = ${k.nias} [${k.wilayah || 'Umum'}]${k.pelafalan && k.pelafalan !== '-' ? ` (baca: ${k.pelafalan})` : ''}${k.contoh ? ` -> contoh: ${k.contoh}` : ''}`
          )
          .join('\n')
      : 'Tidak ada kecocokan langsung di kamus lokal.';

  const ringkasanTataBahasa =
    tataBahasaLokal.length > 0
      ? tataBahasaLokal.map((p) => `- ${p.topik} (${p.wilayah || 'Umum'}): ${String(p.isi || '').slice(0, 220)}`).join('\n')
      : '';

  const konteksBukti = `KAMUS LOKAL:\n${ringkasanKamus}\n\n${ringkasanTataBahasa ? `TATA BAHASA:\n${ringkasanTataBahasa}\n\n` : ''}KORPUS EKSTERNAL:\n${sumberEksternal.length > 0 ? sumberEksternal.join('\n') : 'Tidak ada.'}`;

  // AI 1: Penyusun Jawaban (Ketat berbasis bukti & anti-halusinasi)
  const drafJawaban = await tanyaGroq(
    `Kamu adalah "Li Ono Niha", pakar Bahasa Nias (Li Niha).
Wilayah dialek aktif: ${wilayah} | Mode: ${mode} | Bahasa antarmuka: ${bahasa_ui}.

ATURAN WAJIB:
1. Utamakan terjemahan yang ada di KAMUS LOKAL dan KORPUS EKSTERNAL.
2. DILARANG mengarang kata baru, sinonim palsu, atau klaim dialek yang tidak ada di referensi. Jika hanya ada 1 padanan yang pasti, sebutkan itu saja.
3. Jangan tertukar kosakata dasar: "idanö" (mutasi: nidanö) = air, sedangkan "tanö" (mutasi: danö) = tanah; "omo" (mutasi: nomo) = rumah, sedangkan "banua" = kampung/negeri/langit; "ebua" = besar; "sökhi" = baik/indah.
4. Pertahankan huruf asli 'ö', 'ŵ', dan tanda glotal (').
5. Jika suatu kosakata daerah tidak tersedia di referensi dan tidak memiliki kepastian penuh, sampaikan secara jujur "[Perlu verifikasi penutur asli wilayah terkait]" dan sarankan tombol "Usulkan Koreksi".
6. Jawab menggunakan bahasa yang sama dengan pertanyaan pengguna (jika pengguna bertanya dalam Bahasa Indonesia, gunakan Bahasa Indonesia; jika bertanya dalam bahasa asing, jelaskan dalam bahasa tersebut sambil mempertahankan kosakata asli Nias).`,
    `Pertanyaan User: "${pertanyaanUser}"\n\nReferensi Terverifikasi:\n${konteksBukti}`,
    0,
    riwayat
  );

  // AI 2: Auditor Fakta (Gemini jika GEMINI_API_KEY tersedia, atau model Groq kedua)
  const promptAudit = `Audit ketat DRAF JAWABAN AI 1 berdasarkan BUKTI KAMUS & KORPUS berikut.
Pertanyaan User: "${pertanyaanUser}"
DRAF JAWABAN AI 1:
"""
${drafJawaban}
"""

BUKTI KAMUS & KORPUS:
${konteksBukti}

Aturan Audit:
1. Hapus semua klaim sinonim, kata, atau dialek Bahasa Nias di DRAF yang tidak ada di BUKTI maupun kosakata baku Nias.
2. Pastikan tidak ada kesalahan arti (misal: "danö" adalah tanah, bukan air; "banua" adalah kampung/negeri, bukan rumah).
3. Jika DRAF sudah bersih dan akurat, set "status_cocok": true dan "jawaban_perbaikan": "".
4. Jika ada kata karangan atau salah arti, set "status_cocok": false dan tulis jawaban bersih yang sudah diperbaiki di "jawaban_perbaikan".
5. Masukkan pasangan kosakata baru yang terbukti benar ke array "kosakata_baru".

Balas HANYA JSON object valid:
{
  "status_cocok": true,
  "skor_akurasi": 95,
  "jawaban_perbaikan": "",
  "kosakata_baru": []
}`;

  let hasilAuditRaw = await tanyaGemini(promptAudit);
  if (!hasilAuditRaw) {
    hasilAuditRaw = await tanyaGroq(
      'Kamu adalah auditor akurasi Bahasa Nias. Keluarkan HANYA JSON object valid.',
      promptAudit,
      1
    );
  }

  let hasilAudit = {
    status_cocok: true,
    skor_akurasi: 85,
    jawaban_perbaikan: '',
    kosakata_baru: []
  };

  const blokJson = hasilAuditRaw.match(/\{[\s\S]*\}/);
  if (blokJson) {
    try {
      hasilAudit = { ...hasilAudit, ...JSON.parse(blokJson[0]) };
    } catch {
      // Gunakan default jika JSON terpotong
    }
  }

  const perbaikan = (hasilAudit.jawaban_perbaikan || '').trim();
  const jawabanFinal =
    !hasilAudit.status_cocok && perbaikan.length > 10 && !perbaikan.includes('jawaban terverifikasi')
      ? perbaikan
      : drafJawaban;

  const kataBelumKetemu = kataKunci.filter(
    (k) => !kamusLokal.some((item) => `${item.indonesia} ${item.nias}`.toLowerCase().includes(k))
  );

  let kandidatBaruTersimpan = 0;
  if (hasilAudit.skor_akurasi >= 85) {
    kandidatBaruTersimpan = await sinkronkanTemuanMySQL(
      hasilAudit.kosakata_baru || [],
      kataBelumKetemu,
      poolAktif,
      mysqlAktif,
      wilayah
    );
  }

  return {
    jawaban: jawabanFinal,
    akurasi: hasilAudit.skor_akurasi,
    statusCocok: hasilAudit.status_cocok,
    kandidatBaruTersimpan,
    referensiKamus: kamusLokal.slice(0, 12),
    referensiPustaka: tataBahasaLokal.slice(0, 3),
    sumberDipakai: {
      kamusLokal: kamusLokal.length,
      korpusEksternal: sumberEksternal.length
    }
  };
}