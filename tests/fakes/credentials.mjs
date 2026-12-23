let nextCredential = 0;

/** Distinct mock values created while tests run; no stored account-like credentials. */
export function testCredential() {
  return 'test-fixture-' + (++nextCredential);
}
