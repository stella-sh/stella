CREATE TABLE auth_mail_admissions (
  id INTEGER PRIMARY KEY, sent_at INTEGER NOT NULL, recipient TEXT NOT NULL,
  network TEXT NOT NULL, deferred INTEGER NOT NULL
);
CREATE INDEX auth_mail_recipient_time ON auth_mail_admissions(recipient, sent_at);
CREATE INDEX auth_mail_network_time ON auth_mail_admissions(network, sent_at);
CREATE INDEX auth_mail_deferred_time ON auth_mail_admissions(deferred, sent_at);
CREATE INDEX auth_mail_time ON auth_mail_admissions(sent_at);
