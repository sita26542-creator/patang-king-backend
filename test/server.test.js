"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");
const WebSocket = require("ws");
const { createPostgresTestPool } = require("./postgres-test-pool");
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

function nextMessage(client, expectedType, timeoutMs = 2_000) {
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
      }, timeoutMs)
    };
    state.waiters.push(waiter);
  });
}

function expectNoMessage(client, unexpectedType) {
  return assert.rejects(
    nextMessage(client, unexpectedType, 50),
    new RegExp(`Timed out waiting for ${unexpectedType}`)
  );
}

function send(client, message) {
  client.send(JSON.stringify(message));
}

function markPlayerReady(roomPlayers, player) {
  const updates = roomPlayers.map((roomPlayer) => nextMessage(roomPlayer, "room:ready-updated"));
  send(player, { type: "room:ready-toggle", ready: true });
  return Promise.all(updates);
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

test("HTTP and WebSocket routes await PostgreSQL account operations", async () => {
  const testDatabase = createPostgresTestPool();
  const postgresBackend = createBackend({
    host: "127.0.0.1",
    port: 0,
    databaseUrl: "postgres://test:test@localhost/patang",
    databasePool: testDatabase.pool
  });
  const address = await postgresBackend.listen();
  const postgresBaseUrl = `http://127.0.0.1:${address.port}`;
  let socket;
  try {
    const response = await fetch(`${postgresBaseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        displayName: "Async Database Player",
        email: "async-postgres@example.test",
        password: "Test-Player-Password-123"
      })
    });
    assert.equal(response.status, 201);
    const account = await response.json();

    const profileResponse = await fetch(`${postgresBaseUrl}/api/me`, {
      headers: { authorization: `Bearer ${account.token}` }
    });
    assert.equal(profileResponse.status, 200);
    assert.equal((await profileResponse.json()).user.id, account.user.id);

    socket = new WebSocket(`ws://127.0.0.1:${address.port}/ws`);
    const authenticated = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("PostgreSQL WebSocket auth timed out.")), 2_000);
      socket.on("message", (rawMessage) => {
        const message = JSON.parse(rawMessage.toString());
        if (message.type === "connected") {
          socket.send(JSON.stringify({ type: "auth", token: account.token }));
        } else if (message.type === "authenticated") {
          clearTimeout(timeout);
          resolve(message);
        } else if (message.type === "error") {
          clearTimeout(timeout);
          reject(new Error(message.message));
        }
      });
      socket.once("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
    });
    assert.equal((await authenticated).displayName, "Async Database Player");
  } finally {
    if (socket && socket.readyState === WebSocket.OPEN) {
      const closed = new Promise((resolve) => socket.once("close", resolve));
      socket.close();
      await closed;
    }
    await postgresBackend.close();
    await testDatabase.close();
  }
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

test("account stage progress survives logout and login", async () => {
  const account = await registerPlayer("Progress Keeper");
  const post = (path, token, body) => fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`
    },
    body: JSON.stringify(body)
  });

  const firstStage = await post("/api/progress/complete", account.token, { stage: 1, score: 12 });
  assert.equal(firstStage.status, 200);
  assert.equal((await firstStage.json()).highestUnlockedStage, 2);

  const secondStage = await post("/api/progress/complete", account.token, { stage: 2, score: 13 });
  assert.equal(secondStage.status, 200);
  const completed = await secondStage.json();
  assert.equal(completed.highestUnlockedStage, 3);
  assert.equal(completed.lastStage, 3);
  const challengeStatus = await fetch(`${baseUrl}/api/challenges`, {
    headers: { authorization: `Bearer ${account.token}` }
  }).then((response) => response.json());
  const expectedChallengeBonus = challengeStatus.daily.completed
    ? challengeStatus.daily.rewardPoints
    : 0;
  assert.equal(completed.totalPoints, 25 + expectedChallengeBonus);

  const loggedOut = await post("/api/auth/logout", account.token, {});
  assert.equal(loggedOut.status, 200);

  const loginResponse = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      email: account.user.email,
      password: "Test-Player-Password-123"
    })
  });
  assert.equal(loginResponse.status, 200);
  const signedIn = await loginResponse.json();
  assert.equal(signedIn.user.highestUnlockedStage, 3);
  assert.equal(signedIn.user.lastStage, 3);
  assert.equal(signedIn.user.totalPoints, 25 + expectedChallengeBonus);

  const meResponse = await fetch(`${baseUrl}/api/me`, {
    headers: { authorization: `Bearer ${signedIn.token}` }
  });
  assert.equal(meResponse.status, 200);
  assert.equal((await meResponse.json()).user.highestUnlockedStage, 3);
});

test("daily challenges and seasonal events save account progress and award points once", async () => {
  const account = await registerPlayer("Challenge Player");
  const unauthenticatedChallenges = await fetch(`${baseUrl}/api/challenges`);
  assert.equal(unauthenticatedChallenges.status, 401);
  const challengesResponse = await fetch(`${baseUrl}/api/challenges`, {
    headers: { authorization: `Bearer ${account.token}` }
  });
  assert.equal(challengesResponse.status, 200);
  const challenges = await challengesResponse.json();
  assert.equal(typeof challenges.daily.date, "string");
  assert.ok(challenges.daily.target === 1 || challenges.daily.target === 2);
  assert.equal(challenges.daily.progress, 0);
  assert.equal(challenges.daily.completed, false);
  assert.equal(challenges.seasonal.id.startsWith("uttarayan:"), true);
  assert.equal(challenges.seasonal.title.startsWith("Uttarayan "), true);
  assert.equal(challenges.seasonal.target, 3);
  assert.equal(challenges.seasonal.rewardPoints, 100);
  assert.ok(["upcoming", "active"].includes(challenges.seasonal.status));

  const complete = (stage, score) => fetch(`${baseUrl}/api/progress/complete`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${account.token}`
    },
    body: JSON.stringify({ stage, score })
  });
  const firstScore = Math.max(12, challenges.daily.minimumScore);
  const firstCompletion = await complete(1, firstScore);
  assert.equal(firstCompletion.status, 200);

  if (challenges.daily.target === 2) {
    const sameStageReplay = await complete(1, 12);
    assert.equal(sameStageReplay.status, 200);
    const repeatedChallenge = await fetch(`${baseUrl}/api/challenges`, {
      headers: { authorization: `Bearer ${account.token}` }
    });
    assert.equal((await repeatedChallenge.json()).daily.progress, 1);
    const secondCompletion = await complete(2, 12);
    assert.equal(secondCompletion.status, 200);
  }

  const completedChallengesResponse = await fetch(`${baseUrl}/api/challenges`, {
    headers: { authorization: `Bearer ${account.token}` }
  });
  const completedChallenges = await completedChallengesResponse.json();
  assert.equal(completedChallenges.daily.progress, challenges.daily.target);
  assert.equal(completedChallenges.daily.completed, true);

  const meResponse = await fetch(`${baseUrl}/api/me`, {
    headers: { authorization: `Bearer ${account.token}` }
  });
  const currentUser = (await meResponse.json()).user;
  assert.equal(
    currentUser.totalPoints,
    firstScore +
      (challenges.daily.target === 2 ? 24 : 0) +
      challenges.daily.rewardPoints
  );
});

