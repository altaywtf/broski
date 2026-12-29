// A reviewed package for a different host API. Activation is a test failure.
export const api = 2
export function activate(): never {
  throw Error("Incompatible plugin initialized")
}
