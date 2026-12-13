// Offline regression test for the task board ABI decoding.
//
//   node --test examples/task-board/test/
//
// No network, no dependencies, no build step. `test/fixtures.json` holds four
// raw `eth_call` results captured from Base mainnet at block 69755604 against
// SICEscrow 0x6a156bb17046cb941b79ac7691b242163f98a472. The expected values
// below were cross-checked against a second, independent RPC endpoint, so this
// file pins the decoder to what the contract actually returns rather than to
// what we hope it returns.
//
// If a future contract upgrade changes the `Task` struct, this test goes red on
// purpose: the board must not silently mislabel a task's status or amount.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const boardDir = path.resolve(here, "..");

const source = fs.readFileSync(path.join(boardDir, "app.js"), "utf8");
const fixtures = JSON.parse(fs.readFileSync(path.join(here, "fixtures.json"), "utf8"));

function stubNode() {
  return {
    textContent: "",
    innerHTML: "",
    value: "all",
    className: "",
    href: "",
    disabled: false,
    addEventListener() {},
    appendChild() {},
    querySelectorAll: () => [],
  };
}

// app.js is a plain browser script, so it is loaded into a vm sandbox with a
// minimal DOM stub. Its top-level `function` declarations land on the sandbox,
// which is how the tests reach the decoder without adding an export shim to the
// page itself.
function loadBoard(fetchImpl = () => Promise.reject(new Error("offline test"))) {
  const sandbox = {
    document: {
      readyState: "complete",
      getElementById: () => stubNode(),
      querySelectorAll: () => [],
      addEventListener() {},
      createElement: () => stubNode(),
    },
    console,
    BigInt,
    Date,
    Number,
    String,
    Math,
    JSON,
    URL,
    Intl,
    setTimeout,
    clearTimeout,
    // The board calls fetch() on boot; refusing here keeps the test hermetic.
    AbortController,
    fetch: fetchImpl,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  new vm.Script(source, { filename: "app.js" }).runInContext(sandbox);
  return sandbox;
}

const board = loadBoard();

// Snapshot of the four tasks that existed at block 69755604. Every field is
// pinned: a decoder that shifts one word shows up immediately.
const EXPECTED = {
  1: {
    poster: "0xbfca846b085c94c490488d036735ce903da2faaa",
    worker: "0xbea03ee7f9fbea92b5443f3deedec2fb7e0c4615",
    amount: "0",
    deadline: 1796374112,
    postedAt: 1796370513,
    submittedAt: 1796370514,
    feeBps: 50,
    status: "Accepted",
    specHash: "0xa57b7da32ca17fc4",
    resultHash: "0x14502d3ab34ae28d",
  },
  2: {
    poster: "0xbfca846b085c94c490488d036735ce903da2faaa",
    worker: "0x93be7f04de2fd79379f910f598d13e16e5d8e867",
    amount: "0",
    deadline: 1797694408,
    postedAt: 1796484849,
    submittedAt: 1796538847,
    feeBps: 50,
    status: "Accepted",
    specHash: "0x7e08fd58cf857a7b",
    resultHash: "0x7ff7d78782689207",
  },
  3: {
    poster: "0xbfca846b085c94c490488d036735ce903da2faaa",
    worker: "0x1088eb47b6fb18160c68be204c1e628c3fd4e8f1",
    amount: "0",
    deadline: 1797694408,
    postedAt: 1796484851,
    submittedAt: 1796529558,
    feeBps: 50,
    status: "Accepted",
    specHash: "0xe6cd07275a",
    resultHash: "0xe4dbcc31c3",
  },
  4: {
    poster: "0xbfca846b085c94c490488d036735ce903da2faaa",
    worker: "0x1088eb47b6fb18160c68be204c1e628c3fd4e8f1",
    amount: "0",
    deadline: 1797694408,
    postedAt: 1796484875,
    submittedAt: 1796529564,
    feeBps: 50,
    status: "Accepted",
    specHash: "0x96d16dc3f5",
    resultHash: "0x8e8679e8b3",
  },
};

test("fixtures describe the four live tasks", () => {
  assert.equal(fixtures.contract, "0x6a156bb17046cb941b79ac7691b242163f98a472");
  assert.deepEqual(Object.keys(fixtures.tasks).sort(), ["1", "2", "3", "4"]);
});

test("getTask result is exactly 11 words", () => {
  for (const [id, hex] of Object.entries(fixtures.tasks)) {
    assert.equal(hex.length, 2 + 11 * 64, `task ${id} is not 11 ABI words`);
  }
});

test("every field decodes to the pinned on-chain value", () => {
  for (const [id, want] of Object.entries(EXPECTED)) {
    const task = board.decodeTask(fixtures.tasks[id]);
    assert.equal(task.poster, want.poster, `task ${id} poster`);
    assert.equal(task.worker, want.worker, `task ${id} worker`);
    assert.equal(board.fmtUsdc(task.amount), want.amount, `task ${id} amount`);
    assert.equal(task.deadline, want.deadline, `task ${id} deadline`);
    assert.equal(task.postedAt, want.postedAt, `task ${id} postedAt`);
    assert.equal(task.submittedAt, want.submittedAt, `task ${id} submittedAt`);
    assert.equal(task.feeBps, want.feeBps, `task ${id} feeBps`);
    assert.equal(task.status, want.status, `task ${id} status`);
    assert.ok(task.specHash.startsWith(want.specHash), `task ${id} specHash`);
    assert.ok(task.resultHash.startsWith(want.resultHash), `task ${id} resultHash`);
    assert.equal(
      task.disputeReasonHash,
      "0x0000000000000000000000000000000000000000000000000000000000000000",
      `task ${id} disputeReasonHash`,
    );
  }
});

test("settled tasks report a zeroed amount, not the original reward", () => {
  // The contract zeroes `amount` on settlement, so a board that renders
  // `amount` as "the reward" would print 0 USDC for a task that paid out
  // 4.975 USDC. This pins the raw value the UI has to explain away.
  for (const hex of Object.values(fixtures.tasks)) {
    const task = board.decodeTask(hex);
    assert.equal(task.amount, 0n);
    assert.equal(board.fmtUsdc(task.amount), "0");
  }
});

test("status index maps to the published enum", () => {
  assert.equal(board.decodeTask(fixtures.tasks["1"]).status, "Accepted");
});

test("unknown status index degrades instead of throwing", () => {
  const word7 = "0".repeat(62) + "0f";
  const hex = fixtures.tasks["1"].slice(0, 2 + 7 * 64) + word7 + fixtures.tasks["1"].slice(2 + 8 * 64);
  assert.equal(board.decodeTask(hex).status, "Unknown(15)");

  // An out-of-range index must not print scientific notation.
  const huge = fixtures.tasks["1"].slice(0, 2 + 7 * 64) + "f".repeat(64) + fixtures.tasks["1"].slice(2 + 8 * 64);
  assert.equal(board.decodeTask(huge).status, "Unknown(" + ((2n ** 256n - 1n).toString()) + ")");
});

test("short or empty results are rejected", () => {
  assert.throws(() => board.decodeTask("0x"), /short getTask result/);
  assert.throws(() => board.decodeTask("0x" + "00".repeat(10)), /short getTask result/);
});

test("USDC formatting keeps six decimals and trims trailing zeros", () => {
  assert.equal(board.fmtUsdc(4975000n), "4.975");
  assert.equal(board.fmtUsdc(15000000n), "15");
  assert.equal(board.fmtUsdc(1n), "0.000001");
  assert.equal(board.fmtUsdc(0n), "0");
});

test("VERSION() string decodes from the dynamic ABI tail", () => {
  // VERSION() -> "0.3.0": offset 32, length 5, then "0.3.0" padded.
  const hex =
    "0x" +
    "20".padStart(64, "0") +
    "05".padStart(64, "0") +
    Buffer.from("0.3.0").toString("hex").padEnd(64, "0");
  assert.equal(board.decodeString(hex), "0.3.0");
  assert.equal(board.decodeString("0x"), "—");
});

/* ------------------------------------------------------------------ */
/* JSON-RPC plumbing: out-of-order replies, rate limits, missing rows   */
/* ------------------------------------------------------------------ */

// Answers a JSON-RPC batch with whatever `handler` returns for it.
function rpcStub(handler) {
  return (url, init) =>
    Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(handler(JSON.parse(init.body))),
    });
}

