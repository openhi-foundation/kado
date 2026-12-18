import { writeError } from "../../substrate/utils/log";
import { errorMessage } from "../../substrate/utils/strings";

export const sweepFailure = (
  msg: string,
  cause: unknown,
  title?: string,
): void => {
  writeError({ msg, title, error: errorMessage(cause) });
};
