/**
 * Program error names by code, for the relayer's `{ code, message }` (the app reacts to names like ConstraintSeeds or
 * PriceTooOld). The program's own errors come from the IDL; the Anchor framework errors a user transaction can hit
 * are listed here.
 */
import idl from "../../../target/idl/tradrbot_solana.json" with { type: "json" };

const ANCHOR: Record<number, [string, string]> = {
  2000: ["ConstraintMut", "A mut constraint was violated"],
  2001: ["ConstraintHasOne", "A has one constraint was violated"],
  2003: ["ConstraintRaw", "A raw constraint was violated"],
  2006: ["ConstraintSeeds", "A seeds constraint was violated"],
  2012: ["ConstraintAddress", "An address constraint was violated"],
  3001: ["AccountDiscriminatorNotFound", "No discriminator was found on the account"],
  3002: ["AccountDiscriminatorMismatch", "Account discriminator did not match"],
  3007: ["AccountOwnedByWrongProgram", "The given account is owned by a different program than expected"],
  3012: ["AccountNotInitialized", "The program expected this account to be already initialized"],
};

const PROGRAM = new Map((idl as { errors: { code: number; name: string; msg?: string }[] }).errors.map((e) => [e.code, [e.name, e.msg ?? e.name] as [string, string]]));

/** `{ InstructionError: [i, { Custom: n }] }` → n. */
export function customError(err: unknown): number | undefined {
  const ie = (err as { InstructionError?: [number, unknown] } | null)?.InstructionError;
  const custom = (ie?.[1] as { Custom?: number | bigint } | undefined)?.Custom;
  return custom === undefined ? undefined : Number(custom);
}

/** The error's name and message; unknown errors keep the runtime's JSON as message. */
export function describeError(err: unknown): { code: string; message: string } {
  const n = customError(err);
  const known = n === undefined ? undefined : (PROGRAM.get(n) ?? ANCHOR[n]);
  if (known) return { code: known[0], message: known[1] };
  return { code: "TransactionFailed", message: JSON.stringify(err, (_, v) => (typeof v === "bigint" ? v.toString() : v)) };
}
