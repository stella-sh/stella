export type ViewerWindowTicket = {
  name: string;
  /** False where the compositor owns window positions (native Wayland). */
  follows: boolean;
};

export type ViewerWindowMove = { name: string; x: number; y: number };

export type ViewerWindowAct = {
  name: string;
  action: "show" | "focus" | "close";
};

export type ViewerWindowClosed = { name: string };
