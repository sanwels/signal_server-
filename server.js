/**
 * ══════════════════════════════════════════════════════════════════════════════
 *  Trading Insights — Signal Server v2.2
 *
 *  NAYA v2.2:
 *   • FCM background push notifications (app band ho to bhi aayegi)
 *   • pending_remove mein pair info save hoti hai
 *
 *  SETUP (FCM ke liye):
 *   1. Firebase Console → Project Settings → Service Accounts
 *      → Generate new private key → download karo
 *   2. File ka naam rakho: serviceAccountKey.json
 *   3. signal_server folder mein rakh do
 *   4. npm install firebase-admin
 *
 *  Data Storage:
 *    data/signals.json   — active trades
 *    data/pending.json   — pending orders
 *    data/history.json   — full history
 * ══════════════════════════════════════════════════════════════════════════════
 */

const express = require('express');
const { WebSocketServer } = require('ws');
const http = require('http');
const fs   = require('fs');
const path = require('path');

// ── CONFIG ────────────────────────────────────────────────────────────────────
const PORT         = process.env.PORT || 3000;
const ADMIN_SECRET = process.env.ADMIN_SECRET || 'mera_password';
const MAX_HISTORY  = 500;
// ─────────────────────────────────────────────────────────────────────────────

const app    = express();
const server = http.createServer(app);
const wss    = new WebSocketServer({ server });

app.use(express.json());

// ── FCM SETUP (firebase-admin) ────────────────────────────────────────────────
let fcmReady = false;
let adminApp = null;
const SA_PATH = path.join(__dirname, 'serviceAccountKey.json');

if (fs.existsSync(SA_PATH)) {
  try {
    const admin = require('firebase-admin');
    const serviceAccount = JSON.parse(fs.readFileSync(SA_PATH, 'utf8'));
    adminApp = admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
    });
    fcmReady = true;
    console.log('[FCM] ✅ Firebase Admin ready — background notifications ON');
  } catch (e) {
    console.log('[FCM] ⚠️  firebase-admin load failed:', e.message);
    console.log('[FCM]    "npm install firebase-admin" chalaao');
  }
} else {
  console.log('[FCM] ℹ️  serviceAccountKey.json nahi mila — background notif OFF');
  console.log('[FCM]    Firebase Console se download karo, signal_server mein rakho');
}

// FCM helper — topic "signals" pe sab users ko push bhejna
async function fcmPush(title, body, data = {}) {
  if (!fcmReady || !adminApp) return;
  try {
    const admin = require('firebase-admin');
    await admin.messaging(adminApp).send({
      topic: 'signals',
      notification: { title, body },
      data: { ...data },
      android: {
        priority: 'high',
        notification: {
          channelId: 'signal_ch',
          priority:  'max',
          sound:     'default',
        },
      },
      apns: {
        payload: { aps: { sound: 'default', badge: 1 } },
      },
    });
    console.log(`[FCM] Push sent: ${title}`);
  } catch (e) {
    console.log('[FCM] Push error:', e.message);
  }
}

// ── LOCAL FILE STORAGE ────────────────────────────────────────────────────────
const DATA_DIR = path.join(__dirname, 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

function loadData(name) {
  const f = path.join(DATA_DIR, `${name}.json`);
  if (!fs.existsSync(f)) return [];
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); }
  catch (_) { return []; }
}

function saveData(name, data) {
  try {
    fs.writeFileSync(
      path.join(DATA_DIR, `${name}.json`),
      JSON.stringify(data, null, 2)
    );
  } catch (e) { console.error('[SAVE] Error:', e.message); }
}

let signals = loadData('signals');
let pending = loadData('pending');
let history = loadData('history');
console.log(`[STORAGE] Loaded — signals:${signals.length} pending:${pending.length} history:${history.length}`);

// ── WEBSOCKET BROADCAST ───────────────────────────────────────────────────────
function broadcast(data) {
  const msg = JSON.stringify(data);
  wss.clients.forEach(client => {
    if (client.readyState === 1) {
      try { client.send(msg); } catch (_) {}
    }
  });
}

