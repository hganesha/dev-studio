import { test } from "node:test";
import assert from "node:assert/strict";
import { greet } from "../src/greeting.js";
test("greet", () => assert.equal(greet("Ada"), "Hello, Ada!"));
