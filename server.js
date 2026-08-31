const http = require('http');
const url = require('url');
const crypto = require('crypto');
const db = require('./db');


const sessions = new Map(); 

const SESSION_COOKIE_NAME = 'sid';
const SESSION_MAX_AGE_MS = 1000 * 60 * 60 * 2; // 2 jam

function buatSessionId() {
  return crypto.randomBytes(32).toString('hex');
}

function parseCookies(req) {
  const header = req.headers.cookie;
  const cookies = {};
  if (!header) return cookies;

  header.split(';').forEach((pair) => {
    const idx = pair.indexOf('=');
    if (idx === -1) return;
    const key = pair.slice(0, idx).trim();
    const val = pair.slice(idx + 1).trim();
    cookies[key] = decodeURIComponent(val);
  });

  return cookies;
}

function getSessionUser(req) {
  const cookies = parseCookies(req);
  const sid = cookies[SESSION_COOKIE_NAME];
  if (!sid) return null;

  const session = sessions.get(sid);
  if (!session) return null;

  if (Date.now() - session.createdAt > SESSION_MAX_AGE_MS) {
    sessions.delete(sid);
    return null;
  }

  return { sid, ...session };
}

function getRequestBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk.toString(); });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (err) {
        reject(err);
      }
    });
  });
}

function sendJSON(res, statusCode, data, extraHeaders = {}, origin = '*') {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    ...extraHeaders,
  });
  res.end(JSON.stringify(data));
}

function formatPuisi(row) {
  const isiBersih = (row.isi || '').replace(/<[^>]*>/g, '');
  const excerpt = isiBersih.length > 180 ? isiBersih.slice(0, 180) + '…' : isiBersih;
  const wordCount = isiBersih.trim().split(/\s+/).filter(Boolean).length;
  const readingMin = Math.max(1, Math.ceil(wordCount / 150));

  const nama = row.nama_penulis || 'Anonim';
  const inisial = nama
    .trim()
    .split(' ')
    .filter(Boolean)
    .map((w) => w[0].toUpperCase())
    .slice(0, 2)
    .join('');

  const tgl = row.tgl_submit
    ? new Date(row.tgl_submit).toLocaleDateString('id-ID', { day: '2-digit', month: 'short' })
    : '';

  return {
    id: row.id,
    judul: row.judul,
    excerpt,
    kategori: row.kategori,
    tanggal: tgl,
    reading_time: `${readingMin} mnt baca`,
    penulis: nama,
    inisial: inisial || '?',
  };
}

