import { requestTimeoutTextKey, setRequestTimeoutText } from "@stella/contracts/request-deadline";
import { translateNow } from "@/shared/i18n";

setRequestTimeoutText((input) => {
  const { key, params } = requestTimeoutTextKey(input);
  return translateNow(key, params);
});
