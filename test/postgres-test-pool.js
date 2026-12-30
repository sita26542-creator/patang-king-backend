"use strict";

const { PGlite } = require("@electric-sql/pglite");

function createPostgresTestPool() {
  const database = new PGlite();
  const query = (sql, params) => database.query(sql, params);
  const pool = {
    query,
    async connect() {
      return { query, release() {} };
    },
    async end() {}
  };
  return { pool, close: () => database.close() };
}

module.exports = { createPostgresTestPool };
