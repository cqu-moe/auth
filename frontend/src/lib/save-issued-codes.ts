export type Delivery = { codes: string[]; done: () => void };
export function saveIssuedCodes(codes: string[]): Promise<void> {
  return new Promise(done => window.dispatchEvent(new CustomEvent<Delivery>("auth:save-recovery-codes",{ detail:{codes,done} })));
}

