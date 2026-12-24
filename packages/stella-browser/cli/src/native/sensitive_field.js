function () {
  const words = (value) => String(value || "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  const type = this.localName === "input" ? String(this.type).toLowerCase() : "";
  if (type === "password" || type === "file") return true;
  if (getComputedStyle(this).webkitTextSecurity !== "none") return true;
  if (this.maxLength === 1 && /^(?:text|tel|number)$/.test(type)) return true;
  const autocomplete = (this.getAttribute("autocomplete") || "").toLowerCase().split(/\s+/);
  if (autocomplete.some((token) => /^(?:current-password$|new-password$|one-time-code$|cc-)/.test(token))) return true;
  const parent = this.parentElement;
  const alone = parent && parent.querySelectorAll("input, textarea, [contenteditable]").length === 1;
  return [
    this.id,
    this.getAttribute("name"),
    this.getAttribute("placeholder"),
    this.getAttribute("aria-label"),
    ...(this.getAttribute("aria-labelledby") || "").split(/\s+/).map((id) => id && this.getRootNode().getElementById?.(id)?.textContent),
    ...Array.from(this.labels || [], (label) => label.textContent),
    ...(alone ? Array.from(parent.querySelectorAll('button, [role="button"]'), (button) => button.getAttribute("aria-label") || button.textContent) : []),
  ].map(words).some((label) =>
    /passw|passcode|secret|\b(?:token|pwd|otp|totp|2fa|mfa|pin|cvv|cvc|ssn)\b|\b(?:api|private|access|signing|auth|ssh|webhook|encryption) ?key\b|\b(?:security|verification|recovery|backup) ?code\b|card ?(?:number|num|no)\b/.test(label));
}
