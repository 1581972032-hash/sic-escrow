import {
  createPublicClient,
  createWalletClient,
  defineChain,
  erc20Abi,
  getAddress,
  http,
  isAddress,
  keccak256,
  parseEventLogs,
  toBytes,
  type Address,
  type Chain,
  type Hash,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base, baseSepolia } from "viem/chains";
import { sicEscrowAbi } from "./abi.ts";
import { formatUnitsExact } from "./format.ts";

const anvil = defineChain({
  id: 31337,
  name: "Anvil",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: ["http://127.0.0.1:18545"] } },
});

const anvilLegacy = defineChain({
  id: 1337,
  name: "Anvil",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: ["http://127.0.0.1:8545"] } },
});

export const STATUS_NAMES = [
  "None",
  "Open",
  "Assigned",
  "Submitted",
  "Disputed",
  "Accepted",
  "Refunded",
  "Resolved",
  "Cancelled",
] as const;

export type TaskView = {
  id: bigint;
  poster: Address;
  worker: Address;
  amount: bigint;
  deadline: bigint;
  postedAt: bigint;
  submittedAt: bigint;
  feeBpsSnapshot: number;
  status: number;
  statusName: string;
  specHash: Hex;
  resultHash: Hex;
  disputeReasonHash: Hex;
};

export type EscrowConfig = {
  chainId: number;
  usdc: Address;
  escrow: Address;
  feeRecipient: Address;
  arbiter: Address;
  feeBps: number;
  maxFeeBps: number;
  reviewWindow: bigint;
  newTasksPaused: boolean;
  nextTaskId: bigint;
  totalEscrowed: bigint;
  version: string;
  maxTaskAmount: bigint;
  maxTotalEscrowed: bigint;
  mainnetEnabled: boolean;
};

export type TxResult = { hash: Hash };
export type PostResult = TxResult & { taskId: bigint };

export type SicReader = {
  chainId: number;
  escrow: Address;
  usdc: Address;
  readConfig: () => Promise<EscrowConfig>;
  readTask: (taskId: bigint) => Promise<TaskView>;
  listTasks: () => Promise<TaskView[]>;
  balanceOf: (account: Address) => Promise<bigint>;
  allowanceOf: (account: Address) => Promise<bigint>;
  decimals: () => Promise<number>;
  symbol: () => Promise<string>;
  format: (amount: bigint) => Promise<string>;
  quoteFee: (amount: bigint) => Promise<{ fee: bigint; workerNet: bigint }>;
  previewRelease: (taskId: bigint) => Promise<{ workerNet: bigint; fee: bigint; posterRefund: bigint }>;
  previewResolve: (
    taskId: bigint,
    workerShareBps: number,
  ) => Promise<{ workerNet: bigint; fee: bigint; posterRefund: bigint; workerGross: bigint }>;
};

export type SicClient = SicReader & {
  account: Address;
  postTask: (amount: bigint, deadline: bigint, spec: string) => Promise<PostResult>;
  postAndAssign: (amount: bigint, deadline: bigint, spec: string, worker: Address) => Promise<PostResult>;
  claimTask: (taskId: bigint) => Promise<TxResult>;
  assignWorker: (taskId: bigint, worker: Address) => Promise<TxResult>;
  submitResult: (taskId: bigint, result: string) => Promise<TxResult>;
  acceptTask: (taskId: bigint) => Promise<TxResult>;
  disputeTask: (taskId: bigint, reason: string) => Promise<TxResult>;
  resolveDispute: (taskId: bigint, workerShareBps: number) => Promise<TxResult>;
  refundTask: (taskId: bigint) => Promise<TxResult>;
  cancelTask: (taskId: bigint) => Promise<TxResult>;
  finalizeTask: (taskId: bigint) => Promise<TxResult>;
};

type ReaderOptions = {
  rpcUrl: string;
  escrow: Address;
  usdc: Address;
};

type ClientOptions = ReaderOptions & {
  privateKey: string;
};