test("Uttarayan event counts different completed stages and grants its reward once", async () => {
  const store = createAccountStore({
    databasePath: ":memory:",
    clock: () => new Date("2027-01-12T12:00:00+05:30")
  });
  try {
    await store.initialize();
    const account = await store.register({
      displayName: "Uttarayan Player",
      email: "uttarayan-player@example.test",
      password: "Test-Player-Password-123"
    });
    const before = store.getChallenges(account.user.id);
    assert.equal(before.seasonal.status, "active");
    assert.equal(before.seasonal.startsAt, "2027-01-10T00:00:00+05:30");
    assert.equal(before.seasonal.endsOn, "2027-01-16");

    store.completeStage(account.user.id, 1, 12);
    store.completeStage(account.user.id, 1, 12);
    assert.equal(store.getChallenges(account.user.id).seasonal.progress, 1);
    store.completeStage(account.user.id, 2, 12);
    store.completeStage(account.user.id, 3, 12);

    const completed = store.getChallenges(account.user.id).seasonal;
    assert.equal(completed.progress, 3);
    assert.equal(completed.completed, true);
    const pointsAfterReward = store.getUserForToken(account.token).totalPoints;
    store.completeStage(account.user.id, 3, 12);
    assert.equal(store.getUserForToken(account.token).totalPoints, pointsAfterReward + 12);
    assert.equal(store.getChallenges(account.user.id).seasonal.completed, true);
  } finally {
    store.close();
  }
});

