import type { AuthEnvironmentScope } from "@t3tools/contracts/auth";
import { connectionDriverAtom } from "~/connection/runtime";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentSession } from "~/state/session";
import { ENVIRONMENT_ID, fakeDriver, setFakeHttpScopes } from "./fakeEnvironment";

export function installFakeDriver(): Disposable {
  const previous = appAtomRegistry.get(connectionDriverAtom);
  appAtomRegistry.set(connectionDriverAtom, fakeDriver);
  return { [Symbol.dispose]: () => appAtomRegistry.set(connectionDriverAtom, previous) };
}

export function setFakeScopes(scopes: readonly AuthEnvironmentScope[]): void {
  if (setFakeHttpScopes(scopes)) {
    appAtomRegistry.refresh(environmentSession.sessionStateAtom(ENVIRONMENT_ID));
  }
}
