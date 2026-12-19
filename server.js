const fs = require("fs");
const path = require("path");
const http = require("http");
const { WebSocketServer } = require("ws");

const PORT = Number(process.env.PORT || 10000);
const OWNER_KEY = process.env.OWNER_KEY;
if (!OWNER_KEY || String(OWNER_KEY).trim().length < 8) {
  throw new Error("OWNER_KEY ortam değişkeni tanımlanmalı ve en az 8 karakter olmalı!");
}

const RECONNECT_GRACE_MS = 45000;
const HEARTBEAT_INTERVAL_MS = 25000;
const ROOM_CLEANUP_MS = 120000;
const CHAT_MIN_INTERVAL_MS = 600;
const CHAT_MAX_PER_WINDOW = 8;
const CHAT_WINDOW_MS = 10000;
const WISHES_FILE = path.join(__dirname, "wishes.json");

const FILES = ["a", "b", "c", "d", "e", "f", "g", "h"];

function loadPersistedWishes() {
  try {
    if (!fs.existsSync(WISHES_FILE)) return [];
    const raw = fs.readFileSync(WISHES_FILE, "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim().slice(0, 180)).slice(-200)
      : [];
  } catch (_) {
    return [];
  }
}

function persistWishes(list) {
  try {
    const tmpFile = WISHES_FILE + ".tmp";
    fs.writeFileSync(tmpFile, JSON.stringify(list.slice(-200), null, 2), "utf8");
    fs.renameSync(tmpFile, WISHES_FILE);
  } catch (_) {}
}

function initBoard() {
  const back = ["R", "N", "B", "Q", "K", "B", "N", "R"];
  return [
    back.map((p) => "b" + p),
    Array(8).fill("bP"),
    Array(8).fill(null),
    Array(8).fill(null),
    Array(8).fill(null),
    Array(8).fill(null),
    Array(8).fill("wP"),
    back.map((p) => "w" + p),
  ];
}


function cloneBoard(b) {
  return b.map((r) => r.slice());
}

function createInitialState(tcBase = "none", tcInc = 0) {
  const timed = tcBase !== "none" && !Number.isNaN(Number(tcBase));
  const baseSec = timed ? Number(tcBase) * 60 : null;
  return {
    board: initBoard(),
    turn: "w",
    castling: { wK: 1, wQ: 1, bK: 1, bQ: 1 },
    ep: null,
    half: 0,
    over: false,
    msg: "Oyun Devam Ediyor",
    claimableDraw: null,
    tcBase: String(tcBase || "none"),
    tcInc: ["5", "3", "1"].includes(String(tcBase)) ? Number(tcInc) || 0 : 0,
    clockW: baseSec,
    clockB: baseSec,
    lastTickMs: Date.now(),
  };
}

function inB(r, c) {
  return r >= 0 && r < 8 && c >= 0 && c < 8;
}
function col(p) {
  return p ? p[0] : null;
}
function typ(p) {
  return p ? p[1] : null;
}
function opp(c) {
  return c === "w" ? "b" : "w";
}

function findKing(b, c) {
  for (let r = 0; r < 8; r++) {
    for (let k = 0; k < 8; k++) {
      if (b[r][k] === c + "K") return { row: r, col: k };
    }
  }
  return null;
}

const KN = [
  [-2, -1], [-2, 1], [-1, -2], [-1, 2],
  [1, -2], [1, 2], [2, -1], [2, 1],
];

function attacked(b, tr, tc, by) {
  const pr = by === "w" ? tr + 1 : tr - 1;
  for (const dc of [-1, 1]) {
    if (inB(pr, tc + dc) && b[pr][tc + dc] === by + "P") return true;
  }
  for (const [dr, dc] of KN) {
    const r = tr + dr;
    const c = tc + dc;
    if (inB(r, c) && b[r][c] === by + "N") return true;
  }
  for (let dr = -1; dr <= 1; dr++) {
    for (let dc = -1; dc <= 1; dc++) {
      if (!dr && !dc) continue;
      const r = tr + dr;
      const c = tc + dc;
      if (inB(r, c) && b[r][c] === by + "K") return true;
    }
  }
  const rays = [
    [-1, 0, "RQ"], [1, 0, "RQ"], [0, -1, "RQ"], [0, 1, "RQ"],
    [-1, -1, "BQ"], [-1, 1, "BQ"], [1, -1, "BQ"], [1, 1, "BQ"],
  ];
  for (const [dr, dc, ts] of rays) {
    let r = tr + dr;
    let c = tc + dc;
    while (inB(r, c)) {
      const p = b[r][c];
      if (p) {
        if (col(p) === by && ts.includes(typ(p))) return true;
        break;
      }
      r += dr;
      c += dc;
    }
  }
  return false;
}

function inCheck(b, c) {
  const k = findKing(b, c);
  if (!k) return true;
  return attacked(b, k.row, k.col, opp(c));
}

function pseudoMoves(b, r, c, cast, ep) {
  const piece = b[r][c];
  if (!piece) return [];
  const color = col(piece);
  const t = typ(piece);
  const out = [];

  const add = (tr, tc, x = {}) => {
    if (x.isEp) {
      const capP = b[x.capRow]?.[x.capCol];
      if (!capP || typ(capP) === "K" || col(capP) === color) return;
    } else if (b[tr][tc] && (col(b[tr][tc]) === color || typ(b[tr][tc]) === "K")) {
      return;
    }
    out.push({
      fromRow: r,
      fromCol: c,
      toRow: tr,
      toCol: tc,
      piece,
      captured: b[tr][tc] || null,
      ...x,
    });
  };

  if (t === "P") {
    const dir = color === "w" ? -1 : 1;
    const start = color === "w" ? 6 : 1;
    const pr = color === "w" ? 0 : 7;
    const one = r + dir;
    const addP = (tr, tc) => {
      if (tr === pr) {
        for (const p of ["Q", "R", "B", "N"]) add(tr, tc, { promotion: p });
      } else {
        add(tr, tc);
      }
    };
    if (inB(one, c) && !b[one][c]) {
      addP(one, c);
      if (r === start && !b[r + 2 * dir][c]) {
        add(r + 2 * dir, c, { newEp: { row: one, col: c } });
      }
    }
    for (const dc of [-1, 1]) {
      const nc = c + dc;
      if (!inB(one, nc)) continue;
      const tg = b[one][nc];
      if (tg && col(tg) !== color && typ(tg) !== "K") addP(one, nc);
      if (
        ep &&
        ep.row === one &&
        ep.col === nc &&
        Math.abs(nc - c) === 1 &&
        b[r][nc] === opp(color) + "P"
      ) {
        add(one, nc, { isEp: true, capRow: r, capCol: nc, captured: b[r][nc] });
      }
    }
  } else if (t === "N") {
    for (const [dr, dc] of KN) {
      const nr = r + dr;
      const nc = c + dc;
      if (inB(nr, nc) && col(b[nr][nc]) !== color && typ(b[nr][nc]) !== "K") add(nr, nc);
    }
  } else if (t === "K") {
    for (let dr = -1; dr <= 1; dr++) {
      for (let dc = -1; dc <= 1; dc++) {
        if (!dr && !dc) continue;
        const nr = r + dr;
        const nc = c + dc;
        if (inB(nr, nc) && col(b[nr][nc]) !== color && typ(b[nr][nc]) !== "K") add(nr, nc);
      }
    }
    const home = color === "w" ? 7 : 0;
    const en = opp(color);
    if (r === home && c === 4 && !attacked(b, home, 4, en)) {
      if (
        cast[color + "K"] &&
        !b[home][5] &&
        !b[home][6] &&
        b[home][7] === color + "R" &&
        !attacked(b, home, 5, en) &&
        !attacked(b, home, 6, en)
      ) {
        add(home, 6, { castle: "K", rf: 7, rt: 5 });
      }
      if (
        cast[color + "Q"] &&
        !b[home][1] &&
        !b[home][2] &&
        !b[home][3] &&
        b[home][0] === color + "R" &&
        !attacked(b, home, 3, en) &&
        !attacked(b, home, 2, en)
      ) {
        add(home, 2, { castle: "Q", rf: 0, rt: 3 });
      }
    }
  } else {
    const dirs = [];
    if (t !== "R") dirs.push([-1, -1], [-1, 1], [1, -1], [1, 1]);
    if (t !== "B") dirs.push([-1, 0], [1, 0], [0, -1], [0, 1]);
    for (const [dr, dc] of dirs) {
      let nr = r + dr;
      let nc = c + dc;
      while (inB(nr, nc)) {
        const tg = b[nr][nc];
        if (!tg) {
          add(nr, nc);
        } else {
          if (col(tg) !== color && typ(tg) !== "K") add(nr, nc);
          break;
        }
        nr += dr;
        nc += dc;
      }
    }
  }
  return out;
}

function applyMoveState(st, m) {
  const b = cloneBoard(st.board);
  const cast = { ...st.castling };
  const mp = b[m.fromRow][m.fromCol];
  const mc = col(mp);
  b[m.fromRow][m.fromCol] = null;
  if (m.isEp) b[m.capRow][m.capCol] = null;
  b[m.toRow][m.toCol] = m.promotion ? mc + m.promotion : mp;
  if (m.castle) {
    const h = mc === "w" ? 7 : 0;
    b[h][m.rt] = b[h][m.rf];
    b[h][m.rf] = null;
  }
  if (mp === "wK") {
    cast.wK = 0;
    cast.wQ = 0;
  }
  if (mp === "bK") {
    cast.bK = 0;
    cast.bQ = 0;
  }
  if (m.captured === "wR") {
    if (m.toRow === 7 && m.toCol === 7) cast.wK = 0;
    if (m.toRow === 7 && m.toCol === 0) cast.wQ = 0;
  }
  if (m.captured === "bR") {
    if (m.toRow === 0 && m.toCol === 7) cast.bK = 0;
    if (m.toRow === 0 && m.toCol === 0) cast.bQ = 0;
  }
  const touch = (r, c) => {
    if (r === 7 && c === 7) cast.wK = 0;
    if (r === 7 && c === 0) cast.wQ = 0;
    if (r === 0 && c === 7) cast.bK = 0;
    if (r === 0 && c === 0) cast.bQ = 0;
  };
  touch(m.fromRow, m.fromCol);
  touch(m.toRow, m.toCol);
  return {
    ...st,
    board: b,
    turn: opp(st.turn),
    castling: cast,
    ep: m.newEp || null,
  };
}

function legalMoves(st, color) {
  const out = [];
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      if (col(st.board[r][c]) === color) {
        for (const m of pseudoMoves(st.board, r, c, st.castling, st.ep)) {
          const next = applyMoveState(st, m);
          if (findKing(next.board, color) && !inCheck(next.board, color)) {
            out.push(m);
          }
        }
      }
    }
  }
  return out;
}

