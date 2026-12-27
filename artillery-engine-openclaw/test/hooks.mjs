import { FakeGatewayClient, fakeLogin } from "./helpers.mjs";

export const login = fakeLogin;

export function clientFactory(options) {
  return new FakeGatewayClient(options);
}
