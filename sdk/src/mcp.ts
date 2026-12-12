#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { BaseError, type Address } from "viem";
import { z } from "zod";
import {
  asAddress,
  assertFutureDeadline,
  createSicClient,
  createSicReader,
  requirePayloadHash,
  validateWorkerAddress,
  type SicClient,
  type SicReader,
} from "./client.ts";
import { formatUnitsExact } from "./format.ts";

const amountHelp =
  "Pass amount as a positive integer in base units, or amountUsdc as a decimal USDC string. Not both. USDC has 6 decimals, so 1 USDC = 1000000 base units and \"1.5\" USDC = 1500000 base units.";

const deadlineHelp =
  "Pass deadline as a unix timestamp in seconds, or inSeconds as seconds from now. Not both.";

type ToolResult = {
  content: { type: "text"; text: string }[];
  isError?: boolean;
};

function envFlag(name: string): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

function writesAllowed(): boolean {
  return envFlag("SIC_MCP_ALLOW_WRITES");
}

function json(value: unknown): string {
  return JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? item.toString() : item), 2);
}

/// Hides the configured signing key, with or without the 0x prefix, wherever it appears. Other
/// 32-byte values, such as transaction and spec hashes, are public and stay readable.
export function redact(text: string): string {
  let out = text;
  for (const name of ["SIC_PRIVATE_KEY", "PRIVATE_KEY"]) {
    const secret = process.env[name]?.trim();
    if (!secret || secret.length < 8) continue;
    const bare = secret.replace(/^0x/i, "");
    const escaped = bare.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(`(?:0x)?${escaped}`, "gi"), "[redacted]");
  }
  return out;
}

function fail(message: string): ToolResult {
  return { isError: true, content: [{ type: "text", text: redact(message) }] };
}

function ok(value: unknown): ToolResult {
  return { content: [{ type: "text", text: json(value) }] };
}

function explain(error: unknown): string {
  if (error instanceof BaseError) {
    const revertName = error.walk((item) => {
      if (!item || typeof item !== "object" || !("data" in item)) return false;
      const data = item.data;
      return Boolean(data && typeof data === "object" && "errorName" in data);
    }) as { data?: { errorName?: string; args?: readonly unknown[] } } | null;
    const name = revertName?.data?.errorName;
    if (name === "AmountExceedsTaskCap") {
      return "On-chain per-task cap exceeded. This deployment rejects tasks above maxTaskAmount (100 USDC, 100000000 base units, unless the owner set a lower cap).";
    }
    if (name === "AmountExceedsTvlCap") {
      return "On-chain TVL cap exceeded. This deployment locks at most maxTotalEscrowed (1,000 USDC, 1000000000 base units, unless the owner set a lower cap).";
    }
    if (name === "ERC20InsufficientBalance") {
      return "Insufficient USDC balance for this call. The signer does not hold enough of the settlement token.";
    }
    if (name === "ERC20InsufficientAllowance") {
      return "Insufficient USDC allowance. Approve the escrow to spend the task amount, then retry.";
    }
    return redact(error.shortMessage || error.message);
  }
  if (error instanceof Error) return redact(error.message);
  return redact(String(error));
}

function parseDecimalUsdc(value: string, decimals: number): bigint {
  if (!/^\d+(\.\d+)?$/.test(value)) {
    throw new Error(
      `amountUsdc must be a decimal USDC amount such as "1" or "1.5". ${amountHelp}`,
    );
  }
  const [whole, fraction = ""] = value.split(".");
  if (fraction.length > decimals) {
    throw new Error(`amountUsdc has more than ${decimals} decimal places. USDC base units stop there.`);
  }
  const scale = 10n ** BigInt(decimals);
  const frac = BigInt(fraction.padEnd(decimals, "0") || "0");
  return BigInt(whole) * scale + frac;
}

