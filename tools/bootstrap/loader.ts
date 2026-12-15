import {
  PublicKey,
  SystemProgram,
  SYSVAR_CLOCK_PUBKEY,
  SYSVAR_RENT_PUBKEY,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  AddressSchema,
  PositiveU64Schema,
  type AccountRead,
} from "@foliocash/contracts";
import { buildTransaction } from "@foliocash/sdk";

// Agave Loader V3 initialize, write and initial deployment only. Buffer data
// starts after a u32 variant and Option<Pubkey>. The program uses an exact
// ELF length. A second deployment cannot replace an existing program.
export const LOADER_V3 = new PublicKey(
  "BPFLoaderUpgradeab1e11111111111111111111111",
);
const BUFFER_HEADER = 37;
const WRITE_BYTES = 960;
export const uploadBudget = {
  computeUnitLimit: 1_400_000,
  priorityFeeMicroLamports: 0n,
} as const;
export type UploadRoles = {
  program: string;
  authority: string;
  buffer: string;
};
export type UploadRent = { buffer: string; program: string };
export type UploadStep = {
  name: string;
  prefix: number;
  extra?: "buffer" | "program";
  instructions: TransactionInstruction[];
};

const account = (pubkey: PublicKey, isSigner = false, isWritable = false) => ({
  pubkey,
  isSigner,
  isWritable,
});
function allocate(
  payer: PublicKey,
  created: PublicKey,
  rent: string,
  length: number,
) {
  // SystemInstruction::CreateAccount. The web3.js helper takes a JS number
  // for lamports, so encode the amount directly as a little-endian u64.
  const data = Buffer.alloc(52);
  data.writeBigUInt64LE(BigInt(PositiveU64Schema.parse(rent)), 4);
  data.writeBigUInt64LE(BigInt(length), 12);
  data.set(LOADER_V3.toBytes(), 20);
  return new TransactionInstruction({
    programId: SystemProgram.programId,
    keys: [account(payer, true, true), account(created, true, true)],
    data,
  });
}
export const programDataAddress = (program: string) =>
  PublicKey.findProgramAddressSync(
    [new PublicKey(AddressSchema.parse(program)).toBytes()],
    LOADER_V3,
  )[0];

export function uploadSteps(
  roles: UploadRoles,
  bytes: Uint8Array,
  rent: UploadRent,
): UploadStep[] {
  const { authority, buffer, program } = roles;
  const data = programDataAddress(program);
  if (
    new Set([authority, buffer, program, data.toBase58()]).size !== 4 ||
    ![authority, buffer, program].every((k) =>
      PublicKey.isOnCurve(AddressSchema.parse(k)),
    ) ||
    bytes.length < 64 ||
    bytes.length > 10_485_760 - 45 ||
    !Buffer.from(bytes.subarray(0, 4)).equals(Buffer.from([127, 69, 76, 70]))
  )
    throw Error("Invalid program upload inputs");
  const a = new PublicKey(authority),
    b = new PublicKey(buffer),
    p = new PublicKey(program);
  const steps: UploadStep[] = [
    {
      name: "initialize",
      prefix: 0,
      extra: "buffer",
      instructions: [
        allocate(a, b, rent.buffer, BUFFER_HEADER + bytes.length),
        new TransactionInstruction({
          programId: LOADER_V3,
          keys: [account(b, false, true), account(a)],
          data: Buffer.alloc(4),
        }),
      ],
    },
  ];
  for (let offset = 0; offset < bytes.length; offset += WRITE_BYTES) {
    const part = bytes.subarray(offset, offset + WRITE_BYTES);
    const payload = Buffer.alloc(16 + part.length);
    payload.writeUInt32LE(1);
    payload.writeUInt32LE(offset, 4);
    payload.writeBigUInt64LE(BigInt(part.length), 8);
    payload.set(part, 16);
    steps.push({
      name: "write-" + offset,
      prefix: offset,
      instructions: [
        new TransactionInstruction({
          programId: LOADER_V3,
          keys: [account(b, false, true), account(a, true)],
          data: payload,
        }),
      ],
    });
  }
  const payload = Buffer.alloc(12);
  payload.writeUInt32LE(2);
  payload.writeBigUInt64LE(BigInt(bytes.length), 4);
  steps.push({
    name: "deploy",
    prefix: bytes.length,
    extra: "program",
    instructions: [
      allocate(a, p, rent.program, 36),
      new TransactionInstruction({
        programId: LOADER_V3,
        keys: [
          account(a, true, true),
          account(data, false, true),
          account(p, false, true),
          account(b, false, true),
          account(SYSVAR_RENT_PUBKEY),
          account(SYSVAR_CLOCK_PUBKEY),
          account(SystemProgram.programId),
          account(a, true),
        ],
        data: payload,
      }),
    ],
  });
  return steps;
}

export function uploadMessage(
  step: UploadStep,
  roles: UploadRoles,
  blockhash: string,
) {
  return buildTransaction({
    ...uploadBudget,
    feePayer: roles.authority,
    blockhash,
    instructions: step.instructions,
  });
}

export function verifyBuffer(
  account: AccountRead | null,
  roles: UploadRoles,
  rent: UploadRent,
  bytes: Uint8Array,
  prefix: number,
) {
  if (
    !account ||
    account.address !== roles.buffer ||
    account.executable ||
    account.owner !== LOADER_V3.toBase58() ||
    account.lamports !== rent.buffer ||
    account.data.length !== BUFFER_HEADER + bytes.length ||
    !Number.isSafeInteger(prefix) ||
    prefix < 0 ||
    prefix > bytes.length
  )
    throw Error("Unexpected deployment buffer account");
  const data = Buffer.from(account.data);
  if (
    data.readUInt32LE(0) !== 1 ||
    data[4] !== 1 ||
    !new PublicKey(data.subarray(5, 37)).equals(
      new PublicKey(roles.authority),
    ) ||
    !data
      .subarray(BUFFER_HEADER, BUFFER_HEADER + prefix)
      .equals(bytes.subarray(0, prefix)) ||
    data.subarray(BUFFER_HEADER + prefix).some((x) => x !== 0)
  )
    throw Error("Unexpected deployment buffer contents");
}
