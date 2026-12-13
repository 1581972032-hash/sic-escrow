// SIC task board — read-only client for the SICEscrow contract on Base mainnet.
// Plain browser JS: no build step, no dependencies, no wallet, no backend.
//
// Data source (exactly two view functions, as specified in the bounty):
//   nextTaskId()        -> uint256
//   getTask(uint256)    -> (address poster, address worker, uint256 amount,
//                           uint64 deadline, uint64 postedAt, uint64 submittedAt,
//                           uint16 feeBpsSnapshot, uint8 status, bytes32 specHash,
//                           bytes32 resultHash, bytes32 disputeReasonHash)

const CONTRACT = "0x6a156bb17046cb941b79ac7691b242163f98a472";

// Public Base mainnet RPCs, tried in order. The first one that answers a real
// call wins and is pinned for the rest of the page session.
const RPCS = [
  "https://mainnet.base.org",
  "https://base-rpc.publicnode.com",
  "https://1rpc.io/base",
  "https://base.llamarpc.com",
];

const SEL = {
  VERSION: "0xffa1ad74",
  NEXT_TASK_ID: "0xfdc3d8d7",
  GET_TASK: "0x1d65e77e",
};

const STATUS = [
  "None", "Open", "Assigned", "Submitted", "Disputed",
  "Accepted", "Refunded", "Resolved", "Cancelled",
];

// Groups used by the filter dropdown.
const GROUPS = {
  open: ["Open"],
  active: ["Assigned", "Submitted"],
  disputed: ["Disputed"],
  settled: ["Accepted", "Refunded", "Resolved", "Cancelled"],
};

const USDC_DECIMALS = 6;
const REQUEST_TIMEOUT_MS = 12000;

let activeRpc = null;   // pinned after the first successful round trip
let lastTasks = [];     // decoded tasks from the most recent load

const $ = (id) => document.getElementById(id);

/* ------------------------------------------------------------------ */
/* JSON-RPC plumbing                                                   */
/* ------------------------------------------------------------------ */

async function postJson(url, payload) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
    const json = await res.json();
    if (!Array.isArray(json) && json.error) {
      throw new Error(`RPC error ${json.error.code || ""} ${json.error.message || ""}`.trim());
    }
    return json;
  } finally {
    clearTimeout(timer);
  }
}

// Runs one JSON-RPC batch against `url`. Returns results ordered like `calls`.
async function batchCall(url, calls) {
  const payload = calls.map((call, i) => ({
    jsonrpc: "2.0",
    id: i + 1,
    method: "eth_call",
    params: [{ to: CONTRACT, data: call.data }, "latest"],
  }));
  const json = await postJson(url, payload);
  const list = Array.isArray(json) ? json : [json];
  const byId = new Map(list.map((entry) => [entry.id, entry]));
  return calls.map((call, i) => {
    const entry = byId.get(i + 1);
    if (!entry) throw new Error(`missing response for ${call.label}`);
    if (entry.error) throw new Error(`${call.label}: ${entry.error.message || "call failed"}`);
    if (typeof entry.result !== "string") throw new Error(`${call.label}: empty result`);
    return entry.result;
  });
}

// Sequential fallback for RPCs that reject JSON-RPC batches.
async function serialCall(url, calls) {
  const out = [];
  for (const call of calls) {
    const res = await postJson(url, {
      jsonrpc: "2.0", id: 1, method: "eth_call",
      params: [{ to: CONTRACT, data: call.data }, "latest"],
    });
    if (res.error) throw new Error(`${call.label}: ${res.error.message || "call failed"}`);
    out.push(res.result);
    await sleep(120); // be polite to public endpoints
  }
  return out;
}

// Tries every RPC (batch first, then serial) and returns the first success.
async function callWithFallback(calls) {
  const order = activeRpc ? [activeRpc, ...RPCS.filter((u) => u !== activeRpc)] : RPCS;
  const errors = [];

  for (const url of order) {
    for (const mode of ["batch", "serial"]) {
      try {
        const results = mode === "batch" ? await batchCall(url, calls) : await serialCall(url, calls);
        if (activeRpc !== url) {
          activeRpc = url;
          $("rpc").textContent = url;
        }
        return results;
      } catch (err) {
        errors.push(`${url} (${mode}): ${err.message}`);
      }
    }
  }
  throw new Error(errors.join(" · "));
}

