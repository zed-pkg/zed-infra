-- 1 for a code that lets a service open an account for the first time. They are
-- counted apart from the codes for changes (`shared/account-emails.js`), so
-- neither kind can use up the other's messages.
ALTER TABLE email_codes ADD COLUMN sign_in INTEGER NOT NULL DEFAULT 0;
