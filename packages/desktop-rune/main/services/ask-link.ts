// `stella://ask?text=…`: a request someone asked Stella for in stella.sh's Ask Stella chat, opened
// in the app. It only ever fills the composer; the person sends it. A link that starts Stella waits
// here until the window takes it.

export class AskLinkInbox {
  private pending: string | null = null;

  /** Keeps the newest request until the window takes it; `deliver` tells an open window now. */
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
