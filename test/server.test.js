"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");
const WebSocket = require("ws");
const { createAccountStore } = require("../accounts");
const { createBackend } = require("../server");

let backend;
let baseUrl;
let webSocketUrl;
let adminToken = "";
const clientMessages = new WeakMap();

function connect() {
  return new Promise((resolve, reject) => {
    const client = new WebSocket(webSocketUrl);
    const state = { messages: [], waiters: [] };
    clientMessages.set(client, state);
    client.on("message", (rawMessage) => {
      const message = JSON.parse(rawMessage.toString());
      const waiterIndex = state.waiters.findIndex((waiter) => waiter.type === message.type);
      if (waiterIndex === -1) {
        state.messages.push(message);
        return;
      }
      const [waiter] = state.waiters.splice(waiterIndex, 1);
      clearTimeout(waiter.timeout);
      waiter.resolve(message);
    });
    client.once("open", () => resolve(client));
    client.once("error", reject);
  });
}

function nextMessage(client, expectedType) {
  const state = clientMessages.get(client);
  const messageIndex = state.messages.findIndex((message) => message.type === expectedType);
  if (messageIndex !== -1) {
    return Promise.resolve(state.messages.splice(messageIndex, 1)[0]);
  }
  return new Promise((resolve, reject) => {
    const waiter = {
      type: expectedType,
      resolve,
      timeout: setTimeout(() => {
        const index = state.waiters.indexOf(waiter);
        if (index !== -1) state.waiters.splice(index, 1);
        const receivedTypes = state.messages.map((message) => message.type).join(", ");
        reject(new Error(`Timed out waiting for ${expectedType}; received: ${receivedTypes || "nothing"}`));
      }, 2_000)
    };
    state.waiters.push(waiter);
  });
}

function send(client, message) {
  client.send(JSON.stringify(message));
}

async function registerPlayer(name) {
  const emailName = name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const response = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      displayName: name,
      email: `${emailName}-${crypto.randomUUID()}@example.test`,
      password: "Test-Player-Password-123"
    })
  });
  const result = await response.json();
  assert.equal(response.status, 201, JSON.stringify(result));
  return result;
}

async function authenticateSocket(client, token) {
  await nextMessage(client, "connected");
  const authenticated = nextMessage(client, "authenticated");
  send(client, { type: "auth", token });
  return authenticated;
}

async function loginAdmin() {
  if (adminToken) return adminToken;
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      email: "owner@example.test",
      password: "Test-Owner-Password-123"
    })
  });
  assert.equal(response.status, 200);
  adminToken = (await response.json()).token;
  return adminToken;
}

before(async () => {
  backend = createBackend({
    host: "127.0.0.1",
    port: 0,
    databasePath: ":memory:",
    adminEmail: "owner@example.test",
    adminPassword: "Test-Owner-Password-123",
    authRateLimit: 100
  });
  const address = await backend.listen();
  baseUrl = `http://127.0.0.1:${address.port}`;
  webSocketUrl = `ws://127.0.0.1:${address.port}/ws`;
});

after(async () => {
  await backend.close();
});

test("case-insensitive duplicate usernames are rejected even when signups race", async () => {
  const store = createAccountStore({
    databasePath: ":memory:",
    adminEmail: "owner@example.test",
    adminPassword: "Test-Owner-Password-123"
  });
  try {
    await store.initialize();
    const attempts = await Promise.allSettled([
      store.register({
        displayName: "Sky Partner",
        email: "sky-one@example.test",
        password: "Test-Player-Password-123"
      }),
      store.register({
        displayName: " sky  partner ",
        email: "sky-two@example.test",
        password: "Test-Player-Password-123"
      })
    ]);
    assert.equal(attempts.filter((attempt) => attempt.status === "fulfilled").length, 1);
    const rejected = attempts.find((attempt) => attempt.status === "rejected");
    assert.equal(rejected.reason.code, "DISPLAY_NAME_IN_USE");
  } finally {
    store.close();
  }
});

test("health endpoint reports the backend ready", async () => {
  const response = await fetch(`${baseUrl}/health`);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).ok, true);
});

