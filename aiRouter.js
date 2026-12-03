// aiRouter.js — Penghubung Multi-AI untuk Li Ono Niha (ES Module)

const TIMEOUT_MS = 15000;

function normalisasiRiwayat(riwayat = [], peranAsisten = 'assistant') {
  const hasil = [];
  for (const item of riwayat.slice(-6)) {
    if (!item || !item.teks || !String(item.teks).trim()) continue;
    const role = item.peran === 'user' ? 'user' : peranAsisten;
    const teks = String(item.teks).trim();

    if (hasil.length > 0 && hasil[hasil.length - 1].role === role) {
      hasil[hasil.length - 1].content += `\n${teks}`;
    } else {
      hasil.push({ role, content: teks });
    }
  }

  if (hasil.length > 0 && hasil[hasil.length - 1].role === 'user') {
    hasil.pop();
  }
  return hasil;
}

async function parseJsonAman(res) {
  const raw = await res.text();
  try {
    return JSON.parse(raw);
  } catch {
    return { error: { message: `HTTP ${res.status}: ${raw.slice(0, 120)}` } };
  }
}

async function panggilGemini({ systemPrompt, pesan, riwayat = [] }) {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) throw new Error('GEMINI_API_KEY belum diatur');
  if (!apiKey.startsWith('AIza')) {
    throw new Error('Format GEMINI_API_KEY tidak valid (harus berawalan AIzaSy...)');
  }

  const model = process.env.GEMINI_MODEL || 'gemini-3-flash-preview';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;

  const riwayatBersih = normalisasiRiwayat(riwayat, 'model').map((r) => ({
    role: r.role,
    parts: [{ text: r.content }]
  }));

  const contents = [
    ...riwayatBersih,
    { role: 'user', parts: [{ text: pesan }] }
  ];

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents,
      generationConfig: { temperature: 0.3 }
    })
  });

  const data = await parseJsonAman(res);
  if (!res.ok) throw new Error(data.error?.message || `Gagal memanggil Gemini (${res.status})`);
  return data.candidates?.[0]?.content?.parts?.[0]?.text || '';
}

async function panggilGroq({ systemPrompt, pesan, riwayat = [] }) {
  const apiKey = (process.env.GROQ_API_KEY || '').trim();
  if (!apiKey) throw new Error('GROQ_API_KEY belum diatur');

  const messages = [
    { role: 'system', content: systemPrompt },
    ...normalisasiRiwayat(riwayat, 'assistant'),
    { role: 'user', content: pesan }
  ];

  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`
    },
    signal: AbortSignal.timeout(TIMEOUT_MS),
    body: JSON.stringify({
      model: process.env.GROQ_MODEL || 'llama-3.3-70b-versatile',
      messages,
      temperature: 0.3
    })
  });

  const data = await parseJsonAman(res);
  if (!res.ok) throw new Error(data.error?.message || `Gagal memanggil Groq (${res.status})`);
  return data.choices?.[0]?.message?.content || '';
}

async function panggilOpenAI({ systemPrompt, pesan, riwayat = [] }) {
  const apiKey = (process.env.OPENAI_API_KEY || '').trim();
  if (!apiKey) throw new Error('OPENAI_API_KEY belum diatur');

  const messages = [
    { role: 'system', content: systemPrompt },
    ...normalisasiRiwayat(riwayat, 'assistant'),
    { role: 'user', content: pesan }
  ];

  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`
    },
    signal: AbortSignal.timeout(TIMEOUT_MS),
    body: JSON.stringify({
      model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
      messages,
      temperature: 0.3
    })
  });

  const data = await parseJsonAman(res);
  if (!res.ok) throw new Error(data.error?.message || `Gagal memanggil ChatGPT (${res.status})`);
  return data.choices?.[0]?.message?.content || '';
}

async function panggilClaude({ systemPrompt, pesan, riwayat = [] }) {
  const apiKey = (process.env.CLAUDE_API_KEY || '').trim();
  if (!apiKey) throw new Error('CLAUDE_API_KEY belum diatur');
  if (!apiKey.startsWith('sk-ant-api')) {
    throw new Error('Format CLAUDE_API_KEY tidak valid (harus berawalan sk-ant-api03-...)');
  }

  const messages = [
    ...normalisasiRiwayat(riwayat, 'assistant'),
    { role: 'user', content: pesan }
  ];

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01'
    },
    signal: AbortSignal.timeout(TIMEOUT_MS),
    body: JSON.stringify({
      model: process.env.CLAUDE_MODEL || 'claude-3-5-haiku-latest',
      max_tokens: 1024,
      system: systemPrompt,
      messages,
      temperature: 0.3
    })
  });

  const data = await parseJsonAman(res);
  if (!res.ok) throw new Error(data.error?.message || `Gagal memanggil Claude (${res.status})`);
  return data.content?.[0]?.text || '';
}

const DAFTAR_MESIN = {
  gemini: { nama: 'Gemini', fn: panggilGemini, keyEnv: 'GEMINI_API_KEY' },
  groq: { nama: 'Groq', fn: panggilGroq, keyEnv: 'GROQ_API_KEY' },
  openai: { nama: 'ChatGPT', fn: panggilOpenAI, keyEnv: 'OPENAI_API_KEY' },
  claude: { nama: 'Claude', fn: panggilClaude, keyEnv: 'CLAUDE_API_KEY' }
};

export async function jalankanMultiAI({ provider = 'auto', systemPrompt, pesan, riwayat = [] }) {
  const urutan =
    provider && provider !== 'auto' && DAFTAR_MESIN[provider]
      ? [provider, ...Object.keys(DAFTAR_MESIN).filter((k) => k !== provider)]
      : ['gemini', 'groq', 'openai', 'claude'];

  const catatanError = [];

  for (const kode of urutan) {
    const mesin = DAFTAR_MESIN[kode];
    if (!(process.env[mesin.keyEnv] || '').trim()) continue;

    try {
      const balasan = await mesin.fn({ systemPrompt, pesan, riwayat });
      if (balasan && balasan.trim()) {
        return { balasan, provider_aktif: mesin.nama };
      }
    } catch (err) {
      catatanError.push(`${mesin.nama}: ${err.message}`);
    }
  }

  throw new Error(
    catatanError.length > 0
      ? `Semua mesin AI gagal merespons. Detail: ${catatanError.join(' | ')}`
      : 'Belum ada API Key AI yang aktif di file .env.'
  );
}