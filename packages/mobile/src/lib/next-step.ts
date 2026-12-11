// A reply's next step (a ```next block, @stella/contracts/inline-views) asks the open chat to send it.
// The chat screen listens and sends the step as the person's own message.
type Listener = (text: string) => void;
const listeners = new Set<Listener>();

export function sendNextStep(text: string): void {
  for (const listener of listeners) listener(text);
}

export function subscribeNextStep(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