test("signup, saved stage progress, and admin player fields work", async () => {
  const account = await registerPlayer("Player One");
  assert.equal(account.user.displayName, "Player One");
  assert.equal(account.user.highestUnlockedStage, 1);

  const duplicateName = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      displayName: " player ONE ",
      email: `different-${crypto.randomUUID()}@example.test`,
      password: "Test-Player-Password-123"
    })
  });
  assert.equal(duplicateName.status, 409);
  assert.equal((await duplicateName.json()).error, "DISPLAY_NAME_IN_USE");

  const presence = await fetch(`${baseUrl}/api/presence`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${account.token}`
    },
    body: JSON.stringify({})
  });
  assert.equal(presence.status, 200);

  const locked = await fetch(`${baseUrl}/api/progress/open`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${account.token}`
    },
    body: JSON.stringify({ stage: 2 })
  });
  assert.equal(locked.status, 403);

  const completed = await fetch(`${baseUrl}/api/progress/complete`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${account.token}`
    },
    body: JSON.stringify({ stage: 1, score: 12 })
  });
  assert.equal(completed.status, 200);
  assert.equal((await completed.json()).highestUnlockedStage, 2);

  const adminLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      email: "OWNER@example.test",
      password: "Test-Owner-Password-123"
    })
  });
  assert.equal(adminLogin.status, 200);
  const admin = await adminLogin.json();
  adminToken = admin.token;
  const overviewResponse = await fetch(`${baseUrl}/api/admin/overview`, {
    headers: { authorization: `Bearer ${admin.token}` }
  });
  assert.equal(overviewResponse.status, 200);
  const overview = await overviewResponse.json();
  assert.equal(overview.stats.onlinePlayers, 1);
  assert.equal(overview.stats.liveMatches, 0);
  assert.equal(overview.stats.totalPlayers, 1);
  assert.equal(overview.players[0].online, true);

  const playersResponse = await fetch(`${baseUrl}/api/admin/players`, {
    headers: { authorization: `Bearer ${admin.token}` }
  });
  assert.equal(playersResponse.status, 200);
  const players = (await playersResponse.json()).players;
  assert.deepEqual(Object.keys(players[0]).sort(), ["displayName", "email", "lastActive"]);
  assert.equal(players.some((player) => player.displayName === "Player One"), true);

  const forbidden = await fetch(`${baseUrl}/api/admin/players`, {
    headers: { authorization: `Bearer ${account.token}` }
  });
  assert.equal(forbidden.status, 403);
  const forbiddenOverview = await fetch(`${baseUrl}/api/admin/overview`, {
    headers: { authorization: `Bearer ${account.token}` }
  });
  assert.equal(forbiddenOverview.status, 403);

  const loggedOut = await fetch(`${baseUrl}/api/auth/logout`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${account.token}`
    },
    body: JSON.stringify({})
  });
  assert.equal(loggedOut.status, 200);
  const overviewAfterLogout = await fetch(`${baseUrl}/api/admin/overview`, {
    headers: { authorization: `Bearer ${admin.token}` }
  });
  assert.equal((await overviewAfterLogout.json()).stats.onlinePlayers, 0);
});