function mainnetOptIn(): boolean {
  const raw = process.env.SIC_MAINNET?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

/// Testnet and local Anvil are the default. Base mainnet (8453) is accepted only when `allowMainnet` is true.
export function assertSupportedChain(chainId: number, allowMainnet = mainnetOptIn()): Chain {
  if (chainId === anvil.id) return anvil;
  if (chainId === anvilLegacy.id) return anvilLegacy;
  if (chainId === baseSepolia.id) return baseSepolia;
  if (chainId === base.id) {
    if (!allowMainnet) {
      throw new Error(
        "Chain 8453 is Base mainnet. Testnet is the default. Set SIC_MAINNET=true only for a deployment you intend to run on mainnet. This build is not audited.",
      );
    }
    return base;
  }
  throw new Error(
    `SIC refuses chain id ${chainId}. Allowed by default: 31337, 1337, and 84532. Base mainnet (8453) requires SIC_MAINNET=true.`,
  );
}

export function asAddress(value: string, label: string): Address {
  if (!isAddress(value)) throw new Error(`${label} is not an address.`);
  return getAddress(value);
}

export function hashPayload(value: string): Hex {
  if (/^0x[0-9a-fA-F]{64}$/.test(value)) return value as Hex;
  return keccak256(toBytes(value));
}

const ZERO_HASH: Hex = "0x0000000000000000000000000000000000000000000000000000000000000000";

/// Hash a payload the way the escrow will see it, and refuse the zero hash, which the contract
/// rejects with `EmptyHash()`. Checked before any transaction so no gas is spent on a doomed call.
export function requirePayloadHash(value: string, label = "payload"): Hex {
  const hash = hashPayload(value);
  if (hash === ZERO_HASH) throw new Error(`${label} hash cannot be the zero bytes32 hash.`);
  return hash;
}

/// The escrow rejects a deadline that is not in the future with `DeadlineNotFuture()`.
export function assertFutureDeadline(deadline: bigint): void {
  if (deadline <= BigInt(Math.floor(Date.now() / 1000))) {
    throw new Error(`deadline ${deadline} is not in the future.`);
  }
}

/// The escrow rejects the zero address and a worker equal to the poster (`PosterCannotWork()`).
export function validateWorkerAddress(worker: string, poster?: Address): Address {
  const checked = asAddress(worker, "worker");
  if (checked === "0x0000000000000000000000000000000000000000") throw new Error("worker cannot be the zero address.");
  if (poster !== undefined && checked.toLowerCase() === poster.toLowerCase()) {
    throw new Error("poster cannot be assigned as worker.");
  }
  return checked;
}

export async function createSicReader(options: ReaderOptions): Promise<SicReader> {
  const escrow = asAddress(options.escrow, "escrow");
  const usdc = asAddress(options.usdc, "usdc");
  const transport = http(options.rpcUrl);
  const probe = createPublicClient({ transport });
  const chainId = await probe.getChainId();
  const chain = assertSupportedChain(chainId);
  const publicClient = createPublicClient({ chain, transport });
  return buildReader(publicClient, chainId, escrow, usdc);
}

export async function createSicClient(options: ClientOptions): Promise<SicClient> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(options.privateKey)) {
    throw new Error("Private key must be a 0x-prefixed 32-byte hex string.");
  }
  const escrow = asAddress(options.escrow, "escrow");
  const usdc = asAddress(options.usdc, "usdc");
  const transport = http(options.rpcUrl);
  const probe = createPublicClient({ transport });
  const chainId = await probe.getChainId();
  const chain = assertSupportedChain(chainId);
  const account = privateKeyToAccount(options.privateKey as Hex);
  const publicClient = createPublicClient({ chain, transport });
  const wallet = createWalletClient({ account, chain, transport });
  const reader = buildReader(publicClient, chainId, escrow, usdc);

  async function wait(hash: Hash): Promise<TransactionReceipt> {
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`Transaction reverted: ${hash}`);
    return receipt;
  }

  async function send(functionName: string, args: readonly unknown[]): Promise<{ hash: Hash; receipt: TransactionReceipt }> {
    const hash = (await wallet.writeContract({
      address: escrow,
      abi: sicEscrowAbi,
      functionName: functionName as never,
      args: args as never,
    })) as Hash;
    const receipt = await wait(hash);
    return { hash, receipt };
  }

  return {
    ...reader,
    account: account.address,
    async postTask(amount, deadline, spec) {
      assertFutureDeadline(deadline);
      const specHash = requirePayloadHash(spec, "spec");
      const allowance = await publicClient.readContract({
        address: usdc,
        abi: erc20Abi,
        functionName: "allowance",
        args: [account.address, escrow],
      });
      if (allowance < amount) {
        if (allowance > 0n) {
          const resetHash = await wallet.writeContract({
            address: usdc,
            abi: erc20Abi,
            functionName: "approve",
            args: [escrow, 0n],
          });
          await wait(resetHash);
        }
        const approveHash = await wallet.writeContract({
          address: usdc,
          abi: erc20Abi,
          functionName: "approve",
          args: [escrow, amount],
        });
        await wait(approveHash);
      }

      const { hash, receipt } = await send("postTask", [amount, deadline, specHash]);
      const posted = parseEventLogs({
        abi: sicEscrowAbi,
        eventName: "TaskPosted",
        logs: receipt.logs,
      });
      const taskId = posted[0]?.args.taskId;
      if (taskId === undefined) throw new Error(`TaskPosted event missing from ${hash}`);
      return { hash, taskId };
    },
    async postAndAssign(amount, deadline, spec, worker) {
      assertFutureDeadline(deadline);
      const specHash = requirePayloadHash(spec, "spec");
      const assignee = validateWorkerAddress(worker, account.address);
      const allowance = await publicClient.readContract({
        address: usdc,
        abi: erc20Abi,
        functionName: "allowance",
        args: [account.address, escrow],
      });
      if (allowance < amount) {
        if (allowance > 0n) {
          const resetHash = await wallet.writeContract({
            address: usdc,
            abi: erc20Abi,
            functionName: "approve",
            args: [escrow, 0n],
          });
          await wait(resetHash);
        }
        const approveHash = await wallet.writeContract({
          address: usdc,
          abi: erc20Abi,
          functionName: "approve",
          args: [escrow, amount],
        });
        await wait(approveHash);
      }
      const { hash, receipt } = await send("postAndAssign", [amount, deadline, specHash, assignee]);
      const posted = parseEventLogs({
        abi: sicEscrowAbi,
        eventName: "TaskPosted",
        logs: receipt.logs,
      });
      const taskId = posted[0]?.args.taskId;
      if (taskId === undefined) throw new Error(`TaskPosted event missing from ${hash}`);
      return { hash, taskId };
    },
    claimTask: (taskId) => send("claimTask", [taskId]),
    assignWorker: (taskId, worker) => send("assignWorker", [taskId, worker]),
    submitResult: (taskId, result) => send("submitResult", [taskId, requirePayloadHash(result, "result")]),
    acceptTask: (taskId) => send("acceptTask", [taskId]),
    disputeTask: (taskId, reason) => send("disputeTask", [taskId, requirePayloadHash(reason, "reason")]),
    resolveDispute: (taskId, workerShareBps) => send("resolveDispute", [taskId, workerShareBps]),
    refundTask: (taskId) => send("refundTask", [taskId]),
    cancelTask: (taskId) => send("cancelTask", [taskId]),
    finalizeTask: (taskId) => send("finalizeTask", [taskId]),
  };
}

