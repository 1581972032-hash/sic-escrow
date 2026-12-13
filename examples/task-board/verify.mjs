// Manual live check for the task board (no build step, no dependencies).
//
//   node examples/task-board/verify.mjs
//
// It loads app.js unchanged into a vm sandbox with a minimal DOM stub, runs one
// real load against Base mainnet, and prints what the page would render. Use it
// to confirm the contract address, the ABI decoding and the RPC fallback still
// work after a contract upgrade.

import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(here, "app.js"), "utf8");

function stubNode() {
  return {
    textContent: "",
    innerHTML: "",
    value: "all",
    className: "",
    href: "",
    disabled: false,
    addEventListener() {},
  };
}

const nodes = {};
const document = {
  readyState: "loading", // keeps app.js from auto-booting; we call load() ourselves
  getElementById: (id) => (nodes[id] ||= stubNode()),
  addEventListener() {},
};

const sandbox = {
  console, fetch, setTimeout, clearTimeout, AbortController, Date, Map, Set,
  JSON, Math, Number, String, Promise, Array, BigInt, document,
};
vm.createContext(sandbox);
vm.runInContext(src, sandbox, { filename: "app.js" });

sandbox.boot();

// app.js loads asynchronously; wait until the status line reaches a final state.
const deadline = Date.now() + 30000;
while (Date.now() < deadline) {
  const msg = nodes.status?.textContent || "";
  if (msg.includes("loaded at") || msg.includes("Could not read") || msg.includes("no tasks")) break;
  await new Promise((resolve) => setTimeout(resolve, 200));
}

const rows = ((nodes.rows?.innerHTML || "").match(/<tr/g) || []).length;
const html = nodes.rows?.innerHTML || "";
const idList = [...html.matchAll(/#(\d+)<\/a>/g)].map((m) => m[1]);

console.log("contract :", nodes.contract?.textContent);
console.log("version  :", nodes.version?.textContent);
console.log("rpc      :", nodes.rpc?.textContent || "(none — every endpoint failed)");
console.log("status   :", nodes.status?.textContent);
console.log("task ids :", idList.join(", ") || "(none)");
console.log("checks   :", [
  ["version string", /^SICEscrow-\d/.test(nodes.version?.textContent || "")],
  ["tasks decoded", idList.length > 0],
  ["rows rendered", rows > 0],
  ["rpc pinned", Boolean(nodes.rpc?.textContent)],
].map(([k, ok]) => `${ok ? "PASS" : "FAIL"} ${k}`).join(" | "));

const failed = idList.length === 0 || rows === 0 || !nodes.rpc?.textContent;
process.exit(failed ? 1 : 0);
