import { isConditionCheckFailed } from "dynamodb-toolbox";
import { isTransactionCancelled } from "dynamodb-toolbox/entity/actions/transactWrite";

export function isWriteConflict(error: unknown) {
  return (
    isConditionCheckFailed(error) ||
    isTransactionConflict(error) ||
    (isTransactionCancelled(error) &&
      error.CancellationReasons?.some(({ Code }) => Code === "ConditionalCheckFailed") === true)
  );
}

function isTransactionConflict(error: unknown) {
  return (
    isTransactionCancelled(error) &&
    error.CancellationReasons?.some(({ Code }) => Code === "TransactionConflict") === true
  );
}

/** Runs a conditional write; a failed condition or a conflicting transaction is "unchanged". */
export async function writeUnlessConflict(send: () => Promise<unknown>) {
  try {
    await send();
    return "written" as const;
  } catch (error) {
    if (isWriteConflict(error)) return "unchanged" as const;
    throw error;
  }
}
