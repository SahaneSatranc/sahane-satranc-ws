const http = require("http");
const fs = require("fs");
const path = require("path");
const WebSocket = require("ws");

const PORT = process.env.PORT || 10000;
const WISH_FILE = path.join(__dirname, "wishes.json");

function loadStoredWishes() {
  try {
    if (!fs.existsSync(WISH_FILE)) return [];
    const raw = fs.readFileSync(WISH_FILE, "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((x) => typeof x === "string" && x.trim()).slice(-200)
      : [];
  } catch (_) {
    return [];
  }
}

function saveStoredWishes(list) {
  try {
    fs.writeFileSync(WISH_FILE, JSON.stringify(list.slice(-200), null, 2), "utf8");
  } catch (_) {}
}

let storedWishes = loadStoredWishes();
let waitingPlayer = null;
const rooms = new Map(); // roomId -> Set<WebSocket>

const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Sahane Satranc WebSocket Sunucusu Aktif");
});

const wss = new WebSocket.Server({ server });

function safeSend(ws, obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(obj));
    } catch (_) {}
  }
}

function removeFromQueue(ws) {
  if (waitingPlayer === ws) {
    waitingPlayer = null;
  }
}

function broadcastToRoom(roomId, senderWs, payload) {
  if (!roomId || !rooms.has(roomId)) return;
  for (const peer of rooms.get(roomId)) {
    if (peer !== senderWs && peer.readyState === WebSocket.OPEN) {
      safeSend(peer, payload);
    }
  }
}

function notifyOwnerWishes(text) {
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN && client.isOwner) {
      safeSend(client, { type: "wish_item", text });
    }
  }
}

function cleanupPlayer(ws, notifyOpponent = true) {
  removeFromQueue(ws);
  const roomId = ws.roomId;
  ws.roomId = null;

  if (roomId && rooms.has(roomId)) {
    const members = rooms.get(roomId);
    members.delete(ws);

    if (notifyOpponent) {
      for (const peer of members) {
        peer.roomId = null;
        safeSend(peer, {
          type: "opponent_left",
          clientId: ws.clientId || null
        });
      }
      members.clear();
    }

    if (members.size === 0) {
      rooms.delete(roomId);
    }
  }
}

function tryMatch(ws) {
  removeFromQueue(ws);
  if (ws.roomId) cleanupPlayer(ws, true);

  if (waitingPlayer && waitingPlayer !== ws && waitingPlayer.readyState === WebSocket.OPEN && !waitingPlayer.roomId) {
    const p1 = waitingPlayer;
    waitingPlayer = null;
    const p2 = ws;

    const roomId = "m_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 6);
    const p1Color = Math.random() < 0.5 ? "w" : "b";
    const p2Color = p1Color === "w" ? "b" : "w";

    p1.roomId = roomId;
    p2.roomId = roomId;
    rooms.set(roomId, new Set([p1, p2]));

    safeSend(p1, {
      type: "matched",
      room: roomId,
      color: p1Color,
      clientId: p1.clientId || null
    });

    safeSend(p2, {
      type: "matched",
      room: roomId,
      color: p2Color,
      clientId: p2.clientId || null
    });
  } else {
    waitingPlayer = ws;
    safeSend(ws, { type: "waiting" });
  }
}

wss.on("connection", (ws) => {
  ws.clientId = null;
  ws.roomId = null;
  ws.isOwner = false;

  ws.on("message", (raw) => {
    let data;
    try {
      data = JSON.parse(raw.toString());
    } catch (_) {
      return;
    }
    if (!data || typeof data.type !== "string") return;

    if (typeof data.clientId === "string" && data.clientId.trim()) {
      ws.clientId = data.clientId.trim();
    }

    switch (data.type) {
      case "register": {
        ws.isOwner = Boolean(data.owner);
        if (ws.isOwner) {
          safeSend(ws, { type: "owner_wishes", wishes: storedWishes });
        }
        break;
      }

      case "find_match": {
        tryMatch(ws);
        break;
      }

      case "cancel_match": {
        removeFromQueue(ws);
        break;
      }

      case "leave_match": {
        cleanupPlayer(ws, true);
        break;
      }

      case "wish_submit": {
        if (typeof data.text === "string") {
          const clean = data.text.trim().slice(0, 180);
          if (clean) {
            storedWishes.push(clean);
            storedWishes = storedWishes.slice(-200);
            saveStoredWishes(storedWishes);
            notifyOwnerWishes(clean);
          }
        }
        break;
      }

      case "move":
      case "chat":
      case "draw_offer":
      case "draw_accepted":
      case "draw_declined":
      case "time_out":
      case "new_game": {
        const targetRoom = ws.roomId || data.room;
        if (targetRoom) {
          broadcastToRoom(targetRoom, ws, {
            ...data,
            clientId: ws.clientId || data.clientId || null
          });
        }
        break;
      }

      default:
        break;
    }
  });

  ws.on("close", () => {
    cleanupPlayer(ws, true);
  });

  ws.on("error", () => {
    cleanupPlayer(ws, true);
  });
});

server.listen(PORT, () => {
  console.log(`Sunucu ${PORT} portunda çalışıyor.`);
});