test("players can manage friend requests and view score rankings", async () => {
  const alice = await registerPlayer("Alice Kite");
  const bob = await registerPlayer("Bob Flyer");
  const aliceHeaders = {
    authorization: `Bearer ${alice.token}`,
    "content-type": "application/json"
  };
  const bobHeaders = {
    authorization: `Bearer ${bob.token}`,
    "content-type": "application/json"
  };
  const profilePhoto = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j9ioAAAAASUVORK5CYII=",
    "base64"
  );
  const photoUpload = await fetch(`${baseUrl}/api/profile/photo`, {
    method: "POST",
    headers: bobHeaders,
    body: JSON.stringify({ mimeType: "image/png", data: profilePhoto.toString("base64") })
  });
  assert.equal(photoUpload.status, 200);
  const savedPhoto = await photoUpload.json();
  assert.equal(savedPhoto.profilePhotoUrl, `/api/players/${bob.user.id}/avatar`);
  const refreshedAccount = await fetch(`${baseUrl}/api/me`, {
    headers: { authorization: `Bearer ${bob.token}` }
  }).then((response) => response.json());
  assert.equal(refreshedAccount.user.profilePhotoUrl, savedPhoto.profilePhotoUrl);

  const mismatchedPhoto = await fetch(`${baseUrl}/api/profile/photo`, {
    method: "POST",
    headers: bobHeaders,
    body: JSON.stringify({ mimeType: "image/jpeg", data: profilePhoto.toString("base64") })
  });
  assert.equal(mismatchedPhoto.status, 400);

  const downloadedPhoto = await fetch(`${baseUrl}${savedPhoto.profilePhotoUrl}`, {
    headers: { authorization: `Bearer ${alice.token}` }
  });
  assert.equal(downloadedPhoto.status, 200);
  assert.equal(downloadedPhoto.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await downloadedPhoto.arrayBuffer()), profilePhoto);

  const allPlayers = await fetch(`${baseUrl}/api/players`, {
    headers: { authorization: `Bearer ${alice.token}` }
  });
  assert.equal(allPlayers.status, 200);
  const allDirectoryPlayers = (await allPlayers.json()).players;
  assert.equal(allDirectoryPlayers.some((player) => player.displayName === "Bob Flyer"), true);
  assert.equal(allDirectoryPlayers.some((player) => player.displayName === "Alice Kite"), false);

  const directory = await fetch(`${baseUrl}/api/players?search=bOb`, {
    headers: { authorization: `Bearer ${alice.token}` }
  });
  assert.equal(directory.status, 200);
  const directoryPlayers = (await directory.json()).players;
  assert.equal(directoryPlayers.length, 1);
  assert.equal(directoryPlayers[0].displayName, "Bob Flyer");
  assert.equal(directoryPlayers[0].friendStatus, "none");
  assert.equal(directoryPlayers[0].profilePhotoUrl, savedPhoto.profilePhotoUrl);
  assert.equal("email" in directoryPlayers[0], false);

  const request = await fetch(`${baseUrl}/api/friends/request`, {
    method: "POST",
    headers: aliceHeaders,
    body: JSON.stringify({ friendId: bob.user.id })
  });
  assert.equal(request.status, 200);
  const bobDirectory = await fetch(`${baseUrl}/api/players?search=alice`, {
    headers: { authorization: `Bearer ${bob.token}` }
  }).then((response) => response.json());
  assert.equal(bobDirectory.players[0].friendStatus, "incoming");

  let bobFriends = await fetch(`${baseUrl}/api/friends`, {
    headers: { authorization: `Bearer ${bob.token}` }
  }).then((response) => response.json());
  assert.equal(bobFriends.incoming.length, 1);
  assert.equal(bobFriends.incoming[0].displayName, "Alice Kite");

  const accepted = await fetch(`${baseUrl}/api/friends/respond`, {
    method: "POST",
    headers: bobHeaders,
    body: JSON.stringify({ friendId: alice.user.id, action: "accept" })
  });
  assert.equal(accepted.status, 200);

  let aliceFriends = await fetch(`${baseUrl}/api/friends`, {
    headers: { authorization: `Bearer ${alice.token}` }
  }).then((response) => response.json());
  assert.equal(aliceFriends.friends.length, 1);
  assert.equal(aliceFriends.friends[0].displayName, "Bob Flyer");
  assert.equal(aliceFriends.friends[0].profilePhotoUrl, savedPhoto.profilePhotoUrl);
  const acceptedDirectory = await fetch(`${baseUrl}/api/players?search=bob`, {
    headers: { authorization: `Bearer ${alice.token}` }
  }).then((response) => response.json());
  assert.equal(acceptedDirectory.players[0].friendStatus, "friend");

  const firstCompletion = await fetch(`${baseUrl}/api/progress/complete`, {
    method: "POST",
    headers: aliceHeaders,
    body: JSON.stringify({ stage: 1, score: 12 })
  });
  assert.equal(firstCompletion.status, 200);
  const repeatedCompletion = await fetch(`${baseUrl}/api/progress/complete`, {
    method: "POST",
    headers: aliceHeaders,
    body: JSON.stringify({ stage: 1, score: 13 })
  });
  assert.equal(repeatedCompletion.status, 200);
  assert.equal((await repeatedCompletion.json()).totalPoints, 25);

  for (const period of ["day", "week", "month", "year"]) {
    const leaderboard = await fetch(`${baseUrl}/api/leaderboard?period=${period}`, {
      headers: { authorization: `Bearer ${alice.token}` }
    });
    assert.equal(leaderboard.status, 200);
    const result = await leaderboard.json();
    assert.equal(result.yourRank, 1);
    assert.equal(result.yourPoints, 25);
    assert.equal(result.players[0].isYou, true);
    assert.equal(
      result.players.find((player) => player.displayName === "Bob Flyer").profilePhotoUrl,
      savedPhoto.profilePhotoUrl
    );
  }

  const invalidPeriod = await fetch(`${baseUrl}/api/leaderboard?period=forever`, {
    headers: { authorization: `Bearer ${alice.token}` }
  });
  assert.equal(invalidPeriod.status, 400);

  const removed = await fetch(`${baseUrl}/api/friends/remove`, {
    method: "POST",
    headers: bobHeaders,
    body: JSON.stringify({ friendId: alice.user.id })
  });
  assert.equal(removed.status, 200);
  aliceFriends = await fetch(`${baseUrl}/api/friends`, {
    headers: { authorization: `Bearer ${alice.token}` }
  }).then((response) => response.json());
  assert.equal(aliceFriends.friends.length, 0);

  await fetch(`${baseUrl}/api/friends/request`, {
    method: "POST",
    headers: aliceHeaders,
    body: JSON.stringify({ email: bob.user.email })
  });
  bobFriends = await fetch(`${baseUrl}/api/friends`, {
    headers: { authorization: `Bearer ${bob.token}` }
  }).then((response) => response.json());
  assert.equal(bobFriends.incoming.length, 1);
  const declined = await fetch(`${baseUrl}/api/friends/respond`, {
    method: "POST",
    headers: bobHeaders,
    body: JSON.stringify({ friendId: alice.user.id, action: "decline" })
  });
  assert.equal(declined.status, 200);
  aliceFriends = await fetch(`${baseUrl}/api/friends`, {
    headers: { authorization: `Bearer ${alice.token}` }
  }).then((response) => response.json());
  assert.equal(aliceFriends.friends.length, 0);

  await fetch(`${baseUrl}/api/friends/request`, {
    method: "POST",
    headers: aliceHeaders,
    body: JSON.stringify({ email: bob.user.email })
  });
  await fetch(`${baseUrl}/api/friends/request`, {
    method: "POST",
    headers: bobHeaders,
    body: JSON.stringify({ email: alice.user.email })
  });
  bobFriends = await fetch(`${baseUrl}/api/friends`, {
    headers: { authorization: `Bearer ${bob.token}` }
  }).then((response) => response.json());
  assert.equal(bobFriends.friends.length, 1);
  assert.equal(bobFriends.incoming.length, 0);

  const unknownAccount = await fetch(`${baseUrl}/api/friends/request`, {
    method: "POST",
    headers: aliceHeaders,
    body: JSON.stringify({ email: "not-registered@example.test" })
  });
  assert.equal(unknownAccount.status, 200);
  assert.equal((await unknownAccount.json()).message, "Request sent if that player account exists.");

  const unauthenticated = await fetch(`${baseUrl}/api/friends`);
  assert.equal(unauthenticated.status, 401);
});

