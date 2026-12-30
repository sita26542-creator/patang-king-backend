"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createAccountStore, AccountError } = require("../accounts");
const { createPostgresTestPool } = require("./postgres-test-pool");

function createPostgresStore(options = {}) {
  const testDatabase = createPostgresTestPool();
  const store = createAccountStore({
    databaseUrl: "postgres://test:test@localhost/patang",
    pool: testDatabase.pool,
    ...options
  });
  return { store, close: testDatabase.close };
}

test("PostgreSQL store supports accounts, saved progress, and challenges", async () => {
  const testDatabase = createPostgresStore();
  const { store } = testDatabase;
  try {
    await store.initialize();
    const account = await store.register({
      displayName: "Postgres Player",
      email: "postgres@example.com",
      password: "safe-password-123"
    });

    await store.completeStage(account.user.id, 1, 14);
    const currentUser = await store.getUserForToken(account.token);
    assert.equal(currentUser.lastStage, 2);
    assert.equal(currentUser.highestUnlockedStage, 2);
    assert.ok(currentUser.totalPoints >= 14);

    const challenges = await store.getChallenges(account.user.id);
    assert.ok(challenges.daily.progress >= 0);

    const leaderboard = await store.getLeaderboard("day", account.user.id);
    assert.equal(leaderboard.yourPoints, currentUser.totalPoints);

    const imageData = Buffer.alloc(24);
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(imageData);
    imageData.writeUInt32BE(1, 16);
    imageData.writeUInt32BE(1, 20);
    await store.saveProfilePhoto(account.user.id, "image/png", imageData);
    const photo = await store.getProfilePhoto(account.user.id);
    assert.deepEqual(photo.imageData, imageData);

    const login = await store.login({
      email: "POSTGRES@example.com",
      password: "safe-password-123"
    });
    assert.equal(login.user.id, account.user.id);
  } finally {
    await store.close();
    await testDatabase.close();
  }
});

test("PostgreSQL store keeps display-name uniqueness and friend requests", async () => {
  const testDatabase = createPostgresStore();
  const { store } = testDatabase;
  try {
    await store.initialize();
    const first = await store.register({
      displayName: "Same Player",
      email: "first@example.com",
      password: "safe-password-123"
    });
    const second = await store.register({
      displayName: "Other Player",
      email: "second@example.com",
      password: "safe-password-123"
    });

    await assert.rejects(
      store.register({
        displayName: " same   player ",
        email: "third@example.com",
        password: "safe-password-123"
      }),
      (error) => error instanceof AccountError && error.code === "DISPLAY_NAME_IN_USE"
    );

    await store.requestFriend(first.user.id, second.user.id);
    await store.respondToFriendRequest(second.user.id, first.user.id, "accept");
    const friends = await store.getFriendData(first.user.id);
    assert.equal(friends.friends.length, 1);
    assert.equal(friends.friends[0].id, second.user.id);
    const matches = await store.searchPlayers(first.user.id, "Other");
    assert.equal(matches[0].id, second.user.id);
  } finally {
    await store.close();
    await testDatabase.close();
  }
});

test("PostgreSQL account data survives store restart", async () => {
  const testDatabase = createPostgresTestPool();
  const databaseUrl = "postgres://test:test@localhost/patang";
  const firstStore = createAccountStore({ databaseUrl, pool: testDatabase.pool });
  let account;
  try {
    await firstStore.initialize();
    account = await firstStore.register({
      displayName: "Persistent Player",
      email: "persistent@example.com",
      password: "safe-password-123"
    });
    await firstStore.completeStage(account.user.id, 1, 15);
    await firstStore.close();

    const secondStore = createAccountStore({ databaseUrl, pool: testDatabase.pool });
    await secondStore.initialize();
    const user = await secondStore.getUserForToken(account.token);
    assert.equal(user.displayName, "Persistent Player");
    assert.equal(user.highestUnlockedStage, 2);
    await secondStore.close();
  } finally {
    await testDatabase.close();
  }
});
