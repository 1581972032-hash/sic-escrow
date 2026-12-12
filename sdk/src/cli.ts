#!/usr/bin/env node
import { isAddress, type Address } from "viem";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createSicClient, createSicReader, type SicClient, type SicReader } from "./client.ts";

const USAGE = `SIC escrow CLI (testnet and local Anvil only)

Usage:
  npm run sic -- <command> [flags]

Commands:
  post       --amount <base units> (--deadline <unix> | --in <seconds>) --spec <text or 0x hash>
  post-assign --amount <base units> (--deadline <unix> | --in <seconds>) --spec <text> --worker <address>
  claim      --task <id>
  assign     --task <id> --worker <address>
  submit     --task <id> --result <text or 0x hash>
  accept     --task <id>
  dispute    --task <id> --reason <text or 0x hash>
  resolve    --task <id> --worker-bps <0-10000>
  preview-resolve --task <id> --worker-bps <0-10000>
  refund     --task <id>
  cancel     --task <id>
  finalize   --task <id>
  read       --task <id>
  list
  quote      --amount <base units>
  config

Environment:
  SIC_RPC_URL            Anvil or Base Sepolia HTTP endpoint
  SIC_ESCROW_ADDRESS     SICEscrow
  SIC_USDC_ADDRESS       MockUSDC locally, or Circle USDC on Base Sepolia
  SIC_PRIVATE_KEY        Required for transactions. 0x-prefixed. Never commit it.
  PRIVATE_KEY            Fallback for SIC_PRIVATE_KEY

Amounts are integer base units. USDC uses 6 decimals, so 1 USDC = 1000000.
The client allows chain ids 31337, 1337, and 84532. Base mainnet (8453) also requires SIC_MAINNET=true.
`;

function loadEnvFiles(): void {
  for (const file of [resolve(process.cwd(), ".env"), resolve(process.cwd(), "../.env")]) {
    if (!existsSync(file)) continue;
    for (const raw of readFileSync(file, "utf8").split("\n")) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      let value = line.slice(eq + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      if (process.env[key] === undefined) process.env[key] = value;
    }
  }
}

const KNOWN_FLAGS = new Set([
  "--task",
  "--amount",
  "--deadline",
  "--in",
  "--spec",
  "--worker",
  "--result",
  "--reason",
  "--worker-bps",
  "--help",
]);

/// Reads `--name value` or `--name=value`. A value may start with dashes (Markdown such as `---`
/// or `-- item`); only a known option name in the value position counts as a missing value.
function flag(argv: string[], name: string): string | undefined {
  const prefix = `--${name}=`;
  const inline = argv.find((arg, position) => position > 0 && arg.startsWith(prefix));
  if (inline !== undefined) return inline.slice(prefix.length);
  const index = argv.indexOf(`--${name}`);
  if (index === -1) return undefined;
  const value = argv[index + 1];
  if (value === undefined || KNOWN_FLAGS.has(value.split("=")[0] ?? "")) {
    throw new Error(`--${name} needs a value.`);
  }
  return value;
}

function requireFlag(argv: string[], name: string): string {
  const value = flag(argv, name);
  if (value === undefined) throw new Error(`--${name} is required.`);
  return value;
}

function parseBaseUnits(name: string, raw: string): bigint {
  if (!/^\d+$/.test(raw) || raw === "0") {
    throw new Error(`--${name} must be a positive integer in base units. 1 USDC = 1000000.`);
  }
  return BigInt(raw);
}

function parseTaskId(raw: string): bigint {
  if (!/^\d+$/.test(raw) || raw === "0") throw new Error("--task must be a positive integer.");
  return BigInt(raw);
}

function parseDeadline(argv: string[]): bigint {
  const absolute = flag(argv, "deadline");
  const relative = flag(argv, "in");
  if ((absolute === undefined) === (relative === undefined)) {
    throw new Error("Pass exactly one of --deadline <unix seconds> or --in <seconds from now>.");
  }
  if (relative !== undefined) {
    if (!/^\d+$/.test(relative)) throw new Error("--in must be a whole number of seconds.");
    return BigInt(Math.floor(Date.now() / 1000)) + BigInt(relative);
  }
  if (!/^\d+$/.test(absolute ?? "")) throw new Error("--deadline must be a unix timestamp in seconds.");
  return BigInt(absolute ?? "0");
}

function parseShare(raw: string): number {
  if (!/^\d+$/.test(raw)) throw new Error("--worker-bps must be an integer from 0 to 10000.");
  const value = Number(raw);
  if (value > 10_000) throw new Error("--worker-bps must be from 0 to 10000.");
  return value;
}