function canActuallyEnPassant(st) {
  if (!st.ep) return false;
  return legalMoves(st, st.turn).some((m) => m.isEp);
}

function insufficientMaterial(b) {
  const minors = [];
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const p = b[r][c];
      if (!p) continue;
      const t = typ(p);
      if (t === "K") continue;
      if (["Q", "R", "P"].includes(t)) return false;
      minors.push({ type: t, sq: (r + c) % 2 });
    }
  }
  if (minors.length === 0) return true;
  if (minors.length === 1 && (minors[0].type === "B" || minors[0].type === "N")) return true;
  if (minors.length === 2 && minors[0].type === "B" && minors[1].type === "B" && minors[0].sq === minors[1].sq) return true;
  return false;
}

function posKey(st) {
  const epStr = st.ep && canActuallyEnPassant(st) ? FILES[st.ep.col] + (8 - st.ep.row) : "";
  return (
    st.board.map((r) => r.map((x) => x || "-").join("")).join("/") +
    st.turn +
    Object.values(st.castling).join("") +
    epStr
  );
}

const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Sahane Satranc WebSocket Sunucusu Aktif");
});

const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });

const waitingQueue = []; // { ws, clientId, tcBase, tcInc }
const rooms = new Map(); // roomId -> roomObj
const clientRooms = new Map(); // clientId -> { roomId, color }
const wishes = loadPersistedWishes();
const ownerClients = new Set();

