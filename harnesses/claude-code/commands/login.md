---
description: Sign in to your Hyper account once so /hyper:join works with zero arguments
argument-hint: [api-url]
allowed-tools: mcp__plugin_hyper_hyper__hyper_call_login, mcp__plugin_hyper_hyper__hyper_call_status, mcp__hyper__hyper_call_login, mcp__hyper__hyper_call_status
---

Sign this machine in to the user's Hyper account so `/hyper:join` works with zero arguments.

Call `hyper_call_login`:

- If `$ARGUMENTS` is non-empty, pass `{ api_url: "$ARGUMENTS", wait: false }`.
- Otherwise pass `{ wait: false }`.

Show the user the `verificationUrl` link and `userCode` clearly, and let them know that once they approve in their browser they can run `/hyper:join` with no arguments whenever they are in a Hyper call.
