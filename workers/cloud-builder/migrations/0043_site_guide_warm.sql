-- Ask Stella: a request is a visitor's answer ('answer') or the chat readying the model's prompt
-- cache as it opens ('warm'), which counts against the same limits but isn't a conversation.
ALTER TABLE site_guide_requests ADD COLUMN kind TEXT NOT NULL DEFAULT 'answer';