function asAddress(value: string, label: string): Address {
  if (!isAddress(value)) throw new Error(`${label} is not an address.`);
  return value;
}

function errorText(error: unknown): string {
  if (typeof error === "object" && error !== null && "shortMessage" in error) {
    const shortMessage = error.shortMessage;
    const details = "details" in error ? error.details : undefined;
    if (typeof shortMessage === "string") {
      return typeof details === "string" && details.length > 0 ? `${shortMessage}\n${details}` : shortMessage;
    }
  }
  return error instanceof Error ? error.message : String(error);
}

async function reader(): Promise<SicReader> {
  const rpcUrl = process.env.SIC_RPC_URL ?? process.env.RPC_URL ?? process.env.BASE_SEPOLIA_RPC_URL;
  if (!rpcUrl) throw new Error("Set SIC_RPC_URL. See .env.example.");
  const escrow = process.env.SIC_ESCROW_ADDRESS;
  const usdc = process.env.SIC_USDC_ADDRESS;
  if (!escrow || !usdc) throw new Error("Set SIC_ESCROW_ADDRESS and SIC_USDC_ADDRESS.");
  return createSicReader({ rpcUrl, escrow: asAddress(escrow, "SIC_ESCROW_ADDRESS"), usdc: asAddress(usdc, "SIC_USDC_ADDRESS") });
}

async function client(): Promise<SicClient> {
  const base = await reader();
  const privateKey = process.env.SIC_PRIVATE_KEY ?? process.env.PRIVATE_KEY;
  if (!privateKey) throw new Error("Set SIC_PRIVATE_KEY for this command.");
  const rpcUrl = process.env.SIC_RPC_URL ?? process.env.RPC_URL ?? process.env.BASE_SEPOLIA_RPC_URL;
  if (!rpcUrl) throw new Error("Set SIC_RPC_URL.");
  return createSicClient({
    rpcUrl,
    escrow: base.escrow,
    usdc: base.usdc,
    privateKey,
  });
}

function printTx(result: { hash: `0x${string}`; taskId?: bigint }): void {
  if (result.taskId !== undefined) console.log(`task ${result.taskId}`);
  console.log(`tx ${result.hash}`);
}

async function printTask(api: SicReader, taskId: bigint): Promise<void> {
  const task = await api.readTask(taskId);
  const amount = await api.format(task.amount);
  const symbol = await api.symbol();
  const when = (seconds: bigint) =>
    seconds === 0n ? "0" : `${seconds} (${new Date(Number(seconds) * 1000).toISOString()})`;
  console.log(`task ${task.id}`);
  console.log(`  status      ${task.statusName} (${task.status})`);
  console.log(`  poster      ${task.poster}`);
  console.log(`  worker      ${task.worker}`);
  console.log(`  amount      ${amount} ${symbol} (${task.amount} base units)`);
  console.log(`  fee         ${task.feeBpsSnapshot} bps snapshotted at post`);
  console.log(`  deadline    ${when(task.deadline)}`);
  console.log(`  posted      ${when(task.postedAt)}`);
  console.log(`  submitted   ${when(task.submittedAt)}`);
  console.log(`  spec        ${task.specHash}`);
  console.log(`  result      ${task.resultHash}`);
  console.log(`  dispute     ${task.disputeReasonHash}`);
}