test("account sessions and stage progress persist across backend restarts", async () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "patang-accounts-"));
  const databasePath = path.join(dataDirectory, "accounts.sqlite");
  let app;
  try {
    app = createBackend({ host: "127.0.0.1", port: 0, databasePath });
    let address = await app.listen();
    const firstUrl = `http://127.0.0.1:${address.port}`;
    const registered = await fetch(`${firstUrl}/api/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        displayName: "Persistent Player",
        email: "persistent-player@example.test",
        password: "Persistent-player-password-2026"
      })
    }).then((response) => response.json());
    const completed = await fetch(`${firstUrl}/api/progress/complete`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${registered.token}`
      },
      body: JSON.stringify({ stage: 1, score: 12 })
    });
    assert.equal(completed.status, 200);
    await app.close();
    app = null;

    app = createBackend({ host: "127.0.0.1", port: 0, databasePath });
    address = await app.listen();
    const restored = await fetch(`http://127.0.0.1:${address.port}/api/me`, {
      headers: { authorization: `Bearer ${registered.token}` }
    });
    assert.equal(restored.status, 200);
    const { user } = await restored.json();
    assert.equal(user.lastStage, 2);
    assert.equal(user.highestUnlockedStage, 2);
    assert.equal(user.totalPoints, 12);
  } finally {
    if (app) await app.close();
    fs.rmSync(dataDirectory, { recursive: true, force: true });
  }
});