test("admin overview distinguishes site visitors from active gameplay", async (t) => {
  const account = await registerPlayer("Presence Player");
  const multiplayerSocket = await connect();
  t.after(() => multiplayerSocket.terminate());
  await authenticateSocket(multiplayerSocket, account.token);
  send(multiplayerSocket, { type: "room:create", stageNumber: 1 });
  await nextMessage(multiplayerSocket, "room:created");

  const accountSessionId = crypto.randomUUID();
  const accountPresence = await fetch(`${baseUrl}/api/presence`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${account.token}`
    },
    body: JSON.stringify({ sessionId: accountSessionId, playing: true })
  });
  assert.equal(accountPresence.status, 200);

  const guestSessionId = crypto.randomUUID();
  const guestPresence = await fetch(`${baseUrl}/api/presence/guest`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId: guestSessionId, playing: true })
  });
  assert.equal(guestPresence.status, 200);

  const visitorSessionId = crypto.randomUUID();
  const visitorPresence = await fetch(`${baseUrl}/api/presence/visitor`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId: visitorSessionId, active: true })
  });
  assert.equal(visitorPresence.status, 200);

  const invalidVisitorPresence = await fetch(`${baseUrl}/api/presence/visitor`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId: "invalid", active: true })
  });
  assert.equal(invalidVisitorPresence.status, 400);

  const invalidGuestPresence = await fetch(`${baseUrl}/api/presence/guest`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId: "invalid", playing: true })
  });
  assert.equal(invalidGuestPresence.status, 400);

  const adminToken = await loginAdmin();
  const overviewResponse = await fetch(`${baseUrl}/api/admin/overview`, {
    headers: { authorization: `Bearer ${adminToken}` }
  });
  assert.equal(overviewResponse.status, 200);
  const overview = await overviewResponse.json();
  assert.equal(overview.stats.onlinePlayers >= 1, true);
  assert.equal(overview.stats.websiteVisitors, 1);
  assert.equal(overview.stats.multiplayerPlayers, 1);
  assert.equal(overview.stats.playersPlaying, 1);
  assert.equal(overview.stats.playersInMatches, 0);
  assert.equal(overview.stats.guestPlayers, 1);
  const activePlayer = overview.players.find((player) => player.displayName === "Presence Player");
  assert.equal(activePlayer.playing, true);
  assert.equal(activePlayer.inRoom, false);
  assert.equal(overview.guests.length, 1);
  assert.equal(overview.guests[0].guest, true);
  assert.equal(overview.guests[0].email, "Not signed in");
  assert.equal(Object.prototype.hasOwnProperty.call(overview.guests[0], "sessionId"), false);

  const stopAccountPresence = await fetch(`${baseUrl}/api/presence`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${account.token}`
    },
    body: JSON.stringify({ sessionId: accountSessionId, playing: false })
  });
  assert.equal(stopAccountPresence.status, 200);
  const stopGuestPresence = await fetch(`${baseUrl}/api/presence/guest`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId: guestSessionId, playing: false })
  });
  assert.equal(stopGuestPresence.status, 200);
  const stopVisitorPresence = await fetch(`${baseUrl}/api/presence/visitor`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId: visitorSessionId, active: false })
  });
  assert.equal(stopVisitorPresence.status, 200);
  const roomLeft = nextMessage(multiplayerSocket, "room:left");
  send(multiplayerSocket, { type: "room:leave" });
  await roomLeft;

  const inactiveOverviewResponse = await fetch(`${baseUrl}/api/admin/overview`, {
    headers: { authorization: `Bearer ${adminToken}` }
  });
  const inactiveOverview = await inactiveOverviewResponse.json();
  assert.equal(inactiveOverview.stats.playersPlaying, 0);
  assert.equal(inactiveOverview.stats.guestPlayers, 0);
  assert.equal(inactiveOverview.stats.websiteVisitors, 0);
  assert.equal(inactiveOverview.stats.multiplayerPlayers, 0);
  assert.equal(
    inactiveOverview.players.find((player) => player.displayName === "Presence Player").online,
    true
  );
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
  const aliceChallenges = await fetch(`${baseUrl}/api/challenges`, {
    headers: { authorization: `Bearer ${alice.token}` }
  }).then((response) => response.json());
  const expectedPoints = 25 + (
    aliceChallenges.daily.completed ? aliceChallenges.daily.rewardPoints : 0
  );
  assert.equal((await repeatedCompletion.json()).totalPoints, expectedPoints);

  for (const period of ["day", "week", "month", "year"]) {
    const leaderboard = await fetch(`${baseUrl}/api/leaderboard?period=${period}`, {
      headers: { authorization: `Bearer ${alice.token}` }
    });
    assert.equal(leaderboard.status, 200);
    const result = await leaderboard.json();
    assert.ok(Number.isInteger(result.yourRank) && result.yourRank > 0);
    assert.equal(result.yourPoints, expectedPoints);
    const ownEntry = result.players.find((player) => player.isYou);
    assert.ok(ownEntry);
    assert.equal(ownEntry.rank, result.yourRank);
    assert.equal(ownEntry.points, expectedPoints);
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
    const savedChallenges = await fetch(`${firstUrl}/api/challenges`, {
      headers: { authorization: `Bearer ${registered.token}` }
    }).then((response) => response.json());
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
    const restoredChallenges = await fetch(`http://127.0.0.1:${address.port}/api/challenges`, {
      headers: { authorization: `Bearer ${registered.token}` }
    });
    assert.equal(restoredChallenges.status, 200);
    const challengeStatus = (await restoredChallenges.json()).daily;
    assert.equal(challengeStatus.challengeId, savedChallenges.daily.challengeId);
    assert.equal(challengeStatus.progress, savedChallenges.daily.progress);
    assert.equal(challengeStatus.completed, savedChallenges.daily.completed);
    assert.equal(
      user.totalPoints,
      12 + (challengeStatus.completed ? challengeStatus.rewardPoints : 0)
    );
  } finally {
    if (app) await app.close();
    fs.rmSync(dataDirectory, { recursive: true, force: true });
  }
});

