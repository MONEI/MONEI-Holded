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

export function isTransactionConflict(error: unknown) {
  return (
    isTransactionCancelled(error) &&
    error.CancellationReasons?.some(({ Code }) => Code === "TransactionConflict") === true
  );
}