const server = http.createServer(async (req, res) => {
  const parsedUrl = url.parse(req.url, true);
  const path = parsedUrl.pathname;
  const method = req.method;

  const origin = req.headers.origin || '*';

  const puisiIdMatch = path.match(/^\/puisi\/(\d+)$/);

  if (method === 'OPTIONS') {
    return sendJSON(res, 200, {}, {}, origin);
  }

  try {

    if (path === '/register' && method === 'POST') {
      const { nama, username, password } = await getRequestBody(req);

      if (!nama || !username || !password) {
        return sendJSON(res, 400, { message: 'Nama, username, dan password wajib diisi' }, {}, origin);
      }

      const [existing] = await db.query('SELECT id FROM users WHERE username = ?', [username]);
      if (existing.length > 0) {
        return sendJSON(res, 409, { message: 'Username sudah digunakan' }, {}, origin);
      }

      const [result] = await db.query(
        'INSERT INTO users (nama, username, password) VALUES (?, ?, ?)',
        [nama, username, password]
      );

      return sendJSON(res, 201, {
        success: true,
        message: 'Registrasi berhasil',
        id: result.insertId,
      }, {}, origin);
    }

    if (path === '/login' && method === 'POST') {
      const { username, password } = await getRequestBody(req);

      if (!username || !password) {
        return sendJSON(res, 400, { message: 'Username dan password wajib diisi' }, {}, origin);
      }

      const [rows] = await db.query('SELECT * FROM users WHERE username = ?', [username]);

      if (rows.length === 0) {
        return sendJSON(res, 401, { message: 'Username atau password salah' }, {}, origin);
      }

      const user = rows[0];

      if (password !== user.password) {
        return sendJSON(res, 401, { message: 'Username atau password salah' }, {}, origin);
      }

      delete user.password;

      const sid = buatSessionId();
      sessions.set(sid, {
        userId: user.id,
        username: user.username,
        nama: user.nama,
        createdAt: Date.now(),
      });

      const cookie = `${SESSION_COOKIE_NAME}=${sid}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${SESSION_MAX_AGE_MS / 1000}`;

      return sendJSON(res, 200, {
        message: 'Login berhasil',
        user,
      }, { 'Set-Cookie': cookie }, origin);
    }


    if (path === '/me' && method === 'GET') {
      const session = getSessionUser(req);

      if (!session) {
        return sendJSON(res, 401, { message: 'Belum login' }, {}, origin);
      }

      return sendJSON(res, 200, {
        success: true,
        user: {
          id: session.userId,
          username: session.username,
          nama: session.nama,
        },
      }, {}, origin);
    }


    if (path === '/logout' && method === 'POST') {
      const cookies = parseCookies(req);
      const sid = cookies[SESSION_COOKIE_NAME];

      if (sid) sessions.delete(sid);

      const expiredCookie = `${SESSION_COOKIE_NAME}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`;

      return sendJSON(res, 200, { success: true, message: 'Logout berhasil' }, { 'Set-Cookie': expiredCookie }, origin);
    }

    if (path === '/puisi' && method === 'GET') {
      const limit = parseInt(parsedUrl.query.limit) || 3;
      const offset = parseInt(parsedUrl.query.offset) || 0;

      const [rows] = await db.query(
        `SELECT p.id, p.judul, p.isi, p.kategori, p.tgl_submit,
                u.nama AS nama_penulis
         FROM puisi p
         LEFT JOIN users u ON u.id = p.user_id
         ORDER BY p.tgl_submit DESC, p.id DESC
         LIMIT ? OFFSET ?`,
        [limit, offset]
      );

      const data = rows.map(formatPuisi);

      return sendJSON(res, 200, { success: true, data }, {}, origin);
    }

    if (puisiIdMatch && method === 'GET') {
      const id = puisiIdMatch[1];

      const [rows] = await db.query('SELECT * FROM puisi WHERE id = ?', [id]);

      if (rows.length === 0) {
        return sendJSON(res, 404, { message: 'Puisi tidak ditemukan' }, {}, origin);
      }

      return sendJSON(res, 200, { success: true, data: rows[0] }, {}, origin);
    }


    if (path === '/puisi' && method === 'POST') {
      const session = getSessionUser(req);
      if (!session) {
        return sendJSON(res, 401, { message: 'Kamu harus login dulu' }, {}, origin);
      }

      const { judul, isi, kategori, keyword } = await getRequestBody(req);

      if (!judul || !isi) {
        return sendJSON(res, 400, { message: 'judul dan isi wajib diisi' }, {}, origin);
      }

      const [result] = await db.query(
        `INSERT INTO puisi (user_id, judul, tgl_submit, isi, kategori, keyword)
         VALUES (?, ?, CURDATE(), ?, ?, ?)`,
        [session.userId, judul, isi, kategori || null, keyword || null]
      );

      return sendJSON(res, 201, {
        success: true,
        message: 'Puisi berhasil ditambahkan',
        id: result.insertId,
      }, {}, origin);
    }

    if (puisiIdMatch && method === 'PUT') {
      const session = getSessionUser(req);
      if (!session) {
        return sendJSON(res, 401, { message: 'Kamu harus login dulu' }, {}, origin);
      }

      const id = puisiIdMatch[1];
      const { judul, isi, kategori, keyword } = await getRequestBody(req);

      if (!judul || !isi) {
        return sendJSON(res, 400, { message: 'judul dan isi wajib diisi' }, {}, origin);
      }

      const [result] = await db.query(
        `UPDATE puisi SET judul = ?, isi = ?, kategori = ?, keyword = ? WHERE id = ?`,
        [judul, isi, kategori || null, keyword || null, id]
      );

      if (result.affectedRows === 0) {
        return sendJSON(res, 404, { message: 'Puisi tidak ditemukan' }, {}, origin);
      }

      return sendJSON(res, 200, { success: true, message: 'Puisi berhasil diperbarui' }, {}, origin);
    }

    if (puisiIdMatch && method === 'DELETE') {
      const session = getSessionUser(req);
      if (!session) {
        return sendJSON(res, 401, { message: 'Kamu harus login dulu' }, {}, origin);
      }

      const id = puisiIdMatch[1];

      const [result] = await db.query('DELETE FROM puisi WHERE id = ?', [id]);

      if (result.affectedRows === 0) {
        return sendJSON(res, 404, { message: 'Puisi tidak ditemukan' }, {}, origin);
      }

      return sendJSON(res, 200, { success: true, message: 'Puisi berhasil dihapus' }, {}, origin);
    }

    sendJSON(res, 404, { message: 'Endpoint tidak ditemukan' }, {}, origin);

  } catch (err) {
    sendJSON(res, 500, { error: err.message }, {}, origin);
  }
});

const PORT = 3000;
server.listen(PORT, () => {
  console.log(`Server jalan di http://localhost:${PORT}`);
  console.log('Sesi disimpan di memori lokal proses ini (stateful).');
});