test("a private room connects two players and relays game input", async (t) => {
  const hostAccount = await registerPlayer("Host");
  const joinerAccount = await registerPlayer("Joiner");
  const hostProgress = await fetch(`${baseUrl}/api/progress/complete`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${hostAccount.token}`,
      "content-type": "application/json"
    },
    body: JSON.stringify({ stage: 1, score: 12 })
  });
  assert.equal(hostProgress.status, 200);
  const host = await connect();
  const joiner = await connect();
  t.after(() => {
    host.terminate();
    joiner.terminate();
  });

  const hostAuth = await authenticateSocket(host, hostAccount.token);
  const joinerAuth = await authenticateSocket(joiner, joinerAccount.token);
  assert.equal(hostAuth.highestUnlockedStage, 2);
  assert.equal(joinerAuth.highestUnlockedStage, 1);
  send(host, { type: "room:create", stageNumber: 3 });
  const lockedStage = await nextMessage(host, "error");
  assert.equal(lockedStage.code, "STAGE_LOCKED");
  send(host, { type: "room:create", stageNumber: 2 });
  const created = await nextMessage(host, "room:created");
  assert.equal(created.stageNumber, 2);
  assert.equal(created.roomStatus, "waiting");
  await expectNoMessage(host, "room:ready");
  send(joiner, { type: "room:join", roomCode: created.roomCode.toLowerCase() });
  const [hostWaiting, joinerWaiting] = await Promise.all([
    nextMessage(host, "room:lobby-joined"),
    nextMessage(joiner, "room:lobby-joined")
  ]);
  assert.equal(hostWaiting.playerCount, 2);
  assert.equal(joinerWaiting.roomStatus, "waiting");
  send(host, { type: "room:start" });
  const notReadyError = await nextMessage(host, "error");
  assert.equal(notReadyError.code, "PLAYERS_NOT_READY");
  await expectNoMessage(host, "room:ready");
  const [hostReadyState, joinerWaitingState] = await markPlayerReady([host, joiner], host);
  assert.equal(hostReadyState.players[0].ready, true);
  assert.equal(joinerWaitingState.players[0].ready, true);
  await markPlayerReady([host, joiner], joiner);
  send(joiner, { type: "room:start" });
  const hostOnlyError = await nextMessage(joiner, "error");
  assert.equal(hostOnlyError.code, "HOST_ONLY");
  await expectNoMessage(host, "room:ready");
  send(host, { type: "room:start" });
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

test("open rooms are listed and password-protected rooms require the right password", async (t) => {
  const openHostAccount = await registerPlayer("OpenHost");
  const protectedHostAccount = await registerPlayer("ProtectedHost");
  const openJoinerAccount = await registerPlayer("OpenJoiner");
  const protectedJoinerAccount = await registerPlayer("ProtectedJoiner");
  const openHost = await connect();
  const protectedHost = await connect();
  const openJoiner = await connect();
  const protectedJoiner = await connect();
  const sockets = [openHost, protectedHost, openJoiner, protectedJoiner];
  t.after(() => sockets.forEach((socket) => socket.terminate()));

  await Promise.all([
    authenticateSocket(openHost, openHostAccount.token),
    authenticateSocket(protectedHost, protectedHostAccount.token),
    authenticateSocket(openJoiner, openJoinerAccount.token),
    authenticateSocket(protectedJoiner, protectedJoinerAccount.token)
  ]);
  await Promise.all(sockets.map(async (socket) => {
    const initialRooms = await nextMessage(socket, "rooms:list");
    assert.deepEqual(initialRooms.rooms, []);
  }));

  send(openHost, { type: "room:create", stageNumber: 1 });
  const openRoom = await nextMessage(openHost, "room:created");
  assert.equal(openRoom.hasPassword, false);

  send(protectedHost, { type: "room:create", stageNumber: 1, password: "abc" });
  const invalidPassword = await nextMessage(protectedHost, "error");
  assert.equal(invalidPassword.code, "INVALID_ROOM_PASSWORD");
  send(protectedHost, { type: "room:create", stageNumber: 1, password: "kite-room-9" });
  const protectedRoom = await nextMessage(protectedHost, "room:created");
  assert.equal(protectedRoom.hasPassword, true);

  send(protectedJoiner, { type: "rooms:list" });
  const roomList = await nextMessage(protectedJoiner, "rooms:list");
  assert.equal(roomList.rooms.some((room) => room.roomCode === openRoom.roomCode), true);
  assert.equal(roomList.rooms.some((room) => room.roomCode === protectedRoom.roomCode), false);
  assert.equal(Object.hasOwn(roomList.rooms[0], "passwordHash"), false);

  send(protectedJoiner, { type: "room:join", roomCode: protectedRoom.roomCode });
  const missingPassword = await nextMessage(protectedJoiner, "error");
  assert.equal(missingPassword.code, "ROOM_PASSWORD_REQUIRED");
  send(protectedJoiner, {
    type: "room:join",
    roomCode: protectedRoom.roomCode,
    password: "wrong-password"
  });
  const incorrectPassword = await nextMessage(protectedJoiner, "error");
  assert.equal(incorrectPassword.code, "ROOM_PASSWORD_INVALID");
  send(protectedJoiner, {
    type: "room:join",
    roomCode: protectedRoom.roomCode,
    password: "kite-room-9"
  });
  const protectedJoin = await nextMessage(protectedJoiner, "room:lobby-joined");
  assert.equal(protectedJoin.roomCode, protectedRoom.roomCode);

  send(openJoiner, { type: "room:join", roomCode: openRoom.roomCode });
  const openJoin = await nextMessage(openJoiner, "room:lobby-joined");
  assert.equal(openJoin.roomCode, openRoom.roomCode);
});

test("a private room host can start the Festival game alone", async (t) => {
  const account = await registerPlayer("SoloHost");
  const socket = await connect();
  t.after(() => socket.terminate());

  await authenticateSocket(socket, account.token);
  send(socket, { type: "room:create", stageNumber: 1 });
  const created = await nextMessage(socket, "room:created");
  await expectNoMessage(socket, "room:ready");
  send(socket, { type: "room:start" });
  const notReadyError = await nextMessage(socket, "error");
  assert.equal(notReadyError.code, "PLAYERS_NOT_READY");
  await markPlayerReady([socket], socket);
  send(socket, { type: "room:start" });
  const ready = await nextMessage(socket, "room:ready");
  assert.equal(ready.roomCode, created.roomCode);
  assert.equal(ready.playerCount, 1);
  assert.equal(ready.playerIndex, 0);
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
  await expectNoMessage(first, "room:ready");
  send(second, { type: "room:join", roomCode: created.roomCode });
  await Promise.all([
    nextMessage(first, "room:lobby-joined"),
    nextMessage(second, "room:lobby-joined")
  ]);
  await markPlayerReady([first, second], first);
  await markPlayerReady([first, second], second);
  send(first, { type: "room:start" });
  await Promise.all([
    nextMessage(first, "room:ready"),
    nextMessage(second, "room:ready")
  ]);
  const hostChat = nextMessage(first, "room:chat");
  const guestChat = nextMessage(second, "room:chat");
  send(first, { type: "room:chat", messageKey: "nice_kite" });
  const [hostChatMessage, guestChatMessage] = await Promise.all([hostChat, guestChat]);
  assert.equal(hostChatMessage.messageKey, "nice_kite");
  assert.equal(guestChatMessage.displayName, "FestivalHost");
  send(second, { type: "room:chat", messageKey: "free-text-is-not-allowed" });
  const invalidChat = await nextMessage(second, "error");
  assert.equal(invalidChat.code, "INVALID_CHAT_MESSAGE");

  const firstGame = nextMessage(first, "game:legacy:event");
  send(first, { type: "game:legacy:join" });
  const firstGameState = await firstGame;
  assert.equal(firstGameState.event, "game");
  assert.equal(firstGameState.args[0].FestivalHost.name, "FestivalHost");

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
  await expectNoMessage(sockets[0], "room:ready");

  send(sockets[1], { type: "room:join", roomCode: created.roomCode });
  const firstLobby = await nextMessage(sockets[1], "room:lobby-joined");
  assert.equal(firstLobby.playerCount, 2);
  assert.equal(firstLobby.roomStatus, "waiting");

  for (let index = 2; index < 10; index += 1) {
    send(sockets[index], { type: "room:join", roomCode: created.roomCode });
    const lobbyUpdate = await nextMessage(sockets[index], "room:lobby-joined");
    assert.equal(lobbyUpdate.playerCount, index + 1);
    assert.equal(lobbyUpdate.players.length, index + 1);
    assert.equal(new Set(lobbyUpdate.players.map((player) => player.playerId)).size, index + 1);
  }

  for (let index = 0; index < sockets.length; index += 1) {
    const updates = await markPlayerReady(sockets, sockets[index]);
    assert.equal(updates[0].players.filter((player) => player.ready).length, index + 1);
  }

  send(sockets[0], { type: "room:start" });
  const readyMessages = await Promise.all(sockets.map((socket) => nextMessage(socket, "room:ready")));
  assert.equal(readyMessages.every((message) => message.playerCount === 10), true);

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
