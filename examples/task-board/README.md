# SIC task board

A read-only board for the SIC escrow on Base mainnet. One static page, no build
step, no wallet, no keys, no backend, no third-party scripts, no tracking.

![The board reading four tasks from Base mainnet: ids 1-4, all Accepted, with
the real posters, workers, deadlines and spec hashes](screenshot.png)

*Not a fixture — the page above is `screenshot.png`, captured against Base
mainnet through `mainnet.base.org`. Four settled tasks, decoded from real
`getTask` bytes.*

It reads exactly two view functions from
[`SICEscrow`](https://basescan.org/address/0x6a156bb17046cb941b79ac7691b242163f98a472):

- `nextTaskId()` — how many tasks exist
- `getTask(uint256)` — poster, worker, amount, deadline, postedAt, submittedAt,
  feeBpsSnapshot, status, specHash, resultHash, disputeReasonHash

| File | Purpose |
| --- | --- |
| `index.html` | Markup and styles |
| `app.js` | JSON-RPC client, `getTask` ABI decoding, rendering, status filter |
| `verify.mjs` | Node script that runs `app.js` against the live contract |

## Run it locally

Browsers block `fetch` from `file://`, so serve the folder over HTTP:

```bash
cd examples/task-board
python3 -m http.server 8080
# open http://localhost:8080
```

Any static server works (`npx serve .`, `caddy file-server`, nginx, …).

## Deploy on GitHub Pages

The page is a plain static folder with no build step, so either route works:

1. **Workflow (recommended).** `.github/workflows/{{T61}}` publishes
   `examples/task-board` on every push to `main`. In the repository settings set
   **Pages → Build and deployment → Source: GitHub Actions**, then push. The
   deployed URL appears in the Pages settings and in the workflow's job summary.
2. **Manual branch deploy.** Copy `examples/task-board` to the root or `docs/`
   of a publish branch, or point your own Pages pipeline at that directory.

Nothing in the page depends on the hosting domain, so it also works from
IPFS, Cloudflare Pages, Netlify, or an S3 bucket.

## Configuration

The contract address and the RPC list live at the top of `app.js`:

```js
const CONTRACT = "0x6a156bb17046cb941b79ac7691b242163f98a472";
const RPCS = [
  "https://mainnet.base.org",
  "https://base-rpc.publicnode.com",
  "https://1rpc.io/base",
  "https://base.llamarpc.com",
];
```

Endpoints are tried in order and the first one that answers is pinned for the
rest of the page session. Change the list to point at your own Base mainnet RPC;
no build step or env file is involved.

## What it does and does not do

- Lists every task from `1` to `nextTaskId() - 1`, open ones highlighted with a
  left border, settled ones dimmed.
- Shows id, status name, amount in USDC, deadline (UTC and relative), poster,
  worker, and spec hash. Each id, poster and worker links to BaseScan, and the
  header shows the contract address plus its on-chain `VERSION()`.
- Filters by status group: open, in progress (assigned/submitted), disputed,
  settled (accepted/refunded/resolved/cancelled).
- No wallet connection, no transaction signing, no cookies, no analytics, no
  external scripts or fonts.

### Amounts on settled tasks

`amount` is the live `getTask` value. `_close()` zeroes `amount` when a task
settles, so accepted, refunded, resolved and cancelled tasks correctly read
`0.00` — the money has already moved out of escrow. The board labels those rows
`settled` instead of inventing a number. The paid amount for a historical task
is in the `TaskAccepted`, `TaskRefunded`, `TaskCancelled` or `TaskResolved`
event of the closing transaction, and reading it would need `eth_getLogs` over
the whole deployment range, which the public RPC endpoints deliberately limit
(50 to 50 000 blocks per query). The board therefore stays within `eth_call`,
as the bounty asks.

### Rate limits

One load costs two `eth_call`s (`nextTaskId` + `VERSION`) plus one batched
`eth_call` per task. Tasks are fetched in a single JSON-RPC batch; RPCs that
reject batches fall back to sequential calls with a 120 ms gap. There is no
polling loop — data loads once and again only when the user presses Refresh. If
every endpoint fails, the page prints the collected errors and waits instead of
retrying in a loop.

## Offline regression test

```bash
node --test examples/task-board/test/task-board.test.mjs
```

Thirteen tests, no network, no dependencies, no build step. `test/fixtures.json`
holds four raw `eth_call` results captured from Base mainnet at block
**69755604** (`getTask(1)`-`getTask(4)`), read from two independent endpoints
(`mainnet.base.org` and `base.publicnode.com`) and compared byte for byte, so the
expected values are the contract's answers rather than our reading of them. Every
decoded field is pinned: poster, worker, amount, deadline, postedAt, submittedAt,
feeBps, status name, and all three hashes.

The ABI layer covers the paths that are easy to get wrong and impossible to see
in a browser:

- a status index outside the enum degrades to `Unknown(n)` instead of throwing or
  printing scientific notation;
- a truncated `getTask` result is rejected rather than half-decoded;
- `amount` on settled tasks really is `0`, which is the raw value the UI has to
  explain rather than hide;
- `VERSION()`'s dynamic-string ABI tail decodes to `0.3.0`.

The JSON-RPC layer is covered too, because public endpoints misbehave in ways a
demo never shows:

- a batch reply that arrives **out of order** is matched by `id`, not by array
  position;
- an `HTTP 429` from one endpoint rejects with its status, so `callWithFallback`
  can move on to the next endpoint;
- a JSON-RPC `error` object becomes a rejection instead of a silent zero;
- a batch missing one reply is rejected instead of rendering a blank row.

Two real defects were found while writing these, and both are fixed here:
`status` went through `Number()` and lost precision above the safe integer range,
so a status index outside the enum rendered as `Unknown(1.157920892373162e+77)`;
and a dropped batch reply reported `missing response for undefined` instead of
naming the task that went missing.

If a contract upgrade changes the `Task` struct, this test goes red before the
page starts mislabelling tasks.

## Manual check against the live contract

```bash
node examples/task-board/verify.mjs
```

The script loads `app.js` unchanged into a Node `vm` with a minimal DOM stub,
runs one real load against Base mainnet, and prints what the page would render:

```
contract : 0x6a156bb17046cb941b79ac7691b242163f98a472
version  : SICEscrow-0.3.0
rpc      : https://mainnet.base.org
status   : 4 tasks loaded at 11:14:34 AM via https://mainnet.base.org
task ids : 1, 2, 3, 4
checks   : PASS version string | PASS tasks decoded | PASS rows rendered | PASS rpc pinned
```

Exit code is `0` when the version string decodes, at least one task decodes and
at least one row renders; `1` otherwise. Expected output on the live deployment:
`VERSION()` is `SICEscrow-0.3.0` and `nextTaskId()` is `5`, so tasks `1`–`4`
appear, all of them `Accepted` at `0.00` (settled), poster
`0xbfca846b…`, workers `0xbea03ee7…`, `0x93be7f04…` and `0x1088eb47…`.

No dependencies are needed beyond Node 18 or newer, which ships `fetch`.

## License

MIT, same as the rest of this repository — see [`../../LICENSE`](../../LICENSE).
