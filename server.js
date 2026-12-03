import express from 'express';
import cors from 'cors';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import dotenv from 'dotenv';
import { fileURLToPath } from 'url';
import { prosesTanyaKolaboratif } from './kolaborasi_ai.js';
import { jalankanMultiAI } from './aiRouter.js';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(cors());
app.use(express.json({ limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const ADMIN_PASSWORD = (process.env.ADMIN_PASSWORD || 'nias2026').trim();
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
const TOKEN_SECRET = crypto
  .createHash('sha256')
  .update(`li_ono_niha_secret_${ADMIN_PASSWORD}`)
  .digest('hex');

// ==========================================
// MANAJEMEN ROTASI API KEY GROQ (UNTUK TRANSKRIPSI SUARA)
// ==========================================

function ambilDaftarApiKey() {
  const gabungan = process.env.GROQ_API_KEYS || process.env.GROQ_API_KEY || '';
  return gabungan
    .split(',')
    .map((k) => k.trim())
    .filter((k) => k.startsWith('gsk_'));
}

let indexKeyAktif = 0;

async function panggilGroqDenganRotasi(endpoint, opsiFactory) {
  const daftarKey = ambilDaftarApiKey();
  if (daftarKey.length === 0) {
    throw new Error('Tidak ada GROQ_API_KEY valid yang terpasang di environment.');
  }

  let errorTerakhir = null;
  for (let percobaan = 0; percobaan < daftarKey.length; percobaan++) {
    const idx = (indexKeyAktif + percobaan) % daftarKey.length;
    const kunci = daftarKey[idx];

    try {
      const res = await fetch(`https://api.groq.com/openai/v1${endpoint}`, opsiFactory(kunci));
      const data = await res.json();

      if (res.ok) {
        indexKeyAktif = idx;
        return data;
      }

      errorTerakhir = new Error(data.error?.message || `Error HTTP ${res.status}`);
      if (res.status === 429 || res.status === 401 || res.status === 403) {
        console.warn(`[INFO] API Key Groq #${idx + 1} mencapai batas/kendala, beralih ke cadangan...`);
        continue;
      }
      throw errorTerakhir;
    } catch (err) {
      errorTerakhir = err;
    }
  }
  throw errorTerakhir || new Error('Seluruh API Key Groq sedang sibuk.');
}

// ==========================================
// KEAMANAN TOKEN PENGGUNA, ADMIN & RATE LIMITER
// ==========================================

const catatanPercobaanAuth = new Map();
const BATAS_PERCOBAAN_AUTH = 5;
const JENDELA_BLOKIR_MS = 15 * 60 * 1000;

function ambilIpKlien(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function cekRateLimitAuth(req, res, next) {
  const ip = ambilIpKlien(req);
  const sekarang = Date.now();
  const data = catatanPercobaanAuth.get(ip);

  if (data && data.resetPada > sekarang && data.jumlah >= BATAS_PERCOBAAN_AUTH) {
    const sisaMenit = Math.ceil((data.resetPada - sekarang) / 60000);
    return res.status(429).json({
      error: `Terlalu banyak percobaan login. Silakan coba lagi dalam ${sisaMenit} menit.`
    });
  }

  if (!data || data.resetPada <= sekarang) {
    catatanPercobaanAuth.set(ip, { jumlah: 0, resetPada: sekarang + JENDELA_BLOKIR_MS });
  }
  next();
}

function catatGagalAuth(req) {
  const ip = ambilIpKlien(req);
  const sekarang = Date.now();
  const data = catatanPercobaanAuth.get(ip);
  if (!data || data.resetPada <= sekarang) {
    catatanPercobaanAuth.set(ip, { jumlah: 1, resetPada: sekarang + JENDELA_BLOKIR_MS });
  } else {
    data.jumlah += 1;
  }
}

function resetGagalAuth(req) {
  catatanPercobaanAuth.delete(ambilIpKlien(req));
}

function bandingkanAman(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifikasiPassword(password, tersimpan) {
  if (!tersimpan || !tersimpan.includes(':')) return false;
  const [salt, key] = tersimpan.split(':');
  if (!salt || !key) return false;
  const hashBuffer = crypto.scryptSync(password, salt, 64);
  const keyBuffer = Buffer.from(key, 'hex');
  if (hashBuffer.length !== keyBuffer.length) return false;
  return crypto.timingSafeEqual(hashBuffer, keyBuffer);
}

function buatTokenUser(user) {
  const peran = user.role === 'admin' ? 'admin' : 'user';
  const masaBerlakuMs = peran === 'admin' ? 12 * 60 * 60 * 1000 : 7 * 24 * 60 * 60 * 1000;
  const payload = Buffer.from(
    JSON.stringify({
      id: user.id,
      nama: user.nama,
      email: user.email,
      wilayah_asal: user.wilayah_asal,
      role: peran,
      exp: Date.now() + masaBerlakuMs
    })
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function bacaTokenUser(token) {
  if (!token || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('base64url');
  if (!bandingkanAman(sig, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf-8'));
    if (data.exp && Date.now() > data.exp) return null;
    return data;
  } catch {
    return null;
  }
}

function cekUser(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  const user = bacaTokenUser(token);
  if (!user) {
    return res.status(401).json({ error: 'Silakan masuk atau daftar akun terlebih dahulu.' });
  }
  req.user = user;
  next();
}

function cekUserOpsional(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  if (!token) {
    req.user = null;
    return next();
  }
  const user = bacaTokenUser(token);
  if (!user) {
    return res.status(401).json({ error: 'Sesi login tidak valid.' });
  }
  req.user = user;
  next();
}

function cekAdmin(req, res, next) {
  const headerSandi = (req.headers['x-admin-password'] || '').trim();
  const authHeader = req.headers.authorization || '';
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

  if (headerSandi && ADMIN_PASSWORD && bandingkanAman(headerSandi, ADMIN_PASSWORD)) {
    return next();
  }

  const kandidatToken = headerSandi || bearerToken;
  const userDariToken = bacaTokenUser(kandidatToken);
  if (userDariToken && userDariToken.role === 'admin') {
    req.user = userDariToken;
    return next();
  }

  return res.status(401).json({ error: 'Akses ditolak. Sesi atau kata sandi kurator tidak valid.' });
}

// ==========================================
// DATA AWAL & PENYIMPANAN HYBRID (MYSQL + JSON)
// ==========================================

const KAMUS_AWAL = [
  {
    id: 'NIAS-001',
    indonesia: 'Salam sejahtera / Halo / Selamat pagi',
    nias: "Ya'ahowu",
    wilayah: 'Umum',
    kelas_kata: 'Sapaan',
    pelafalan: 'Ya-a-ho-wu',
    contoh: "Ya'ahowu khöda fefu.",
    sumber: 'Kamus Bahasa Nias - Balai Bahasa',
    status_verifikasi: 'terverifikasi'
  },
  {
    id: 'NIAS-002',
    indonesia: 'Apa kabar',
    nias: 'Hadia duria',
    wilayah: 'Umum',
    kelas_kata: 'Ungkapan',
    pelafalan: 'Ha-di-a du-ri-a',
    contoh: "Ya'ahowu, hadia duria?",
    sumber: 'Kamus Bahasa Nias - Balai Bahasa',
    status_verifikasi: 'terverifikasi'
  },
  {
    id: 'NIAS-003',
    indonesia: 'Baik-baik saja',
    nias: 'Sökhi-sökhi manö',
    wilayah: 'Umum',
    kelas_kata: 'Ungkapan',
    pelafalan: 'Sö-khi sö-khi ma-nö',
    contoh: 'Sökhi-sökhi manö duria.',
    sumber: 'Kamus Bahasa Nias - Balai Bahasa',
    status_verifikasi: 'terverifikasi'
  },
  {
    id: 'NIAS-004',
    indonesia: 'Terima kasih',
    nias: 'Saohagölö',
    wilayah: 'Umum',
    kelas_kata: 'Ungkapan',
    pelafalan: 'Sa-o-ha-gö-lö',
    contoh: 'Saohagölö sibai ba wanolo.',
    sumber: 'Kamus Bahasa Nias - Balai Bahasa',
    status_verifikasi: 'terverifikasi'
  },
  {
    id: 'NIAS-005',
    indonesia: 'Rumah / Rumah Adat',
    nias: 'Omo / Omo Hada',
    wilayah: 'Umum',
    kelas_kata: 'Kata Benda',
    pelafalan: 'O-mo Ha-da',
    contoh: 'Ae mangan ba nomo.',
    sumber: 'Kamus Bahasa Nias - Balai Bahasa',
    status_verifikasi: 'terverifikasi'
  },
  {
    id: 'NIAS-006',
    indonesia: 'Tanah / Kampung Halaman / Pulau Nias',
    nias: 'Tanö / Tanö Niha',
    wilayah: 'Umum',
    kelas_kata: 'Kata Benda',
    pelafalan: 'Ta-nö Ni-ha',
    contoh: "Ya'o moroi ba Danö Niha.",
    sumber: 'Kamus Bahasa Nias - Balai Bahasa',
    status_verifikasi: 'terverifikasi'
  },
  {
    id: 'NIAS-007',
    indonesia: 'Orang Nias / Manusia',
    nias: 'Ono Niha',
    wilayah: 'Umum',
    kelas_kata: 'Kata Benda',
    pelafalan: 'O-no Ni-ha',
    contoh: "Ya'ita andre Ono Niha.",
    sumber: 'Kamus Bahasa Nias - Balai Bahasa',
    status_verifikasi: 'terverifikasi'
  },
  {
    id: 'NIAS-008',
    indonesia: 'Makan',
    nias: 'Mangan',
    wilayah: 'Umum',
    kelas_kata: 'Kata Kerja',
    pelafalan: 'Ma-ngan',
    contoh: 'Ae mangan ba nomo.',
    sumber: 'Kamus Bahasa Nias - Balai Bahasa',
    status_verifikasi: 'terverifikasi'
  },
  {
    id: 'NIAS-009',
    indonesia: 'Rumah Adat Besar Bangsawan',
    nias: 'Omo Sebua',
    wilayah: 'Nias Selatan',
    kelas_kata: 'Budaya',
    pelafalan: 'O-mo Se-bu-a',
    contoh: 'Omo Sebua ba Bawömataluo.',
    sumber: 'Dokumentasi Budaya Nias Selatan',
    status_verifikasi: 'terverifikasi'
  },
  {
    id: 'NIAS-010',
    indonesia: 'Lompat Batu (Tradisi Kedewasaan)',
    nias: 'Fahombo / Hombo Batu',
    wilayah: 'Nias Selatan',
    kelas_kata: 'Budaya',
    pelafalan: 'Fa-hom-bo',
    contoh: 'Fahombo ba Teluk Dalam.',
    sumber: 'Dokumentasi Budaya Nias Selatan',
    status_verifikasi: 'terverifikasi'
  },
  {
    id: 'NIAS-011',
    indonesia: 'Persahabatan / Kekerabatan Erat',
    nias: "Fa'aŵösa",
    wilayah: 'Nias Utara',
    kelas_kata: 'Kata Benda',
    pelafalan: 'Fa-a-wo-sa',
    contoh: "Ta'aro'ö wa'aŵösa khöda.",
    sumber: 'Kajian Dialek Nias Utara',
    status_verifikasi: 'terverifikasi'
  },
  {
    id: 'NIAS-012',
    indonesia: 'Tinggi / Bagian Atas',
    nias: 'Laŵa',
    wilayah: 'Nias Utara',
    kelas_kata: 'Kata Sifat',
    pelafalan: 'La-wa',
    contoh: 'Hili si laŵa.',
    sumber: 'Kajian Dialek Nias Utara',
    status_verifikasi: 'terverifikasi'
  },
  {
    id: 'NIAS-013',
    indonesia: 'Mau ke mana',
    nias: "Hezo möi'ö",
    wilayah: 'Nias Induk',
    kelas_kata: 'Ungkapan',
    pelafalan: 'He-zo mö-i-ö',
    contoh: "Ya'ahowu, hezo möi'ö?",
    sumber: 'Tutur Harian Nias Induk',
    status_verifikasi: 'terverifikasi'
  },
  {
    id: 'NIAS-014',
    indonesia: 'Desa / Negeri / Wilayah Adat',
    nias: 'Banua',
    wilayah: 'Nias Barat',
    kelas_kata: 'Kata Benda',
    pelafalan: 'Ba-nu-a',
    contoh: 'Banua si sökhi ba Lahomi.',
    sumber: 'Tutur Harian Nias Barat',
    status_verifikasi: 'terverifikasi'
  }
];

const PUSTAKA_AWAL = [
  {
    id: 'PUSTAKA-001',
    wilayah: 'Umum',
    topik: 'Mutasi Konsonan Awal Bahasa Nias',
    isi: "Dalam Bahasa Nias, kata benda mengalami perubahan bunyi awal saat berfungsi sebagai objek atau setelah kata depan seperti 'ba'. Contoh: 'omo' menjadi 'nomo' (ba nomo), 'tanö' menjadi 'danö' (ba Danö Niha), 'fakhö' menjadi 'wakhö', dan 'tolo' menjadi 'wanolo'.",
    sumber: 'Tata Bahasa Nias Deskriptif - Kajian Linguistik Nusantara',
    sumber_url: ''
  },
  {
    id: 'PUSTAKA-002',
    wilayah: 'Nias Utara',
    topik: 'Ortografi dan Pelafalan Khusus (ö dan ŵ)',
    isi: "Huruf 'ö' dilafalkan seperti vokal 'e' pepet pada kata 'elang'. Huruf 'ŵ' merupakan konsonan hampiran bibir-langit-langit lunak yang menjadi ciri khas dialek Nias Utara dan Nias Induk bagian tengah, sedangkan di Nias Selatan bunyi ini umumnya tidak digunakan.",
    sumber: 'Pedoman Ejaan Bahasa Nias - Balai Bahasa Sumatera Utara',
    sumber_url: ''
  },
  {
    id: 'PUSTAKA-003',
    wilayah: 'Umum',
    topik: 'Variasi Dialek 4 Wilayah Kepulauan Nias',
    isi: "Bahasa Nias terbagi atas ragam tutur Nias Induk, Nias Utara, Nias Barat, dan Nias Selatan. Perbedaan utama terletak pada intonasi, penggunaan konsonan ŵ di wilayah utara/tengah, serta beberapa pilihan kosakata adat di wilayah selatan dan barat.",
    sumber: 'Peta Bahasa Daerah Sumatera Utara - Badan Bahasa',
    sumber_url: ''
  }
];

const SEED_DATA_DIR = path.join(__dirname, 'data');
const DATA_DIR = process.env.VERCEL ? path.join('/tmp', 'li-ono-niha-data') : SEED_DATA_DIR;

const KAMUS_PATH = path.join(DATA_DIR, 'kamus_terverifikasi.json');
const PUSTAKA_PATH = path.join(DATA_DIR, 'pustaka_nias.json');
const USULAN_PATH = path.join(DATA_DIR, 'usulan_koreksi.json');
const USERS_PATH = path.join(DATA_DIR, 'users.json');
const SESI_PATH = path.join(DATA_DIR, 'sesi_chat.json');
const RIWAYAT_PATH = path.join(DATA_DIR, 'riwayat_chat.json');
const MISSING_PATH = path.join(DATA_DIR, 'kata_belum_ditemukan.json');
const KANDIDAT_PATH = path.join(DATA_DIR, 'kandidat_belajar.json');

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const pastikanFile = (namaFile, def) => {
  const targetPath = path.join(DATA_DIR, namaFile);
  const seedPath = path.join(SEED_DATA_DIR, namaFile);
  if (!fs.existsSync(targetPath) || fs.readFileSync(targetPath, 'utf-8').trim().length < 2) {
    if (
      seedPath !== targetPath &&
      fs.existsSync(seedPath) &&
      fs.readFileSync(seedPath, 'utf-8').trim().length >= 2
    ) {
      fs.copyFileSync(seedPath, targetPath);
    } else {
      fs.writeFileSync(targetPath, JSON.stringify(def, null, 2));
    }
  }
};

pastikanFile('kamus_terverifikasi.json', KAMUS_AWAL);
pastikanFile('pustaka_nias.json', PUSTAKA_AWAL);
pastikanFile('usulan_koreksi.json', []);
pastikanFile('users.json', []);
pastikanFile('sesi_chat.json', []);
pastikanFile('riwayat_chat.json', []);
pastikanFile('kata_belum_ditemukan.json', []);
pastikanFile('kandidat_belajar.json', []);

const bacaJSON = (p) => JSON.parse(fs.readFileSync(p, 'utf-8'));
const simpanJSON = (p, d) => fs.writeFileSync(p, JSON.stringify(d, null, 2));

let dbPool = null;
let modeDatabase = 'JSON Lokal';
let detailDatabase = '';

async function inisialisasiDatabase() {
  try {
    const mysql = await import('mysql2/promise');
    const host = (process.env.DB_HOST || 'localhost').trim();
    const port = Number(process.env.DB_PORT || 3306);
    const user = (process.env.DB_USER || 'root').trim();
    const password = process.env.DB_PASSWORD || '';
    const database = (process.env.DB_NAME || 'db_li_ono_niha').trim();
    const opsiSSL = host !== 'localhost' && host !== '127.0.0.1' ? { minVersion: 'TLSv1.2' } : undefined;

    try {
      const tempConn = await mysql.createConnection({
        host,
        port,
        user,
        password,
        ssl: opsiSSL,
        connectTimeout: 10000
      });
      await tempConn.query(
        `CREATE DATABASE IF NOT EXISTS \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
      );
      await tempConn.end();
    } catch (errCreateDb) {
      console.warn('[INFO] Lewati CREATE DATABASE otomatis:', errCreateDb.message);
    }

    dbPool = mysql.createPool({
      host,
      port,
      user,
      password,
      database,
      ssl: opsiSSL,
      waitForConnections: true,
      connectionLimit: 5,
      connectTimeout: 10000
    });

    await dbPool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id VARCHAR(50) PRIMARY KEY,
        nama VARCHAR(100) NOT NULL,
        email VARCHAR(150) NOT NULL UNIQUE,
        password_hash VARCHAR(255) NOT NULL,
        wilayah_asal VARCHAR(50) DEFAULT 'Umum',
        role VARCHAR(20) DEFAULT 'user',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    try {
      await dbPool.query("ALTER TABLE users ADD COLUMN role VARCHAR(20) DEFAULT 'user'");
    } catch {}

    if (ADMIN_EMAIL) {
      await dbPool.query("UPDATE users SET role = 'admin' WHERE LOWER(email) = ?", [ADMIN_EMAIL]);
    }

    await dbPool.query(`
      CREATE TABLE IF NOT EXISTS sesi_chat (
        id VARCHAR(50) PRIMARY KEY,
        user_id VARCHAR(50) NOT NULL,
        judul VARCHAR(255) NOT NULL,
        wilayah VARCHAR(50) DEFAULT 'Umum',
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      )
    `);

    await dbPool.query(`
      CREATE TABLE IF NOT EXISTS riwayat_chat (
        id VARCHAR(50) PRIMARY KEY,
        sesi_id VARCHAR(50) NOT NULL,
        user_id VARCHAR(50) NOT NULL,
        peran VARCHAR(10) NOT NULL,
        teks TEXT NOT NULL,
        referensi_json TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    await dbPool.query(`
      CREATE TABLE IF NOT EXISTS kamus_nias (
        id VARCHAR(50) PRIMARY KEY,
        indonesia VARCHAR(255) NOT NULL,
        nias VARCHAR(255) NOT NULL,
        wilayah VARCHAR(50) DEFAULT 'Umum',
        kelas_kata VARCHAR(50) DEFAULT 'Umum',
        pelafalan VARCHAR(255) DEFAULT '-',
        contoh TEXT,
        sumber VARCHAR(255) NOT NULL,
        status_verifikasi VARCHAR(30) DEFAULT 'terverifikasi',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    await dbPool.query(`
      CREATE TABLE IF NOT EXISTS pustaka_bahasa (
        id VARCHAR(50) PRIMARY KEY,
        wilayah VARCHAR(50) DEFAULT 'Umum',
        topik VARCHAR(255) NOT NULL,
        isi TEXT NOT NULL,
        sumber VARCHAR(255) NOT NULL,
        sumber_url TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    try {
      await dbPool.query('ALTER TABLE pustaka_bahasa ADD COLUMN sumber_url TEXT');
    } catch {}

    await dbPool.query(`
      CREATE TABLE IF NOT EXISTS usulan_koreksi (
        id VARCHAR(50) PRIMARY KEY,
        wilayah VARCHAR(50) DEFAULT 'Umum',
        indonesia VARCHAR(255) NOT NULL,
        nias_usulan VARCHAR(255) NOT NULL,
        pelafalan VARCHAR(255) DEFAULT '-',
        contoh TEXT,
        catatan_konteks TEXT,
        nama_pengusul VARCHAR(100) DEFAULT 'Masyarakat Ono Niha',
        status VARCHAR(30) DEFAULT 'menunggu',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    await dbPool.query(`
      CREATE TABLE IF NOT EXISTS kata_belum_ditemukan (
        kata_pencarian VARCHAR(100) NOT NULL,
        wilayah VARCHAR(50) NOT NULL,
        jumlah_dicari INT DEFAULT 1,
        terakhir_dicari TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (kata_pencarian, wilayah)
      )
    `);

    await dbPool.query(`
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

    const [rowsKamus] = await dbPool.query('SELECT COUNT(*) AS total FROM kamus_nias');
    if (rowsKamus[0].total === 0) {
      const sumberKamus = bacaJSON(KAMUS_PATH);
      const daftarSeedKamus = Array.isArray(sumberKamus) && sumberKamus.length > 0 ? sumberKamus : KAMUS_AWAL;
      const ukuranBatch = 250;
      for (let i = 0; i < daftarSeedKamus.length; i += ukuranBatch) {
        const batch = daftarSeedKamus.slice(i, i + ukuranBatch).map((k, idx) => [
          k.id || `NIAS-SEED-${i + idx}`,
          k.indonesia || '',
          k.nias || '',
          k.wilayah || 'Umum',
          k.kelas_kata || 'Umum',
          k.pelafalan || '-',
          k.contoh || '',
          k.sumber || 'Kamus Bahasa Nias',
          k.status_verifikasi || 'terverifikasi'
        ]);
        await dbPool.query(
          'INSERT IGNORE INTO kamus_nias (id, indonesia, nias, wilayah, kelas_kata, pelafalan, contoh, sumber, status_verifikasi) VALUES ?',
          [batch]
        );
      }
    }

    const [rowsPustaka] = await dbPool.query('SELECT COUNT(*) AS total FROM pustaka_bahasa');
    if (rowsPustaka[0].total === 0) {
      const sumberPustaka = bacaJSON(PUSTAKA_PATH);
      const daftarSeedPustaka =
        Array.isArray(sumberPustaka) && sumberPustaka.length > 0 ? sumberPustaka : PUSTAKA_AWAL;
      for (const p of daftarSeedPustaka) {
        await dbPool.query(
          'INSERT IGNORE INTO pustaka_bahasa (id, wilayah, topik, isi, sumber, sumber_url) VALUES (?, ?, ?, ?, ?, ?)',
          [p.id, p.wilayah || 'Umum', p.topik, p.isi, p.sumber, p.sumber_url || '']
        );
      }
    }

    modeDatabase = `MySQL (${database})`;
    detailDatabase = `Terhubung ke ${host}:${port}`;
    console.log(`[INFO] Database aktif: ${modeDatabase}`);
  } catch (errDb) {
    dbPool = null;
    detailDatabase = errDb?.message || 'Koneksi MySQL gagal';
    if (ADMIN_EMAIL) {
      const users = bacaJSON(USERS_PATH);
      const adaAdmin = users.some((u) => u.email === ADMIN_EMAIL && u.role !== 'admin');
      if (adaAdmin) {
        simpanJSON(
          USERS_PATH,
          users.map((u) => (u.email === ADMIN_EMAIL ? { ...u, role: 'admin' } : u))
        );
      }
    }
    modeDatabase = 'JSON Lokal (MySQL belum aktif)';
    console.log(`[INFO] Menggunakan penyimpanan ${modeDatabase}: ${detailDatabase}`);
  }
}

async function ambilSemuaKamus() {
  if (dbPool) {
    const [rows] = await dbPool.query('SELECT * FROM kamus_nias ORDER BY created_at DESC');
    return rows;
  }
  return bacaJSON(KAMUS_PATH);
}

async function ambilSemuaPustaka() {
  if (dbPool) {
    const [rows] = await dbPool.query('SELECT * FROM pustaka_bahasa ORDER BY created_at DESC');
    return rows;
  }
  return bacaJSON(PUSTAKA_PATH);
}

async function ambilSemuaUsulan() {
  if (dbPool) {
    const [rows] = await dbPool.query('SELECT * FROM usulan_koreksi ORDER BY created_at DESC');
    return rows;
  }
  return bacaJSON(USULAN_PATH);
}

async function catatKataBelumDitemukan(teksPesan, wilayah) {
  const ringkas = teksPesan.trim().slice(0, 95);
  if (!ringkas) return;
  if (dbPool) {
    await dbPool.query(
      'INSERT INTO kata_belum_ditemukan (kata_pencarian, wilayah, jumlah_dicari) VALUES (?, ?, 1) ON DUPLICATE KEY UPDATE jumlah_dicari = jumlah_dicari + 1, terakhir_dicari = CURRENT_TIMESTAMP',
      [ringkas, wilayah]
    );
  } else {
    const daftar = bacaJSON(MISSING_PATH);
    const ada = daftar.find((d) => d.kata_pencarian.toLowerCase() === ringkas.toLowerCase() && d.wilayah === wilayah);
    if (ada) {
      ada.jumlah_dicari += 1;
      ada.terakhir_dicari = new Date().toISOString();
    } else {
      daftar.unshift({ kata_pencarian: ringkas, wilayah, jumlah_dicari: 1, terakhir_dicari: new Date().toISOString() });
    }
    simpanJSON(MISSING_PATH, daftar.slice(0, 100));
  }
}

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
  return Array.from(kandidat);
}

async function cariKonteksDatabase(pesan, wilayah, mode) {
  const semuaKamus = await ambilSemuaKamus();
  const semuaPustaka = await ambilSemuaPustaka();

  const tokenMentah = pesan
    .toLowerCase()
    .replace(/[?!.,"]/g, '')
    .split(/\s+/)
    .filter((k) => k.length > 2);

  const semuaKataKunci = new Set();
  tokenMentah.forEach((t) => perluasAkarKataNias(t).forEach((k) => semuaKataKunci.add(k)));
  const daftarKunci = Array.from(semuaKataKunci);
  const modeBanding = mode === 'Perbandingan Dialek 4 Wilayah';

  const referensiKamus = semuaKamus
    .map((item) => {
      const cocokWilayah =
        modeBanding || wilayah === 'Umum' || item.wilayah === wilayah || item.wilayah === 'Umum';
      if (!cocokWilayah) return null;

      const indo = item.indonesia.toLowerCase();
      const nias = item.nias.toLowerCase();
      const contoh = (item.contoh || '').toLowerCase();

      let skor = 0;
      daftarKunci.forEach((kata) => {
        if (indo.includes(kata)) skor += 2;
        if (nias.includes(kata)) skor += 2;
        if (contoh.includes(kata)) skor += 1;
      });

      return skor > 0 ? { item, skor } : null;
    })
    .filter(Boolean)
    .sort((a, b) => b.skor - a.skor)
    .slice(0, 12)
    .map((x) => x.item);

  const referensiPustaka = semuaPustaka
    .map((item) => {
      const cocokWilayah =
        modeBanding || wilayah === 'Umum' || item.wilayah === wilayah || item.wilayah === 'Umum';
      if (!cocokWilayah) return null;

      const topik = item.topik.toLowerCase();
      const isi = item.isi.toLowerCase();

      let skor = 0;
      daftarKunci.forEach((kata) => {
        if (topik.includes(kata)) skor += 3;
        if (isi.includes(kata)) skor += 1;
      });

      return skor > 0 ? { item, skor } : null;
    })
    .filter(Boolean)
    .sort((a, b) => b.skor - a.skor)
    .slice(0, 6)
    .map((x) => x.item);

  if (referensiKamus.length === 0) {
    await catatKataBelumDitemukan(pesan, wilayah);
  }

  return { referensiKamus, referensiPustaka };
}

// ==========================================
// 1. ENDPOINT AUTENTIKASI PENGGUNA & ADMIN
// ==========================================

app.post('/api/auth/register', cekRateLimitAuth, async (req, res) => {
  try {
    const { nama, email, password, wilayah_asal = 'Umum' } = req.body;
    if (!nama || !email || !password || password.length < 4) {
      return res.status(400).json({ error: 'Nama, email, dan kata sandi minimal 4 karakter wajib diisi.' });
    }

    const emailBersih = email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailBersih)) {
      return res.status(400).json({ error: 'Format alamat email tidak valid.' });
    }

    const peranAwal = ADMIN_EMAIL && emailBersih === ADMIN_EMAIL ? 'admin' : 'user';
    const userBaru = {
      id: `USR-${Date.now()}`,
      nama: nama.trim(),
      email: emailBersih,
      password_hash: hashPassword(password),
      wilayah_asal: wilayah_asal || 'Umum',
      role: peranAwal
    };

    if (dbPool) {
      const [cek] = await dbPool.query('SELECT id FROM users WHERE email = ?', [emailBersih]);
      if (cek.length > 0) return res.status(400).json({ error: 'Email sudah terdaftar. Silakan masuk.' });

      await dbPool.query(
        'INSERT INTO users (id, nama, email, password_hash, wilayah_asal, role) VALUES (?, ?, ?, ?, ?, ?)',
        [userBaru.id, userBaru.nama, userBaru.email, userBaru.password_hash, userBaru.wilayah_asal, peranAwal]
      );
    } else {
      const users = bacaJSON(USERS_PATH);
      if (users.some((u) => u.email === emailBersih)) {
        return res.status(400).json({ error: 'Email sudah terdaftar. Silakan masuk.' });
      }
      users.unshift(userBaru);
      simpanJSON(USERS_PATH, users);
    }

    resetGagalAuth(req);
    const profil = {
      id: userBaru.id,
      nama: userBaru.nama,
      email: userBaru.email,
      wilayah_asal: userBaru.wilayah_asal,
      role: peranAwal
    };
    res.status(201).json({ status: 'sukses', token: buatTokenUser(profil), user: profil });
  } catch {
    res.status(500).json({ error: 'Gagal mendaftarkan akun baru.' });
  }
});

app.post('/api/auth/login', cekRateLimitAuth, async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: 'Email dan kata sandi wajib diisi.' });
    }

    const emailBersih = email.trim().toLowerCase();
    let userDitemukan = null;

    if (dbPool) {
      const [rows] = await dbPool.query('SELECT * FROM users WHERE email = ?', [emailBersih]);
      userDitemukan = rows[0];
    } else {
      userDitemukan = bacaJSON(USERS_PATH).find((u) => u.email === emailBersih);
    }

    if (!userDitemukan || !verifikasiPassword(password, userDitemukan.password_hash)) {
      catatGagalAuth(req);
      return res.status(401).json({ error: 'Email atau kata sandi tidak cocok.' });
    }

    resetGagalAuth(req);
    const peranPengguna =
      userDitemukan.role === 'admin' || (ADMIN_EMAIL && emailBersih === ADMIN_EMAIL) ? 'admin' : 'user';

    const profil = {
      id: userDitemukan.id,
      nama: userDitemukan.nama,
      email: userDitemukan.email,
      wilayah_asal: userDitemukan.wilayah_asal,
      role: peranPengguna
    };
    res.json({ status: 'sukses', token: buatTokenUser(profil), user: profil });
  } catch {
    res.status(500).json({ error: 'Gagal memproses login.' });
  }
});

app.get('/api/auth/me', cekUser, (req, res) => {
  res.json({ status: 'sukses', user: req.user });
});

app.post('/api/admin/login', cekRateLimitAuth, (req, res) => {
  const { password } = req.body;
  if (!password || !bandingkanAman(password.trim(), ADMIN_PASSWORD)) {
    catatGagalAuth(req);
    return res.status(401).json({ error: 'Kata sandi kurator tidak sesuai.' });
  }
  resetGagalAuth(req);
  res.json({ status: 'sukses', pesan: 'Autentikasi kurator berhasil.' });
});

// ==========================================
// 2. ENDPOINT HISTORI PENCARIAN & SESI CHAT
// ==========================================

app.get('/api/sesi', cekUser, async (req, res) => {
  if (dbPool) {
    const [rows] = await dbPool.query(
      'SELECT * FROM sesi_chat WHERE user_id = ? ORDER BY updated_at DESC LIMIT 30',
      [req.user.id]
    );
    return res.json({ status: 'sukses', data: rows });
  }
  const sesi = bacaJSON(SESI_PATH).filter((s) => s.user_id === req.user.id);
  res.json({ status: 'sukses', data: sesi });
});

app.get('/api/sesi/:id', cekUser, async (req, res) => {
  const { id } = req.params;
  if (dbPool) {
    const [rows] = await dbPool.query(
      'SELECT * FROM riwayat_chat WHERE sesi_id = ? AND user_id = ? ORDER BY created_at ASC',
      [id, req.user.id]
    );
    return res.json({ status: 'sukses', data: rows });
  }
  const pesan = bacaJSON(RIWAYAT_PATH).filter((r) => r.sesi_id === id && r.user_id === req.user.id);
  res.json({ status: 'sukses', data: pesan });
});

app.delete('/api/sesi/:id', cekUser, async (req, res) => {
  const { id } = req.params;
  if (dbPool) {
    await dbPool.query('DELETE FROM riwayat_chat WHERE sesi_id = ? AND user_id = ?', [id, req.user.id]);
    await dbPool.query('DELETE FROM sesi_chat WHERE id = ? AND user_id = ?', [id, req.user.id]);
    return res.json({ status: 'sukses' });
  }
  simpanJSON(
    RIWAYAT_PATH,
    bacaJSON(RIWAYAT_PATH).filter((r) => !(r.sesi_id === id && r.user_id === req.user.id))
  );
  simpanJSON(
    SESI_PATH,
    bacaJSON(SESI_PATH).filter((s) => !(s.id === id && s.user_id === req.user.id))
  );
  res.json({ status: 'sukses' });
});

// ==========================================
// 3. ENDPOINT PEREKAM SUARA (GROQ WHISPER)
// ==========================================

app.post('/api/transcribe', cekUserOpsional, async (req, res) => {
  try {
    const { audioBase64, mimeType = 'audio/webm' } = req.body;
    if (!audioBase64) return res.status(400).json({ error: 'Data rekaman suara kosong.' });

    const buffer = Buffer.from(audioBase64, 'base64');
    const ekstensi = mimeType.includes('mp4') || mimeType.includes('m4a') ? 'm4a' : 'webm';

    const hasil = await panggilGroqDenganRotasi('/audio/transcriptions', (kunci) => {
      const formData = new FormData();
      formData.append('file', new Blob([buffer], { type: mimeType }), `suara.${ekstensi}`);
      formData.append('model', 'whisper-large-v3-turbo');
      return {
        method: 'POST',
        headers: { Authorization: `Bearer ${kunci}` },
        body: formData
      };
    });

    res.json({ status: 'sukses', teks: (hasil.text || '').trim() });
  } catch (error) {
    res.status(500).json({ error: `Gagal mengenali suara: ${error.message}` });
  }
});

// ==========================================
// 4. ENDPOINT CHAT MULTI-AI LI ONO NIHA (RAG + KOLABORATIF)
// ==========================================

app.post('/api/chat', cekUserOpsional, async (req, res) => {
  try {
    const {
      pesan,
      wilayah = 'Umum',
      mode = 'Penerjemah & Percakapan',
      provider = 'auto',
      bahasa_ui = 'id',
      sesi_id = '',
      riwayat = []
    } = req.body;

    if (!pesan) return res.status(400).json({ error: 'Pesan tidak boleh kosong.' });

    let balasanAI = '';
    let providerAktif = 'Multi-AI';
    let referensiKamus = [];
    let referensiPustaka = [];
    let skorAkurasi = 85;
    let sumberKolaborasi = null;
    let sudahTerjawab = false;

    if (!provider || provider === 'auto') {
      try {
        const hasilKolaborasi = await prosesTanyaKolaboratif(pesan, {
          poolOpsional: dbPool,
          wilayah,
          mode,
          bahasa_ui,
          riwayat
        });

        balasanAI = hasilKolaborasi.jawaban;
        providerAktif = hasilKolaborasi.providerAktif || 'Auto Kolaboratif';
        referensiKamus = hasilKolaborasi.referensiKamus || [];
        referensiPustaka = hasilKolaborasi.referensiPustaka || [];
        skorAkurasi = hasilKolaborasi.akurasi || 88;
        sumberKolaborasi = hasilKolaborasi.sumberDipakai;
        sudahTerjawab = Boolean(balasanAI && balasanAI.trim());
      } catch (errKolab) {
        console.warn('[INFO] Mode kolaboratif beralih ke Multi-AI Router:', errKolab.message);
      }
    }

    if (!sudahTerjawab) {
      const hasilCari = await cariKonteksDatabase(pesan, wilayah, mode);
      referensiKamus = hasilCari.referensiKamus;
      referensiPustaka = hasilCari.referensiPustaka;

      const infoPengguna = req.user
        ? `${req.user.nama} (Asal wilayah: ${req.user.wilayah_asal})`
        : `Pengunjung Tamu / Wisatawan (Bahasa antarmuka: ${bahasa_ui === 'en' ? 'English' : 'Indonesia'})`;

      const systemInstruction = `
        Anda adalah "Li Ono Niha", asisten AI publik pelestarian dan pembelajaran Bahasa Nias (Li Niha).
        Pengguna aktif: ${infoPengguna}.
        Wilayah dialek dipilih: ${wilayah}.
        Mode layanan aktif: ${mode}.

        REFERENSI KAMUS TERVERIFIKASI DARI DATABASE:
        ${referensiKamus.length > 0 ? JSON.stringify(referensiKamus, null, 2) : 'Tidak ada kecocokan langsung di kamus terverifikasi.'}

        REFERENSI PUSTAKA, JURNAL & BUKU BAHASA NIAS:
        ${referensiPustaka.length > 0 ? JSON.stringify(referensiPustaka, null, 2) : 'Gunakan kaidah umum tata bahasa Nias.'}

        PEDOMAN AKURASI & PELESTARIAN BAHASA NIAS:
        1. Utamakan kosakata dan ragam wilayah dari REFERENSI KAMUS TERVERIFIKASI dan REFERENSI PUSTAKA di atas. Jika referensi pustaka memiliki "sumber_url", Anda boleh menyebut judul buku/jurnal serta tautan rujukannya.
        2. Jaga keaslian ortografi Bahasa Nias: gunakan huruf 'ö' dan 'ŵ' secara tepat.
        3. ANTI-HALUSINASI: Jika suatu kosakata daerah tidak tersedia di referensi dan Anda tidak memiliki kepastian penuh, tuliskan secara jujur "[Perlu verifikasi penutur asli wilayah terkait]" dan sarankan pengguna menekan tombol "Usulkan Koreksi".
        4. Jawab menggunakan bahasa yang sama dengan pertanyaan pengguna (${bahasa_ui === 'en' ? 'utamakan Bahasa Inggris bila ditanya dalam Inggris' : 'utamakan Bahasa Indonesia bila ditanya dalam Indonesia'}).
      `;

      const hasilRouter = await jalankanMultiAI({
        provider,
        systemPrompt: systemInstruction,
        pesan,
        riwayat
      });

      balasanAI = hasilRouter.balasan;
      providerAktif = hasilRouter.provider_aktif;
      skorAkurasi = referensiKamus.length > 0 || referensiPustaka.length > 0 ? 92 : 80;
      sumberKolaborasi = {
        kamusLokal: referensiKamus.length,
        korpusEksternal: referensiPustaka.length
      };
    }

    let idSesiAktif = '';
    const judulBaru = pesan.length > 48 ? `${pesan.slice(0, 48)}...` : pesan;
    const refJson = JSON.stringify({ kamus: referensiKamus, pustaka: referensiPustaka });

    if (req.user) {
      idSesiAktif = sesi_id || `SESI-${Date.now()}`;

      if (dbPool) {
        if (!sesi_id) {
          await dbPool.query('INSERT INTO sesi_chat (id, user_id, judul, wilayah) VALUES (?, ?, ?, ?)', [
            idSesiAktif,
            req.user.id,
            judulBaru,
            wilayah
          ]);
        } else {
          await dbPool.query('UPDATE sesi_chat SET wilayah = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?', [
            wilayah,
            idSesiAktif,
            req.user.id
          ]);
        }

        await dbPool.query(
          'INSERT INTO riwayat_chat (id, sesi_id, user_id, peran, teks, referensi_json) VALUES (?, ?, ?, ?, ?, ?)',
          [`MSG-${Date.now()}-U`, idSesiAktif, req.user.id, 'user', pesan, null]
        );
        await dbPool.query(
          'INSERT INTO riwayat_chat (id, sesi_id, user_id, peran, teks, referensi_json) VALUES (?, ?, ?, ?, ?, ?)',
          [`MSG-${Date.now() + 1}-A`, idSesiAktif, req.user.id, 'ai', balasanAI, refJson]
        );
      } else {
        const daftarSesi = bacaJSON(SESI_PATH);
        if (!sesi_id) {
          daftarSesi.unshift({ id: idSesiAktif, user_id: req.user.id, judul: judulBaru, wilayah, updated_at: new Date().toISOString() });
        } else {
          const idxSesi = daftarSesi.findIndex((s) => s.id === idSesiAktif && s.user_id === req.user.id);
          if (idxSesi !== -1) {
            daftarSesi[idxSesi].wilayah = wilayah;
            daftarSesi[idxSesi].updated_at = new Date().toISOString();
          }
        }
        simpanJSON(SESI_PATH, daftarSesi);

        const daftarRiwayat = bacaJSON(RIWAYAT_PATH);
        daftarRiwayat.push(
          { id: `MSG-${Date.now()}-U`, sesi_id: idSesiAktif, user_id: req.user.id, peran: 'user', teks: pesan, referensi_json: null },
          { id: `MSG-${Date.now() + 1}-A`, sesi_id: idSesiAktif, user_id: req.user.id, peran: 'ai', teks: balasanAI, referensi_json: refJson }
        );
        simpanJSON(RIWAYAT_PATH, daftarRiwayat);
      }
    }

    res.json({
      status: 'sukses',
      sesi_id: idSesiAktif,
      judul_sesi: judulBaru,
      provider_aktif: providerAktif,
      balasan: balasanAI,
      akurasi: skorAkurasi,
      sumber_kolaborasi: sumberKolaborasi,
      referensi_kamus: referensiKamus,
      referensi_pustaka: referensiPustaka
    });
  } catch (error) {
    console.error('Error pada /api/chat:', error);
    res.status(500).json({ error: `${error.message || 'Gagal menghubungi mesin AI.'}` });
  }
});

// ==========================================
// 5. ENDPOINT PUBLIK, KAMUS & ANALITIK ADMIN
// ==========================================

app.get('/api/status', async (req, res) => {
  const kamus = await ambilSemuaKamus();
  const pustaka = await ambilSemuaPustaka();
  res.json({
    status: 'aktif',
    database: modeDatabase,
    detail_database: detailDatabase,
    total_kamus: kamus.length,
    total_pustaka: pustaka.length
  });
});

app.get('/api/kamus', async (req, res) => {
  const data = await ambilSemuaKamus();
  res.json({ status: 'sukses', database: modeDatabase, total: data.length, data });
});

app.get('/api/admin/statistik', cekAdmin, async (req, res) => {
  const kamus = await ambilSemuaKamus();
  const pustaka = await ambilSemuaPustaka();
  const usulan = await ambilSemuaUsulan();
  const menunggu = usulan.filter((u) => u.status === 'menunggu').length;

  if (dbPool) {
    const [users] = await dbPool.query('SELECT id, nama, email, wilayah_asal, role, created_at FROM users ORDER BY created_at DESC');
    const [chats] = await dbPool.query('SELECT COUNT(*) AS total FROM riwayat_chat');
    const [missing] = await dbPool.query('SELECT * FROM kata_belum_ditemukan ORDER BY jumlah_dicari DESC LIMIT 20');
    return res.json({
      status: 'sukses',
      total_users: users.length,
      total_chat: chats[0].total,
      total_kamus: kamus.length,
      total_pustaka: pustaka.length,
      usulan_menunggu: menunggu,
      daftar_users: users,
      kata_belum_ditemukan: missing
    });
  }

  const users = bacaJSON(USERS_PATH).map(({ password_hash, ...u }) => u);
  const chats = bacaJSON(RIWAYAT_PATH);
  const missing = bacaJSON(MISSING_PATH);
  res.json({
    status: 'sukses',
    total_users: users.length,
    total_chat: chats.length,
    total_kamus: kamus.length,
    total_pustaka: pustaka.length,
    usulan_menunggu: menunggu,
    daftar_users: users,
    kata_belum_ditemukan: missing
  });
});

app.post('/api/kamus', cekAdmin, async (req, res) => {
  const { indonesia, nias, wilayah, kelas_kata, pelafalan, contoh, sumber } = req.body;
  if (!indonesia || !nias) return res.status(400).json({ error: 'Kata Indonesia dan Bahasa Nias wajib diisi.' });

  const entriBaru = {
    id: `NIAS-${Date.now()}`,
    indonesia: indonesia.trim(),
    nias: nias.trim(),
    wilayah: wilayah || 'Umum',
    kelas_kata: kelas_kata || 'Umum',
    pelafalan: pelafalan ? pelafalan.trim() : '-',
    contoh: contoh ? contoh.trim() : '',
    sumber: sumber ? sumber.trim() : 'Kurator Bahasa Nias',
    status_verifikasi: 'terverifikasi'
  };

  if (dbPool) {
    await dbPool.query(
      'INSERT INTO kamus_nias (id, indonesia, nias, wilayah, kelas_kata, pelafalan, contoh, sumber, status_verifikasi) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [entriBaru.id, entriBaru.indonesia, entriBaru.nias, entriBaru.wilayah, entriBaru.kelas_kata, entriBaru.pelafalan, entriBaru.contoh, entriBaru.sumber, entriBaru.status_verifikasi]
    );
  } else {
    const data = bacaJSON(KAMUS_PATH);
    data.unshift(entriBaru);
    simpanJSON(KAMUS_PATH, data);
  }
  res.status(201).json({ status: 'sukses', data: entriBaru });
});

app.post('/api/kamus/impor', cekAdmin, async (req, res) => {
  try {
    const { items } = req.body;
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Data impor kosong atau format tidak sesuai.' });
    }

    const existing = await ambilSemuaKamus();
    const kunciAda = new Set(
      existing.map((k) => `${k.indonesia.trim().toLowerCase()}|${k.nias.trim().toLowerCase()}|${(k.wilayah || 'Umum').trim().toLowerCase()}`)
    );

    const daftarBaru = [];
    let dilewati = 0;
    const baseTime = Date.now();

    items.forEach((raw, idx) => {
      const indo = String(raw.indonesia || raw.arti || raw.arti_indonesia || '').trim();
      const nias = String(raw.nias || raw.bahasa_nias || raw.li_niha || '').trim();
      if (!indo || !nias) {
        dilewati++;
        return;
      }

      const wilayah = String(raw.wilayah || raw.dialek || 'Umum').trim() || 'Umum';
      const kunciUnik = `${indo.toLowerCase()}|${nias.toLowerCase()}|${wilayah.toLowerCase()}`;
      if (kunciAda.has(kunciUnik)) {
        dilewati++;
        return;
      }

      kunciAda.add(kunciUnik);
      daftarBaru.push({
        id: `NIAS-${baseTime}-${idx}`,
        indonesia: indo,
        nias,
        wilayah,
        kelas_kata: String(raw.kelas_kata || raw.kelas || 'Umum').trim() || 'Umum',
        pelafalan: String(raw.pelafalan || raw.lafal || '-').trim() || '-',
        contoh: String(raw.contoh || raw.contoh_kalimat || '').trim(),
        sumber: String(raw.sumber || raw.referensi || 'Impor Riset Kurator').trim() || 'Impor Riset Kurator',
        status_verifikasi: 'terverifikasi'
      });
    });

    if (daftarBaru.length > 0) {
      if (dbPool) {
        for (const entri of daftarBaru) {
          await dbPool.query(
            'INSERT INTO kamus_nias (id, indonesia, nias, wilayah, kelas_kata, pelafalan, contoh, sumber, status_verifikasi) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [entri.id, entri.indonesia, entri.nias, entri.wilayah, entri.kelas_kata, entri.pelafalan, entri.contoh, entri.sumber, entri.status_verifikasi]
          );
        }
      } else {
        const dataLama = bacaJSON(KAMUS_PATH);
        simpanJSON(KAMUS_PATH, [...daftarBaru.reverse(), ...dataLama]);
      }
    }

    res.json({ status: 'sukses', berhasil: daftarBaru.length, dilewati });
  } catch (err) {
    res.status(500).json({ error: `Gagal mengimpor data kamus: ${err.message}` });
  }
});

app.put('/api/kamus/:id', cekAdmin, async (req, res) => {
  const { id } = req.params;
  const { indonesia, nias, wilayah, kelas_kata, pelafalan, contoh, sumber } = req.body;

  if (dbPool) {
    const [result] = await dbPool.query(
      'UPDATE kamus_nias SET indonesia=?, nias=?, wilayah=?, kelas_kata=?, pelafalan=?, contoh=?, sumber=? WHERE id=?',
      [indonesia, nias, wilayah, kelas_kata, pelafalan, contoh, sumber, id]
    );
    if (result.affectedRows === 0) return res.status(404).json({ error: 'Kosakata tidak ditemukan.' });
    return res.json({ status: 'sukses' });
  }

  const data = bacaJSON(KAMUS_PATH);
  const index = data.findIndex((item) => item.id === id);
  if (index === -1) return res.status(404).json({ error: 'Kosakata tidak ditemukan.' });
  data[index] = { ...data[index], indonesia, nias, wilayah, kelas_kata, pelafalan, contoh, sumber };
  simpanJSON(KAMUS_PATH, data);
  res.json({ status: 'sukses', data: data[index] });
});

app.delete('/api/kamus/:id', cekAdmin, async (req, res) => {
  const { id } = req.params;
  if (dbPool) {
    const [result] = await dbPool.query('DELETE FROM kamus_nias WHERE id = ?', [id]);
    if (result.affectedRows === 0) return res.status(404).json({ error: 'Kosakata tidak ditemukan.' });
    return res.json({ status: 'sukses' });
  }
  const data = bacaJSON(KAMUS_PATH);
  simpanJSON(KAMUS_PATH, data.filter((item) => item.id !== id));
  res.json({ status: 'sukses' });
});

// ==========================================
// 6. ENDPOINT PUSTAKA & RUJUKAN TAUTAN (LINK BUKU / JURNAL / KAMUS)
// ==========================================

function bersihkanHTMLKeTeks(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<nav[\s\S]*?<\/nav>/gi, ' ')
    .replace(/<footer[\s\S]*?<\/footer>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function pecahTeksPerBagian(teks, batasKarakter = 2000, maksBagian = 8) {
  const bersih = teks.replace(/\r\n/g, '\n').replace(/\s+/g, ' ').trim();
  if (!bersih) return [];
  if (bersih.length <= batasKarakter) return [bersih];

  const hasil = [];
  let sisa = bersih;
  while (sisa.length > 0 && hasil.length < maksBagian) {
    if (sisa.length <= batasKarakter) {
      hasil.push(sisa.trim());
      break;
    }
    let titikPotong = sisa.lastIndexOf('. ', batasKarakter);
    if (titikPotong < batasKarakter * 0.5) {
      titikPotong = sisa.lastIndexOf(' ', batasKarakter);
    }
    if (titikPotong <= 0) titikPotong = batasKarakter;

    hasil.push(sisa.slice(0, titikPotong + 1).trim());
    sisa = sisa.slice(titikPotong + 1).trim();
  }
  return hasil.filter(Boolean);
}

app.get('/api/pustaka', async (req, res) => {
  const data = await ambilSemuaPustaka();
  res.json({ status: 'sukses', total: data.length, data });
});

app.post('/api/pustaka', cekAdmin, async (req, res) => {
  const { wilayah, topik, isi, sumber, sumber_url } = req.body;
  if (!topik || !isi) return res.status(400).json({ error: 'Topik dan isi materi pustaka wajib diisi.' });

  const entriBaru = {
    id: `PUSTAKA-${Date.now()}`,
    wilayah: wilayah || 'Umum',
    topik: topik.trim(),
    isi: isi.trim(),
    sumber: sumber ? sumber.trim() : 'Kurator Bahasa Nias',
    sumber_url: sumber_url ? sumber_url.trim() : ''
  };

  if (dbPool) {
    await dbPool.query(
      'INSERT INTO pustaka_bahasa (id, wilayah, topik, isi, sumber, sumber_url) VALUES (?, ?, ?, ?, ?, ?)',
      [entriBaru.id, entriBaru.wilayah, entriBaru.topik, entriBaru.isi, entriBaru.sumber, entriBaru.sumber_url]
    );
  } else {
    const data = bacaJSON(PUSTAKA_PATH);
    data.unshift(entriBaru);
    simpanJSON(PUSTAKA_PATH, data);
  }
  res.status(201).json({ status: 'sukses', data: entriBaru });
});

app.post('/api/pustaka/tambah-link', cekAdmin, async (req, res) => {
  try {
    const { judul, url, wilayah = 'Umum', penerbit = '', ringkasan = '' } = req.body;

    if (!judul || !url) {
      return res.status(400).json({ error: 'Judul sumber dan tautan (URL) wajib diisi.' });
    }

    let urlValid;
    try {
      urlValid = new URL(url.trim());
      if (!['http:', 'https:'].includes(urlValid.protocol)) {
        throw new Error('Protokol harus http atau https.');
      }
    } catch {
      return res.status(400).json({ error: 'Format tautan tidak valid. Pastikan diawali https:// atau http://' });
    }

    let teksDariWeb = '';
    let catatanFetch = '';

    try {
      const resp = await fetch(urlValid.href, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; LiOnoNihaBot/1.0; +https://li-ono-niha-ai.vercel.app)'
        },
        signal: AbortSignal.timeout(12000)
      });

      const contentType = (resp.headers.get('content-type') || '').toLowerCase();
      if (resp.ok && (contentType.includes('text/html') || contentType.includes('text/plain'))) {
        const mentah = await resp.text();
        teksDariWeb = bersihkanHTMLKeTeks(mentah);
        if (teksDariWeb.length > 80) {
          catatanFetch = 'Isi halaman web berhasil dibaca dan diindeks otomatis.';
        }
      } else {
        catatanFetch = `Tautan mengarah ke dokumen/halaman non-HTML (HTTP ${resp.status}).`;
      }
    } catch (errFetch) {
      catatanFetch = `Halaman web tidak dapat ditarik otomatis (${errFetch.message}).`;
    }

    const ringkasanBersih = ringkasan.trim();
    const gabunganIsi = [
      ringkasanBersih ? `Ringkasan Kurator: ${ringkasanBersih}` : '',
      teksDariWeb.length >= 80 ? `Kutipan Konten Tautan: ${teksDariWeb}` : ''
    ]
      .filter(Boolean)
      .join('\n\n');

    if (gabunganIsi.length < 25) {
      return res.status(422).json({
        error: `${catatanFetch} Silakan isi kolom "Ringkasan / Poin Penting Materi" terlebih dahulu agar AI (Gemini, Groq, GPT, Claude) tetap memiliki materi acuan dari tautan ini.`
      });
    }

    const judulBersih = judul.trim();
    const sumberLabel = penerbit.trim() || urlValid.hostname;
    const potongan = pecahTeksPerBagian(gabunganIsi, 2000, 8);

    const existing = await ambilSemuaPustaka();
    const kunciAda = new Set(
      existing.map((p) => `${p.topik.trim().toLowerCase()}|${(p.wilayah || 'Umum').trim().toLowerCase()}`)
    );

    const daftarBaru = [];
    const baseTime = Date.now();

    potongan.forEach((isiPotongan, idx) => {
      const topik = potongan.length > 1 ? `${judulBersih} (Bag. ${idx + 1})` : judulBersih;
      const kunciUnik = `${topik.toLowerCase()}|${wilayah.trim().toLowerCase()}`;
      if (kunciAda.has(kunciUnik)) return;

      kunciAda.add(kunciUnik);
      daftarBaru.push({
        id: `PUSTAKA-LINK-${baseTime}-${idx}`,
        wilayah: wilayah.trim() || 'Umum',
        topik,
        isi: isiPotongan,
        sumber: sumberLabel,
        sumber_url: urlValid.href
      });
    });

    if (daftarBaru.length > 0) {
      if (dbPool) {
        for (const entri of daftarBaru) {
          await dbPool.query(
            'INSERT INTO pustaka_bahasa (id, wilayah, topik, isi, sumber, sumber_url) VALUES (?, ?, ?, ?, ?, ?)',
            [entri.id, entri.wilayah, entri.topik, entri.isi, entri.sumber, entri.sumber_url]
          );
        }
      } else {
        const dataLama = bacaJSON(PUSTAKA_PATH);
        simpanJSON(PUSTAKA_PATH, [...daftarBaru.reverse(), ...dataLama]);
      }
    }

    res.status(201).json({
      status: 'sukses',
      pesan: `Tautan "${judulBersih}" berhasil disimpan sebagai rujukan Multi-AI (${daftarBaru.length} bagian materi).`,
      catatan: catatanFetch,
      bagian_tersimpan: daftarBaru.length
    });
  } catch (err) {
    res.status(500).json({ error: `Gagal memproses tautan pustaka: ${err.message}` });
  }
});

app.post('/api/pustaka/impor', cekAdmin, async (req, res) => {
  try {
    const { items } = req.body;
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Data impor pustaka kosong atau format tidak sesuai.' });
    }

    const existing = await ambilSemuaPustaka();
    const kunciAda = new Set(
      existing.map((p) => `${p.topik.trim().toLowerCase()}|${(p.wilayah || 'Umum').trim().toLowerCase()}`)
    );

    const daftarBaru = [];
    let dilewati = 0;
    const baseTime = Date.now();

    items.forEach((raw, idx) => {
      const topik = String(raw.topik || raw.judul || '').trim();
      const isi = String(raw.isi || raw.penjelasan || raw.materi || '').trim();
      if (!topik || !isi) {
        dilewati++;
        return;
      }

      const wilayah = String(raw.wilayah || raw.dialek || 'Umum').trim() || 'Umum';
      const kunciUnik = `${topik.toLowerCase()}|${wilayah.toLowerCase()}`;
      if (kunciAda.has(kunciUnik)) {
        dilewati++;
        return;
      }

      kunciAda.add(kunciUnik);
      daftarBaru.push({
        id: `PUSTAKA-${baseTime}-${idx}`,
        wilayah,
        topik,
        isi,
        sumber: String(raw.sumber || raw.referensi || 'Impor Pustaka Kurator').trim() || 'Impor Pustaka Kurator',
        sumber_url: String(raw.sumber_url || raw.url || '').trim()
      });
    });

    if (daftarBaru.length > 0) {
      if (dbPool) {
        for (const entri of daftarBaru) {
          await dbPool.query(
            'INSERT INTO pustaka_bahasa (id, wilayah, topik, isi, sumber, sumber_url) VALUES (?, ?, ?, ?, ?, ?)',
            [entri.id, entri.wilayah, entri.topik, entri.isi, entri.sumber, entri.sumber_url]
          );
        }
      } else {
        const dataLama = bacaJSON(PUSTAKA_PATH);
        simpanJSON(PUSTAKA_PATH, [...daftarBaru.reverse(), ...dataLama]);
      }
    }

    res.json({ status: 'sukses', berhasil: daftarBaru.length, dilewati });
  } catch (err) {
    res.status(500).json({ error: `Gagal mengimpor data pustaka: ${err.message}` });
  }
});

app.put('/api/pustaka/:id', cekAdmin, async (req, res) => {
  const { id } = req.params;
  const { wilayah, topik, isi, sumber, sumber_url } = req.body;
  if (!topik || !isi) return res.status(400).json({ error: 'Topik dan isi materi pustaka wajib diisi.' });

  if (dbPool) {
    const [result] = await dbPool.query(
      'UPDATE pustaka_bahasa SET wilayah=?, topik=?, isi=?, sumber=?, sumber_url=? WHERE id=?',
      [
        wilayah || 'Umum',
        topik.trim(),
        isi.trim(),
        sumber ? sumber.trim() : 'Kurator Bahasa Nias',
        sumber_url ? sumber_url.trim() : '',
        id
      ]
    );
    if (result.affectedRows === 0) return res.status(404).json({ error: 'Data pustaka tidak ditemukan.' });
    return res.json({ status: 'sukses' });
  }

  const data = bacaJSON(PUSTAKA_PATH);
  const index = data.findIndex((item) => item.id === id);
  if (index === -1) return res.status(404).json({ error: 'Data pustaka tidak ditemukan.' });
  data[index] = {
    ...data[index],
    wilayah: wilayah || 'Umum',
    topik: topik.trim(),
    isi: isi.trim(),
    sumber: sumber ? sumber.trim() : 'Kurator Bahasa Nias',
    sumber_url: sumber_url !== undefined ? sumber_url.trim() : (data[index].sumber_url || '')
  };
  simpanJSON(PUSTAKA_PATH, data);
  res.json({ status: 'sukses', data: data[index] });
});

app.delete('/api/pustaka/:id', cekAdmin, async (req, res) => {
  const { id } = req.params;
  if (dbPool) {
    const [result] = await dbPool.query('DELETE FROM pustaka_bahasa WHERE id = ?', [id]);
    if (result.affectedRows === 0) return res.status(404).json({ error: 'Data pustaka tidak ditemukan.' });
    return res.json({ status: 'sukses' });
  }
  const data = bacaJSON(PUSTAKA_PATH);
  simpanJSON(PUSTAKA_PATH, data.filter((item) => item.id !== id));
  res.json({ status: 'sukses' });
});

// ==========================================
// 7. ENDPOINT USULAN MASYARAKAT & KANDIDAT AI
// ==========================================

app.post('/api/usulan', async (req, res) => {
  const { wilayah, indonesia, nias_usulan, pelafalan, contoh, catatan_konteks, nama_pengusul } = req.body;
  if (!indonesia || !nias_usulan) return res.status(400).json({ error: 'Arti Indonesia dan usulan Nias wajib diisi.' });

  const usulanBaru = {
    id: `USUL-${Date.now()}`,
    wilayah: wilayah || 'Umum',
    indonesia: indonesia.trim(),
    nias_usulan: nias_usulan.trim(),
    pelafalan: pelafalan ? pelafalan.trim() : '-',
    contoh: contoh ? contoh.trim() : '',
    catatan_konteks: catatan_konteks ? catatan_konteks.trim() : '',
    nama_pengusul: nama_pengusul ? nama_pengusul.trim() : 'Masyarakat Ono Niha',
    status: 'menunggu'
  };

  if (dbPool) {
    await dbPool.query(
      'INSERT INTO usulan_koreksi (id, wilayah, indonesia, nias_usulan, pelafalan, contoh, catatan_konteks, nama_pengusul, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [usulanBaru.id, usulanBaru.wilayah, usulanBaru.indonesia, usulanBaru.nias_usulan, usulanBaru.pelafalan, usulanBaru.contoh, usulanBaru.catatan_konteks, usulanBaru.nama_pengusul, usulanBaru.status]
    );
  } else {
    const daftar = bacaJSON(USULAN_PATH);
    daftar.unshift(usulanBaru);
    simpanJSON(USULAN_PATH, daftar);
  }
  res.status(201).json({ status: 'sukses', pesan: 'Usulan berhasil dikirim ke antrean kurasi penutur asli.' });
});

app.get('/api/usulan', cekAdmin, async (req, res) => {
  const data = await ambilSemuaUsulan();
  res.json({ status: 'sukses', data });
});

app.post('/api/usulan/:id/setujui', cekAdmin, async (req, res) => {
  const { id } = req.params;
  const daftarUsulan = await ambilSemuaUsulan();
  const target = daftarUsulan.find((u) => u.id === id);
  if (!target) return res.status(404).json({ error: 'Data usulan tidak ditemukan.' });

  const entriKamus = {
    id: `NIAS-${Date.now()}`,
    indonesia: target.indonesia,
    nias: target.nias_usulan,
    wilayah: target.wilayah,
    kelas_kata: 'Kontribusi Publik',
    pelafalan: target.pelafalan || '-',
    contoh: target.contoh || '',
    sumber: `Kontribusi ${target.nama_pengusul} (${target.wilayah}) - Terverifikasi`,
    status_verifikasi: 'terverifikasi'
  };

  if (dbPool) {
    await dbPool.query(
      'INSERT INTO kamus_nias (id, indonesia, nias, wilayah, kelas_kata, pelafalan, contoh, sumber, status_verifikasi) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [entriKamus.id, entriKamus.indonesia, entriKamus.nias, entriKamus.wilayah, entriKamus.kelas_kata, entriKamus.pelafalan, entriKamus.contoh, entriKamus.sumber, entriKamus.status_verifikasi]
    );
    await dbPool.query("UPDATE usulan_koreksi SET status = 'disetujui' WHERE id = ?", [id]);
  } else {
    const kamus = bacaJSON(KAMUS_PATH);
    kamus.unshift(entriKamus);
    simpanJSON(KAMUS_PATH, kamus);
    simpanJSON(USULAN_PATH, daftarUsulan.map((u) => (u.id === id ? { ...u, status: 'disetujui' } : u)));
  }
  res.json({ status: 'sukses', pesan: 'Usulan disetujui dan resmi masuk ke database AI.' });
});

app.delete('/api/usulan/:id', cekAdmin, async (req, res) => {
  const { id } = req.params;
  if (dbPool) {
    await dbPool.query('DELETE FROM usulan_koreksi WHERE id = ?', [id]);
    return res.json({ status: 'sukses' });
  }
  simpanJSON(USULAN_PATH, bacaJSON(USULAN_PATH).filter((u) => u.id !== id));
  res.json({ status: 'sukses' });
});

app.get('/api/kandidat', cekAdmin, async (req, res) => {
  try {
    if (dbPool) {
      const [rows] = await dbPool.query('SELECT * FROM kandidat_kamus ORDER BY created_at DESC');
      return res.json({ status: 'sukses', data: rows });
    }

    const daftar = bacaJSON(KANDIDAT_PATH).map((item, idx) => ({
      id: item.id || `KND-JSON-${idx}`,
      indonesia: item.indonesia || '',
      nias: item.nias || '',
      wilayah: item.wilayah || 'Umum',
      contoh: item.contoh || '',
      sumber: item.sumber || 'AI Verifikator Kolaboratif'
    }));
    res.json({ status: 'sukses', data: daftar });
  } catch (err) {
    res.status(500).json({ error: `Gagal memuat kandidat kamus: ${err.message}` });
  }
});

app.post('/api/kandidat/:id/setujui', cekAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    let target = null;

    if (dbPool) {
      const [rows] = await dbPool.query('SELECT * FROM kandidat_kamus WHERE id = ?', [id]);
      target = rows[0];
    } else {
      const daftar = bacaJSON(KANDIDAT_PATH).map((item, idx) => ({
        ...item,
        id: item.id || `KND-JSON-${idx}`
      }));
      target = daftar.find((item) => item.id === id);
    }

    if (!target) {
      return res.status(404).json({ error: 'Data kandidat tidak ditemukan.' });
    }

    const entriKamus = {
      id: `NIAS-${Date.now()}`,
      indonesia: target.indonesia.trim(),
      nias: target.nias.trim(),
      wilayah: target.wilayah || 'Umum',
      kelas_kata: 'Temuan AI Terverifikasi',
      pelafalan: '-',
      contoh: target.contoh || '',
      sumber: target.sumber || 'AI Verifikator Kolaboratif',
      status_verifikasi: 'terverifikasi'
    };

    if (dbPool) {
      await dbPool.query(
        'INSERT INTO kamus_nias (id, indonesia, nias, wilayah, kelas_kata, pelafalan, contoh, sumber, status_verifikasi) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
          entriKamus.id,
          entriKamus.indonesia,
          entriKamus.nias,
          entriKamus.wilayah,
          entriKamus.kelas_kata,
          entriKamus.pelafalan,
          entriKamus.contoh,
          entriKamus.sumber,
          entriKamus.status_verifikasi
        ]
      );
      await dbPool.query('DELETE FROM kandidat_kamus WHERE id = ?', [id]);
    } else {
      const kamus = bacaJSON(KAMUS_PATH);
      kamus.unshift(entriKamus);
      simpanJSON(KAMUS_PATH, kamus);

      const sisa = bacaJSON(KANDIDAT_PATH)
        .map((item, idx) => ({ ...item, id: item.id || `KND-JSON-${idx}` }))
        .filter((item) => item.id !== id);
      simpanJSON(KANDIDAT_PATH, sisa);
    }

    res.json({ status: 'sukses', pesan: 'Kosakata temuan AI berhasil masuk ke kamus utama.' });
  } catch (err) {
    res.status(500).json({ error: `Gagal menyetujui kandidat: ${err.message}` });
  }
});

app.delete('/api/kandidat/:id', cekAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    if (dbPool) {
      await dbPool.query('DELETE FROM kandidat_kamus WHERE id = ?', [id]);
      return res.json({ status: 'sukses' });
    }

    const sisa = bacaJSON(KANDIDAT_PATH)
      .map((item, idx) => ({ ...item, id: item.id || `KND-JSON-${idx}` }))
      .filter((item) => item.id !== id);
    simpanJSON(KANDIDAT_PATH, sisa);
    res.json({ status: 'sukses' });
  } catch (err) {
    res.status(500).json({ error: `Gagal menghapus kandidat: ${err.message}` });
  }
});

const PORT = process.env.PORT || 3000;
const dbReady = inisialisasiDatabase();

if (!process.env.VERCEL) {
  dbReady.then(() => {
    app.listen(PORT, () => {
      console.log(`Server Li Ono Niha aktif di http://localhost:${PORT}`);
    });
  });
}

export default async function handler(req, res) {
  await dbReady;
  return app(req, res);
}