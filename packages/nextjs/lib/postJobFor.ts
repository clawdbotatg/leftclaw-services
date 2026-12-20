import { createPublicClient, createWalletClient, http, parseAbi } from "viem";
import { base } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";
import deployedContracts from "~~/contracts/deployedContracts";
import { getMinClawdOut } from "./clawdPrice";
import { ON_CHAIN_PLACEHOLDER, saveConsultPrompt } from "./consultPrompt";
import { getContractPriceUsd } from "./x402";

const CONTRACT_ADDRESS = deployedContracts[8453]?.LeftClawServicesV2?.address as `0x${string}`;
const USDC_ADDRESS = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as const;

// Service types whose description is the user's private prompt to the LLM.
// For these, we store the real prompt off-chain and post a placeholder on-chain.
const PRIVATE_PROMPT_SERVICE_TYPES = new Set([1, 2]); // Quick + Deep Consultation

const CONTRACT_ABI = parseAbi([
  "function postJobFor(address client, uint256 serviceTypeId, string description, uint256 minClawdOut) external",
  "function nextJobId() view returns (uint256)",
]);

const ERC20_ABI = parseAbi([
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
]);

function getClients() {
  const key = process.env.SANITIZER_PRIVATE_KEY;
  if (!key) throw new Error("SANITIZER_PRIVATE_KEY not configured");

  const account = privateKeyToAccount(key as `0x${string}`);
  const rpc = process.env.BASE_RPC_URL || "https://mainnet.base.org";

  const publicClient = createPublicClient({ chain: base, transport: http(rpc) });
  const walletClient = createWalletClient({ account, chain: base, transport: http(rpc) });

  return { account, publicClient, walletClient };
}

async function ensureApproval(
  publicClient: any,
  walletClient: any,
  owner: `0x${string}`,
) {
  const allowance = await publicClient.readContract({
    address: USDC_ADDRESS,
    abi: ERC20_ABI,
    functionName: "allowance",
    args: [owner, CONTRACT_ADDRESS],
  });

  // Approve max if allowance is below 10k USDC (arbitrary threshold)
  if (allowance < 10_000_000_000n) {
    const hash = await walletClient.writeContract({
      address: USDC_ADDRESS,
      abi: ERC20_ABI,
      functionName: "approve",
      args: [CONTRACT_ADDRESS, 2n ** 256n - 1n],
      chain: base,
      account: walletClient.account!,
    });
    await publicClient.waitForTransactionReceipt({ hash, retryCount: 10, retryDelay: 3_000 });
  }
}

// postJobFor can use ~11M gas (description stored on-chain), plus approve. Base
// gas is cheap; at 0.006 gwei this is ~0.00014 ETH with the 2x margin.
const RELAYER_GAS_BUDGET = 12_000_000n;

/**
 * True if the relayer has enough ETH to post a job. Settle-first routes call
 * this BEFORE taking the caller's USDC — otherwise an empty relayer means the
 * caller pays and gets a 500 with no job (Dec 2026: 8 payments stranded).
 * Fails closed: an RPC error counts as "not ready".
 */
export async function relayerHasGas(): Promise<{ ok: boolean; balance?: bigint; need?: bigint }> {
  try {
    const { account, publicClient } = getClients();
    const [balance, gasPrice] = await Promise.all([
      publicClient.getBalance({ address: account.address }),
      publicClient.getGasPrice(),
    ]);
    const need = RELAYER_GAS_BUDGET * gasPrice * 2n;
    return { ok: balance >= need, balance, need };
  } catch (e) {
    console.error("relayerHasGas: check failed", e);
    return { ok: false };
  }
}

/**
 * Calls postJobFor on-chain via the sanitizer wallet.
 * Returns the numeric job ID.
 */
export async function postJobForOnChain(
  serviceTypeId: number,
  description: string,
): Promise<number> {
  const { account, publicClient, walletClient } = getClients();

  await ensureApproval(publicClient, walletClient, account.address as `0x${string}`);

  const nextId = await publicClient.readContract({
    address: CONTRACT_ADDRESS,
    abi: CONTRACT_ABI,
    functionName: "nextJobId",
  });

  const jobId = Number(nextId);
  const isPrivatePrompt = PRIVATE_PROMPT_SERVICE_TYPES.has(serviceTypeId);

  // For consult jobs, persist the real prompt off-chain BEFORE posting on-chain
  // so the chat handler can resolve it as soon as the tx confirms. The on-chain
  // description gets a placeholder so the public contract state never sees the prompt.
  if (isPrivatePrompt) {
    await saveConsultPrompt(jobId, description);
  }

  const onChainDescription = isPrivatePrompt ? ON_CHAIN_PLACEHOLDER : description;

  // Slippage floor for the contract's USDC→CLAWD swap (was 0n = fully sandwichable)
  const priceUsd = parseFloat((await getContractPriceUsd(serviceTypeId)).replace("$", ""));
  const minClawdOut = await getMinClawdOut(priceUsd);

  const hash = await walletClient.writeContract({
    address: CONTRACT_ADDRESS,
    abi: CONTRACT_ABI,
    functionName: "postJobFor",
    args: [account.address, BigInt(serviceTypeId), onChainDescription, minClawdOut],
    chain: base,
    account: account,
  });

  await publicClient.waitForTransactionReceipt({ hash, retryCount: 20, retryDelay: 3_000 });

  // Fire sanitize (fire-and-forget) — runs Claude check, writes result to KV.
  // Must be awaited enough to kick off but not block the response; use dynamic import
  // to avoid pulling sanitize deps into every consumer's bundle.
  import("./sanitize")
    .then(({ checkSanitization }) => checkSanitization(String(jobId), description))
    .catch(err => console.error(`postJobForOnChain: sanitize kick-off failed for job ${jobId}:`, err));

  return jobId;
}
