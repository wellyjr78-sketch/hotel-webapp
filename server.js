require('dotenv').config();
const express = require('express');
const helmet = require('helmet');
const morgan = require('morgan');
const bodyParser = require('body-parser');
const cookieParser = require('cookie-parser');
const basicAuth = require('express-basic-auth');
const csrf = require('csurf');
const rateLimit = require('express-rate-limit');
const dayjs = require('dayjs');
const Database = require('better-sqlite3');
const midtransClient = require('midtrans-client');

// Midtrans signature validation helper (for transaction_status notifications)
// For production, Midtrans recommends validating using the provided server key and payload fields.
// This function demonstrates checking a simple example signature if provided. Adjust to the exact signature method Midtrans uses (see their docs).
const crypto = require('crypto');
function validateMidtransSignature(rawBody, serverKey, receivedSignature) {
  if (!receivedSignature) return false;
  // Example: compute sha512 of rawBody + serverKey (adapt depending on provider)
  try {
    const computed = crypto.createHash('sha512').update(rawBody + serverKey).digest('hex');
    return computed === receivedSignature;
  } catch (e) {
    console.error('Signature validation error', e);
    return false;
  }
}

const app = express();
const db = new Database('hotel.db');

app.set('view engine', 'ejs');
app.set('views', __dirname + '/views');
app.use(express.static(__dirname + '/public'));
app.use(helmet());
app.use(morgan('dev'));
app.use(bodyParser.urlencoded({ extended: false }));
app.use(bodyParser.json());
app.use(cookieParser());

// Rate limit
const limiter = rateLimit({ windowMs: 60 * 1000, limit: 120 });
app.use(limiter);

// CSRF for forms
const csrfProtection = csrf({ cookie: true });

// Midtrans client (Snap)
const snap = new midtransClient.Snap({
  isProduction: (process.env.MIDTRANS_IS_PRODUCTION === 'true'),
  serverKey: process.env.MIDTRANS_SERVER_KEY || '',
  clientKey: process.env.MIDTRANS_CLIENT_KEY || ''
});

function nightsBetween(a, b) {
  const d1 = dayjs(a);
  const d2 = dayjs(b);
  return Math.max(1, d2.diff(d1, 'day'));
}

function getAvailableRooms(check_in, check_out, type=null) {
  const params = { check_in, check_out };
  const stmt = db.prepare(`
    SELECT r.* FROM rooms r
    WHERE r.status != 'maintenance' ${type ? " AND r.type = @type " : ""}
      AND r.id NOT IN (
        SELECT room_id FROM reservations
        WHERE status IN ('pending','confirmed','checked_in')
          AND NOT (date(check_out) <= date(@check_in) OR date(check_in) >= date(@check_out))
      )
    ORDER BY price ASC;
  `);
  if (type) params.type = type;
  return stmt.all(params);
}

// Home
app.get('/', (req, res) => {
  res.render('index', { title: 'Hotel Booking' });
});

app.get('/search', (req, res) => {
  const { check_in, check_out, type } = req.query;
  if (!check_in || !check_out) return res.status(400).send('Tanggal wajib');
  const rooms = getAvailableRooms(check_in, check_out, type || null);
  res.render('search', { title: 'Hasil Pencarian', rooms, check_in, check_out, type: type || '' });
});

// Booking form
app.get('/book/:roomId', csrfProtection, (req, res) => {
  const room = db.prepare('SELECT * FROM rooms WHERE id = ?').get(req.params.roomId);
  const { check_in, check_out } = req.query;
  if (!room || !check_in || !check_out) return res.redirect('/');
  const nights = nightsBetween(check_in, check_out);
  const total = room.price * nights;
  res.render('book', { title: 'Form Booking', room, check_in, check_out, nights, total, csrfToken: req.csrfToken() });
});

