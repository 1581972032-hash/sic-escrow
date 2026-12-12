import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  createPublicClient,
  createWalletClient,
  http,
  type Address,
  type Hex,
} from "viem";
import { ANVIL } from "../scripts/anvilAccounts.ts";
import { createSicMcpServer } from "../src/mcp.ts";

// Regression test for the missing dispute-split preview in the SDK.
// The contract exposes previewResolve(taskId, workerShareBps) but the
// client/MCP/CLI had no wrapper, so an arbiter could not preview a
// split settlement before calling resolveDispute (Bounty 2, task id 3).

const RPC_PORT = 18571;
const RPC_URL = `http://127.0.0.1:${RPC_PORT}`;
const DEPLOYER: Address = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";

const savedEnv = { ...process.env };
let anvil: ChildProcess | undefined;
let usdc: Address;
let escrow: Address;

function startAnvil(port: number, chainId: number): ChildProcess {
  const bin = process.env.ANVIL_BIN ?? "anvil";
  return spawn(bin, ["--host", "127.0.0.1", "--port", String(port), "--chain-id", String(chainId), "--silent"], {
    stdio: "ignore",
  });
}

async function waitForChain(url: string): Promise<void> {
  const publicClient = createPublicClient({ transport: http(url) });
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      await publicClient.getChainId();
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error(`Anvil did not answer at ${url}`);
}

function artifact(name: string): { abi: readonly unknown[]; bytecode: Hex } {
  const file = new URL(`../../out/${name}`, import.meta.url);
  const json = JSON.parse(readFileSync(file, "utf8")) as { abi: readonly unknown[]; bytecode: { object: Hex } };
  return { abi: json.abi, bytecode: json.bytecode.object };
}

async function deploy(): Promise<void> {
  const chain = {
    id: 31337,
    name: "Anvil",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [RPC_URL] } },
  };
  const publicClient = createPublicClient({ chain, transport: http(RPC_URL) });
  const wallet = createWalletClient({ account: DEPLOYER, chain, transport: http(RPC_URL) });
  const mock = artifact("MockUSDC.sol/MockUSDC.json");
  const escrowArtifact = artifact("SICEscrow.sol/SICEscrow.json");

  const usdcHash = await wallet.deployContract({
    abi: mock.abi, bytecode: mock.bytecode, args: [], chain, account: DEPLOYER,
  });
  const usdcReceipt = await publicClient.waitForTransactionReceipt({ hash: usdcHash });
  if (!usdcReceipt.contractAddress) throw new Error("MockUSDC deploy returned no address");
  usdc = usdcReceipt.contractAddress;

  const escrowHash = await wallet.deployContract({
    abi: escrowArtifact.abi, bytecode: escrowArtifact.bytecode,
    args: [usdc, ANVIL.treasury.address, ANVIL.arbiter.address, 50, 3 * 24 * 60 * 60, false],
    chain, account: DEPLOYER,
  });
  const escrowReceipt = await publicClient.waitForTransactionReceipt({ hash: escrowHash });
  if (!escrowReceipt.contractAddress) throw new Error("SICEscrow deploy returned no address");
  escrow = escrowReceipt.contractAddress;

  const mintHash = await wallet.writeContract({
    address: usdc, abi: mock.abi, functionName: "mint",
    args: [ANVIL.poster.address, 20_000_000n], chain, account: DEPLOYER,
  });
  await publicClient.waitForTransactionReceipt({ hash: mintHash });
}

async function connectServer() {
  const server = createSicMcpServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "sic-preview-resolve-test", version: "0.0.0" });
  await client.connect(clientTransport);
  return client;
}

function textOf(result: unknown): { isError: boolean; body: Record<string, unknown> | unknown; raw: string } {
  const record = result as { content?: readonly { type: string; text?: string }[]; isError?: boolean };
  const raw = (record.content ?? []).map((item) => item.text ?? "").join("\n");
  let body: unknown = raw;
  try { body = JSON.parse(raw) as unknown; } catch { body = raw; }
  return { isError: Boolean(record.isError), body, raw };
}

before(async () => {
  delete process.env.SIC_MAINNET;
  delete process.env.SIC_MCP_ALLOW_WRITES;
  delete process.env.SIC_MCP_MAX_TASK_USDC;
  anvil = startAnvil(RPC_PORT, 31337);
  await waitForChain(RPC_URL);
  await deploy();
  process.env.SIC_RPC_URL = RPC_URL;
  process.env.SIC_ESCROW_ADDRESS = escrow;
  process.env.SIC_USDC_ADDRESS = usdc;
  process.env.SIC_PRIVATE_KEY = ANVIL.poster.privateKey;
});

after(() => {
  anvil?.kill();
  process.env = savedEnv;
});

describe("SIC previewResolve (dispute-split preview)", { concurrency: false }, () => {
  test("sic_preview_resolve previews a 50/50 split before resolveDispute", async () => {
    process.env.SIC_MCP_ALLOW_WRITES = "true";
    const poster = await connectServer();
    const posted = textOf(
      await poster.callTool({
        name: "sic_post_task",
        arguments: { amount: "1000000", inSeconds: "86400", spec: "Preview-resolve fixture task." },
      }),
    );
    assert.equal(posted.isError, false, posted.raw);
    const created = posted.body as { taskId: string };
    assert.equal(created.taskId, "1");

    // 1 USDC at 50% worker share, 50 bps fee on the worker gross:
    // workerGross = 500000, fee = 500000*50/10000 = 2500,
    // workerNet = 497500, posterRefund = 500000.
    const preview = textOf(
      await poster.callTool({
        name: "sic_preview_resolve",
        arguments: { taskId: "1", workerBps: "5000" },
      }),
    );
    assert.equal(preview.isError, false, preview.raw);
    const split = preview.body as {
      taskId: string; workerBps: string; workerGross: string; fee: string;
      workerNet: string; posterRefund: string;
    };
    assert.equal(split.taskId, "1");
    assert.equal(split.workerBps, "5000");
    assert.equal(split.workerGross, "500000");
    assert.equal(split.fee, "2500");
    assert.equal(split.workerNet, "497500");
    assert.equal(split.posterRefund, "500000");

    // Full-worker share must match the full-release preview (sanity cross-check).
    const full = textOf(
      await poster.callTool({
        name: "sic_preview_resolve",
        arguments: { taskId: "1", workerBps: "10000" },
      }),
    );
    assert.equal(full.isError, false, full.raw);
    const fullSplit = full.body as { workerGross: string; fee: string; workerNet: string; posterRefund: string };
    assert.equal(fullSplit.workerGross, "1000000");
    assert.equal(fullSplit.fee, "5000");
    assert.equal(fullSplit.workerNet, "995000");
    assert.equal(fullSplit.posterRefund, "0");

    delete process.env.SIC_MCP_ALLOW_WRITES;
  });

  test("sic_preview_resolve rejects workerBps above 10000 without sending", async () => {
    const client = await connectServer();
    const bad = textOf(
      await client.callTool({
        name: "sic_preview_resolve",
        arguments: { taskId: "1", workerBps: "10001" },
      }),
    );
    assert.equal(bad.isError, true);
    assert.match(bad.raw, /workerBps|10000/);
  });
});

