"use strict";

const crypto = require("node:crypto");
const http = require("node:http");
const path = require("node:path");
const { URL } = require("node:url");
const WebSocket = require("ws");
const { AccountError, MAX_PROFILE_PHOTO_BYTES, createAccountStore } = require("./accounts");

const ROOM_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const ROOM_CODE_LENGTH = 6;
const MAX_ROOM_PLAYERS = 10;
const MIN_ROOM_PASSWORD_LENGTH = 4;
const MAX_ROOM_PASSWORD_LENGTH = 64;
const MAX_LISTED_ROOMS = 25;
const MAX_CLIENT_MESSAGE_BYTES = 8 * 1024;
const MAX_HTTP_BODY_BYTES = 16 * 1024;
const MAX_PROFILE_PHOTO_BODY_BYTES = Math.ceil(MAX_PROFILE_PHOTO_BYTES / 3) * 4 + 1024;
const QUICK_CHAT_MESSAGE_KEYS = new Set(["ready", "nice_kite", "great_cut", "good_game", "one_more"]);
const QUICK_CHAT_COOLDOWN_MS = 1_000;
const AUTH_RATE_WINDOW_MS = 60_000;
const AUTH_RATE_LIMIT = 10;
const HEARTBEAT_INTERVAL_MS = 30_000;
const PRESENCE_TTL_MS = 60_000;
const PRESENCE_SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function createBackend(options = {}) {
  const host = options.host || process.env.HOST || "127.0.0.1";
  const port = options.port ?? Number(process.env.PORT || 8787);
  const authRateLimit = options.authRateLimit || AUTH_RATE_LIMIT;
  const authRateWindowMs = options.authRateWindowMs || AUTH_RATE_WINDOW_MS;
  const accountStore = createAccountStore({
    databaseUrl: options.databaseUrl,
    pool: options.databasePool,
    databasePath: options.databasePath || process.env.DATABASE_PATH ||
      path.join(__dirname, "data", "multiplayer.sqlite"),
    adminEmail: options.adminEmail,
    adminPassword: options.adminPassword
  });
  const allowedOrigins = new Set(
    (options.allowedOrigins || process.env.ALLOWED_ORIGINS || "http://localhost:3000,http://127.0.0.1:3000")
      .split(",")
      .map((origin) => origin.trim())
      .filter(Boolean)
  );
  const rooms = new Map();
  const queue = [];
  const clients = new Set();
  const playerPresence = new Map();
  const playerPlaySessions = new Map();
  const guestPresence = new Map();
  const siteVisitorPresence = new Map();
  const authRateLimits = new Map();

  function enforceAuthRateLimit(request) {
    const now = Date.now();
    const key = request.socket.remoteAddress || "unknown";
    let entry = authRateLimits.get(key);
    if (!entry || entry.expiresAt <= now) {
      entry = { count: 0, expiresAt: now + authRateWindowMs };
      authRateLimits.set(key, entry);
    }
    if (entry.count >= authRateLimit) {
      throw new AccountError(429, "RATE_LIMITED", "Too many account attempts. Try again in a minute.");
    }
    entry.count += 1;
    if (authRateLimits.size > 5000) {
      for (const [address, limit] of authRateLimits) {
        if (limit.expiresAt <= now) authRateLimits.delete(address);
      }
    }
  }

  function sendJson(response, status, body, origin) {
    if (origin && allowedOrigins.has(origin)) {
      response.setHeader("access-control-allow-origin", origin);
      response.setHeader("vary", "Origin");
    }
    response.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store"
    });
    response.end(JSON.stringify(body));
  }

  function readJsonBody(request, maxBytes = MAX_HTTP_BODY_BYTES) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let totalBytes = 0;
      let tooLarge = false;
      request.on("data", (chunk) => {
        totalBytes += chunk.length;
        if (totalBytes > maxBytes) {
          tooLarge = true;
          chunks.length = 0;
          return;
        }
        if (!tooLarge) chunks.push(chunk);
      });
      request.on("end", () => {
        if (tooLarge) {
          reject(new AccountError(413, "BODY_TOO_LARGE", "Request body is too large."));
          return;
        }
        try {
          const value = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
          if (!value || typeof value !== "object" || Array.isArray(value)) {
            reject(new AccountError(400, "INVALID_BODY", "Request body must be a JSON object."));
            return;
          }
          resolve(value);
        } catch {
          reject(new AccountError(400, "INVALID_JSON", "Request body must contain valid JSON."));
        }
      });
      request.on("error", reject);
    });
  }

  function getBearerToken(request) {
    const header = request.headers.authorization;
    const match = typeof header === "string" && /^Bearer ([A-Za-z0-9_-]+)$/.exec(header);
    return match ? match[1] : "";
  }

  async function requireUser(request) {
    const user = await accountStore.getUserForToken(getBearerToken(request));
    if (!user) throw new AccountError(401, "AUTH_REQUIRED", "Log in to continue.");
    markPlayerActive(user);
    return user;
  }

  async function requirePlayer(request) {
    const user = await requireUser(request);
    if (user.role !== "player") {
      throw new AccountError(403, "PLAYER_REQUIRED", "This feature is for player accounts.");
    }
    return user;
  }

  function markPlayerActive(user) {
    if (user && user.role === "player") playerPresence.set(user.id, Date.now());
  }

  async function getAdminOverview() {
    const now = Date.now();
    const activeSince = now - PRESENCE_TTL_MS;
    for (const [userId, lastSeen] of playerPresence) {
      if (lastSeen < activeSince) playerPresence.delete(userId);
    }
    for (const [sessionKey, session] of playerPlaySessions) {
      if (session.lastSeen < activeSince) playerPlaySessions.delete(sessionKey);
    }
    for (const [sessionId, lastSeen] of guestPresence) {
      if (lastSeen < activeSince) guestPresence.delete(sessionId);
    }
    for (const [sessionId, lastSeen] of siteVisitorPresence) {
      if (lastSeen < activeSince) siteVisitorPresence.delete(sessionId);
    }

    const onlinePlayerIds = new Set(playerPresence.keys());
    const liveRooms = Array.from(rooms.values()).filter((room) => room.status === "playing");
    const playingPlayerIds = new Set();
    const multiplayerPlayerIds = new Set(queue
      .filter((client) => client.readyState === WebSocket.OPEN &&
        client.account && client.account.role === "player")
      .map((client) => client.account.id));
    const roomPlayerIds = new Set();
    for (const room of rooms.values()) {
      for (const player of room.players) {
        if (player.client.readyState === WebSocket.OPEN &&
            player.client.account && player.client.account.role === "player") {
          multiplayerPlayerIds.add(player.client.account.id);
        }
      }
    }
    for (const session of playerPlaySessions.values()) {
      onlinePlayerIds.add(session.userId);
      playingPlayerIds.add(session.userId);
    }
    for (const client of clients) {
      if (client.account && client.account.role === "player") onlinePlayerIds.add(client.account.id);
    }
    for (const room of liveRooms) {
      for (const player of room.players) {
        if (player.client.account && player.client.account.role === "player") {
          onlinePlayerIds.add(player.client.account.id);
          playingPlayerIds.add(player.client.account.id);
          roomPlayerIds.add(player.client.account.id);
        }
      }
    }

    const [players, totalPlayers] = await Promise.all([
      accountStore.listPlayers(),
      accountStore.countPlayers()
    ]);
    const guests = Array.from(guestPresence.values()).map((lastSeen, index) => ({
      displayName: "Guest player " + (index + 1),
      email: "Not signed in",
      lastActive: new Date(lastSeen).toISOString(),
      online: true,
      playing: true,
      guest: true
    }));
    return {
      stats: {
        onlinePlayers: onlinePlayerIds.size,
        websiteVisitors: siteVisitorPresence.size,
        playersPlaying: playingPlayerIds.size,
        multiplayerPlayers: multiplayerPlayerIds.size,
        guestPlayers: guests.length,
        playersInMatches: roomPlayerIds.size,
        liveMatches: liveRooms.length,
        waitingPlayers: new Set(queue
          .filter((client) => client.account && client.account.role === "player")
          .map((client) => client.account.id)).size,
        totalPlayers,
        updatedAt: new Date(now).toISOString()
      },
      players: players.map((player) => ({
        displayName: player.displayName,
        email: player.email,
        lastActive: player.lastActive,
        online: onlinePlayerIds.has(player.id),
        playing: playingPlayerIds.has(player.id),
        inRoom: roomPlayerIds.has(player.id)
      })),
      guests
    };
  }

  async function handleHttpRequest(request, response) {
    const origin = request.headers.origin;
    if (origin && !allowedOrigins.has(origin)) {
      sendJson(response, 403, { error: "ORIGIN_NOT_ALLOWED", message: "This origin is not allowed." });
      return;
    }
    if (origin && allowedOrigins.has(origin)) {
      response.setHeader("access-control-allow-origin", origin);
      response.setHeader("access-control-allow-headers", "Authorization, Content-Type");
      response.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
      response.setHeader("access-control-max-age", "600");
      response.setHeader("vary", "Origin");
    }
    if (request.method === "OPTIONS") {
      response.writeHead(204);
      response.end();
      return;
    }

    const requestUrl = new URL(request.url, `http://${request.headers.host || "localhost"}`);
    if (request.method === "GET" && requestUrl.pathname === "/health") {
      sendJson(response, 200, {
        ok: true,
        service: "patang-king-multiplayer",
        activeConnections: clients.size,
        waitingPlayers: queue.filter((client) => client.readyState === WebSocket.OPEN).length,
        activeRooms: rooms.size
      }, origin);
      return;
    }

    if (request.method === "POST" && requestUrl.pathname.startsWith("/api/")) {
      if (!String(request.headers["content-type"] || "").toLowerCase().startsWith("application/json")) {
        throw new AccountError(415, "JSON_REQUIRED", "Send the request as application/json.");
      }
      const body = await readJsonBody(
        request,
        requestUrl.pathname === "/api/profile/photo" ? MAX_PROFILE_PHOTO_BODY_BYTES : MAX_HTTP_BODY_BYTES
      );
      if (requestUrl.pathname === "/api/profile/photo") {
        const user = await requirePlayer(request);
        if (
          typeof body.data !== "string" ||
          body.data.length > Math.ceil(MAX_PROFILE_PHOTO_BYTES / 3) * 4
        ) {
          throw new AccountError(400, "INVALID_PROFILE_PHOTO", "Choose a JPG or PNG image under 256 KB.");
        }
        const imageData = Buffer.from(body.data, "base64");
        if (
          imageData.length === 0 ||
          imageData.length > MAX_PROFILE_PHOTO_BYTES ||
          imageData.toString("base64") !== body.data
        ) {
          throw new AccountError(400, "INVALID_PROFILE_PHOTO", "Choose a JPG or PNG image under 256 KB.");
        }
        sendJson(response, 200, await accountStore.saveProfilePhoto(user.id, body.mimeType, imageData), origin);
        return;
      }
      if (requestUrl.pathname === "/api/auth/register") {
        enforceAuthRateLimit(request);
        sendJson(response, 201, await accountStore.register(body), origin);
        return;
      }
      if (requestUrl.pathname === "/api/auth/login") {
        enforceAuthRateLimit(request);
        sendJson(response, 200, await accountStore.login(body), origin);
        return;
      }
      if (requestUrl.pathname === "/api/auth/logout") {
        const user = await requireUser(request);
        if (user.role === "player") {
          playerPresence.delete(user.id);
          for (const [sessionKey, session] of playerPlaySessions) {
            if (session.userId === user.id) playerPlaySessions.delete(sessionKey);
          }
        }
        await accountStore.logout(getBearerToken(request));
        sendJson(response, 200, { ok: true, userId: user.id }, origin);
        return;
      }
      if (requestUrl.pathname === "/api/progress/open") {
        const user = await requireUser(request);
        sendJson(response, 200, await accountStore.saveStage(user.id, body.stage), origin);
        return;
      }
      if (requestUrl.pathname === "/api/progress/complete") {
        const user = await requireUser(request);
        sendJson(response, 200, await accountStore.completeStage(user.id, body.stage, body.score), origin);
        return;
      }
      if (requestUrl.pathname === "/api/presence") {
        const user = await requireUser(request);
        if (Object.prototype.hasOwnProperty.call(body, "playing") ||
            Object.prototype.hasOwnProperty.call(body, "sessionId")) {
          if (
            typeof body.playing !== "boolean" ||
            typeof body.sessionId !== "string" ||
            !PRESENCE_SESSION_ID_PATTERN.test(body.sessionId)
          ) {
            throw new AccountError(400, "INVALID_PRESENCE", "Playing presence requires a valid session ID and boolean state.");
          }
          const sessionKey = user.id + ":" + body.sessionId;
          if (body.playing && user.role === "player") {
            playerPlaySessions.set(sessionKey, { userId: user.id, lastSeen: Date.now() });
          } else {
            playerPlaySessions.delete(sessionKey);
          }
        }
        sendJson(response, 200, { ok: true }, origin);
        return;
      }
      if (requestUrl.pathname === "/api/presence/guest") {
        if (
          typeof body.sessionId !== "string" ||
          !PRESENCE_SESSION_ID_PATTERN.test(body.sessionId) ||
          typeof body.playing !== "boolean"
        ) {
          throw new AccountError(400, "INVALID_PRESENCE", "Guest presence requires a valid session ID and boolean state.");
        }
        const now = Date.now();
        const activeSince = now - PRESENCE_TTL_MS;
        for (const [sessionId, lastSeen] of guestPresence) {
          if (lastSeen < activeSince) guestPresence.delete(sessionId);
        }
        if (body.playing) guestPresence.set(body.sessionId, now);
        else guestPresence.delete(body.sessionId);
        sendJson(response, 200, { ok: true }, origin);
        return;
      }
      if (requestUrl.pathname === "/api/presence/visitor") {
        if (
          typeof body.sessionId !== "string" ||
          !PRESENCE_SESSION_ID_PATTERN.test(body.sessionId) ||
          typeof body.active !== "boolean"
        ) {
          throw new AccountError(400, "INVALID_PRESENCE", "Visitor presence requires a valid session ID and boolean state.");
        }
        const now = Date.now();
        const activeSince = now - PRESENCE_TTL_MS;
        for (const [sessionId, lastSeen] of siteVisitorPresence) {
          if (lastSeen < activeSince) siteVisitorPresence.delete(sessionId);
        }
        if (body.active) siteVisitorPresence.set(body.sessionId, now);
        else siteVisitorPresence.delete(body.sessionId);
        sendJson(response, 200, { ok: true }, origin);
        return;
      }
      if (requestUrl.pathname === "/api/friends/request") {
        const user = await requirePlayer(request);
        sendJson(response, 200, await accountStore.requestFriend(user.id, body.friendId || body.email), origin);
        return;
      }
      if (requestUrl.pathname === "/api/friends/respond") {
        const user = await requirePlayer(request);
        sendJson(response, 200, await accountStore.respondToFriendRequest(user.id, body.friendId, body.action), origin);
        return;
      }
      if (requestUrl.pathname === "/api/friends/remove") {
        const user = await requirePlayer(request);
        sendJson(response, 200, await accountStore.removeFriend(user.id, body.friendId), origin);
        return;
      }
    }

    if (request.method === "GET" && requestUrl.pathname === "/api/me") {
      const user = await requireUser(request);
      sendJson(response, 200, { user }, origin);
      return;
    }
    const profilePhotoMatch = /^\/api\/players\/([0-9a-f-]{36})\/avatar$/i.exec(requestUrl.pathname);
    if (request.method === "GET" && profilePhotoMatch) {
      await requirePlayer(request);
      const photo = await accountStore.getProfilePhoto(profilePhotoMatch[1]);
      if (!photo) {
        throw new AccountError(404, "PROFILE_PHOTO_NOT_FOUND", "This player has not uploaded a profile photo.");
      }
      if (origin && allowedOrigins.has(origin)) {
        response.setHeader("access-control-allow-origin", origin);
        response.setHeader("vary", "Origin");
      }
      response.writeHead(200, {
        "content-type": photo.mimeType,
        "content-length": photo.imageData.length,
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff"
      });
      response.end(photo.imageData);
      return;
    }
    if (request.method === "GET" && requestUrl.pathname === "/api/players") {
      const user = await requirePlayer(request);
      const players = await accountStore.searchPlayers(user.id, requestUrl.searchParams.get("search") || "");
      const directory = players.map((player) => {
        const client = Array.from(clients).find((candidate) =>
          candidate.account && candidate.account.id === player.id);
        const room = client && client.roomCode ? rooms.get(client.roomCode) : null;
        const lastSeen = playerPresence.get(player.id) || Date.parse(player.lastActive);
        const minutesSinceActive = Math.max(0, Math.floor((Date.now() - lastSeen) / 60_000));
        const online = Boolean(room && room.status === "playing") ||
          (Number.isFinite(lastSeen) && Date.now() - lastSeen < 60_000);
        return {
          id: player.id,
          displayName: player.displayName,
          profilePhotoUrl: player.profilePhotoUrl,
          friendStatus: player.friendStatus,
          status: room && room.status === "playing" ? "playing" : online ? "online" : "offline",
          minutesSinceActive
        };
      });
      sendJson(response, 200, { players: directory }, origin);
      return;
    }
    if (request.method === "GET" && requestUrl.pathname === "/api/friends") {
      const user = await requirePlayer(request);
      const friendData = await accountStore.getFriendData(user.id);
      const online = (friend) => ({
        ...friend,
        online: Date.now() - (playerPresence.get(friend.id) || 0) < 60_000
      });
      sendJson(response, 200, {
        friends: friendData.friends.map(online),
        incoming: friendData.incoming.map(online)
      }, origin);
      return;
    }
    if (request.method === "GET" && requestUrl.pathname === "/api/challenges") {
      const user = await requirePlayer(request);
      sendJson(response, 200, await accountStore.getChallenges(user.id), origin);
      return;
    }
    if (request.method === "GET" && requestUrl.pathname === "/api/leaderboard") {
      const user = await requirePlayer(request);
      const period = requestUrl.searchParams.get("period") || "day";
      sendJson(response, 200, await accountStore.getLeaderboard(period, user.id), origin);
      return;
    }
    if (request.method === "GET" && requestUrl.pathname === "/api/admin/players") {
      const user = await requireUser(request);
      if (user.role !== "admin") {
        throw new AccountError(403, "ADMIN_REQUIRED", "Owner access is required.");
      }
      sendJson(response, 200, {
        players: (await accountStore.listPlayers()).map((player) => ({
          displayName: player.displayName,
          email: player.email,
          lastActive: player.lastActive
        }))
      }, origin);
      return;
    }
    if (request.method === "GET" && requestUrl.pathname === "/api/admin/overview") {
      const user = await requireUser(request);
      if (user.role !== "admin") {
        throw new AccountError(403, "ADMIN_REQUIRED", "Owner access is required.");
      }
      sendJson(response, 200, await getAdminOverview(), origin);
      return;
    }

    sendJson(response, 404, { error: "NOT_FOUND", message: "Not found." }, origin);
  }

  const server = http.createServer((request, response) => {
    handleHttpRequest(request, response).catch((error) => {
      if (error instanceof AccountError) {
        sendJson(response, error.status, { error: error.code, message: error.message }, request.headers.origin);
        return;
      }
      console.error("HTTP request failed:", error);
      if (!response.headersSent) {
        sendJson(response, 500, { error: "INTERNAL_ERROR", message: "The request could not be completed." }, request.headers.origin);
      } else {
        response.destroy();
      }
    });
  });

  const webSocketServer = new WebSocket.WebSocketServer({
    noServer: true,
    maxPayload: MAX_CLIENT_MESSAGE_BYTES
  });

  server.on("upgrade", (request, socket, head) => {
    const requestUrl = new URL(request.url, `http://${request.headers.host || "localhost"}`);
    if (requestUrl.pathname !== "/ws") {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const origin = request.headers.origin;
    if (origin && !allowedOrigins.has(origin)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    webSocketServer.handleUpgrade(request, socket, head, (client) => {
      webSocketServer.emit("connection", client, request);
    });
  });

  function send(client, message) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(JSON.stringify(message));
    }
  }

  function sendError(client, code, message) {
    send(client, { type: "error", code, message });
  }

  function removeFromQueue(client) {
    const index = queue.indexOf(client);
    if (index !== -1) queue.splice(index, 1);
    client.inQueue = false;
  }

  function createRoomCode() {
    let roomCode;
    do {
      const bytes = crypto.randomBytes(ROOM_CODE_LENGTH);
      roomCode = Array.from(bytes, (byte) => ROOM_CODE_ALPHABET[byte % ROOM_CODE_ALPHABET.length]).join("");
    } while (rooms.has(roomCode));
    return roomCode;
  }

  function makeRoom(roomCode, players, status, stageNumber = 1, password = "") {
    const passwordSalt = password ? crypto.randomBytes(16) : null;
    const room = {
      roomCode,
      players,
      status,
      stageNumber,
      passwordSalt,
      passwordHash: passwordSalt ? crypto.scryptSync(password, passwordSalt, 32) : null,
      hostPlayerId: players[0] && players[0].playerId,
      readyPlayerIds: new Set(),
      legacyPlayers: new Map(),
      legacyScores: new Map()
    };
    rooms.set(roomCode, room);
    players.forEach((player, playerIndex) => {
      player.client.roomCode = roomCode;
      player.client.playerId = player.playerId;
      player.client.playerIndex = playerIndex;
    });
    return room;
  }

  function getOpenRooms() {
    return Array.from(rooms.values())
      .filter((room) => room.status === "waiting" && !room.passwordHash &&
        room.players.length < MAX_ROOM_PLAYERS)
      .slice(0, MAX_LISTED_ROOMS)
      .map((room) => ({
        roomCode: room.roomCode,
        stageNumber: room.stageNumber,
        playerCount: room.players.length,
        maxPlayers: MAX_ROOM_PLAYERS,
        hostName: room.players[0] && room.players[0].client.account.displayName
      }));
  }

  function sendOpenRooms(client) {
    send(client, { type: "rooms:list", rooms: getOpenRooms() });
  }

  function broadcastOpenRooms() {
    const openRooms = getOpenRooms();
    for (const client of clients) {
      if (client.account) send(client, { type: "rooms:list", rooms: openRooms });
    }
  }

  function roomPasswordMatches(room, password) {
    if (!room.passwordHash || typeof password !== "string") return false;
    const candidate = crypto.scryptSync(password, room.passwordSalt, room.passwordHash.length);
    return crypto.timingSafeEqual(candidate, room.passwordHash);
  }

  function getRoomPlayers(room) {
    return room.players.map((player, index) => ({
      playerId: player.playerId,
      displayName: player.client.account.displayName,
      playerIndex: index,
      ready: room.readyPlayerIds.has(player.playerId)
    }));
  }

  function removePlayerFromRoom(client, reason) {
    const roomCode = client.roomCode;
    if (!roomCode) return;

    const room = rooms.get(roomCode);
    client.roomCode = undefined;
    client.playerIndex = undefined;
    if (!room) return;

    const playerIndex = room.players.findIndex((player) => player.client === client);
    if (playerIndex === -1) return;
    removeLegacyPlayer(room, client);
    room.readyPlayerIds.delete(client.playerId);
    room.players.splice(playerIndex, 1);
    if (!room.players.length) {
      rooms.delete(roomCode);
      broadcastOpenRooms();
      return;
    }
    if (room.hostPlayerId === client.playerId) {
      room.hostPlayerId = room.players[0].playerId;
    }
    room.players.forEach((player, index) => {
      player.client.playerIndex = index;
      send(player.client, {
        type: "room:player-left",
        roomCode,
        reason,
        playerCount: room.players.length,
        hostPlayerId: room.hostPlayerId,
        roomStatus: room.status,
        players: getRoomPlayers(room)
      });
    });
    broadcastOpenRooms();
  }

  function sendLobbyUpdate(room, joinedName, type = "room:lobby-joined") {
    const players = getRoomPlayers(room);
    for (const player of room.players) {
      send(player.client, {
        type,
        roomCode: room.roomCode,
        stageNumber: room.stageNumber,
        roomStatus: room.status,
        hostPlayerId: room.hostPlayerId,
        playerCount: room.players.length,
        joinedName,
        playerId: player.playerId,
        players
      });
    }
  }

  function sendRoomReady(room, player) {
    const opponent = room.players.find((other) => other.client !== player.client);
    send(player.client, {
      type: "room:ready",
      roomCode: room.roomCode,
      stageNumber: room.stageNumber,
      playerId: player.playerId,
      playerIndex: player.client.playerIndex,
      playerCount: room.players.length,
      players: getRoomPlayers(room),
      hostPlayerId: room.hostPlayerId,
      opponentId: opponent && opponent.playerId,
      displayName: player.client.account.displayName,
      opponentName: opponent && opponent.client.account.displayName
    });
  }

  function startRoom(room) {
    if (!room.players.every((player) => room.readyPlayerIds.has(player.playerId))) return false;
    room.status = "playing";
    room.players.forEach((player) => sendRoomReady(room, player));
    broadcastOpenRooms();
    return true;
  }

  function getLegacyScore(room) {
    const score = Object.create(null);
    for (const [name, values] of room.legacyScores) {
      score[name] = values;
    }
    return score;
  }

  function getLegacyUser(player, legacyPlayer) {
    return {
      id: player.client.account.id,
      foto: 0,
      name: player.client.account.displayName,
      nick: player.client.account.displayName,
      i: player.client.playerIndex % 2,
      pipa: legacyPlayer.pipa,
      l: legacyPlayer.spawnIndex
    };
  }

  function sendLegacyEvent(client, event, args) {
    send(client, { type: "game:legacy:event", event, args });
  }

  function broadcastLegacyEvent(room, event, args, excludedClient) {
    for (const legacyPlayer of room.legacyPlayers.values()) {
      if (legacyPlayer.client !== excludedClient) {
        sendLegacyEvent(legacyPlayer.client, event, args);
      }
    }
  }

  function removeLegacyPlayer(room, client) {
    const legacyPlayer = room.legacyPlayers.get(client.playerId);
    if (!legacyPlayer) return;
    room.legacyPlayers.delete(client.playerId);
    room.legacyScores.delete(legacyPlayer.name);
    broadcastLegacyEvent(room, "saiu", [legacyPlayer.name, getLegacyScore(room)]);
  }

  function joinLegacyGame(client) {
    const room = client.roomCode && rooms.get(client.roomCode);
    if (!room || room.status !== "playing") {
      sendError(client, "NOT_IN_ACTIVE_ROOM", "Join an active room before starting the game.");
      return;
    }
    const existing = room.legacyPlayers.get(client.playerId);
    if (existing) {
      const users = Object.create(null);
      for (const player of room.players) {
        const legacyPlayer = room.legacyPlayers.get(player.playerId);
        if (legacyPlayer) users[legacyPlayer.name] = getLegacyUser(player, legacyPlayer);
      }
      sendLegacyEvent(client, "game", [users, getLegacyScore(room), 2500]);
      return;
    }

    const legacyPlayer = {
      client,
      name: client.account.displayName,
      pipa: [],
      spawnIndex: client.playerIndex || 0
    };
    room.legacyPlayers.set(client.playerId, legacyPlayer);
    room.legacyScores.set(legacyPlayer.name, [0, 0]);

    const users = Object.create(null);
    for (const player of room.players) {
      const roomPlayer = room.legacyPlayers.get(player.playerId);
      if (roomPlayer) users[roomPlayer.name] = getLegacyUser(player, roomPlayer);
    }
    const score = getLegacyScore(room);
    sendLegacyEvent(client, "game", [users, score, 2500]);
    const newPlayer = getLegacyUser({ client, playerIndex: client.playerIndex }, legacyPlayer);
    broadcastLegacyEvent(room, "addPerso", [newPlayer, score], client);
  }

  function relayLegacyGameEvent(client, message) {
    const room = client.roomCode && rooms.get(client.roomCode);
    const legacyPlayer = room && room.legacyPlayers.get(client.playerId);
    if (!room || !legacyPlayer) {
      sendError(client, "GAME_NOT_STARTED", "Start the room game before sending game events.");
      return;
    }

    const event = message.event;
    const args = Array.isArray(message.args) ? message.args : [];
    if (event === "pipa") {
      const pipa = args[0];
      if (!pipa || typeof pipa !== "object" || Array.isArray(pipa)) {
        sendError(client, "INVALID_GAME_EVENT", "Kite state must be an object.");
        return;
      }
      const update = Object.assign({}, pipa, { n: legacyPlayer.name });
      if (update.s === "add") {
        legacyPlayer.pipa = [update.pipa, update.linha, update.x, update.y, update.z];
      } else if (update.s === "rem") {
        legacyPlayer.pipa = [];
      }
      broadcastLegacyEvent(room, event, [update], client);
      return;
    }

    if (event === 1) {
      const input = args[0];
      if (!Array.isArray(input) || input.length > 12) {
        sendError(client, "INVALID_GAME_EVENT", "Game control input is invalid.");
        return;
      }
      const update = input.slice();
      update.splice(1, 0, legacyPlayer.name);
      broadcastLegacyEvent(room, event, [update], client);
      return;
    }

    if (event === "voou") {
      const result = args[0];
      if (!result || typeof result !== "object" || result.cortou !== legacyPlayer.name) {
        sendError(client, "INVALID_GAME_EVENT", "Only the cutting player's result can be submitted.");
        return;
      }
      const cutScore = room.legacyScores.get(result.cortou);
      const flownScore = room.legacyScores.get(result.voou);
      if (!cutScore || !flownScore) {
        sendError(client, "INVALID_GAME_EVENT", "Both kites must belong to this room.");
        return;
      }
      cutScore[0] += 1;
      flownScore[1] += 1;
      broadcastLegacyEvent(room, event, [result, getLegacyScore(room)]);
      return;
    }

    if (event === "parede") {
      const update = Object.assign({}, args[0], { n: legacyPlayer.name });
      broadcastLegacyEvent(room, event, [update], client);
      return;
    }

    if (event === "mudarLocalizacao") {
      const location = args[0];
      if (!Number.isInteger(location) || location < 0 || location > 99) {
        sendError(client, "INVALID_GAME_EVENT", "Choose a valid map location.");
        return;
      }
      legacyPlayer.spawnIndex = location;
      broadcastLegacyEvent(room, event, [{ id: legacyPlayer.name, l: location }], client);
      return;
    }

    if (event === "setMsg") {
      const text = typeof args[0] === "string" ? args[0].slice(0, 240) : "";
      if (text) broadcastLegacyEvent(room, event, [text], client);
      return;
    }

    sendError(client, "INVALID_GAME_EVENT", "Unsupported game event.");
  }

  function enterQueue(client) {
    if (client.roomCode) {
      sendError(client, "ALREADY_IN_ROOM", "Leave the current room before matchmaking.");
      return;
    }
    if (client.inQueue) {
      send(client, { type: "queue:waiting" });
      return;
    }

    while (queue.length) {
      const opponent = queue.shift();
      opponent.inQueue = false;
      if (opponent.readyState !== WebSocket.OPEN) continue;

      const roomCode = createRoomCode();
      const players = [
        { client: opponent, playerId: opponent.playerId },
        { client, playerId: client.playerId }
      ];
      const room = makeRoom(roomCode, players, "playing", 1);
      room.players.forEach((player) => {
        send(player.client, {
          type: "match:found",
          roomCode,
          stageNumber: room.stageNumber,
          playerCount: room.players.length,
          players: getRoomPlayers(room),
          playerId: player.playerId,
          playerIndex: player.client.playerIndex,
          opponentId: room.players.find((other) => other.client !== player.client).playerId,
          displayName: player.client.account.displayName,
          opponentName: room.players.find((other) => other.client !== player.client).client.account.displayName
        });
      });
      return;
    }

    client.inQueue = true;
    queue.push(client);
    send(client, { type: "queue:waiting" });
  }

  async function handleMessage(client, message) {
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      sendError(client, "INVALID_MESSAGE", "Expected a JSON object.");
      return;
    }

    if (message.type === "auth") {
      if (client.account) {
        sendError(client, "ALREADY_AUTHENTICATED", "This connection already has an account.");
        return;
      }
      const user = await accountStore.getUserForToken(message.token);
      if (!user) {
        sendError(client, "AUTH_REQUIRED", "Log in before joining multiplayer.");
        client.close(1008, "Authentication required");
        return;
      }
      clearTimeout(client.authTimeout);
      client.account = user;
      markPlayerActive(user);
      send(client, {
        type: "authenticated",
        playerId: client.playerId,
        displayName: user.displayName,
        role: user.role,
        highestUnlockedStage: user.highestUnlockedStage
      });
      sendOpenRooms(client);
      return;
    }

    if (!client.account) {
      sendError(client, "AUTH_REQUIRED", "Log in before joining multiplayer.");
      return;
    }

    switch (message.type) {
      case "queue:join":
        enterQueue(client);
        break;

      case "rooms:list":
        sendOpenRooms(client);
        break;

      case "queue:leave":
        removeFromQueue(client);
        send(client, { type: "queue:left" });
        break;

      case "game:legacy:join":
        joinLegacyGame(client);
        break;

      case "game:legacy:leave": {
        const room = client.roomCode && rooms.get(client.roomCode);
        if (room) removeLegacyPlayer(room, client);
        break;
      }

      case "game:legacy:event":
        relayLegacyGameEvent(client, message);
        break;

      case "room:create": {
        if (client.roomCode) {
          sendError(client, "ALREADY_IN_ROOM", "Leave the current room before creating another.");
          return;
        }
        const stageNumber = message.stageNumber === undefined ? 1 : message.stageNumber;
        const highestUnlockedStage = Number(client.account.highestUnlockedStage) || 1;
        if (!Number.isInteger(stageNumber) || stageNumber < 1 || stageNumber > highestUnlockedStage) {
          sendError(client, "STAGE_LOCKED", "Choose a stage you have unlocked.");
          return;
        }
        const password = message.password === undefined ? "" : message.password;
        if (typeof password !== "string" ||
          (password.length > 0 &&
            (password.length < MIN_ROOM_PASSWORD_LENGTH || password.length > MAX_ROOM_PASSWORD_LENGTH))) {
          sendError(
            client,
            "INVALID_ROOM_PASSWORD",
            `Room passwords must be ${MIN_ROOM_PASSWORD_LENGTH}-${MAX_ROOM_PASSWORD_LENGTH} characters.`
          );
          return;
        }
        removeFromQueue(client);
        const roomCode = createRoomCode();
        const playerId = client.playerId;
        const room = makeRoom(roomCode, [{ client, playerId }], "waiting", stageNumber, password);
        send(client, {
          type: "room:created",
          roomCode,
          stageNumber: room.stageNumber,
          hasPassword: Boolean(room.passwordHash),
          roomStatus: room.status,
          hostPlayerId: room.hostPlayerId,
          playerCount: room.players.length,
          players: getRoomPlayers(room),
          playerId,
          playerIndex: 0,
          displayName: client.account.displayName
        });
        broadcastOpenRooms();
        break;
      }

      case "room:start": {
        const room = client.roomCode && rooms.get(client.roomCode);
        if (!room) {
          sendError(client, "ROOM_NOT_FOUND", "Create or join a room before starting it.");
          return;
        }
        if (room.hostPlayerId !== client.playerId) {
          sendError(client, "HOST_ONLY", "Only the room host can start the Festival game.");
          return;
        }
        if (room.status !== "waiting") {
          sendError(client, "ROOM_ALREADY_STARTED", "This room has already started.");
          return;
        }
        if (!room.players.every((player) => room.readyPlayerIds.has(player.playerId))) {
          sendError(client, "PLAYERS_NOT_READY", "Every player must be ready before the host can start.");
          return;
        }
        startRoom(room);
        break;
      }

      case "room:ready-toggle": {
        const room = client.roomCode && rooms.get(client.roomCode);
        if (!room || room.status !== "waiting") {
          sendError(client, "ROOM_NOT_WAITING", "Ready status is only available in a waiting room.");
          return;
        }
        if (typeof message.ready !== "boolean") {
          sendError(client, "INVALID_READY_STATUS", "Ready status must be true or false.");
          return;
        }
        if (message.ready) room.readyPlayerIds.add(client.playerId);
        else room.readyPlayerIds.delete(client.playerId);
        sendLobbyUpdate(room, undefined, "room:ready-updated");
        break;
      }

      case "room:chat": {
        const room = client.roomCode && rooms.get(client.roomCode);
        if (!room || room.status !== "playing") {
          sendError(client, "NOT_IN_ACTIVE_MATCH", "Quick chat is only available during a Festival match.");
          return;
        }
        if (!QUICK_CHAT_MESSAGE_KEYS.has(message.messageKey)) {
          sendError(client, "INVALID_CHAT_MESSAGE", "Choose a quick-chat message from the list.");
          return;
        }
        const now = Date.now();
        if (now - client.lastQuickChatAt < QUICK_CHAT_COOLDOWN_MS) {
          sendError(client, "CHAT_RATE_LIMITED", "Wait a moment before sending another quick-chat message.");
          return;
        }
        client.lastQuickChatAt = now;
        for (const player of room.players) {
          send(player.client, {
            type: "room:chat",
            playerId: client.playerId,
            displayName: client.account.displayName,
            messageKey: message.messageKey,
            sentAt: now
          });
        }
        break;
      }

      case "room:join": {
        if (client.roomCode) {
          sendError(client, "ALREADY_IN_ROOM", "Leave the current room before joining another.");
          return;
        }
        const roomCode = typeof message.roomCode === "string" ? message.roomCode.trim().toUpperCase() : "";
        const room = rooms.get(roomCode);
        if (!room) {
          sendError(client, "ROOM_NOT_FOUND", "That room code is not available.");
          return;
        }
        if (room.players.length >= MAX_ROOM_PLAYERS) {
          sendError(client, "ROOM_FULL", "That room already has 10 players.");
          return;
        }
        if (room.status !== "waiting" && room.status !== "playing") {
          sendError(client, "ROOM_NOT_AVAILABLE", "That room is not available.");
          return;
        }
        if (room.passwordHash) {
          if (typeof message.password !== "string" || !message.password) {
            sendError(client, "ROOM_PASSWORD_REQUIRED", "Enter this room's password to join.");
            return;
          }
          if (message.password.length < MIN_ROOM_PASSWORD_LENGTH ||
            message.password.length > MAX_ROOM_PASSWORD_LENGTH) {
            sendError(client, "ROOM_PASSWORD_INVALID", "That room password is incorrect.");
            return;
          }
          if (!roomPasswordMatches(room, message.password)) {
            sendError(client, "ROOM_PASSWORD_INVALID", "That room password is incorrect.");
            return;
          }
        }

        removeFromQueue(client);
        room.players.push({ client, playerId: client.playerId });
        client.roomCode = roomCode;
        client.playerIndex = room.players.length - 1;
        sendLobbyUpdate(room, client.account.displayName);
        broadcastOpenRooms();
        if (room.status === "playing") sendRoomReady(room, room.players[room.players.length - 1]);
        break;
      }

      case "room:leave":
        removeFromQueue(client);
        if (client.roomCode) {
          removePlayerFromRoom(client, "left");
          send(client, { type: "room:left" });
        } else {
          send(client, { type: "room:left" });
        }
        break;

      case "game:input": {
        const room = client.roomCode && rooms.get(client.roomCode);
        if (!room || room.status !== "playing") {
          sendError(client, "NOT_IN_ACTIVE_MATCH", "Join a match before sending game input.");
          return;
        }
        if (!message.input || typeof message.input !== "object" || Array.isArray(message.input)) {
          sendError(client, "INVALID_INPUT", "Game input must be a JSON object.");
          return;
        }
        for (const player of room.players) {
          if (player.client !== client) {
            send(player.client, {
              type: "game:input",
              playerId: client.playerId,
              input: message.input
            });
          }
        }
        break;
      }

      default:
        sendError(client, "UNKNOWN_MESSAGE_TYPE", "Unsupported message type.");
    }
  }

  webSocketServer.on("connection", (client) => {
    client.playerId = crypto.randomUUID();
    client.account = null;
    client.inQueue = false;
    client.lastQuickChatAt = 0;
    client.isAlive = true;
    clients.add(client);
    client.authTimeout = setTimeout(() => {
      if (!client.account && client.readyState === WebSocket.OPEN) {
        sendError(client, "AUTH_REQUIRED", "Log in before joining multiplayer.");
        client.close(1008, "Authentication required");
      }
    }, 10_000);
    client.authTimeout.unref();

    send(client, { type: "connected", playerId: client.playerId });

    client.on("pong", () => {
      client.isAlive = true;
    });
    client.on("message", (rawMessage) => {
      let message;
      try {
        message = JSON.parse(rawMessage.toString());
      } catch {
        sendError(client, "INVALID_JSON", "Message must contain valid JSON.");
        return;
      }
      client.messageQueue = (client.messageQueue || Promise.resolve())
        .then(() => handleMessage(client, message))
        .catch((error) => {
          if (error instanceof AccountError) {
            sendError(client, error.code, error.message);
            return;
          }
          console.error("WebSocket message failed:", error);
          sendError(client, "INTERNAL_ERROR", "The request could not be completed.");
        });
    });
    client.on("close", () => {
      clearTimeout(client.authTimeout);
      clients.delete(client);
      removeFromQueue(client);
      removePlayerFromRoom(client, "disconnected");
    });
    client.on("error", (error) => {
      console.error("WebSocket client error:", error.message);
    });
  });

  const heartbeat = setInterval(() => {
    for (const client of webSocketServer.clients) {
      if (!client.isAlive) {
        client.terminate();
        continue;
      }
      client.isAlive = false;
      client.ping();
    }
  }, HEARTBEAT_INTERVAL_MS);
  heartbeat.unref();

  return {
    server,
    listen() {
      return accountStore.initialize().then(() => new Promise((resolve, reject) => {
        const onError = (error) => reject(error);
        server.once("error", onError);
        server.listen(port, host, () => {
          server.off("error", onError);
          resolve(server.address());
        });
      }));
    },
    close() {
      clearInterval(heartbeat);
      for (const client of webSocketServer.clients) client.terminate();
      return new Promise((resolve, reject) => {
        webSocketServer.close((webSocketError) => {
          if (webSocketError) {
            reject(webSocketError);
            return;
          }
          const closeDatabase = async () => {
            try {
              await accountStore.close();
              resolve();
            } catch (error) {
              reject(error);
            }
          };
          if (!server.listening) {
            closeDatabase();
            return;
          }
          server.close((httpError) => {
            if (httpError) {
              reject(httpError);
              return;
            }
            closeDatabase();
          });
        });
      });
    }
  };
}

if (require.main === module) {
  const backend = createBackend();
  backend.listen().then((address) => {
    console.log(`Multiplayer backend listening on http://${address.address}:${address.port}`);
    console.log(`Health check: http://${address.address}:${address.port}/health`);
    console.log(`WebSocket: ws://${address.address}:${address.port}/ws`);
  }).catch((error) => {
    console.error("Could not start multiplayer backend:", error);
    process.exitCode = 1;
  });
}

module.exports = { createBackend };
