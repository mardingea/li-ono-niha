CREATE DATABASE IF NOT EXISTS db_li_ono_niha CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE db_li_ono_niha;

CREATE TABLE IF NOT EXISTS users (
  id VARCHAR(50) PRIMARY KEY,
  nama VARCHAR(100) NOT NULL,
  email VARCHAR(150) NOT NULL UNIQUE,
  password_hash VARCHAR(255) NOT NULL,
  wilayah_asal VARCHAR(50) DEFAULT 'Umum',
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS sesi_chat (
  id VARCHAR(50) PRIMARY KEY,
  user_id VARCHAR(50) NOT NULL,
  judul VARCHAR(255) NOT NULL,
  wilayah VARCHAR(50) DEFAULT 'Umum',
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS riwayat_chat (
  id VARCHAR(50) PRIMARY KEY,
  sesi_id VARCHAR(50) NOT NULL,
  user_id VARCHAR(50) NOT NULL,
  peran ENUM('user', 'ai') NOT NULL,
  teks TEXT NOT NULL,
  referensi_json TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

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
);

CREATE TABLE IF NOT EXISTS pustaka_bahasa (
  id VARCHAR(50) PRIMARY KEY,
  wilayah VARCHAR(50) DEFAULT 'Umum',
  topik VARCHAR(255) NOT NULL,
  isi TEXT NOT NULL,
  sumber VARCHAR(255) NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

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
);

CREATE TABLE IF NOT EXISTS kata_belum_ditemukan (
  kata_pencarian VARCHAR(100) NOT NULL,
  wilayah VARCHAR(50) NOT NULL,
  jumlah_dicari INT DEFAULT 1,
  terakhir_dicari TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (kata_pencarian, wilayah)
);