function parseAmount(input: { amount?: string; amountUsdc?: string }, decimals: number): bigint {
  if (input.amount && input.amountUsdc) {
    throw new Error(`Pass amount or amountUsdc, not both. ${amountHelp}`);
  }
  if (input.amountUsdc) {
    const parsed = parseDecimalUsdc(input.amountUsdc, decimals);
    if (parsed === 0n) throw new Error("amountUsdc must be greater than zero.");
    return parsed;
  }
  if (input.amount) {
    if (!/^[1-9]\d*$/.test(input.amount)) {
      throw new Error(`amount must be a positive integer in base units. ${amountHelp}`);
    }
    return BigInt(input.amount);
  }
  throw new Error(`A task amount is required. ${amountHelp}`);
}

function parseDeadline(input: { deadline?: string; inSeconds?: string }): bigint {
  const deadline = readDeadline(input);
  assertFutureDeadline(deadline);
  return deadline;
}

function readDeadline(input: { deadline?: string; inSeconds?: string }): bigint {
  if (input.deadline && input.inSeconds) {
    throw new Error(`Pass deadline or inSeconds, not both. ${deadlineHelp}`);
  }
  if (input.inSeconds) {
    if (!/^[1-9]\d*$/.test(input.inSeconds)) {
      throw new Error(`inSeconds must be a positive integer number of seconds. ${deadlineHelp}`);
    }
    return BigInt(Math.floor(Date.now() / 1000)) + BigInt(input.inSeconds);
  }
  if (input.deadline) {
    if (!/^[1-9]\d*$/.test(input.deadline)) {
      throw new Error(`deadline must be a unix timestamp in seconds. ${deadlineHelp}`);
    }
    return BigInt(input.deadline);
  }
  throw new Error(`A deadline is required. ${deadlineHelp}`);
}

function parseTaskId(value: string): bigint {
  if (!/^[1-9]\d*$/.test(value)) throw new Error("taskId must be a positive integer.");
  return BigInt(value);
}

function parseWorkerBps(value: string): number {
  if (!/^\d+$/.test(value)) throw new Error("workerBps must be an integer from 0 to 10000.");
  const bps = Number(value);
  if (bps > 10_000) throw new Error(`workerBps must be from 0 to 10000. Got ${value}.`);
  return bps;
}

function spendLimitBaseUnits(decimals: number): bigint {
  const raw = process.env.SIC_MCP_MAX_TASK_USDC?.trim() || "5";
  return parseDecimalUsdc(raw, decimals);
}

async function session(): Promise<{ reader: SicReader; client: SicClient | null }> {
  const rpcUrl = process.env.SIC_RPC_URL;
  const escrow = process.env.SIC_ESCROW_ADDRESS;
  const usdc = process.env.SIC_USDC_ADDRESS;
  if (!rpcUrl || !escrow || !usdc) {
    throw new Error("Set SIC_RPC_URL, SIC_ESCROW_ADDRESS, and SIC_USDC_ADDRESS. Chain 8453 also requires SIC_MAINNET=true.");
  }
  const privateKey = process.env.SIC_PRIVATE_KEY;
  const escrowAddress = asAddress(escrow, "SIC_ESCROW_ADDRESS");
  const usdcAddress = asAddress(usdc, "SIC_USDC_ADDRESS");
  if (privateKey) {
    const client = await createSicClient({
      rpcUrl,
      escrow: escrowAddress,
      usdc: usdcAddress,
      privateKey,
    });
    return { reader: client, client };
  }
  const reader = await createSicReader({
    rpcUrl,
    escrow: escrowAddress,
    usdc: usdcAddress,
  });
  return { reader, client: null };
}

