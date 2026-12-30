"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const WebSocket = require("ws");
const { createBackend } = require("../server");
const { createPostgresTestPool } = require("./postgres-test-pool");

test("HTTP and WebSocket routes await PostgreSQL account operations", async () => {
  const testDatabase = createPostgresTestPool();
  const backend = createBackend({
    host: "127.0.0.1",
    port: 0,
    databaseUrl: "postgres://test:test@localhost/patang",
    databasePool: testDatabase.pool
  });
  let socket;
  try {
    const address = await backend.listen();
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const response = await fetch(`${baseUrl}/api/auth/register`, {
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

    const progressResponse = await fetch(`${baseUrl}/api/progress/complete`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${account.token}`
      },
      body: JSON.stringify({ stage: 1, score: 12 })
    });
    assert.equal(progressResponse.status, 200);
    assert.equal((await progressResponse.json()).highestUnlockedStage, 2);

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
    await backend.close();
    await testDatabase.close();
  }
});