// getTask(uint256) = 0x1d65e77e + the id padded to a 32-byte word.
const GET_TASK = "0x1d65e77e";
const getTaskData = (id) => GET_TASK + id.toString(16).padStart(64, "0");
const rpcCalls = () => [1, 2, 3, 4].map((id) => ({ data: getTaskData(id) }));

test("an out-of-order batch is matched by id, not by array position", async () => {
  const b = loadBoard(
    rpcStub((req) =>
      req
        .map((p) => ({ jsonrpc: "2.0", id: p.id, result: fixtures.tasks[String(p.id)] }))
        .reverse(),
    ),
  );
  const out = await b.batchCall("https://rpc.invalid", rpcCalls());
  assert.deepEqual(out, [1, 2, 3, 4].map((id) => fixtures.tasks[String(id)]));
});

test("a rate-limited endpoint rejects with its status so the caller can fall back", async () => {
  const b = loadBoard(() =>
    Promise.resolve({ ok: false, status: 429, json: () => Promise.resolve({}) }),
  );
  await assert.rejects(() => b.batchCall("https://rpc.invalid", rpcCalls()), /HTTP 429/);
});

test("a JSON-RPC error object becomes a rejection, never a silent zero", async () => {
  const b = loadBoard(
    rpcStub(() => ({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "execution reverted" } })),
  );
  await assert.rejects(
    () => b.batchCall("https://rpc.invalid", [{ data: getTaskData(1) }]),
    /execution reverted/,
  );
});

test("a batch missing one reply is rejected instead of rendering a blank row", async () => {
  const b = loadBoard(
    rpcStub((req) =>
      req
        .filter((p) => p.id !== 3)
        .map((p) => ({ jsonrpc: "2.0", id: p.id, result: fixtures.tasks[String(p.id)] })),
    ),
  );
  await assert.rejects(() => b.batchCall("https://rpc.invalid", rpcCalls()), /missing response for 3/);
});
