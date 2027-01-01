-- How to reach an org, and what people outside it see (`shared/org-privacy.js`).
-- An org from before this has no contact until an owner chooses one: the
-- address of a person is never published without asking.
ALTER TABLE orgs ADD COLUMN contact_email TEXT;
-- A JSON list of `https:` addresses, such as a Discord or Slack invitation.
ALTER TABLE orgs ADD COLUMN contact_links TEXT NOT NULL DEFAULT '[]';
-- Each of these is a box that an owner ticks.
ALTER TABLE orgs ADD COLUMN find_org INTEGER NOT NULL DEFAULT 1 CHECK (find_org IN (0, 1));
ALTER TABLE orgs ADD COLUMN find_packages INTEGER NOT NULL DEFAULT 1 CHECK (find_packages IN (0, 1));
ALTER TABLE orgs ADD COLUMN show_packages INTEGER NOT NULL DEFAULT 1 CHECK (show_packages IN (0, 1));
ALTER TABLE orgs ADD COLUMN show_email INTEGER NOT NULL DEFAULT 1 CHECK (show_email IN (0, 1));
ALTER TABLE orgs ADD COLUMN show_links INTEGER NOT NULL DEFAULT 1 CHECK (show_links IN (0, 1));
ALTER TABLE orgs ADD COLUMN show_comments INTEGER NOT NULL DEFAULT 1 CHECK (show_comments IN (0, 1));
ALTER TABLE orgs ADD COLUMN contact_signed_in INTEGER NOT NULL DEFAULT 0 CHECK (contact_signed_in IN (0, 1));
