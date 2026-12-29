import { assert, describe, it } from "@effect/vitest";

import { holdsLikelySecret } from "./likelySecret.ts";

// Every marker is made up and opens nothing.
const made = (length: number) => "FAKE0fake1".repeat(20).slice(0, length);
const jwtPart = `eyJ${made(20)}`;
const pem = (edge: string) => ["-----", edge, " OPENSSH PRIVATE KEY-----"].join("");
const hex = "0fa1".repeat(16);

describe("likely secrets", () => {
  it.each([
    ["a URL with a password", "It dies on postgres://app:not-real@db.example.test/main again"],
    ["a URL with a token as its user", `https://${made(24)}@git.example.test/x.git`],
    ["a URL parameter", `https://example.test/f?a=1&signature=${made(16)}`],
    ["a JWT", `${jwtPart}.${jwtPart}.${made(20)}`],
    ["a JWT cut short", `it logged ${jwtPart}`],
    ["an OpenAI-style key", `sk-${made(24)}`],
    ["an Anthropic-style key", `sk-ant-${made(24)}`],
    ["a GitHub token", `use ghp_${made(36)}, still fails`],
    ["a Slack token", `xoxb-1234-${made(12)}`],
    ["an AWS key id", "AKIAFAKE0FAKE0FAKE0F"],
    ["a Linear key", `lin_api_${made(32)}`],
    ["a TypeSafe key", `apikey_${hex.slice(0, 32)}_${hex.slice(0, 32)}`],
    ["a TypeSafe key cut short", `apikey_${hex.slice(0, 8)}`],
    ["a dotted key", `${hex.slice(0, 32)}.${made(16)}`],
    ["a private key", `${pem("BEGIN")}\n${made(64)}\n${made(64)}`],
    ["the end of a private key", `${made(64)}\n${pem("END")}`],
    ["an authorization header", `Authorization: Bearer ${made(24)}`],
    ["a header with another scheme", `Authorization: Token ${made(20)}`],
    ["a basic header", "curl -H 'authorization: Basic RkFLRTpub3QtcmVhbA=='"],
    ["a key header", `X-Api-Key: ${made(20)}`],
    ["a cookie header", "Cookie: theme=dark; sid=FAKEfake"],
    ["a set-cookie header", "set-cookie: sid=FAKEfake; Path=/"],
    ["an env assignment", "DB_PASSWORD=notrealatall"],
    ["an env key", `export STRIPE_KEY="${made(12)}"`],
    ["an env password by its short name", "DB_PASS=notreal"],
    ["a JSON pair", '{"user": "me", "password": "notrealatall"}'],
    ["an escaped JSON pair", String.raw`{\"client_secret\": \"notrealatall\"}`],
    ["a YAML line", "db:\npassword: notrealatall\nport: 5432"],
    ["a flag with a value", `deploy --token ${made(12)} --force`],
    ["a flag with an equals sign", "deploy --password=notrealatall"],
    ["curl's user flag", "curl -u me:notreal https://example.test"],
    ["a password in a sentence", "The password is notreal42, try again."],
    ["a plain word as the password", "The password is swordfish."],
    ["a plain word before more of the sentence", "my password is swordfish, but it still fails"],
    ["a plain word and an and", "Password was swordfish and now nothing works"],
    ["a quoted plain word", 'the passphrase is "swordfish" for the test box'],
    ["a plain word in code marks", "the password is `swordfish` for the test box"],
    ["a plain word after a colon", "Here you go, password: swordfish"],
    ["a password of digits", "password: 84927165"],
    ["a key named with a space", `my API key is ${made(20)}`],
    [
      "a name on one line and its value on the next",
      `Here is the token:\n${made(20)}\nIt still fails.`,
    ],
    ["a paste of many lines", `HOST=example.test\nPORT=80\nAPI_TOKEN=${made(20)}\nDEBUG=1`],
    ["a name inside another's value", "the password is password=notreal"],
  ])("sees %s", (_, text) => {
    assert.isTrue(holdsLikelySecret(text));
  });

  it.each([
    "I've asked twice for the link. I still can't open the preview.",
    "Why is the local check still waiting for my answer about the upload?",
    "Still broken in /home/me/project/src/auth/token.ts:42 and ~/.config/app/secrets.json",
    "C:\\Users\\me\\tokens\\readme.md is missing",
    "Unexpected token '}' in JSON at position 214",
    "SyntaxError: Unexpected token = in parse.js",
    "The token: still broken. The password is required, the secret is out.",
    "The password is wrong. The password was changed, and the password is not working.",
    "The password is still broken and the passphrase is gone.",
    "Is the password visible? The password is stored in the vault. The password is fine but slow.",
    "The token is stale, the secret is safe.",
    "error: token=expired password=undefined secret=null",
    "The access token: expired. Authorization: failed.",
    "It used 120k tokens: 84927 in, 512 out. max_tokens=32000",
    "Set PASSWORD=$DB_PASSWORD or API_KEY=<your-key>, and token=process.env.TOKEN",
    "Pass --token to the command, or --password-file /etc/app/password",
    "docker run -u 1000:1000 app",
    `Commit 3f2a91bc04d and sha256 ${hex} do not match`,
    "Run 123e4567-e89b-12d3-a456-426614174000 failed",
    "git clone ssh://git@github.com/me/app.git and https://example.test:8080/a?page=2",
    "The primary_key=user_id and cache_key: profile42x are fine",
    "npm_config_registry and hf_transfer_enabled are set",
    "Basic authentication and bearer authentication both work. That is basic stuff.",
    "Why do we need a risk-assessment-2024 for this?",
    "The keyboard shortcut is Ctrl+K, and the key: patience.",
    "The cookie banner is back. Cookies: still there.",
  ])("lets through %j", (text) => {
    assert.isFalse(holdsLikelySecret(text));
  });
});