async function preparePost(input: {
  amount?: string;
  amountUsdc?: string;
  deadline?: string;
  inSeconds?: string;
  spec: string;
  worker?: string;
}) {
  const { reader, client } = await session();
  const decimals = await reader.decimals();
  const symbol = await reader.symbol();
  const amount = parseAmount(input, decimals);
  const deadline = parseDeadline(input);
  const specHash = requirePayloadHash(input.spec, "spec");
  const worker = input.worker === undefined ? undefined : validateWorkerAddress(input.worker, client?.account);
  const limit = spendLimitBaseUnits(decimals);
  const config = await reader.readConfig();
  if (amount > limit) {
    throw new Error(
      `Refusing task of ${formatUnitsExact(amount, decimals)} ${symbol} (${amount} base units). SIC_MCP_MAX_TASK_USDC is ${process.env.SIC_MCP_MAX_TASK_USDC?.trim() || "5"} USDC (${limit} base units).`,
    );
  }
  if (amount > config.maxTaskAmount) {
    throw new Error(
      `On-chain per-task cap is ${formatUnitsExact(config.maxTaskAmount, decimals)} ${symbol} (${config.maxTaskAmount} base units). This call is ${amount} base units.`,
    );
  }
  if (config.totalEscrowed + amount > config.maxTotalEscrowed) {
    throw new Error(
      `On-chain TVL cap is ${formatUnitsExact(config.maxTotalEscrowed, decimals)} ${symbol} (${config.maxTotalEscrowed} base units). Locked now: ${config.totalEscrowed}. This call would lock ${amount} more.`,
    );
  }
  const quote = await reader.quoteFee(amount);
  let balance: bigint | null = null;
  let allowance: bigint | null = null;
  if (client) {
    balance = await client.balanceOf(client.account);
    allowance = await client.allowanceOf(client.account);
    if (balance < amount) {
      throw new Error(
        `Insufficient USDC balance. Signer ${client.account} holds ${formatUnitsExact(balance, decimals)} ${symbol} (${balance} base units) and this task needs ${formatUnitsExact(amount, decimals)} ${symbol} (${amount} base units).`,
      );
    }
  }
  return {
    reader,
    client,
    decimals,
    symbol,
    amount,
    deadline,
    quote,
    balance,
    allowance,
    needsApproval: allowance !== null && allowance < amount,
    call: worker ? "postAndAssign" : "postTask",
    worker,
    spec: input.spec,
    specHash,
  };
}

function dry(call: string, detail: Record<string, unknown>): ToolResult {
  return ok({
    dryRun: true,
    writesEnabled: false,
    wouldCall: call,
    note: "No transaction was sent. Set SIC_MCP_ALLOW_WRITES=true to broadcast. The private key is never returned.",
    ...detail,
  });
}

async function guarded(run: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await run();
  } catch (error) {
    return fail(explain(error));
  }
}

const amountFields = {
  amount: z
    .string()
    .optional()
    .describe("Task size in base units. USDC has 6 decimals: 1 USDC = 1000000. Do not also pass amountUsdc."),
  amountUsdc: z
    .string()
    .optional()
    .describe('Task size as a decimal USDC string, such as "1" or "0.5". Do not also pass amount.'),
};

const deadlineFields = {
  deadline: z.string().optional().describe("Unix deadline in seconds. Do not also pass inSeconds."),
  inSeconds: z.string().optional().describe("Seconds from now until the deadline. Do not also pass deadline."),
};

