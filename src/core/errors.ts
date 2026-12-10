/** Every rule violation in the chain, the money math or an event's shape. `code` is one of the codes in docs/DESIGN.md. */
export class ChainError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ChainError";
    this.code = code;
  }
}
