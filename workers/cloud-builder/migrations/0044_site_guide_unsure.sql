-- Ask Stella: whether a final answer left the visitor's question unanswered by the docs (1), settled
-- it (0) or isn't judged yet (NULL). A separate one-word 'judge' request decides it after the answer;
-- the answering model's own [[unsure]] marker counts too.
ALTER TABLE site_guide_requests ADD COLUMN unsure INTEGER;