export function createSicMcpServer(): McpServer {
  const server = new McpServer({ name: "sic-escrow", version: "0.3.0" });

  server.registerTool(
    "sic_config",
    {
      description:
        "Read SIC escrow configuration: chain, USDC, fee in bps, per-task cap, TVL cap, pause flag, and whether writes are enabled. Amounts are base units. Does not spend funds or reveal a key. Chain 8453 (Base mainnet) requires SIC_MAINNET=true.",
      inputSchema: {},
    },
    async () =>
      guarded(async () => {
        const { reader, client } = await session();
        const config = await reader.readConfig();
        const decimals = await reader.decimals();
        const symbol = await reader.symbol();
        const limit = spendLimitBaseUnits(decimals);
        return ok({
          ...config,
          symbol,
          decimals,
          maxTaskAmountUsdc: formatUnitsExact(config.maxTaskAmount, decimals),
          maxTotalEscrowedUsdc: formatUnitsExact(config.maxTotalEscrowed, decimals),
          totalEscrowedUsdc: formatUnitsExact(config.totalEscrowed, decimals),
          mcpSpendLimitBaseUnits: limit.toString(),
          mcpSpendLimitUsdc: formatUnitsExact(limit, decimals),
          writesEnabled: writesAllowed(),
          signer: client?.account ?? null,
          audited: false,
        });
      }),
  );

  server.registerTool(
    "sic_quote",
    {
      description: `Quote the protocol fee and worker net for a new task at the current fee rate. ${amountHelp} This does not lock funds. The fee is amount * feeBps / 10000, rounded down.`,
      inputSchema: amountFields,
    },
    async (input) =>
      guarded(async () => {
        const { reader } = await session();
        const decimals = await reader.decimals();
        const symbol = await reader.symbol();
        const amount = parseAmount(input, decimals);
        const quote = await reader.quoteFee(amount);
        const config = await reader.readConfig();
        return ok({
          amount: amount.toString(),
          amountUsdc: formatUnitsExact(amount, decimals),
          symbol,
          feeBps: config.feeBps,
          fee: quote.fee.toString(),
          feeUsdc: formatUnitsExact(quote.fee, decimals),
          workerNet: quote.workerNet.toString(),
          workerNetUsdc: formatUnitsExact(quote.workerNet, decimals),
          withinSpendLimit: amount <= spendLimitBaseUnits(decimals),
          withinTaskCap: amount <= config.maxTaskAmount,
        });
      }),
  );

  server.registerTool(
    "sic_post_task",
    {
      description: `Lock USDC in a new SIC task. ${amountHelp} ${deadlineHelp} If worker is set, the hire is atomic (postAndAssign) so a claim cannot front-run it. Dry-run unless SIC_MCP_ALLOW_WRITES=true. Refuses amounts above SIC_MCP_MAX_TASK_USDC (default 5 USDC) and above the on-chain per-task or TVL caps.`,
      inputSchema: {
        ...amountFields,
        ...deadlineFields,
        spec: z.string().describe("Task text. The contract stores keccak256 of the UTF-8 bytes."),
        worker: z
          .string()
          .optional()
          .describe("Worker address. When set, calls postAndAssign in one transaction. Omit for an open bounty."),
      },
    },
    async (input) =>
      guarded(async () => {
        const prepared = await preparePost(input);
        const preview = {
          call: prepared.call,
          spec: prepared.spec,
          worker: prepared.worker ?? null,
          amount: prepared.amount.toString(),
          amountUsdc: formatUnitsExact(prepared.amount, prepared.decimals),
          deadlineUnixSeconds: prepared.deadline.toString(),
          fee: prepared.quote.fee.toString(),
          feeUsdc: formatUnitsExact(prepared.quote.fee, prepared.decimals),
          workerNet: prepared.quote.workerNet.toString(),
          workerNetUsdc: formatUnitsExact(prepared.quote.workerNet, prepared.decimals),
          needsApproval: prepared.needsApproval,
          signerBalance: prepared.balance?.toString() ?? null,
        };
        if (!writesAllowed()) return dry(prepared.call, preview);
        if (!prepared.client) {
          throw new Error("Set SIC_PRIVATE_KEY to send a transaction. The key is never printed or returned.");
        }
        const sent = prepared.worker
          ? await prepared.client.postAndAssign(
              prepared.amount,
              prepared.deadline,
              prepared.spec,
              prepared.worker as Address,
            )
          : await prepared.client.postTask(prepared.amount, prepared.deadline, prepared.spec);
        return ok({
          dryRun: false,
          wouldCall: prepared.call,
          ...preview,
          taskId: sent.taskId.toString(),
          tx: sent.hash,
        });
      }),
  );

  const taskIdField = {
    taskId: z.string().describe("Task id as a positive integer. The first task is 1."),
  };

  function registerTaskWrite(
    name: string,
    description: string,
    call: (client: SicClient, taskId: bigint, extra: { result?: string; reason?: string; worker?: string; workerShareBps?: number }) => Promise<{ hash: string }>,
    extraSchema: Record<string, z.ZodTypeAny> = {},
  ) {
    server.registerTool(
      name,
      { description, inputSchema: { ...taskIdField, ...extraSchema } },
      async (input: { taskId: string; result?: string; reason?: string; worker?: string; workerShareBps?: number }) =>
        guarded(async () => {
          const taskId = parseTaskId(input.taskId);
          // Validate before the dry-run branch so a dry run fails exactly where a real call would.
          if (input.result !== undefined) requirePayloadHash(input.result, "result");
          if (input.reason !== undefined) requirePayloadHash(input.reason, "reason");
          const detail = { taskId: taskId.toString(), result: input.result, reason: input.reason, worker: input.worker, workerShareBps: input.workerShareBps };
          if (!writesAllowed()) return dry(name, detail);
          const { client } = await session();
          if (!client) throw new Error("Set SIC_PRIVATE_KEY to send a transaction. The key is never printed or returned.");
          const sent = await call(client, taskId, input);
          const task = await client.readTask(taskId);
          return ok({
            dryRun: false,
            ...detail,
            tx: sent.hash,
            status: task.statusName,
            amount: task.amount.toString(),
          });
        }),
    );
  }

  registerTaskWrite(
    "sic_assign_worker",
    "Assign a specific worker to an open task. Only the poster can do this, and only while the task is still unclaimed. Dry-run unless SIC_MCP_ALLOW_WRITES=true.",
    (client, taskId, extra) => {
      if (!extra.worker) throw new Error("worker is required.");
      return client.assignWorker(taskId, validateWorkerAddress(extra.worker));
    },
    { worker: z.string().regex(/^0x[a-fA-F0-9]{40}$/, "Must be a 0x-prefixed 20-byte address.").describe("Worker address (0x...).") },
  );
  registerTaskWrite(
    "sic_resolve",
    "Resolve a disputed task. Only the arbiter can do this. workerShareBps is the worker's share in basis points (0 to 10000). Use sic_preview_resolve first. Dry-run unless SIC_MCP_ALLOW_WRITES=true.",
    (client, taskId, extra) => {
      if (extra.workerShareBps === undefined) throw new Error("workerShareBps is required.");
      return client.resolveDispute(taskId, extra.workerShareBps);
    },
    { workerShareBps: z.number().int().min(0).max(10000).describe("Worker share in basis points (0-10000).") },
  );
  registerTaskWrite(
    "sic_claim",
    "Claim an open task as the connected signer. The poster cannot claim their own task. Dry-run unless SIC_MCP_ALLOW_WRITES=true. Does not move USDC.",
    (client, taskId) => client.claimTask(taskId),
  );
  registerTaskWrite(
    "sic_submit",
    "Submit a result for a task the signer has claimed. result is UTF-8 text, or a 0x-prefixed 32-byte hash. The contract stores keccak256 of text. Deadline is a unix timestamp in seconds. Dry-run unless SIC_MCP_ALLOW_WRITES=true.",
    (client, taskId, extra) => {
      if (!extra.result) throw new Error("result is required.");
      requirePayloadHash(extra.result, "result");
      return client.submitResult(taskId, extra.result);
    },
    { result: z.string().describe("Result text, or a 0x bytes32 hash.") },
  );
  registerTaskWrite(
    "sic_accept",
    "Poster accepts a submission. Pays the worker the escrowed amount minus the snapshotted fee, and pays the fee to the treasury. Dry-run unless SIC_MCP_ALLOW_WRITES=true.",
    (client, taskId) => client.acceptTask(taskId),
  );
  registerTaskWrite(
    "sic_dispute",
    "Poster or worker opens a dispute during the review window. reason is UTF-8 text or a 0x bytes32 hash. Dry-run unless SIC_MCP_ALLOW_WRITES=true.",
    (client, taskId, extra) => {
      if (!extra.reason) throw new Error("reason is required.");
      requirePayloadHash(extra.reason, "reason");
      return client.disputeTask(taskId, extra.reason);
    },
    { reason: z.string().describe("Dispute reason text, or a 0x bytes32 hash.") },
  );
  registerTaskWrite(
    "sic_refund",
    "After the deadline, return the full escrow to the poster if the task is still open or assigned and no result was submitted. Charges no fee. Deadline is unix seconds. Dry-run unless SIC_MCP_ALLOW_WRITES=true.",
    (client, taskId) => client.refundTask(taskId),
  );
  registerTaskWrite(
    "sic_cancel",
    "Poster cancels an unclaimed open task and receives the full amount back. Charges no fee. Dry-run unless SIC_MCP_ALLOW_WRITES=true.",
    (client, taskId) => client.cancelTask(taskId),
  );
  registerTaskWrite(
    "sic_finalize",
    "After the review window, pay a submitted task like accept. Permissionless. Dry-run unless SIC_MCP_ALLOW_WRITES=true.",
    (client, taskId) => client.finalizeTask(taskId),
  );

  server.registerTool(
    "sic_read_task",
    {
      description:
        "Read one task. Amounts are base units. status is the on-chain lifecycle name. deadline, postedAt, and submittedAt are unix seconds (0 if unset).",
      inputSchema: taskIdField,
    },
    async ({ taskId }) =>
      guarded(async () => {
        const { reader } = await session();
        const task = await reader.readTask(parseTaskId(taskId));
        const decimals = await reader.decimals();
        return ok({
          ...task,
          amountUsdc: formatUnitsExact(task.amount, decimals),
        });
      }),
  );

  server.registerTool(
    "sic_preview_resolve",
    {
      description:
        "Preview a dispute split: what the worker gross/net, protocol fee, and poster refund would be if the arbiter resolved this task with the given worker share. workerBps is the worker's gross share in basis points (0 = full refund, 10000 = full worker payment, fee applied to the gross share only). Read-only; matches previewResolve on-chain and the numbers sic_resolve/sic_dispute settlement would produce. Use before sic_resolve to sanity-check a split.",
      inputSchema: {
        ...taskIdField,
        workerBps: z
          .string()
          .describe("Worker gross share in basis points, integer 0 to 10000 (5000 = 50%)."),
      },
    },
    async ({ taskId, workerBps }) =>
      guarded(async () => {
        const { reader } = await session();
        const id = parseTaskId(taskId);
        const bps = parseWorkerBps(workerBps);
        const split = await reader.previewResolve(id, bps);
        const decimals = await reader.decimals();
        const symbol = await reader.symbol();
        return ok({
          taskId: id.toString(),
          workerBps: bps.toString(),
          workerGross: split.workerGross.toString(),
          workerGrossUsdc: formatUnitsExact(split.workerGross, decimals),
          fee: split.fee.toString(),
          feeUsdc: formatUnitsExact(split.fee, decimals),
          workerNet: split.workerNet.toString(),
          workerNetUsdc: formatUnitsExact(split.workerNet, decimals),
          posterRefund: split.posterRefund.toString(),
          posterRefundUsdc: formatUnitsExact(split.posterRefund, decimals),
          symbol,
        });
      }),
  );

  server.registerTool(
    "sic_list_tasks",
    {
      description: "List every task id from 1 to nextTaskId-1. Amounts are base units. Suitable for the capped launch (at most 1,000 USDC locked).",
      inputSchema: {},
    },
    async () =>
      guarded(async () => {
        const { reader } = await session();
        const tasks = await reader.listTasks();
        const decimals = await reader.decimals();
        return ok(
          tasks.map((task) => ({
            id: task.id.toString(),
            status: task.statusName,
            amount: task.amount.toString(),
            amountUsdc: formatUnitsExact(task.amount, decimals),
            poster: task.poster,
            worker: task.worker,
            deadlineUnixSeconds: task.deadline.toString(),
          })),
        );
      }),
  );

  return server;
}

async function main(): Promise<void> {
  const server = createSicMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

function entryUrl(): string {
  const arg = process.argv[1];
  if (!arg) return "";
  try {
    return pathToFileURL(realpathSync(arg)).href;
  } catch {
    return pathToFileURL(arg).href;
  }
}

const entry = entryUrl();
if (import.meta.url === entry) {
  main().catch((error: unknown) => {
    process.stderr.write(`${explain(error)}\n`);
    process.exitCode = 1;
  });
}
