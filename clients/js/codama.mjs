// Generates the typed TS client from the Anchor IDL: one source of truth for the backend and the app.
import { readFileSync } from "node:fs";
import { createFromRoot, programIdValueNode, publicKeyValueNode, setInstructionAccountDefaultValuesVisitor } from "codama";
import { getProgramDerivedAddress } from "@solana/kit";
import { rootNodeFromAnchor } from "@codama/nodes-from-anchor";
import { renderVisitor } from "@codama/renderers-js";

const idl = JSON.parse(readFileSync(new URL("../../target/idl/tradrbot_solana.json", import.meta.url)));
// A PDA seeded by its own data (e.g. `session` seeded by `session.key`) can't be derived before it is read:
// drop the default so callers pass the address.
for (const ix of idl.instructions)
  for (const a of ix.accounts)
    if (a.pda?.seeds?.some((s) => s.kind === "account" && s.path.split(".")[0] === a.name)) delete a.pda;
const codama = createFromRoot(rootNodeFromAnchor(idl));
// Event CPI accounts (#[event_cpi]): fixed for the program, so callers never pass them.
const [eventAuthority] = await getProgramDerivedAddress({ programAddress: idl.address, seeds: ["__event_authority"] });
codama.update(setInstructionAccountDefaultValuesVisitor([
  { account: "eventAuthority", defaultValue: publicKeyValueNode(eventAuthority) },
  { account: "program", defaultValue: programIdValueNode() },
]));
await codama.accept(renderVisitor(new URL("./src/generated", import.meta.url).pathname, { deleteFolderBeforeRendering: true, formatCode: true }));
console.log("generated src/generated");