wss.on('connection', (ws, req) => {
  const ip = req.socket.remoteAddress;
  console.log(`[WS] Connected: ${ip} | Total: ${wss.clients.size}`);

  ws.send(JSON.stringify({
    type:    'init',
    signals,
    pending,
    history: history.slice(0, 50),
  }));

  ws.on('message', (msg) => {
    if (msg.toString() === 'ping') {
      try { ws.send('pong'); } catch (_) {}
    }
  });

  ws.on('close', () => console.log(`[WS] Disconnected | Remaining: ${wss.clients.size}`));
  ws.on('error', (e) => console.error('[WS] Error:', e.message));
});

// ── Admin auth ────────────────────────────────────────────────────────────────
function adminAuth(req, res, next) {
  if (req.headers['x-admin-secret'] !== ADMIN_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

// ══════════════════════════════════════════════════════════════════════════════
//  EA ENDPOINTS
// ══════════════════════════════════════════════════════════════════════════════

// POST /ea/signal — naya trade open ya SL/TP update
app.post('/ea/signal', async (req, res) => {
  const signal = req.body;
  if (!signal.ticket || !signal.pair) {
    return res.status(400).json({ error: 'ticket aur pair required hain' });
  }
  signal.ticket  = String(signal.ticket);
  signal.savedAt = new Date().toISOString();

  const isUpdate = signals.some(s => s.ticket === signal.ticket);
  signals = signals.filter(s => s.ticket !== signal.ticket);
  signals.push(signal);
  saveData('signals', signals);

  broadcast({ type: 'signal_add', signal });
  console.log(`[EA] Signal ${isUpdate ? 'UPDATE' : 'ADD'}: ${signal.pair} ${signal.type} #${signal.ticket}`);

  // FCM — sirf naye trade par push (update par nahi)
  if (!isUpdate) {
    const dir = signal.type?.toUpperCase().includes('BUY') ? '📈' : '📉';
    await fcmPush(
      `${dir} New Signal: ${signal.pair}`,
      `${signal.type} @ ${Number(signal.price).toFixed(5)}`,
      { type: 'signal_add', ticket: signal.ticket }
    );
  }

  res.json({ ok: true });
});

// POST /ea/signal/close — trade close
app.post('/ea/signal/close', async (req, res) => {
  const { ticket, trade } = req.body;
  if (!ticket) return res.status(400).json({ error: 'ticket required hai' });

  const tStr = String(ticket);
  signals = signals.filter(s => s.ticket !== tStr);
  saveData('signals', signals);

  if (trade) {
    trade.ticket   = tStr;
    trade.closedAt = new Date().toISOString();
    history.unshift(trade);
    if (history.length > MAX_HISTORY) history = history.slice(0, MAX_HISTORY);
    saveData('history', history);
  }

  broadcast({ type: 'signal_close', ticket: tStr, trade: trade ?? null });
  console.log(`[EA] Signal CLOSE: #${tStr} outcome=${trade?.outcome ?? '?'}`);

  // FCM push on close
  if (trade) {
    const outcome = (trade.outcome ?? '').toUpperCase();
    const pips    = Number(trade.pips ?? 0).toFixed(1);
    const sign    = Number(pips) >= 0 ? '+' : '';
    let title, body;
    if (outcome === 'TP_HIT') {
      title = `✅ TP Hit — ${trade.pair}`;
      body  = `${sign}${pips} pips`;
    } else if (outcome === 'SL_HIT') {
      title = `❌ SL Hit — ${trade.pair}`;
      body  = `${sign}${pips} pips`;
    } else {
      title = `🔒 Trade Closed — ${trade.pair}`;
      body  = `${sign}${pips} pips`;
    }
    await fcmPush(title, body, { type: 'signal_close', ticket: tStr });
  }

  res.json({ ok: true });
});

// POST /ea/pending — pending order add
app.post('/ea/pending', async (req, res) => {
  const order = req.body;
  if (!order.ticket) return res.status(400).json({ error: 'ticket required hai' });
  order.ticket  = String(order.ticket);
  order.savedAt = new Date().toISOString();

  pending = pending.filter(p => p.ticket !== order.ticket);
  pending.push(order);
  saveData('pending', pending);

  broadcast({ type: 'pending_add', order });
  console.log(`[EA] Pending ADD: ${order.pair} ${order.type} #${order.ticket}`);

  // FCM push
  await fcmPush(
    `⏳ Pending: ${order.pair}`,
    `${order.type} @ ${Number(order.price).toFixed(5)}`,
    { type: 'pending_add', ticket: order.ticket }
  );

  res.json({ ok: true });
});

// POST /ea/pending/remove — pending cancel
// ⚡ v2.2: pair info store ki hai pending mein — notification mein pair dikhta hai
app.post('/ea/pending/remove', async (req, res) => {
  const { ticket } = req.body;
  if (!ticket) return res.status(400).json({ error: 'ticket required hai' });

  const tStr   = String(ticket);
  // pair info dhundo pehle (remove se pehle)
  const removed = pending.find(p => p.ticket === tStr);

  pending = pending.filter(p => p.ticket !== tStr);
  saveData('pending', pending);

  // removed order ka data bhi broadcast karo
  broadcast({ type: 'pending_remove', ticket: tStr, order: removed ?? null });
  console.log(`[EA] Pending REMOVE: #${tStr} ${removed?.pair ?? ''}`);

  // FCM push
  const pair = removed?.pair ?? '';
  const type = removed?.type ?? '';
  await fcmPush(
    `🚫 Pending Cancelled${pair ? ': ' + pair : ''}`,
    type ? `${type} order removed` : 'Order cancelled',
    { type: 'pending_remove', ticket: tStr }
  );

  res.json({ ok: true });
});

// ══════════════════════════════════════════════════════════════════════════════
//  ADMIN ENDPOINTS
// ══════════════════════════════════════════════════════════════════════════════

app.delete('/admin/signal/:ticket', adminAuth, (req, res) => {
  const ticket = String(req.params.ticket);
  const before = signals.length;
  signals = signals.filter(s => s.ticket !== ticket);
  saveData('signals', signals);
  broadcast({ type: 'signal_close', ticket, trade: null });
  if (signals.length < before) {
    console.log(`[ADMIN] Signal DELETE: #${ticket}`);
    res.json({ ok: true });
  } else {
    res.status(404).json({ error: 'Signal nahi mila' });
  }
});

app.delete('/admin/history/:ticket', adminAuth, (req, res) => {
  const ticket = String(req.params.ticket);
  const before = history.length;
  history = history.filter(h => h.ticket !== ticket);
  saveData('history', history);
  if (history.length < before) {
    broadcast({ type: 'history_update', history });
    console.log(`[ADMIN] History DELETE: #${ticket}`);
    res.json({ ok: true });
  } else {
    res.status(404).json({ error: 'History trade nahi mila' });
  }
});

app.put('/admin/history/:ticket', adminAuth, (req, res) => {
  const ticket = String(req.params.ticket);
  const idx    = history.findIndex(h => h.ticket === ticket);
  if (idx === -1) return res.status(404).json({ error: 'History trade nahi mila' });
  history[idx] = { ...history[idx], ...req.body, ticket };
  saveData('history', history);
  broadcast({ type: 'history_update', history });
  console.log(`[ADMIN] History EDIT: #${ticket}`);
  res.json({ ok: true });
});

// ── Health ────────────────────────────────────────────────────────────────────
app.get('/health', (req, res) => {
  res.json({
    status:      'running',
    version:     '2.2',
    uptime:      Math.floor(process.uptime()) + 's',
    signals:     signals.length,
    pending:     pending.length,
    history:     history.length,
    ws_clients:  wss.clients.size,
    fcm:         fcmReady ? 'enabled' : 'disabled',
    storage:     'local file (data/*.json)',
    timestamp:   new Date().toISOString(),
  });
});

app.use((req, res) => res.status(404).json({ error: 'Route nahi mili' }));

// ── Start ─────────────────────────────────────────────────────────────────────
server.listen(PORT, '0.0.0.0', () => {
  console.log('\n ════════════════════════════════════════════════');
  console.log('  Trading Insights — Signal Server v2.2');
  console.log(' ════════════════════════════════════════════════');
  console.log(`  Port        : ${PORT}`);
  console.log(`  WebSocket   : ws://0.0.0.0:${PORT}`);
  console.log(`  EA Endpoint : http://0.0.0.0:${PORT}/ea/signal`);
  console.log(`  Health      : http://0.0.0.0:${PORT}/health`);
  console.log(`  Storage     : ${DATA_DIR}`);
  console.log(`  FCM         : ${fcmReady ? '✅ Background notif ON' : '⚠️  OFF (serviceAccountKey.json nahi mila)'}`);
  console.log(`  Admin Secret: ${ADMIN_SECRET === 'mera_password' ? '⚠️  DEFAULT!' : '✓ Custom set'}`);
  console.log(' ════════════════════════════════════════════════\n');
});