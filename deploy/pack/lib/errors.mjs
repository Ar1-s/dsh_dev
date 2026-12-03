export class ScanError extends Error {
  constructor(messages) {
    const list = Array.isArray(messages) ? messages : [messages];
    super(list.join("\n"));
    this.name = "ScanError";
    this.messages = list;
  }
}