function safeSend(ws, payload) {
  if (ws && ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function broadcastRoom(room, payload, excludeClientId = null) {
  for (const side of ["w", "b"]) {
    const p = room.players[side];
    if (p && p.ws && p.clientId !== excludeClientId) {
      safeSend(p.ws, payload);
    }
  }
}

function scheduleRoomCleanup(room) {
  if (room.cleanupTimer) clearTimeout(room.cleanupTimer);
  room.cleanupTimer = setTimeout(() => {
    const cur = rooms.get(room.id);
    if (!cur) return;
    const anyOpen = ["w", "b"].some((s) => cur.players[s]?.ws && cur.players[s].ws.readyState === cur.players[s].ws.OPEN);
    if (!anyOpen || cur.state.over) {
      for (const s of ["w", "b"]) {
        const slot = cur.players[s];
        if (slot?.disconnectTimer) clearTimeout(slot.disconnectTimer);
        if (slot?.clientId) {
          const mapEntry = clientRooms.get(slot.clientId);
          if (mapEntry && mapEntry.roomId === cur.id) clientRooms.delete(slot.clientId);
        }
      }
      rooms.delete(cur.id);
    }
  }, ROOM_CLEANUP_MS);
}

function syncRoomClocks(room) {
  const st = room.state;
  if (st.over || st.clockW === null || st.clockB === null) return;
  const now = Date.now();
  if (!st.lastTickMs) {
    st.lastTickMs = now;
    return;
  }
  const elapsed = (now - st.lastTickMs) / 1000;
  st.lastTickMs = now;
  if (elapsed <= 0) return;
  if (st.turn === "w") st.clockW = Math.max(0, st.clockW - elapsed);
  else st.clockB = Math.max(0, st.clockB - elapsed);
  if (st.clockW <= 0 || st.clockB <= 0) {
    const loser = st.clockW <= 0 ? "w" : "b";
    st.over = true;
    room.pendingDrawOffer = null;
    st.msg = `Süre bitti! ${loser === "w" ? "Beyaz" : "Siyah"} süresini aştı, ${loser === "w" ? "Siyah" : "Beyaz"} kazandı.`;
    broadcastRoom(room, { type: "game_over", state: st });
    scheduleRoomCleanup(room);
  }
}

function evaluateGameState(room) {
  const st = room.state;
  const legal = legalMoves(st, st.turn);
  const chk = inCheck(st.board, st.turn);
  const lastKey = room.keys[room.keys.length - 1];
  const reps = lastKey ? room.keys.filter((k) => k === lastKey).length : 0;
  st.claimableDraw = null;

  if (!legal.length) {
    st.over = true;
    room.pendingDrawOffer = null;
    st.msg = chk ? `Şah Mat! ${st.turn === "w" ? "Siyah" : "Beyaz"} kazandı.` : "Pat! Oyun berabere bitti.";
    return true;
  }
  if (insufficientMaterial(st.board)) {
    st.over = true;
    room.pendingDrawOffer = null;
    st.msg = "Yetersiz materyal! Berabere.";
    return true;
  }
  if (reps >= 5) {
    st.over = true;
    room.pendingDrawOffer = null;
    st.msg = "Beş kez konum tekrarı! Otomatik berabere.";
    return true;
  }
  if (st.half >= 150) {
    st.over = true;
    room.pendingDrawOffer = null;
    st.msg = "75 hamle kuralı! Otomatik berabere.";
    return true;
  }
  if (reps >= 3) {
    st.claimableDraw = "threefold";
    st.msg = (chk ? (st.turn === "w" ? "Beyaz Şah Çekildi! " : "Siyah Şah Çekildi! ") : "") + "Üç kez tekrar oluştu — beraberlik talep edebilirsin.";
  } else if (st.half >= 100) {
    st.claimableDraw = "fifty";
    st.msg = (chk ? (st.turn === "w" ? "Beyaz Şah Çekildi! " : "Siyah Şah Çekildi! ") : "") + "50 hamle kuralı sağlandı — beraberlik talep edebilirsin.";
  } else {
    st.msg = chk ? (st.turn === "w" ? "Beyaz Şah Çekildi!" : "Siyah Şah Çekildi!") : "Oyun Devam Ediyor";
  }
  return false;
}

function removeFromQueue(clientId) {
  for (let i = waitingQueue.length - 1; i >= 0; i--) {
    if (waitingQueue[i].clientId === clientId) {
      waitingQueue.splice(i, 1);
    }
  }
}

function generateUniqueRoomId() {
  let id = "";
  do {
    id = "room_" + Math.random().toString(36).slice(2, 10);
  } while (rooms.has(id));
  return id;
}

function tryMatchPlayers() {
  for (let i = waitingQueue.length - 1; i >= 0; i--) {
    if (!waitingQueue[i].ws || waitingQueue[i].ws.readyState !== waitingQueue[i].ws.OPEN) {
      waitingQueue.splice(i, 1);
    }
  }

  for (let i = 0; i < waitingQueue.length; i++) {
    const a = waitingQueue[i];
    if (!a.ws || a.ws.readyState !== a.ws.OPEN) continue;
    for (let j = i + 1; j < waitingQueue.length; j++) {
      const b = waitingQueue[j];
      if (!b.ws || b.ws.readyState !== b.ws.OPEN) continue;
      if (a.clientId === b.clientId) continue;
      if (a.tcBase === b.tcBase && a.tcInc === b.tcInc) {
        waitingQueue.splice(j, 1);
        waitingQueue.splice(i, 1);

        const whiteFirst = Math.random() < 0.5;
        const pWhite = whiteFirst ? a : b;
        const pBlack = whiteFirst ? b : a;
        const roomId = generateUniqueRoomId();
        const state = createInitialState(a.tcBase, a.tcInc);
        const room = {
          id: roomId,
          players: {
            w: { clientId: pWhite.clientId, ws: pWhite.ws, disconnectTimer: null },
            b: { clientId: pBlack.clientId, ws: pBlack.ws, disconnectTimer: null },
          },
          state,
          keys: [posKey(state)],
          pendingDrawOffer: null, // { from: "w"|"b", to: "w"|"b", createdAt: number }
          cleanupTimer: null,
        };
        rooms.set(roomId, room);
        clientRooms.set(pWhite.clientId, { roomId, color: "w" });
        clientRooms.set(pBlack.clientId, { roomId, color: "b" });

        pWhite.ws.roomId = roomId;
        pWhite.ws.playerColor = "w";
        pBlack.ws.roomId = roomId;
        pBlack.ws.playerColor = "b";

        safeSend(pWhite.ws, { type: "matched", room: roomId, color: "w", state });
        safeSend(pBlack.ws, { type: "matched", room: roomId, color: "b", state });
        return true;
      }
    }
  }
  return false;
}

function canSendChat(ws) {
  const now = Date.now();
  if (!ws.chatMeta) {
    ws.chatMeta = { lastMsgAt: 0, timestamps: [] };
  }
  if (now - ws.chatMeta.lastMsgAt < CHAT_MIN_INTERVAL_MS) {
    return false;
  }
  ws.chatMeta.timestamps = ws.chatMeta.timestamps.filter((t) => now - t < CHAT_WINDOW_MS);
  if (ws.chatMeta.timestamps.length >= CHAT_MAX_PER_WINDOW) {
    return false;
  }
  ws.chatMeta.lastMsgAt = now;
  ws.chatMeta.timestamps.push(now);
  return true;
}

const heartbeatTimer = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) {
      return ws.terminate();
    }
    ws.isAlive = false;
    try {
      ws.ping();
    } catch (_) {}
  });
}, HEARTBEAT_INTERVAL_MS);