test("a private room connects two players and relays game input", async (t) => {
  const hostAccount = await registerPlayer("Host");
  const joinerAccount = await registerPlayer("Joiner");
  for (const account of [hostAccount, joinerAccount]) {
    const progress = await fetch(`${baseUrl}/api/progress/complete`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${account.token}`,
        "content-type": "application/json"
      },
      body: JSON.stringify({ stage: 1, score: 12 })
    });
    assert.equal(progress.status, 200);
  }
  const host = await connect();
  const joiner = await connect();
  t.after(() => {
    host.terminate();
    joiner.terminate();
  });

  const hostAuth = await authenticateSocket(host, hostAccount.token);
  await authenticateSocket(joiner, joinerAccount.token);
  assert.equal(hostAuth.highestUnlockedStage, 2);
  send(host, { type: "room:create", stageNumber: 3 });
  const lockedStage = await nextMessage(host, "error");
  assert.equal(lockedStage.code, "STAGE_LOCKED");
  send(host, { type: "room:create", stageNumber: 2 });
  const created = await nextMessage(host, "room:created");
  assert.equal(created.stageNumber, 2);
  const soloReady = await nextMessage(host, "room:ready");
  assert.equal(soloReady.playerCount, 1);
  assert.equal(soloReady.playerIndex, 0);
  send(joiner, { type: "room:join", roomCode: created.roomCode.toLowerCase() });
  const hostReady = await nextMessage(host, "room:ready");
  const joinerReady = await nextMessage(joiner, "room:ready");
  assert.equal(hostReady.playerIndex, 0);
  assert.equal(joinerReady.playerIndex, 1);
  assert.equal(hostReady.playerCount, 2);
  assert.equal(joinerReady.playerCount, 2);
  assert.equal(hostReady.stageNumber, 2);
  assert.equal(joinerReady.stageNumber, 2);
  assert.equal(hostReady.opponentName, "Joiner");
  assert.equal(joinerReady.opponentName, "Host");
  const overviewResponse = await fetch(`${baseUrl}/api/admin/overview`, {
    headers: { authorization: `Bearer ${await loginAdmin()}` }
  });
  assert.equal(overviewResponse.status, 200);
  const overview = await overviewResponse.json();
  assert.equal(overview.stats.liveMatches, 1);
  assert.equal(overview.stats.playersInMatches, 2);
  assert.equal(overview.players.some((player) => player.displayName === "Host" && player.playing), true);

  const relayedInput = nextMessage(joiner, "game:input");
  send(host, { type: "game:input", input: { steer: 1 } });
  assert.deepEqual((await relayedInput).input, { steer: 1 });

  const hostPlayerLeft = nextMessage(host, "room:player-left");
  const joinerLeft = nextMessage(joiner, "room:left");
  send(joiner, { type: "room:leave" });
  await Promise.all([hostPlayerLeft, joinerLeft]);
  send(joiner, { type: "room:create", stageNumber: 1 });
  const rejoinedRoom = await nextMessage(joiner, "room:created");
  assert.equal(rejoinedRoom.players.length, 1);
});

test("random matchmaking pairs waiting players", async (t) => {
  const firstAccount = await registerPlayer("First");
  const secondAccount = await registerPlayer("Second");
  const first = await connect();
  const second = await connect();
  t.after(() => {
    first.terminate();
    second.terminate();
  });

  await authenticateSocket(first, firstAccount.token);
  await authenticateSocket(second, secondAccount.token);
  send(first, { type: "queue:join" });
  await nextMessage(first, "queue:waiting");
  const firstMatch = nextMessage(first, "match:found");
  const secondMatch = nextMessage(second, "match:found");
  send(second, { type: "queue:join" });
  const [a, b] = await Promise.all([firstMatch, secondMatch]);
  assert.equal(a.roomCode, b.roomCode);
  assert.notEqual(a.playerIndex, b.playerIndex);
  assert.equal(a.players.length, 2);
  assert.notEqual(a.players[0].playerId, a.players[1].playerId);
  assert.equal(a.stageNumber, 1);
  assert.equal(b.stageNumber, 1);
});

test("private rooms relay Festival player state, controls, and cuts to the full room", async (t) => {
  const firstAccount = await registerPlayer("FestivalHost");
  const secondAccount = await registerPlayer("FestivalGuest");
  const first = await connect();
  const second = await connect();
  t.after(() => {
    first.terminate();
    second.terminate();
  });

  await authenticateSocket(first, firstAccount.token);
  await authenticateSocket(second, secondAccount.token);
  send(first, { type: "room:create", stageNumber: 1 });
  const created = await nextMessage(first, "room:created");
  await nextMessage(first, "room:ready");
  const firstGame = nextMessage(first, "game:legacy:event");
  send(first, { type: "game:legacy:join" });
  const firstGameState = await firstGame;
  assert.equal(firstGameState.event, "game");
  assert.equal(firstGameState.args[0].FestivalHost.name, "FestivalHost");

  send(second, { type: "room:join", roomCode: created.roomCode });
  await nextMessage(first, "room:ready");
  await nextMessage(second, "room:ready");
  const newPlayer = nextMessage(first, "game:legacy:event");
  const secondGame = nextMessage(second, "game:legacy:event");
  send(second, { type: "game:legacy:join" });
  const [addPlayer, secondGameState] = await Promise.all([newPlayer, secondGame]);
  assert.equal(addPlayer.event, "addPerso");
  assert.equal(secondGameState.event, "game");
  assert.equal(Object.keys(secondGameState.args[0]).length, 2);

  const relayedControl = nextMessage(second, "game:legacy:event");
  send(first, { type: "game:legacy:event", event: 1, args: [[0, 1, 2, 3, 4, 0, 0]] });
  const control = await relayedControl;
  assert.equal(control.event, 1);
  assert.deepEqual(control.args[0], [0, "FestivalHost", 1, 2, 3, 4, 0, 0]);

  const firstCut = nextMessage(first, "game:legacy:event");
  const secondCut = nextMessage(second, "game:legacy:event");
  send(first, {
    type: "game:legacy:event",
    event: "voou",
    args: [{ cortou: "FestivalHost", voou: "FestivalGuest" }]
  });
  const [hostCut, guestCut] = await Promise.all([firstCut, secondCut]);
  assert.equal(hostCut.args[1].FestivalHost[0], 1);
  assert.equal(guestCut.args[1].FestivalGuest[1], 1);
});

test("a private room accepts 10 players and rejects an 11th", async (t) => {
  const account = await registerPlayer("RoomHost");
  const sockets = [];
  for (let index = 0; index < 10; index += 1) {
    const socket = await connect();
    sockets.push(socket);
    await authenticateSocket(socket, account.token);
  }
  t.after(() => sockets.forEach((socket) => socket.terminate()));

  send(sockets[0], { type: "room:create", stageNumber: 1 });
  const created = await nextMessage(sockets[0], "room:created");
  const soloReady = await nextMessage(sockets[0], "room:ready");
  assert.equal(soloReady.playerCount, 1);

  send(sockets[1], { type: "room:join", roomCode: created.roomCode });
  const hostReady = await nextMessage(sockets[0], "room:ready");
  const joinerReady = await nextMessage(sockets[1], "room:ready");
  assert.equal(hostReady.playerIndex, 0);
  assert.equal(joinerReady.playerIndex, 1);

  for (let index = 2; index < 10; index += 1) {
    send(sockets[index], { type: "room:join", roomCode: created.roomCode });
    const lobbyUpdate = await nextMessage(sockets[index], "room:lobby-joined");
    assert.equal(lobbyUpdate.playerCount, index + 1);
    assert.equal(lobbyUpdate.players.length, index + 1);
    assert.equal(new Set(lobbyUpdate.players.map((player) => player.playerId)).size, index + 1);
  }

  const secondPlayerInput = nextMessage(sockets[1], "game:input");
  const tenthPlayerInput = nextMessage(sockets[9], "game:input");
  send(sockets[0], { type: "game:input", input: { kind: "move", x: 0.4, y: -0.3 } });
  assert.deepEqual((await secondPlayerInput).input, { kind: "move", x: 0.4, y: -0.3 });
  assert.deepEqual((await tenthPlayerInput).input, { kind: "move", x: 0.4, y: -0.3 });

  const eleventh = await connect();
  sockets.push(eleventh);
  await authenticateSocket(eleventh, account.token);
  send(eleventh, { type: "room:join", roomCode: created.roomCode });
  const fullError = await nextMessage(eleventh, "error");
  assert.equal(fullError.code, "ROOM_FULL");
});