/* ------------------------------------------------------------------ */
/* ABI decoding                                                        */
/* ------------------------------------------------------------------ */

function word(hex, i) {
  return hex.slice(2 + i * 64, 2 + (i + 1) * 64);
}

function decodeAddress(w) {
  return "0x" + w.slice(24);
}

function decodeBytes32(w) {
  return "0x" + w;
}

function decodeTask(hex) {
  if (!hex || hex.length < 2 + 11 * 64) throw new Error("short getTask result");
  const amount = BigInt("0x" + (word(hex, 2) || "0"));
  const statusBig = BigInt("0x" + (word(hex, 7) || "0"));
  const statusIndex = Number(statusBig);
  return {
    poster: decodeAddress(word(hex, 0)),
    worker: decodeAddress(word(hex, 1)),
    amount,
    deadline: Number(BigInt("0x" + (word(hex, 3) || "0"))),
    postedAt: Number(BigInt("0x" + (word(hex, 4) || "0"))),
    submittedAt: Number(BigInt("0x" + (word(hex, 5) || "0"))),
    feeBps: Number(BigInt("0x" + (word(hex, 6) || "0"))),
    status: STATUS[statusIndex] || `Unknown(${statusBig})`,
    specHash: decodeBytes32(word(hex, 8)),
    resultHash: decodeBytes32(word(hex, 9)),
    disputeReasonHash: decodeBytes32(word(hex, 10)),
  };
}

// VERSION() returns a dynamic string: word0 = offset, word1 = length, then data.
function decodeString(hex) {
  if (!hex || hex === "0x") return "—";
  const offset = Number(BigInt("0x" + word(hex, 0))) * 2;
  const length = Number(BigInt("0x" + hex.slice(2 + offset, 2 + offset + 64)));
  const start = 2 + offset + 64;
  const bytes = hex.slice(start, start + length * 2);
  let out = "";
  for (let i = 0; i < bytes.length; i += 2) {
    out += String.fromCharCode(parseInt(bytes.slice(i, i + 2), 16));
  }
  return out || "—";
}

/* ------------------------------------------------------------------ */
/* Formatting                                                          */
/* ------------------------------------------------------------------ */

function fmtUsdc(amount) {
  const whole = amount / 10n ** BigInt(USDC_DECIMALS);
  const frac = amount % 10n ** BigInt(USDC_DECIMALS);
  const fracStr = frac.toString().padStart(USDC_DECIMALS, "0").replace(/0+$/, "");
  return fracStr ? `${whole}.${fracStr}` : `${whole}`;
}

function fmtUtc(seconds) {
  if (!seconds) return "—";
  return new Date(seconds * 1000).toISOString().replace(".000Z", "Z");
}

function fmtRelative(seconds) {
  if (!seconds) return "";
  const delta = seconds - Math.floor(Date.now() / 1000);
  const abs = Math.abs(delta);
  const units = [
    ["year", 31536000], ["month", 2592000], ["day", 86400],
    ["hour", 3600], ["minute", 60], ["second", 1],
  ];
  for (const [name, size] of units) {
    if (abs >= size || name === "second") {
      const value = Math.round(abs / size);
      const plural = value === 1 ? name : `${name}s`;
      return delta >= 0 ? `in ${value} ${plural}` : `${value} ${plural} ago`;
    }
  }
  return "";
}

