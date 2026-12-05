export class AskLinkInbox {
  private pending: string | null = null;

  receive(text: string, deliver: (text: string) => void): void {
    this.pending = text;
    deliver(text);
  }

  take(): string | null {
    const text = this.pending;
    this.pending = null;
    return text;
  }
}
