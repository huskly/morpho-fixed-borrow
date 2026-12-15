import assert from "node:assert/strict";
import { test } from "node:test";
import { LOANS } from "../src/config.ts";
import { permissions } from "../src/to-blue.ts";
import { MATURITY, USER, cli, client, useAnvilFork } from "./fork-helpers.ts";
useAnvilFork();
for (const key of Object.keys(LOANS))
  test(`to-blue ${key}`, async () => {
    const args = ["to-blue", "--loan", key, "--from-maturity", MATURITY];
    assert.match(await cli(...args), /Estimated HF/);
    assert.deepEqual(await permissions(client, USER), [false, false]);
    assert.match(await cli(...args, "--execute"), /Full migration verified/);
    assert.deepEqual(await permissions(client, USER), [false, false]);
  });