async function run(command: string, argv: string[]): Promise<void> {
  switch (command) {
    case "config": {
      const api = await reader();
      const config = await api.readConfig();
      const symbol = await api.symbol();
      console.log(`chain          ${config.chainId}`);
      console.log(`escrow         ${config.escrow}`);
      console.log(`usdc           ${config.usdc} (${symbol})`);
      console.log(`version        ${config.version}`);
      console.log(`fee            ${config.feeBps} bps (max ${config.maxFeeBps})`);
      console.log(`fee recipient  ${config.feeRecipient}`);
      console.log(`arbiter        ${config.arbiter}`);
      console.log(`review window  ${config.reviewWindow} seconds`);
      console.log(`new tasks      ${config.newTasksPaused ? "paused" : "open"}`);
      console.log(`next task id   ${config.nextTaskId}`);
      console.log(`escrowed       ${await api.format(config.totalEscrowed)} ${symbol}`);
      return;
    }
    case "read": {
      const api = await reader();
      await printTask(api, parseTaskId(requireFlag(argv, "task")));
      return;
    }
    case "list": {
      const api = await reader();
      const tasks = await api.listTasks();
      if (tasks.length === 0) {
        console.log("no tasks");
        return;
      }
      const symbol = await api.symbol();
      for (const task of tasks) {
        console.log(
          `${task.id}\t${task.statusName}\t${await api.format(task.amount)} ${symbol}\t${task.poster}\t${task.worker}`,
        );
      }
      return;
    }
    case "quote": {
      const api = await reader();
      const amount = parseBaseUnits("amount", requireFlag(argv, "amount"));
      const config = await api.readConfig();
      const quoted = await api.quoteFee(amount);
      const symbol = await api.symbol();
      console.log(`amount   ${await api.format(amount)} ${symbol}`);
      console.log(`fee      ${await api.format(quoted.fee)} ${symbol} at the current ${config.feeBps} bps`);
      console.log(`worker   ${await api.format(quoted.workerNet)} ${symbol}`);
      console.log("quote is for a new task. Posted tasks keep the fee snapshotted at post.");
      return;
    }
    case "post": {
      const api = await client();
      const result = await api.postTask(
        parseBaseUnits("amount", requireFlag(argv, "amount")),
        parseDeadline(argv),
        requireFlag(argv, "spec"),
      );
      printTx(result);
      return;
    }
    case "post-assign": {
      const api = await client();
      const result = await api.postAndAssign(
        parseBaseUnits("amount", requireFlag(argv, "amount")),
        parseDeadline(argv),
        requireFlag(argv, "spec"),
        asAddress(requireFlag(argv, "worker"), "--worker"),
      );
      printTx(result);
      return;
    }
    case "claim": {
      printTx(await (await client()).claimTask(parseTaskId(requireFlag(argv, "task"))));
      return;
    }
    case "assign": {
      const api = await client();
      printTx(
        await api.assignWorker(
          parseTaskId(requireFlag(argv, "task")),
          asAddress(requireFlag(argv, "worker"), "--worker"),
        ),
      );
      return;
    }
    case "submit": {
      const api = await client();
      printTx(await api.submitResult(parseTaskId(requireFlag(argv, "task")), requireFlag(argv, "result")));
      return;
    }
    case "accept": {
      printTx(await (await client()).acceptTask(parseTaskId(requireFlag(argv, "task"))));
      return;
    }
    case "dispute": {
      const api = await client();
      printTx(await api.disputeTask(parseTaskId(requireFlag(argv, "task")), requireFlag(argv, "reason")));
      return;
    }
    case "resolve": {
      const api = await client();
      printTx(
        await api.resolveDispute(parseTaskId(requireFlag(argv, "task")), parseShare(requireFlag(argv, "worker-bps"))),
      );
      return;
    }
    case "preview-resolve": {
      const api = await reader();
      const taskId = parseTaskId(requireFlag(argv, "task"));
      const workerBps = parseShare(requireFlag(argv, "worker-bps"));
      const split = await api.previewResolve(taskId, workerBps);
      const symbol = await api.symbol();
      console.log(`task          ${taskId}`);
      console.log(`worker bps    ${workerBps}`);
      console.log(`worker gross  ${await api.format(split.workerGross)} ${symbol} (${split.workerGross} base units)`);
      console.log(`fee           ${await api.format(split.fee)} ${symbol} (${split.fee} base units)`);
      console.log(`worker net    ${await api.format(split.workerNet)} ${symbol} (${split.workerNet} base units)`);
      console.log(`poster refund ${await api.format(split.posterRefund)} ${symbol} (${split.posterRefund} base units)`);
      console.log("preview only. Nothing was resolved or moved.");
      return;
    }
    case "refund": {
      printTx(await (await client()).refundTask(parseTaskId(requireFlag(argv, "task"))));
      return;
    }
    case "cancel": {
      printTx(await (await client()).cancelTask(parseTaskId(requireFlag(argv, "task"))));
      return;
    }
    case "finalize": {
      printTx(await (await client()).finalizeTask(parseTaskId(requireFlag(argv, "task"))));
      return;
    }
    default:
      throw new Error(`Unknown command "${command}".\n\n${USAGE}`);
  }
}

async function main(): Promise<void> {
  loadEnvFiles();
  const argv = process.argv.slice(2);
  const command = argv[0];
  if (!command || command === "help" || command === "--help" || command === "-h") {
    console.log(USAGE);
    return;
  }
  try {
    await run(command, argv);
  } catch (error) {
    console.error(errorText(error));
    process.exitCode = 1;
  }
}

await main();