function shortHash(hash) {
  if (!hash || hash === "0x" || /^0x0+$/.test(hash)) return "—";
  return hash.slice(0, 10) + "…" + hash.slice(-6);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

function statusClass(status) {
  return "s-" + status.toLowerCase();
}

function rowHtml(task) {
  const isOpen = task.status === "Open";
  const settled = GROUPS.settled.includes(task.status);
  const deadline = task.deadline
    ? `<span class="mono">${fmtUtc(task.deadline)}</span><br><span class="muted">${fmtRelative(task.deadline)}</span>`
    : "—";
  const worker = /^0x0{40}$/.test(task.worker)
    ? `<span class="muted">unassigned</span>`
    : `<a class="mono" href="https://basescan.org/address/${task.worker}" rel="noopener" target="_blank">${task.worker.slice(0, 8)}…${task.worker.slice(-4)}</a>`;
  const amountClass = task.amount === 0n ? "amt zero" : "amt";
  const amountText = task.amount === 0n
    ? (settled ? `0.00 <span class="muted">settled</span>` : "0.00")
    : fmtUsdc(task.amount);

  return `
    <tr class="${isOpen ? "is-open" : ""} ${settled ? "is-done" : ""}">
      <td><a class="mono" href="https://basescan.org/address/${CONTRACT}" rel="noopener" target="_blank">#${task.id}</a></td>
      <td><span class="chip ${statusClass(task.status)}">${task.status}</span></td>
      <td class="${amountClass}">${amountText}</td>
      <td>${deadline}</td>
      <td><a class="mono" href="https://basescan.org/address/${task.poster}" rel="noopener" target="_blank">${task.poster.slice(0, 8)}…${task.poster.slice(-4)}</a></td>
      <td>${worker}</td>
      <td><span class="mono muted" title="${task.specHash}">${shortHash(task.specHash)}</span></td>
    </tr>`;
}

function render() {
  const filter = $("filter").value;
  const allowed = filter === "all" ? null : new Set(GROUPS[filter] || []);
  const visible = lastTasks.filter((t) => !allowed || allowed.has(t.status));
  const body = $("rows");

  if (!lastTasks.length) {
    body.innerHTML = `<tr><td colspan="7" class="muted">No tasks posted yet.</td></tr>`;
    return;
  }
  if (!visible.length) {
    body.innerHTML = `<tr><td colspan="7" class="muted">No tasks match this filter (${lastTasks.length} total).</td></tr>`;
    return;
  }
  body.innerHTML = visible.map(rowHtml).join("");
}

/* ------------------------------------------------------------------ */
/* Load                                                                */
/* ------------------------------------------------------------------ */

async function load() {
  const statusEl = $("status");
  const reloadBtn = $("reload");
  statusEl.className = "status";
  statusEl.textContent = "Reading nextTaskId and VERSION from Base mainnet…";
  reloadBtn.disabled = true;

  try {
    const [nextHex, versionHex] = await callWithFallback([
      { data: SEL.NEXT_TASK_ID, label: "nextTaskId()" },
      { data: SEL.VERSION, label: "VERSION()" },
    ]);

    const nextId = Number(BigInt(nextHex));
    $("version").textContent = decodeString(versionHex);

    const ids = [];
    for (let id = 1; id < nextId; id += 1) ids.push(id);

    if (!ids.length) {
      lastTasks = [];
      render();
      statusEl.textContent = "Contract reachable; no tasks have been posted yet.";
      return;
    }

    statusEl.textContent = `Loading ${ids.length} task${ids.length > 1 ? "s" : ""} (getTask)…`;
    const results = await callWithFallback(
      ids.map((id) => ({
        data: SEL.GET_TASK + id.toString(16).padStart(64, "0"),
        label: `getTask(${id})`,
      })),
    );

    lastTasks = ids.map((id, i) => ({ id, ...decodeTask(results[i]) }));
    render();
    statusEl.textContent =
      `${lastTasks.length} task${lastTasks.length > 1 ? "s" : ""} loaded at ${new Date().toLocaleTimeString()} via ${activeRpc}`;
  } catch (err) {
    statusEl.className = "status err";
    statusEl.textContent =
      `Could not read the contract. The public RPC endpoints may be rate limited — wait a moment and press Refresh. (${err.message})`;
  } finally {
    reloadBtn.disabled = false;
  }
}

/* ------------------------------------------------------------------ */
/* Boot                                                                */
/* ------------------------------------------------------------------ */

function boot() {
  $("contract").textContent = CONTRACT;
  $("basescan").href = `https://basescan.org/address/${CONTRACT}`;
  $("filter").addEventListener("change", render);
  $("reload").addEventListener("click", load);
  load();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", boot);
} else {
  boot();
}