// Create reservation
app.post('/book', csrfProtection, (req, res) => {
  const { room_id, name, email, phone, check_in, check_out } = req.body;
  const room = db.prepare('SELECT * FROM rooms WHERE id = ?').get(room_id);
  if (!room) return res.status(400).send('Kamar tidak ditemukan');
  const nights = nightsBetween(check_in, check_out);
  const total = room.price * nights;

  const guest = db.prepare('INSERT INTO guests (name, email, phone) VALUES (?, ?, ?)').run(name, email, phone);
  const reservation = db.prepare(`
    INSERT INTO reservations (guest_id, room_id, check_in, check_out, nights, total, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 'pending', datetime('now'))
  `).run(guest.lastInsertRowid, room_id, check_in, check_out, nights, total);

  res.redirect('/checkout/' + reservation.lastInsertRowid);
});

// Checkout page with Midtrans Snap integration
app.get('/checkout/:id', (req, res) => {
  const id = req.params.id;
  const reservation = db.prepare(`
    SELECT r.*, g.name as guest_name, g.email, g.phone, rooms.number as room_number, rooms.type, rooms.price
    FROM reservations r
    JOIN guests g ON g.id = r.guest_id
    JOIN rooms ON rooms.id = r.room_id
    WHERE r.id = ?
  `).get(id);
  if (!reservation) return res.status(404).send('Reservasi tidak ditemukan');
  res.render('checkout', { title: 'Checkout', reservation, midtransClientKey: process.env.MIDTRANS_CLIENT_KEY || '' });
});

// Endpoint to create Snap transaction token (AJAX)
app.post('/payment/create-snap-token', async (req, res) => {
  try {
    const { reservation_id } = req.body;
    const reservation = db.prepare('SELECT r.*, g.name as guest_name, g.email FROM reservations r JOIN guests g ON g.id=r.guest_id WHERE r.id = ?').get(reservation_id);
    if (!reservation) return res.status(404).json({ error: 'Reservation not found' });

    const orderId = 'ORDER-' + reservation.id + '-' + Date.now();
    const parameter = {
      transaction_details: {
        order_id: orderId,
        gross_amount: Math.round(reservation.total)
      },
      credit_card: {
        secure: true
      },
      customer_details: {
        first_name: reservation.guest_name,
        email: reservation.email || 'guest@example.com'
      }
    };

    const transaction = await snap.createTransaction(parameter);
    // transaction.token contains snap token
    res.json({ token: transaction.token, redirect_url: transaction.redirect_url, order_id: orderId });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to create Snap token' });
  }
});

// Midtrans notification handler (server-to-server)
app.post('/payment/notification', (req, res) => {
  // optional signature check (if Midtrans sends X-Signature header)
  const signature = req.headers['x-midtrans-signature'] || req.headers['x-signature'];
  const raw = JSON.stringify(req.body);
  if (process.env.MIDTRANS_SERVER_KEY && signature) {
    const ok = validateMidtransSignature(raw, process.env.MIDTRANS_SERVER_KEY, signature);
    if (!ok) { console.warn('Invalid Midtrans signature'); return res.status(400).json({ error: 'invalid signature' }); }
  }

  // Midtrans will POST notification JSON here. In production, verify signature.
  const payload = req.body;
  console.log('Midtrans notification:', payload);
  // Simplified mapping: if transaction_status is 'capture' or 'settlement' -> mark confirmed
  try {
    const order_id = payload.order_id || payload.transaction_details && payload.transaction_details.order_id;
    // order_id we created contains reservation id: ORDER-<resId>-<timestamp>
    if (order_id && order_id.startsWith('ORDER-')) {
      const parts = order_id.split('-');
      const resId = parts[1];
      if (payload.transaction_status === 'capture' || payload.transaction_status === 'settlement' || payload.transaction_status === 'capture') {
        db.prepare('UPDATE reservations SET status=? WHERE id=?').run('confirmed', resId);
        // Insert transaction record
        db.prepare('INSERT INTO transactions (reservation_id, method, amount, paid_at) VALUES (?, ?, ?, datetime("now"))')
          .run(resId, 'midtrans', payload.gross_amount || 0);
      }
    }
  } catch (e) {
    console.error('Error handling notification', e);
  }
  res.json({ ok: true });
});