wss.on("connection", (ws) => {
  ws.isAlive = true;
  ws.on("pong", () => {
    ws.isAlive = true;
  });

  ws.on("message", (raw) => {
    let data;
    try {
      data = JSON.parse(raw.toString());
    } catch (_) {
      return;
    }
    if (!data || typeof data.type !== "string") return;

    const cid = typeof data.clientId === "string" && data.clientId.trim() ? data.clientId.trim().slice(0, 64) : ws.clientId;
    if (cid) {
      if (ws.clientId && ws.clientId !== cid) {
        removeFromQueue(ws.clientId);
      }
      ws.clientId = cid;
    }

    if (data.type === "owner_auth") {
      if (typeof data.key === "string" && data.key === OWNER_KEY) {
        ownerClients.add(ws);
        safeSend(ws, { type: "owner_auth_result", ok: true, wishes });
      } else {
        safeSend(ws, { type: "owner_auth_result", ok: false, error: "Geçersiz OWNER_KEY anahtarı." });
      }
      return;
    }

    if (data.type === "owner_logout") {
      ownerClients.delete(ws);
      return;
    }

    if (data.type === "wish_submit") {
      const txt = typeof data.text === "string" ? data.text.trim().slice(0, 180) : "";
      if (!txt) {
        safeSend(ws, { type: "wish_rejected", reason: "Boş öneri gönderilemez." });
        return;
      }
      if (!wishes.includes(txt)) {
        wishes.push(txt);
        if (wishes.length > 200) wishes.splice(0, wishes.length - 200);
        persistWishes(wishes);
      }
      for (const ows of ownerClients) {
        safeSend(ows, { type: "wish_item", text: txt });
      }
      safeSend(ws, { type: "wish_accepted" });
      return;
    }

    if (data.type === "find_match") {
      if (!cid) return;
      removeFromQueue(cid);
      const tcBase = ["none", "15", "10", "5", "3", "1"].includes(String(data.tcBase)) ? String(data.tcBase) : "none";
      const rawInc = Number(data.tcInc);
      const tcInc = ["5", "3", "1"].includes(tcBase) && [0, 1, 2, 3].includes(rawInc) ? rawInc : 0;

      for (let i = waitingQueue.length - 1; i >= 0; i--) {
        if (waitingQueue[i].clientId === cid && waitingQueue[i].ws !== ws) {
          try { waitingQueue[i].ws.close(); } catch (_) {}
          waitingQueue.splice(i, 1);
        }
      }

      waitingQueue.push({ ws, clientId: cid, tcBase, tcInc });
      console.log("MATCH QUEUE:", waitingQueue.map(p => ({clientId:p.clientId,tcBase:p.tcBase,tcInc:p.tcInc})));
      if (!tryMatchPlayers()) {
        safeSend(ws, { type: "waiting" });
      }
      return;
    }

    if (data.type === "cancel_match") {
      if (cid) removeFromQueue(cid);
      return;
    }

    if (data.type === "rejoin_room") {
      const mapped = cid ? clientRooms.get(cid) : null;
      const targetRoomId = typeof data.room === "string" && data.room ? data.room : mapped?.roomId;
      const room = targetRoomId ? rooms.get(targetRoomId) : null;
      if (!room || room.state.over) {
        if (cid && mapped && mapped.roomId === targetRoomId) clientRooms.delete(cid);
        safeSend(ws, { type: "rejoin_failed" });
        return;
      }
      const side = mapped?.roomId === room.id ? mapped.color : data.color === "b" ? "b" : "w";
      const slot = room.players[side];
      if (!slot || slot.clientId !== cid) {
        safeSend(ws, { type: "rejoin_failed" });
        return;
      }
      if (slot.disconnectTimer) {
        clearTimeout(slot.disconnectTimer);
        slot.disconnectTimer = null;
      }
      if (slot.ws && slot.ws !== ws) {
        slot.ws.superseded = true;
        try { slot.ws.close(); } catch (_) {}
      }
      slot.ws = ws;
      ws.roomId = room.id;
      ws.playerColor = side;
      syncRoomClocks(room);
      safeSend(ws, { type: "rejoined", room: room.id, color: side, state: room.state });
      broadcastRoom(room, { type: "opponent_reconnected" }, cid);
      return;
    }

    const room = rooms.get(ws.roomId || (typeof data.room === "string" ? data.room : ""));
    if (!room) return;
    const playerColor = ws.playerColor;
    if (!playerColor || room.players[playerColor]?.clientId !== cid) return;

    if (data.type === "move") {
      syncRoomClocks(room);
      if (room.state.over) return;
      if (room.state.turn !== playerColor) {
        safeSend(ws, { type: "invalid_move", reason: "Sıra sizde değil.", state: room.state });
        return;
      }
      const mv = data.move;
      if (
        !mv ||
        typeof mv.fromRow !== "number" ||
        typeof mv.fromCol !== "number" ||
        typeof mv.toRow !== "number" ||
        typeof mv.toCol !== "number"
      ) {
        safeSend(ws, { type: "invalid_move", reason: "Geçersiz hamle formatı.", state: room.state });
        return;
      }
      const legal = legalMoves(room.state, playerColor).find(
        (m) =>
          m.fromRow === mv.fromRow &&
          m.fromCol === mv.fromCol &&
          m.toRow === mv.toRow &&
          m.toCol === mv.toCol &&
          (m.promotion || null) === (mv.promotion || null)
      );
      if (!legal) {
        safeSend(ws, { type: "invalid_move", reason: "Geçersiz hamle.", state: room.state });
        return;
      }

      const mover = room.state.turn;
      const next = applyMoveState(room.state, legal);
      next.half = typ(legal.piece) === "P" || legal.captured ? 0 : room.state.half + 1;
      if (next.tcBase !== "none" && ["5", "3", "1"].includes(next.tcBase) && next.tcInc > 0) {
        if (mover === "w" && next.clockW !== null) next.clockW += next.tcInc;
        if (mover === "b" && next.clockB !== null) next.clockB += next.tcInc;
      }
      next.lastTickMs = Date.now();
      room.state = next;
      room.pendingDrawOffer = null;
      room.keys.push(posKey(room.state));
      const ended = evaluateGameState(room);

      broadcastRoom(room, { type: "move_committed", move: legal, state: room.state });
      if (ended) {
        broadcastRoom(room, { type: "game_over", state: room.state });
        scheduleRoomCleanup(room);
      }
      return;
    }

    if (data.type === "resign") {
      syncRoomClocks(room);
      if (room.state.over) return;
      const winner = playerColor === "w" ? "Siyah" : "Beyaz";
      const loser = playerColor === "w" ? "Beyaz" : "Siyah";
      room.state.over = true;
      room.pendingDrawOffer = null;
      room.state.msg = `${loser} oyunu terk etti! ${winner} kazandı.`;
      broadcastRoom(room, { type: "game_over", state: room.state });
      scheduleRoomCleanup(room);
      return;
    }

    if (data.type === "draw_offer") {
      if (room.state.over) return;
      const targetSide = opp(playerColor);
      if (!room.players[targetSide]?.clientId) return;
      room.pendingDrawOffer = { from: playerColor, to: targetSide, createdAt: Date.now() };
      safeSend(room.players[targetSide].ws, { type: "draw_offer", from: playerColor });
      return;
    }

    if (data.type === "draw_declined") {
      if (room.state.over) return;
      if (!room.pendingDrawOffer || room.pendingDrawOffer.to !== playerColor) return;
      const offerFrom = room.pendingDrawOffer.from;
      room.pendingDrawOffer = null;
      safeSend(room.players[offerFrom]?.ws, { type: "draw_declined" });
      return;
    }

    if (data.type === "draw_accepted") {
      syncRoomClocks(room);
      if (room.state.over) return;
      if (!room.pendingDrawOffer || room.pendingDrawOffer.to !== playerColor) {
        safeSend(ws, { type: "claim_rejected", reason: "Kabul edilecek aktif bir beraberlik teklifi bulunmuyor." });
        return;
      }
      room.pendingDrawOffer = null;
      room.state.over = true;
      room.state.msg = "Beraberlik teklifi kabul edildi! Oyun berabere.";
      broadcastRoom(room, { type: "game_over", state: room.state });
      scheduleRoomCleanup(room);
      return;
    }

    if (data.type === "claim_draw") {
      syncRoomClocks(room);
      if (room.state.over) return;
      if (!room.state.claimableDraw) {
        safeSend(ws, { type: "claim_rejected", reason: "Şu an beraberlik talep koşulu (3 konum tekrarı veya 50 hamle kuralı) oluşmadı." });
        return;
      }
      const reasonText = room.state.claimableDraw === "threefold" ? "Üç kez konum tekrarı" : "50 hamle kuralı";
      const claimantName = playerColor === "w" ? "Beyaz" : "Siyah";
      room.pendingDrawOffer = null;
      room.state.over = true;
      room.state.msg = `${reasonText} nedeniyle ${claimantName} beraberlik talep etti! Oyun berabere.`;
      broadcastRoom(room, { type: "game_over", state: room.state });
      scheduleRoomCleanup(room);
      return;
    }

    if (data.type === "chat" && typeof data.text === "string") {
      if (!canSendChat(ws)) {
        safeSend(ws, { type: "chat_warning", reason: "Çok hızlı mesaj gönderiyorsunuz, lütfen biraz bekleyin." });
        return;
      }
      const text = data.text.trim().slice(0, 200);
      if (!text) return;
      broadcastRoom(room, { type: "chat", text, clientId: cid, sender: playerColor }, cid);
    }
  });

  ws.on("close", () => {
    ownerClients.delete(ws);
    if (ws.clientId) {
      removeFromQueue(ws.clientId);
    }

    if (ws.superseded) return;

    const room = rooms.get(ws.roomId);
    const side = ws.playerColor;
    if (room && side && room.players[side] && room.players[side].ws === ws) {
      const slot = room.players[side];
      slot.ws = null;
      if (room.pendingDrawOffer && room.pendingDrawOffer.to === side) {
        room.pendingDrawOffer = null;
      }
      syncRoomClocks(room);
      if (!room.state.over) {
        broadcastRoom(room, { type: "opponent_disconnected" }, slot.clientId);
        if (slot.disconnectTimer) clearTimeout(slot.disconnectTimer);
        slot.disconnectTimer = setTimeout(() => {
          if (!slot.ws && !room.state.over) {
            room.state.over = true;
            room.pendingDrawOffer = null;
            room.state.msg = `${side === "w" ? "Beyaz" : "Siyah"} bağlantısı koptu. ${side === "w" ? "Siyah" : "Beyaz"} kazandı.`;
            broadcastRoom(room, { type: "game_over", state: room.state });
            scheduleRoomCleanup(room);
          }
        }, RECONNECT_GRACE_MS);
      } else {
        scheduleRoomCleanup(room);
      }
    }
  });
});

process.on("SIGTERM", () => {
  clearInterval(heartbeatTimer);
  server.close(() => process.exit(0));
});

server.listen(PORT, () => {
  console.log(`Sahane Satranc sunucusu ${PORT} portunda calisiyor.`);
});
