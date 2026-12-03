export class PackError extends Error {
  constructor(messages) {
    const list = Array.isArray(messages) ? messages : [messages];
    super(list.join("\n"));
    this.name = "PackError";
    this.messages = list;
  }
}

export class ScanError extends PackError {
  constructor(messages) {
    super(messages);
    this.name = "ScanError";
  }
}