// Admin auth
const adminAuth = basicAuth({
  users: { [process.env.ADMIN_USER || 'admin']: process.env.ADMIN_PASS || 'admin123' },
  challenge: true,
});

// Admin dashboard
app.get('/admin', adminAuth, (req, res) => {
  const rooms = db.prepare('SELECT * FROM rooms ORDER BY number ASC').all();
  const recent = db.prepare(`
    SELECT r.id, g.name, rooms.number as room_number, r.check_in, r.check_out, r.status, r.total, r.created_at
    FROM reservations r
    JOIN guests g ON g.id = r.guest_id
    JOIN rooms ON rooms.id = r.room_id
    ORDER BY r.created_at DESC LIMIT 20
  `).all();
  const stats = db.prepare(`
    SELECT 
      COUNT(*) as total_reservations,
      SUM(CASE WHEN status IN ('confirmed','checked_in','checked_out') THEN total ELSE 0 END) as total_revenue
    FROM reservations
  `).get();
  res.render('admin/dashboard', { title: 'Admin Dashboard', rooms, recent, stats });
});

// Admin manage rooms/actions
app.post('/admin/rooms', adminAuth, (req, res) => {
  const { number, type, price, status } = req.body;
  db.prepare('INSERT INTO rooms (number, type, price, status) VALUES (?, ?, ?, ?)').run(number, type, price, status || 'available');
  res.redirect('/admin');
});
app.post('/admin/rooms/:id/status', adminAuth, (req, res) => { db.prepare('UPDATE rooms SET status=? WHERE id=?').run(req.body.status, req.params.id); res.redirect('/admin'); });
app.post('/admin/reservations/:id/checkin', adminAuth, (req, res) => { db.prepare('UPDATE reservations SET status=? WHERE id=?').run('checked_in', req.params.id); res.redirect('/admin'); });
app.post('/admin/reservations/:id/checkout', adminAuth, (req, res) => { db.prepare('UPDATE reservations SET status=? WHERE id=?').run('checked_out', req.params.id); res.redirect('/admin'); });
app.post('/admin/reservations/:id/cancel', adminAuth, (req, res) => { db.prepare('UPDATE reservations SET status=? WHERE id=?').run('cancelled', req.params.id); res.redirect('/admin'); });

// OTA webhook example
app.post('/api/ota/webhook', (req, res) => {
  // Expected payload example:
  // { action: 'new_reservation', external_id: 'OTA123', room_number: '101', check_in: '2025-09-10', check_out: '2025-09-12', guest: {name,email,phone} }
  const p = req.body;
  console.log('OTA payload', p);
  if (p.action === 'new_reservation') {
    // find room by number
    const room = db.prepare('SELECT * FROM rooms WHERE number = ?').get(p.room_number);
    if (!room) return res.status(400).json({ error: 'Room not found' });
    const guest = db.prepare('INSERT INTO guests (name,email,phone) VALUES(?,?,?)').run(p.guest.name, p.guest.email, p.guest.phone);
    db.prepare('INSERT INTO reservations (guest_id,room_id,check_in,check_out,nights,total,status,created_at) VALUES(?,?,?,?,?,?,?,datetime("now"))')
      .run(guest.lastInsertRowid, room.id, p.check_in, p.check_out, Math.max(1, dayjs(p.check_out).diff(dayjs(p.check_in),'day')), p.total || room.price, 'confirmed');
    return res.json({ ok: true });
  }
  res.json({ ok: true });
});

app.get('/health', (req, res) => res.json({ ok: true }));

const port = process.env.PORT || 3000;
app.listen(port, () => console.log('Server running on http://localhost:' + port));
