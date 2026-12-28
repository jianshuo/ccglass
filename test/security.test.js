// Regression tests: request-supplied session names / entry ids must never reach
// files outside the log root, and foreign JSON must never be rewritten.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createServer } from "../src/server.js";
import { isSafeSegment, loadSession, loadSessionMulti, parseEntryId, readEntryById, rmSession } from "../src/store.js";

const SESSION = "2026-05-25T12-00-00-000Z";
const SETTINGS = JSON.stringify({ theme: "dark", permissions: { allow: ["x"] } });

function setup() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ccglass-sec-"));
  const root = path.join(base, "logs");
  const victim = path.join(base, "victim");
  fs.mkdirSync(path.join(root, SESSION), { recursive: true });
  fs.mkdirSync(victim);
  const files = [path.join(victim, "settings.json"), path.join(base, "settings.json")];
  for (const f of files) fs.writeFileSync(f, SETTINGS);
  return {
    base, root, victim,
    assertIntact() {
      for (const f of files) assert.equal(fs.readFileSync(f, "utf8"), SETTINGS, `${f} was modified`);
    },
    cleanup: () => fs.rmSync(base, { recursive: true, force: true }),
  };
}

function get(port, p, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path: p, headers }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode, body }));
    }).on("error", reject);
  });
}

async function withServer(root, fn) {
  const server = createServer({ roots: [root], store: null });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try { await fn(server.address().port); }
  finally { await new Promise((r) => server.close(r)); }
}

for (const p of [
  "/api/requests?session=../victim",
  "/api/requests?session=..%2Fvictim",
  "/api/requests?session=..",
  "/api/session-stats?session=../victim",
  "/api/request/..%2Fsettings",
  "/api/diff?a=../settings&b=../settings",
  "/api/export?id=../settings&format=raw",
]) {
  test(`traversal neither reads nor rewrites outside files: ${p}`, async () => {
    const s = setup();
    try {
      await withServer(s.root, async (port) => {
        const { body } = await get(port, p);
        s.assertIntact();
        assert.doesNotMatch(body, /theme|"seq":|"id":/);
      });
    } finally { s.cleanup(); }
  });
}

test("isSafeSegment accepts plain names only", () => {
  for (const ok of [SESSION, "0001", "my.session", "..a"]) assert.equal(isSafeSegment(ok), true, ok);
  for (const bad of ["", ".", "..", "a/b", "../a", "a\\b", "..\\a", "/abs", "C:", "a\0b", null, undefined, 3])
    assert.equal(isSafeSegment(bad), false, String(bad));
});

test("store helpers refuse unsafe names, and rmSession deletes nothing", () => {
  const s = setup();
  try {
    assert.equal(parseEntryId("../settings"), null);
    assert.equal(parseEntryId("s/..\\settings"), null);
    assert.equal(readEntryById(s.root, "../settings"), null);
    assert.deepEqual(loadSession(s.root, "../victim"), []);
    assert.deepEqual(loadSessionMulti([s.root], "../victim"), []);
    for (const bad of ["../victim", "..", ".", ""]) assert.throws(() => rmSession(s.root, bad), /invalid session/);
    assert.ok(fs.existsSync(path.join(s.root, SESSION)));
    s.assertIntact();
  } finally { s.cleanup(); }
});

test("JSON that is not a ccglass record is skipped and never rewritten", () => {
  const s = setup();
  try {
    const contents = [SETTINGS, "null", "[1,2]", '"str"', '{"request":{"a":1},"other":true}'];
    contents.forEach((c, i) => fs.writeFileSync(path.join(s.root, SESSION, `f${i}.json`), c));
    assert.deepEqual(loadSession(s.root, SESSION), []);
    assert.deepEqual(loadSessionMulti([s.root], SESSION), []);
    contents.forEach((c, i) => assert.equal(fs.readFileSync(path.join(s.root, SESSION, `f${i}.json`), "utf8"), c));
  } finally { s.cleanup(); }
});

test("dashboard rejects foreign Host and cross-site API requests", async () => {
  const s = setup();
  try {
    await withServer(s.root, async (port) => {
      const status = async (p, h) => (await get(port, p, h)).status;
      const api = "/api/sessions";
      assert.equal(await status(api, {}), 200);
      assert.equal(await status(api, { host: `localhost:${port}`, origin: `http://localhost:${port}` }), 200);
      assert.equal(await status(api, { host: `[::1]:${port}` }), 200);
      assert.equal(await status(api, { "sec-fetch-site": "same-origin" }), 200);
      assert.equal(await status(api, { "sec-fetch-site": "none" }), 200);
      // DNS rebinding: attacker's hostname resolves to 127.0.0.1
      assert.equal(await status(api, { host: `evil.example:${port}` }), 403);
      assert.equal(await status("/", { host: `evil.example:${port}` }), 403);
      assert.equal(await status(api, { host: `127.0.0.1.evil.example:${port}` }), 403);
      assert.equal(await status(api, { origin: "https://evil.example" }), 403);
      assert.equal(await status(api, { origin: "null" }), 403);
      assert.equal(await status(api, { origin: `http://127.0.0.1:${port + 1}` }), 403);
      // <img>/no-cors GETs carry no Origin, only fetch metadata
      assert.equal(await status(api, { "sec-fetch-site": "cross-site" }), 403);
      assert.equal(await status(api, { "sec-fetch-site": "same-site" }), 403);
      assert.equal(await status("//x/api/sessions", { "sec-fetch-site": "cross-site" }), 403);
      assert.equal(await status("//", {}), 500); // unparsable URL must not crash the process
      // Following a link to the dashboard page itself still works
      assert.equal(await status("/", { "sec-fetch-site": "cross-site" }), 200);
    });
  } finally { s.cleanup(); }
});