function buildReader(publicClient: PublicClient, chainId: number, escrow: Address, usdc: Address): SicReader {
  let decimalsPromise: Promise<number> | undefined;
  let symbolPromise: Promise<string> | undefined;

  async function decimals(): Promise<number> {
    decimalsPromise ??= publicClient
      .readContract({ address: usdc, abi: erc20Abi, functionName: "decimals" })
      .then((value) => Number(value));
    return decimalsPromise;
  }

  async function symbol(): Promise<string> {
    symbolPromise ??= publicClient.readContract({ address: usdc, abi: erc20Abi, functionName: "symbol" });
    return symbolPromise;
  }

  return {
    chainId,
    escrow,
    usdc,
    async readConfig() {
      const [
        feeRecipient,
        arbiter,
        feeBps,
        maxFeeBps,
        reviewWindow,
        newTasksPaused,
        nextTaskId,
        totalEscrowed,
        version,
        maxTaskAmount,
        maxTotalEscrowed,
        mainnetEnabled,
      ] = await Promise.all([
        publicClient.readContract({ address: escrow, abi: sicEscrowAbi, functionName: "feeRecipient" }),
        publicClient.readContract({ address: escrow, abi: sicEscrowAbi, functionName: "arbiter" }),
        publicClient.readContract({ address: escrow, abi: sicEscrowAbi, functionName: "feeBps" }),
        publicClient.readContract({ address: escrow, abi: sicEscrowAbi, functionName: "MAX_FEE_BPS" }),
        publicClient.readContract({ address: escrow, abi: sicEscrowAbi, functionName: "reviewWindow" }),
        publicClient.readContract({ address: escrow, abi: sicEscrowAbi, functionName: "newTasksPaused" }),
        publicClient.readContract({ address: escrow, abi: sicEscrowAbi, functionName: "nextTaskId" }),
        publicClient.readContract({ address: escrow, abi: sicEscrowAbi, functionName: "totalEscrowed" }),
        publicClient.readContract({ address: escrow, abi: sicEscrowAbi, functionName: "VERSION" }),
        publicClient.readContract({ address: escrow, abi: sicEscrowAbi, functionName: "maxTaskAmount" }),
        publicClient.readContract({ address: escrow, abi: sicEscrowAbi, functionName: "maxTotalEscrowed" }),
        publicClient.readContract({ address: escrow, abi: sicEscrowAbi, functionName: "mainnetEnabled" }),
      ]);
      return {
        chainId,
        usdc,
        escrow,
        feeRecipient,
        arbiter,
        feeBps: Number(feeBps),
        maxFeeBps: Number(maxFeeBps),
        reviewWindow,
        newTasksPaused,
        nextTaskId,
        totalEscrowed,
        version,
        maxTaskAmount,
        maxTotalEscrowed,
        mainnetEnabled,
      };
    },
    async readTask(taskId) {
      const raw = await publicClient.readContract({
        address: escrow,
        abi: sicEscrowAbi,
        functionName: "getTask",
        args: [taskId],
      });
      return toTaskView(taskId, raw);
    },
    async listTasks() {
      const next = await publicClient.readContract({
        address: escrow,
        abi: sicEscrowAbi,
        functionName: "nextTaskId",
      });
      const tasks: TaskView[] = [];
      for (let id = 1n; id < next; id++) {
        tasks.push(await this.readTask(id));
      }
      return tasks;
    },
    balanceOf(account) {
      return publicClient.readContract({
        address: usdc,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [account],
      });
    },
    allowanceOf(account) {
      return publicClient.readContract({
        address: usdc,
        abi: erc20Abi,
        functionName: "allowance",
        args: [account, escrow],
      });
    },
    decimals,
    symbol,
    async format(amount) {
      return formatUnitsExact(amount, await decimals());
    },
    async quoteFee(amount) {
      const [fee, workerNet] = await publicClient.readContract({
        address: escrow,
        abi: sicEscrowAbi,
        functionName: "quoteFee",
        args: [amount],
      });
      return { fee, workerNet };
    },
    async previewRelease(taskId) {
      const [workerNet, fee, posterRefund] = await publicClient.readContract({
        address: escrow,
        abi: sicEscrowAbi,
        functionName: "previewRelease",
        args: [taskId],
      });
      return { workerNet, fee, posterRefund };
    },
    async previewResolve(taskId, workerShareBps) {
      if (!Number.isInteger(workerShareBps) || workerShareBps < 0 || workerShareBps > 10_000) {
        throw new Error(
          `workerShareBps must be an integer from 0 to 10000. Got ${workerShareBps}. The contract reverts with ShareOutOfRange outside this range.`,
        );
      }
      const [workerNet, fee, posterRefund, workerGross] = await publicClient.readContract({
        address: escrow,
        abi: sicEscrowAbi,
        functionName: "previewResolve",
        args: [taskId, workerShareBps],
      });
      return { workerNet, fee, posterRefund, workerGross };
    },
  };
}

function toTaskView(id: bigint, raw: {
  poster: Address;
  worker: Address;
  amount: bigint;
  deadline: bigint | number;
  postedAt: bigint | number;
  submittedAt: bigint | number;
  feeBpsSnapshot: number | bigint;
  status: number | bigint;
  specHash: Hex;
  resultHash: Hex;
  disputeReasonHash: Hex;
}): TaskView {
  const status = Number(raw.status);
  return {
    id,
    poster: raw.poster,
    worker: raw.worker,
    amount: raw.amount,
    deadline: BigInt(raw.deadline),
    postedAt: BigInt(raw.postedAt),
    submittedAt: BigInt(raw.submittedAt),
    feeBpsSnapshot: Number(raw.feeBpsSnapshot),
    status,
    statusName: STATUS_NAMES[status] ?? `Unknown(${status})`,
    specHash: raw.specHash,
    resultHash: raw.resultHash,
    disputeReasonHash: raw.disputeReasonHash,
  };
}

export type { Address, Hash };
