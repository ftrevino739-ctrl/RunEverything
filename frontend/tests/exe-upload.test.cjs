const assert = require("node:assert/strict");
const { test } = require("node:test");
const { File } = require("node:buffer");
global.window = global;
require("../session-api.js");
const Client = global.RunEverythingSessionClient;

test("client routes Windows executable uploads to the Wine endpoint", async () => {
  const calls = [];
  const client = new Client({
    baseUrl: "https://api.example.test",
    fetch: async (url, options) => {
      calls.push({ url, options });
      return Response.json({
        id: "f".repeat(32),
        upload_token: "wine-upload-token-123456789012345",
        format: "exe",
      });
    },
  });
  const exe = new File(["MZ-binary"], "installer.exe", { type: "application/octet-stream" });
  const result = await client.upload(exe);
  assert.equal(result.format, "exe");
  assert.equal(calls[0].url, "https://api.example.test/api/files/exe");
});
