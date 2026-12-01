'use strict';
// IPL AUCTION PRO - online server (unofficial fan game). Plain WebSocket (npm "ws"). Free-tier Render friendly.
const http = require('http');
const { WebSocketServer } = require('ws');
const { makeDb } = require('./db');
const { attach } = require('./handlers');
const { WsIo } = require('./wsio');

const db = makeDb();
const started = Date.now();
const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, uptimeSec: Math.round((Date.now() - started) / 1000), supabase: db.enabled }));
  }
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('IPL Auction Pro server (unofficial fan game). WebSocket endpoint: wss://<this-host>/ws\n');
});
const wss = new WebSocketServer({ server, maxPayload: 100000 });
const io = new WsIo(wss);
attach(io, db);

const port = Number(process.env.PORT) || 3000;
server.listen(port, '0.0.0.0', () => console.log(`IPL Auction Pro server on :${port} (supabase: ${db.enabled ? 'on' : 'off - memory only'})`));
